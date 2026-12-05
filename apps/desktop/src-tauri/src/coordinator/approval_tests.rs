use super::tests::{approval_params, attach, attach_with_timeout};
use super::*;
use tokio::sync::mpsc;

struct ConfigCall {
    params: Value,
    reply: oneshot::Sender<Result<Value>>,
}

struct Fixture {
    _tmp: tempfile::TempDir,
    core: Arc<Core>,
    root: String,
    project: Value,
    folder: Value,
    peer: Peer,
    calls: mpsc::UnboundedReceiver<ConfigCall>,
    history: Arc<Mutex<Vec<(String, Value)>>>,
}

impl Fixture {
    fn new(mode: ApprovalMode, timeout: Duration, confirm_close: bool) -> Result<Self> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core.db.project(None, &json!({"name":"policy"}), &mode)?;
        let root = core
            .db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let folder = core.db.folder(None, &json!({"projectId":project["id"],"alias":"work","locationType":"local","path":tmp.path()}))?;
        let (tx, calls) = mpsc::unbounded_channel();
        let history = Arc::new(Mutex::new(Vec::new()));
        let log = history.clone();
        let peer = attach_with_timeout(
            &core,
            "local",
            Arc::new(move |method, params| {
                log.lock().push((method.clone(), params.clone()));
                let tx = tx.clone();
                async move {
                    Ok(match method.as_str() {
                        "session.open" => json!({"sessionId":params["session"]["id"]}),
                        "session.prompt" => json!({"accepted":true}),
                        "session.updateConfig" => {
                            let (reply, rx) = oneshot::channel();
                            tx.send(ConfigCall { params, reply })
                                .ok()
                                .context("test closed")?;
                            return rx.await?;
                        }
                        "session.abort" => json!({"aborted":true}),
                        "session.close" if confirm_close => json!({"closed":true}),
                        "session.close" => std::future::pending().await,
                        _ => bail!("unexpected RPC {method}"),
                    })
                }
                .boxed()
            }),
            timeout,
        );
        Ok(Self {
            _tmp: tmp,
            core,
            root: field(&root, "id")?.into(),
            project,
            folder,
            peer,
            calls,
            history,
        })
    }

    fn child(&self, parent: &str) -> Result<String> {
        let session = self.core.db.session(&json!({"projectId":self.project["id"],"scope":"subagent","folderId":self.folder["id"]}), Some(parent))?;
        Ok(field(&session, "id")?.to_owned())
    }

    async fn running(&self, id: &str) -> Result<()> {
        let node = self.core.open(id).await?;
        self.core.incoming(
            &node.generation,
            "event.session",
            json!({"sessionId":id,"timestamp":"now","rootSessionId":self.root,
            "payload":{"kind":"status_changed","status":"running","turnId":1}}),
        )?;
        Ok(())
    }

    fn switch(&self, mode: &str) -> tokio::task::JoinHandle<Result<Value>> {
        let core = self.core.clone();
        let id = self.root.clone();
        let patch = json!({"approvalMode":mode});
        tokio::spawn(async move { core.config(&id, patch).await })
    }

    async fn next_config(&mut self) -> Result<ConfigCall> {
        tokio::time::timeout(Duration::from_secs(2), self.calls.recv())
            .await?
            .context("missing config")
    }
}

#[tokio::test]
async fn tightening_timeout_isolates_the_turn_before_answering_its_approval() -> Result<()> {
    for confirm_close in [true, false] {
        let mut f = Fixture::new(
            ApprovalMode::Auto,
            Duration::from_millis(300),
            confirm_close,
        )?;
        let id = f.root.clone();
        f.running(&id).await?;
        let switch = f.switch("ask");
        let outstanding = f.next_config().await?;
        assert_eq!(outstanding.params["approvalMode"], "ask");
        // The runtime applied the change but lost its acknowledgement.
        let generation = f.core.bindings.lock()[&id].generation.clone();
        let approval = f.core.callback(
            &generation,
            false,
            "host.approval.request",
            approval_params(&id, "during", "ask_mode"),
        );
        tokio::pin!(approval);
        assert!(futures_util::poll!(&mut approval).is_pending());
        assert_eq!(f.core.db.get(Sessions, &id)?["approvalMode"], "auto");
        assert!(switch.await?.unwrap_err().to_string().contains("timed out"));
        assert!(approval.await.is_err());
        assert!(f.core.approval_list().is_empty());
        assert!(!f.core.bindings.lock().contains_key(&id));
        for method in ["session.abort", "session.close"] {
            assert!(f
                .history
                .lock()
                .iter()
                .any(|(m, p)| m == method && p["sessionId"] == id));
        }
        if !confirm_close {
            tokio::time::timeout(Duration::from_secs(1), f.peer.closed().cancelled()).await?;
            continue;
        }
        f.running(&id).await?;
        assert_eq!(
            f.history.lock().last().unwrap().1["session"]["approvalMode"],
            "ask"
        );
        let approval = f.core.callback(
            &generation,
            false,
            "host.approval.request",
            approval_params(&id, "fresh", "ask_mode"),
        );
        tokio::pin!(approval);
        assert!(futures_util::poll!(&mut approval).is_pending());
        assert_eq!(f.core.approval_list()[0].id, "fresh");
        assert!(f.core.approve(serde_json::from_value(
            json!({"requestId":"fresh","approved":true})
        )?)?);
        assert_eq!(approval.await?["approvedByUser"], true);
    }
    Ok(())
}

#[tokio::test]
async fn failed_relaxation_requires_manual_review_until_reconfirmed() -> Result<()> {
    let mut f = Fixture::new(ApprovalMode::Smart, Duration::from_secs(2), true)?;
    let id = f.root.clone();
    f.running(&id).await?;
    let core = f.core.clone();
    let generation = core.bindings.lock()[&id].generation.clone();
    let before = core.db.get(Sessions, &id)?;
    let changes = json!({"approvalMode":"auto","model":"provider/new","thinkingLevel":"high"});
    let update = core.config(&id, changes);
    tokio::pin!(update);
    let call = tokio::select! {
        call = f.next_config() => call?,
        result = &mut update => panic!("early config result: {result:?}"),
    };
    let staged = core.db.get(Sessions, &id)?;
    assert_eq!(staged["approvalMode"], "auto");
    assert_eq!(staged["requestedApprovalMode"], "auto");
    assert_eq!(staged["model"], "provider/new");
    assert_eq!(staged["thinkingLevel"], "high");
    assert!(core.bindings.lock()[&id].policy_unconfirmed);
    let pending = core.callback(
        &generation,
        false,
        "host.approval.request",
        approval_params(&id, "unsure", "ask_mode"),
    );
    tokio::pin!(pending);
    assert!(futures_util::poll!(&mut pending).is_pending());
    call.reply
        .send(Err(anyhow::anyhow!("runtime rejected the policy")))
        .unwrap();
    assert!(update
        .await
        .unwrap_err()
        .to_string()
        .contains("runtime rejected"));
    assert!(core.bindings.lock()[&id].policy_unconfirmed);
    let restored = core.db.get(Sessions, &id)?;
    for key in [
        "approvalMode",
        "requestedApprovalMode",
        "model",
        "thinkingLevel",
    ] {
        assert_eq!(restored.get(key), before.get(key));
    }
    assert!(futures_util::poll!(&mut pending).is_pending());
    assert_eq!(core.approval_list()[0].id, "unsure");
    let (result, ()) = tokio::join!(
        core.prompt(&id, "resume", None, Default::default()),
        async {
            let update = f.next_config().await.unwrap();
            assert_eq!(update.params["approvalMode"], "smart");
            assert!(!f.history.lock().iter().any(|(m, _)| m == "session.prompt"));
            update.reply.send(Ok(json!({"ok":true}))).unwrap();
        }
    );
    assert!(result?);
    assert_eq!(pending.await?["recheck"], true);
    assert!(!core.bindings.lock()[&id].policy_unconfirmed);
    Ok(())
}

#[tokio::test]
async fn disconnect_before_relaxation_enqueue_restores_config_on_reopen() -> Result<()> {
    let f = Fixture::new(ApprovalMode::Ask, Duration::from_secs(2), true)?;
    let core = &f.core;
    let id = &f.root;
    f.running(id).await?;
    let node = core.live_node(id).unwrap();
    let approval = core.callback(
        &node.generation,
        false,
        "host.approval.request",
        approval_params(id, "pending", "ask_mode"),
    );
    tokio::pin!(approval);
    assert!(futures_util::poll!(&mut approval).is_pending());
    assert_eq!(core.approval_list()[0].id, "pending");

    let before = core.db.get(Sessions, id)?;
    let policy = core.lock(format!("approval-policy/{id}"));
    let guard = policy.lock().await;
    let update = core.config(
        id,
        json!({"approvalMode":"auto","model":"provider/new","thinkingLevel":"high"}),
    );
    tokio::pin!(update);
    // config has selected the live node and is waiting to commit under the policy lock.
    assert!(futures_util::poll!(&mut update).is_pending());
    node.peer.close();
    drop(guard);
    let error = update.await.unwrap_err();
    assert!(error.to_string().contains("runtime disconnected"));
    assert!(!core.bindings.lock()[id].policy_unconfirmed);
    assert!(!f
        .history
        .lock()
        .iter()
        .any(|(m, _)| m == "session.updateConfig"));
    let restored = core.db.get(Sessions, id)?;
    for key in [
        "approvalMode",
        "requestedApprovalMode",
        "model",
        "thinkingLevel",
    ] {
        assert_eq!(restored.get(key), before.get(key), "{key}");
    }

    // Mock nodes have no disconnect monitor. Run the same cleanup it dispatches.
    core.stop_node("local", NodeStop::Disconnected).await?;
    assert_eq!(approval.await?["approved"], false);
    assert!(core.approval_list().is_empty());
    assert!(!core.bindings.lock().contains_key(id));
    let (_peer, mut calls) = attach(core, "local");
    core.open(id).await?;
    let (method, params) = calls.try_recv()?;
    assert_eq!(method, "session.open");
    assert_eq!(params["session"]["approvalMode"], "ask");
    Ok(())
}

#[tokio::test]
async fn unacknowledged_relaxation_keeps_the_commit_and_isolates_before_updating_children(
) -> Result<()> {
    for confirm_close in [true, false] {
        let mut f = Fixture::new(ApprovalMode::Ask, Duration::from_millis(300), confirm_close)?;
        let id = f.root.clone();
        let child = f.child(&id)?;
        f.core.open(&child).await?;
        f.running(&id).await?;
        let generation = f.core.bindings.lock()[&id].generation.clone();
        let switch = f.switch("auto");
        let lost_ack = f.next_config().await?;
        assert_eq!(lost_ack.params["sessionId"], id);
        assert_eq!(lost_ack.params["approvalMode"], "auto");
        assert_eq!(f.core.db.get(Sessions, &id)?["approvalMode"], "auto");
        assert!(f.core.bindings.lock()[&id].policy_unconfirmed);
        let approval = f.core.callback(
            &generation,
            false,
            "host.approval.request",
            approval_params(&id, "late", "smart_escalated"),
        );
        tokio::pin!(approval);
        assert!(futures_util::poll!(&mut approval).is_pending());
        assert!(switch.await?.unwrap_err().to_string().contains("timed out"));
        assert!(approval.await.is_err());
        let saved = f.core.db.get(Sessions, &id)?;
        assert_eq!(saved["approvalMode"], "auto");
        assert_eq!(saved["requestedApprovalMode"], "auto");
        assert_eq!(f.core.db.get(Sessions, &child)?["approvalMode"], "ask");
        assert!(f.calls.try_recv().is_err());
        assert!(!f.core.bindings.lock().contains_key(&id));
        for method in ["session.abort", "session.close"] {
            assert!(f
                .history
                .lock()
                .iter()
                .any(|(m, p)| m == method && p["sessionId"] == id));
        }
        if confirm_close {
            f.core.open(&id).await?;
            assert_eq!(
                f.history.lock().last().unwrap().1["session"]["approvalMode"],
                "auto"
            );
        } else {
            tokio::time::timeout(Duration::from_secs(1), f.peer.closed().cancelled()).await?;
        }
    }
    Ok(())
}

fn reject_config_writes(core: &Core) -> Result<()> {
    core.db.0.lock().execute_batch(
        "CREATE TEMP TRIGGER reject_config BEFORE UPDATE OF doc ON sessions
         WHEN NEW.doc->>'approvalMode' IS NOT OLD.doc->>'approvalMode'
           OR NEW.doc->>'model' IS NOT OLD.doc->>'model'
         BEGIN SELECT RAISE(ABORT,'config write failed'); END;",
    )?;
    Ok(())
}

#[tokio::test]
async fn failed_relaxation_write_never_reaches_the_runtime() -> Result<()> {
    let mut f = Fixture::new(ApprovalMode::Smart, Duration::from_millis(300), true)?;
    f.running(&f.root).await?;
    reject_config_writes(&f.core)?;
    let error = f.switch("auto").await?.unwrap_err();
    assert!(error.to_string().contains("config write failed"));
    assert!(f.calls.try_recv().is_err());
    assert!(!f
        .history
        .lock()
        .iter()
        .any(|(m, _)| m == "session.updateConfig"));
    let saved = f.core.db.get(Sessions, &f.root)?;
    assert_eq!(saved["approvalMode"], "smart");
    assert_eq!(saved["requestedApprovalMode"], "smart");
    assert!(!f.core.bindings.lock()[&f.root].policy_unconfirmed);
    Ok(())
}

#[tokio::test]
async fn acknowledged_config_is_isolated_if_persistence_fails() -> Result<()> {
    for changes in [
        json!({"approvalMode":"ask"}),
        json!({"model":"provider/new"}),
    ] {
        let mut f = Fixture::new(ApprovalMode::Smart, Duration::from_secs(2), true)?;
        let id = f.root.clone();
        f.running(&id).await?;
        reject_config_writes(&f.core)?;
        let core = f.core.clone();
        let (result, ()) = tokio::join!(core.config(&id, changes), async {
            f.next_config()
                .await
                .unwrap()
                .reply
                .send(Ok(json!({"ok":true})))
                .unwrap();
        });
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("config write failed"));
        let old = core.db.get(Sessions, &id)?;
        assert_eq!(old["approvalMode"], "smart");
        assert_eq!(old["model"], Value::Null);
        assert_eq!(old["status"], "error");
        assert!(!core.bindings.lock().contains_key(&id));
        for method in ["session.abort", "session.close"] {
            assert!(f
                .history
                .lock()
                .iter()
                .any(|(m, p)| m == method && p["sessionId"] == id));
        }
    }
    Ok(())
}

#[tokio::test]
async fn tightening_reaches_the_leaf_before_either_ancestor_acknowledges() -> Result<()> {
    let mut f = Fixture::new(ApprovalMode::Auto, Duration::from_secs(3), true)?;
    let root = f.root.clone();
    let a = f.child(&root)?;
    let b = f.child(&root)?;
    let leaf = f.child(&a)?;
    f.core.resume_subagent(&a, &Value::Null).await?;
    let (mut ready, stop) = {
        let turns = f.core.turns.lock();
        (turns[&a].ready.clone(), turns[&a].stop.clone())
    };
    tokio::time::timeout(Duration::from_secs(1), ready.wait_for(|v| *v)).await??;
    for id in [&root, &a, &b, &leaf] {
        f.running(id).await?;
    }
    let switch = f.switch("ask");
    let mut calls = HashMap::new();
    for _ in 0..4 {
        let call = f.next_config().await?;
        assert_eq!(call.params["approvalMode"], "ask");
        calls.insert(field(&call.params, "sessionId")?.to_owned(), call.reply);
    }
    let core = f.core.clone();
    for id in [&root, &a, &b, &leaf] {
        assert!(core.bindings.lock()[id].policy_unconfirmed);
    }
    // The host lifecycle lock must also be available to an unrelated open.
    let other = core.db.session(
        &json!({"projectId":f.project["id"],"scope":"project"}),
        None,
    )?;
    tokio::time::timeout(Duration::from_secs(1), core.open(field(&other, "id")?)).await??;
    calls
        .remove(&b)
        .unwrap()
        .send(Ok(json!({"ok":true})))
        .unwrap();
    calls
        .remove(&leaf)
        .unwrap()
        .send(Ok(json!({"ok":true})))
        .unwrap();
    let generation = core.bindings.lock()[&leaf].generation.clone();
    let pending = core.callback(
        &generation,
        false,
        "host.approval.request",
        approval_params(&leaf, "leaf", "ask_mode"),
    );
    tokio::pin!(pending);
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            tokio::select! {
                result = &mut pending => panic!("unexpected decision: {result:?}"),
                _ = tokio::task::yield_now() => {}
            }
            if !core.approval_list().is_empty() {
                break;
            }
        }
    })
    .await?;
    assert_eq!(core.db.get(Sessions, &leaf)?["approvalMode"], "ask");
    assert_eq!(core.db.get(Sessions, &root)?["approvalMode"], "auto");
    calls
        .remove(&root)
        .unwrap()
        .send(Ok(json!({"ok":true})))
        .unwrap();
    calls
        .remove(&a)
        .unwrap()
        .send(Err(anyhow::anyhow!("failed sibling")))
        .unwrap();
    assert!(switch.await?.unwrap_err().to_string().contains(&a));
    assert!(stop.is_cancelled());
    assert!(!core.bindings.lock().contains_key(&a));
    assert_eq!(core.db.get(Sessions, &a)?["status"], "error");
    assert!(!core.bindings.lock()[&leaf].policy_unconfirmed);
    assert!(core.approve(serde_json::from_value(
        json!({"requestId":"leaf","approved":false})
    )?)?);
    assert_eq!(pending.await?["approved"], false);
    Ok(())
}

#[tokio::test]
async fn prompt_on_existing_or_new_child_observes_latest_ancestor_mode() -> Result<()> {
    let mut f = Fixture::new(ApprovalMode::Auto, Duration::from_secs(2), true)?;
    let child = f.child(&f.root)?;
    let leaf = f.child(&child)?;
    let fresh = f.child(&child)?;
    f.core.open(&leaf).await?;
    // Reproduce a stale intermediate row between child reservation and admission.
    f.core.db.update::<AgentSessionRecord>(
        Sessions,
        &f.root,
        json!({"approvalMode":"ask"}),
        &["approvalMode"],
    )?;
    let core = f.core.clone();
    let resume = core.resume_subagent(&leaf, &Value::Null).await?;
    assert_eq!(resume["status"], "starting");
    let call = f.next_config().await?;
    assert_eq!(call.params["sessionId"], leaf);
    assert_eq!(call.params["approvalMode"], "ask");
    assert!(!f.history.lock().iter().any(|(m, _)| m == "session.prompt"));
    call.reply.send(Ok(json!({"ok":true}))).unwrap();
    let mut ready = core.turns.lock()[&leaf].ready.clone();
    tokio::time::timeout(Duration::from_secs(1), ready.wait_for(|v| *v)).await??;
    assert!(core.abort(&leaf).await?);
    core.open(&fresh).await?;
    assert_eq!(core.db.get(Sessions, &fresh)?["approvalMode"], "ask");
    assert_eq!(
        f.history.lock().last().unwrap().1["session"]["approvalMode"],
        "ask"
    );
    Ok(())
}

#[tokio::test]
async fn a_paused_child_keeps_its_requested_minimum_while_its_sibling_inherits() -> Result<()> {
    let mut f = Fixture::new(ApprovalMode::Auto, Duration::from_secs(2), true)?;
    let core = f.core.clone();
    let strict = f.child(&f.root)?;
    let sibling = f.child(&f.root)?;
    let record = core.config(&strict, json!({"approvalMode":"ask"})).await?;
    assert_eq!(record["requestedApprovalMode"], "ask");
    core.resume_subagent(&strict, &Value::Null).await?;
    let mut ready = core.turns.lock()[&strict].ready.clone();
    tokio::time::timeout(Duration::from_secs(1), ready.wait_for(|v| *v)).await??;
    for reopen in [false, true] {
        core.pause_subagent(&strict).await?;
        if reopen {
            core.release(&strict);
        }
        core.resume_subagent(&strict, &Value::Null).await?;
        let mut ready = core.turns.lock()[&strict].ready.clone();
        tokio::time::timeout(Duration::from_secs(1), ready.wait_for(|v| *v)).await??;
        assert_eq!(core.db.get(Sessions, &strict)?["approvalMode"], "ask");
        assert!(f
            .history
            .lock()
            .iter()
            .filter(|(m, p)| m == "session.open" && p["session"]["id"] == strict)
            .all(|(_, p)| p["session"]["approvalMode"] == "ask"));
    }
    core.pause_subagent(&strict).await?;
    core.open(&sibling).await?;
    for mode in ["smart", "auto", "ask", "auto"] {
        let switch = f.switch(mode);
        for _ in 0..2 {
            let call = f.next_config().await?;
            let expected = if call.params["sessionId"] == strict {
                "ask"
            } else {
                mode
            };
            assert_eq!(call.params["approvalMode"], expected);
            call.reply.send(Ok(json!({"ok":true}))).unwrap();
        }
        switch.await??;
        let inherited = core.db.get(Sessions, &sibling)?;
        assert_eq!(inherited["approvalMode"], mode);
        assert!(inherited.get("requestedApprovalMode").is_none());
        let pinned = core.db.get(Sessions, &strict)?;
        assert_eq!(pinned["approvalMode"], "ask");
        assert_eq!(pinned["requestedApprovalMode"], "ask");
        core.release(&sibling);
        core.open(&sibling).await?;
        let history = f.history.lock();
        let (method, params) = history.last().unwrap();
        assert_eq!(method, "session.open");
        assert_eq!(params["session"]["id"], sibling);
        assert_eq!(params["session"]["approvalMode"], mode);
    }
    Ok(())
}

#[tokio::test]
async fn failed_parent_relaxation_leaves_the_leaf_strict() -> Result<()> {
    let mut f = Fixture::new(ApprovalMode::Ask, Duration::from_secs(2), true)?;
    let parent = f.child(&f.root)?;
    let leaf = f.child(&parent)?;
    for id in [&f.root, &parent, &leaf] {
        f.core.open(id).await?;
    }
    let switch = f.switch("auto");
    let root = f.next_config().await?;
    assert_eq!(root.params["sessionId"], f.root);
    assert!(f.calls.try_recv().is_err());
    root.reply.send(Ok(json!({"ok":true}))).unwrap();
    let child = f.next_config().await?;
    assert_eq!(child.params["sessionId"], parent);
    child.reply.send(Err(anyhow::anyhow!("rejected"))).unwrap();
    assert!(switch.await?.unwrap_err().to_string().contains(&parent));
    assert!(f.calls.try_recv().is_err());
    assert_eq!(f.core.db.get(Sessions, &leaf)?["approvalMode"], "ask");
    Ok(())
}

#[tokio::test]
async fn tightening_after_a_partial_relaxation_waits_before_lowering_the_leaf() -> Result<()> {
    let mut f = Fixture::new(ApprovalMode::Ask, Duration::from_secs(2), true)?;
    let parent = f.child(&f.root)?;
    let leaf = f.child(&parent)?;
    for id in [&f.root, &parent, &leaf] {
        f.core.open(id).await?;
    }
    let relax = f.switch("auto");
    f.next_config()
        .await?
        .reply
        .send(Ok(json!({"ok":true})))
        .unwrap();
    f.next_config()
        .await?
        .reply
        .send(Ok(json!({"ok":false})))
        .unwrap();
    assert!(relax.await?.is_err());
    // Root is now auto while this branch still has a confirmed ask floor.
    let tighten = f.switch("smart");
    for id in [&f.root.clone(), &parent, &leaf] {
        let call = f.next_config().await?;
        assert_eq!(call.params["sessionId"], *id);
        assert_eq!(call.params["approvalMode"], "smart");
        assert!(f.calls.try_recv().is_err());
        call.reply.send(Ok(json!({"ok":true}))).unwrap();
    }
    tighten.await??;
    assert_eq!(f.core.db.get(Sessions, &leaf)?["approvalMode"], "smart");
    Ok(())
}

#[tokio::test]
async fn parent_abort_rejects_pending_and_late_child_approvals() -> Result<()> {
    let f = Fixture::new(ApprovalMode::Ask, Duration::from_secs(2), true)?;
    let id = f.child(&f.root)?;
    f.running(&id).await?;
    let generation = f.core.bindings.lock()[&id].generation.clone();
    let pending = f.core.callback(
        &generation,
        false,
        "host.approval.request",
        approval_params(&id, "manual", "ask_mode"),
    );
    tokio::pin!(pending);
    assert!(futures_util::poll!(&mut pending).is_pending());
    // Keep abort in progress while the runtime is still on its original turn.
    let lock = f.core.lock(format!("prompt/{id}"));
    let admission = lock.lock().await;
    let abort = f.core.abort(&f.root);
    tokio::pin!(abort);
    assert!(futures_util::poll!(&mut abort).is_pending());
    assert_eq!(pending.await?["approved"], false);
    assert!(!f.core.approve(serde_json::from_value(
        json!({"requestId":"manual","approved":true})
    )?)?);
    f.core.db.update::<AgentSessionRecord>(
        Sessions,
        &id,
        json!({"approvalMode":"auto"}),
        &["approvalMode"],
    )?;
    assert!(f
        .peer
        .request(
            "host.approval.request",
            approval_params(&id, "late", "ask_mode")
        )
        .await
        .is_err());
    drop(admission);
    assert!(abort.await?);
    Ok(())
}

#[tokio::test]
async fn resaving_the_same_model_retries_only_sessions_missing_its_generation() -> Result<()> {
    let mut f = Fixture::new(ApprovalMode::Smart, Duration::from_secs(2), true)?;
    let child = f.child(&f.root)?;
    for id in [&f.root, &child] {
        f.core.open(id).await?;
    }
    let core = f.core.clone();
    let save = || {
        let core = core.clone();
        tokio::spawn(async move {
            core.save_runtime_settings(&json!({"smartApprovalModel":"provider/judge"}))
                .await
        })
    };
    let first = save();
    for _ in 0..2 {
        let call = f.next_config().await?;
        assert_eq!(call.params["smartApprovalModel"], "provider/judge");
        call.reply
            .send(Ok(json!({"ok":call.params["sessionId"] != child})))
            .unwrap();
    }
    let error = first.await?.unwrap_err().to_string();
    assert!(error.contains("Could not sync smart approval model to active sessions"));
    assert!(error.contains(&child));
    assert_eq!(
        f.core.settings.lock().smart_approval_model.as_deref(),
        Some("provider/judge")
    );
    assert!(f.core.has_unsynced_approval_model());
    let second = save();
    let call = f.next_config().await?;
    assert_eq!(call.params["sessionId"], child);
    assert_eq!(call.params["smartApprovalModel"], "provider/judge");
    core.save_runtime_settings(&json!({"themeMode":"light"}))
        .await?;
    call.reply.send(Ok(json!({"ok":true}))).unwrap();
    let saved = second.await??;
    assert_eq!(saved.theme_mode, ThemeMode::Light);
    assert!(!f.core.has_unsynced_approval_model());
    save().await??;
    assert!(f.calls.try_recv().is_err());
    assert_eq!(f.core.bindings.lock()[&child].smart_approval_model_gen, 2);
    Ok(())
}

#[tokio::test]
async fn legacy_children_keep_their_mode_on_open_and_inherit_on_explicit_parent_config(
) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("marisa.db");
    let db = Db::open(&path)?;
    let project = db.project(None, &json!({"name":"legacy"}), &ApprovalMode::Auto)?;
    db.server("ssh", false, &json!({"host":"legacy.test","username":"user","name":"SSH","authMethod":"key","defaultApprovalMode":"ask"}), false, &defaults())?;
    let local = db.folder(None, &json!({"projectId":project["id"],"alias":"local","locationType":"local","path":dir.path()}))?;
    let remote = db.folder(None, &json!({"projectId":project["id"],"alias":"remote","locationType":"ssh","sshServerId":"ssh","path":"/work"}))?;
    let root = |mode| {
        db.session(
            &json!({"projectId":project["id"],"scope":"project","approvalMode":mode}),
            None,
        )
    };
    let child = |parent: &Value, folder: &Value| {
        db.session(
            &json!({"projectId":project["id"],"scope":"subagent","folderId":folder["id"]}),
            Some(field(parent, "id")?),
        )
    };
    let auto = root("auto")?;
    let ask = root("ask")?;
    let strict = child(&auto, &local)?;
    let inherited = child(&ask, &local)?;
    let ssh = child(&auto, &remote)?;
    let grandchild = child(&strict, &local)?;
    // The old format stored only the effective mode. A parent or SSH floor
    // could already have been lowered without updating its children.
    db.update::<AgentSessionRecord>(
        Sessions,
        field(&strict, "id")?,
        json!({"approvalMode":"ask"}),
        &["approvalMode"],
    )?;
    db.update::<AgentSessionRecord>(
        Sessions,
        field(&ask, "id")?,
        json!({"approvalMode":"auto"}),
        &["approvalMode"],
    )?;
    db.server(
        "ssh",
        true,
        &json!({"defaultApprovalMode":"auto"}),
        false,
        &defaults(),
    )?;
    db.0.lock().execute_batch(
        "PRAGMA user_version=1;
         UPDATE sessions SET doc=json_remove(doc,'$.requestedApprovalMode');",
    )?;
    drop(db);
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let (_local, mut local_calls) = attach(&core, "local");
    let (_remote, mut remote_calls) = attach(&core, "ssh");
    for session in [&strict, &inherited, &ssh, &grandchild] {
        let id = field(session, "id")?;
        assert!(core
            .db
            .get(Sessions, id)?
            .get("requestedApprovalMode")
            .is_none());
        core.open(id).await?;
        let calls = if session == &ssh {
            &mut remote_calls
        } else {
            &mut local_calls
        };
        let (method, params) = calls.try_recv()?;
        assert_eq!(method, "session.open");
        assert_eq!(params["session"]["id"], id);
        assert_eq!(params["session"]["approvalMode"], "ask");
        assert_eq!(core.db.get(Sessions, id)?["approvalMode"], "ask");
    }
    for parent in [&ask, &auto] {
        core.config(field(parent, "id")?, json!({"approvalMode":"auto"}))
            .await?;
    }
    for (session, calls) in [(&inherited, &mut local_calls), (&ssh, &mut remote_calls)] {
        let (method, params) = calls.try_recv()?;
        assert_eq!(method, "session.updateConfig");
        assert_eq!(params["sessionId"], session["id"]);
        assert_eq!(params["approvalMode"], "auto");
    }
    for session in [&strict, &inherited, &ssh, &grandchild] {
        let saved = core.db.get(Sessions, field(session, "id")?)?;
        assert_eq!(saved["approvalMode"], "auto");
        assert!(saved.get("requestedApprovalMode").is_none());
    }
    Ok(())
}
