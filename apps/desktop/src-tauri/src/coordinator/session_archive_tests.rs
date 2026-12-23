use super::{
    tests::{
        approval_params, attach, attach_role, attach_role_with_timeout, attach_with,
        attach_with_timeout,
    },
    *,
};

struct Family {
    dir: tempfile::TempDir,
    core: Arc<Core>,
    project: String,
    main: String,
    side: String,
    child: String,
    leaf: String,
    changes: Arc<Mutex<Vec<Value>>>,
}

impl Family {
    fn new() -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let changes = Arc::new(Mutex::new(Vec::new()));
        let events = changes.clone();
        let core = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(move |name, payload| {
                if name == "marisa://state-changed" {
                    events.lock().push(payload);
                }
                Ok(())
            }),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"Test"}), &ApprovalMode::Auto)?;
        let project = field(&project, "id")?.to_owned();
        let folder = core.db.folder(
            None,
            &json!({"projectId":project,"alias":"work","locationType":"local","path":dir.path()}),
        )?;
        let main = core
            .db
            .session(&json!({"scope":"project","projectId":project}), None)?;
        let main = field(&main, "id")?.to_owned();
        let side = core.db.session(
            &json!({"scope":"project","sessionKind":"side_chat","projectId":project}),
            Some(&main),
        )?;
        let sub = json!({"scope":"subagent","projectId":project,"folderId":folder["id"]});
        let child = core.db.session(&sub, Some(&main))?;
        let leaf = core.db.session(&sub, Some(field(&child, "id")?))?;
        Ok(Self {
            dir,
            core,
            project,
            main,
            side: field(&side, "id")?.into(),
            child: field(&child, "id")?.into(),
            leaf: field(&leaf, "id")?.into(),
            changes,
        })
    }

    async fn assert_busy(&self) -> Result<()> {
        let err = self
            .core
            .set_session_archived(&self.main, true)
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), db::ARCHIVE_BUSY);
        assert!(self.core.db.get(Sessions, &self.main)?["archivedAt"].is_null());
        Ok(())
    }
}

#[tokio::test]
async fn archive_persists_old_records_and_restores_offline_ssh_idempotently() -> Result<()> {
    let f = Family::new()?;
    let db = &f.core.db;
    db.server("offline",false,&json!({"name":"offline","host":"127.0.0.1","port":1,"authMethod":"key","username":"u","defaultApprovalMode":"smart"}),false,&defaults())?;
    let folder = db.folder(None,&json!({"projectId":f.project,"alias":"remote","locationType":"ssh","sshServerId":"offline","path":"/work"}))?;
    let old = db.session(
        &json!({"projectId":f.project,"scope":"folder","folderId":folder["id"]}),
        None,
    )?;
    assert!(old.get("archivedAt").is_none());
    let id = field(&old, "id")?;
    let legacy: AgentSessionRecord = serde_json::from_value(old.clone())?;
    assert!(legacy.archived_at.is_none() && legacy.archive_revision.is_none());
    let archived = f.core.set_session_archived(id, true).await?;
    assert_eq!(archived.archive_revision, Some(1));
    let stamp = archived.archived_at.as_deref().unwrap();
    assert_eq!(
        chrono::DateTime::parse_from_rfc3339(stamp)?
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        stamp
    );
    let other = Core::new(
        f.dir.path().into(),
        f.dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    assert_eq!(archived, other.set_session_archived(id, true).await?);
    let restored = other.set_session_archived(id, false).await?;
    assert!(restored.archived_at.is_none());
    assert_eq!(restored.archive_revision, Some(2));
    assert!(db.get(Sessions, id)?.get("archivedAt").is_none());
    assert_eq!(restored, f.core.set_session_archived(id, false).await?);
    assert_eq!(
        f.core
            .set_session_archived(id, true)
            .await?
            .archive_revision,
        Some(3)
    );
    assert!(f.core.nodes.lock().current.is_empty() && other.nodes.lock().current.is_empty());
    for archived in [true, false] {
        assert!(f
            .core
            .set_session_archived("missing", archived)
            .await
            .is_err());
        for sid in [&f.child, &f.side] {
            assert_eq!(
                f.core
                    .set_session_archived(sid, archived)
                    .await
                    .unwrap_err()
                    .to_string(),
                "仅支持归档普通会话"
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn archive_rejects_busy_descendants_and_outstanding_input_even_with_an_idle_row() -> Result<()>
{
    let f = Family::new()?;
    for (id, status) in [
        (&f.main, "waiting_approval"),
        (&f.child, "starting"),
        (&f.leaf, "running"),
        (&f.side, "waiting_input"),
    ] {
        f.core.set_status(id, status)?;
        f.assert_busy().await?;
        f.core.set_status(id, "idle")?;
    }
    let (reply, _rx) = oneshot::channel();
    f.core.approvals.lock().insert(
        "a".into(),
        PendingApproval {
            generation: "gen".into(),
            bash_scope: None,
            turn_id: 1,
            request: serde_json::from_value(
                approval_params(&f.leaf, "a", "ask_mode")["request"].clone(),
            )?,
            reply,
        },
    );
    f.assert_busy().await?;
    f.core.approvals.lock().clear();
    let (reply, _rx) = oneshot::channel();
    f.core.questions.lock().insert("q".into(),PendingQuestion {turn_id:1,request:serde_json::from_value(json!({"id":"q","sessionId":f.child,"rootSessionId":f.main,"toolCallId":"tc","cwd":"/work","nodeHost":"local","questions":[],"createdAt":"now"}))?,reply});
    f.assert_busy().await?;
    f.core.questions.lock().clear();
    let (_peer, _calls) = attach(&f.core, "local");
    f.core.open(&f.child).await?;
    f.core.bindings.lock().get_mut(&f.child).unwrap().busy = true;
    f.assert_busy().await?;
    f.core.bindings.lock().get_mut(&f.child).unwrap().busy = false;
    let other = Core::new(
        f.dir.path().into(),
        f.dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let other_turn = other.db.try_turn_lock(&f.side)?.unwrap();
    f.assert_busy().await?;
    drop(other_turn);
    assert!(f
        .core
        .set_session_archived(&f.main, true)
        .await?
        .archived_at
        .is_some());
    assert!(f.core.bound_node(&f.child).is_none());
    Ok(())
}

#[tokio::test]
async fn archive_owner_restored_and_broadcast_after_acceptance_for_all_roles() -> Result<()> {
    for target in ["main", "side", "child", "resume"] {
        let f = Family::new()?;
        let (_standard, _calls) = attach(&f.core, "local");
        let (_side, _calls) = attach_role(&f.core, "local", true);
        let sid = match target {
            "main" => &f.main,
            "side" => &f.side,
            _ => &f.leaf,
        };
        let stamped = f.core.set_session_archived(&f.main, true).await?;
        f.changes.lock().clear();
        assert!(f
            .core
            .prompt(sid, " ", None, Default::default())
            .await
            .is_err());
        assert!(f
            .core
            .prompt(sid, "invalid", Some("invalid"), Default::default())
            .await
            .is_err());
        assert_eq!(
            f.core.db.get(Sessions, &f.main)?["archivedAt"],
            json!(stamped.archived_at)
        );
        assert!(f.changes.lock().is_empty());
        if target == "resume" {
            f.core.resume_subagent(sid, &json!({})).await?;
        } else {
            assert!(
                f.core
                    .prompt(sid, "continue", None, Default::default())
                    .await?
            );
        }
        if target == "child" || target == "resume" {
            let mut ready = f.core.turns.lock()[sid].ready.clone();
            ready.wait_for(|v| *v).await?;
        }
        assert_eq!(f.core.db.get(Sessions, &f.main)?["archiveRevision"], 2);
        assert!(f
            .core
            .db
            .get(Sessions, &f.main)?
            .get("archivedAt")
            .is_none());
        assert_eq!(
            *f.changes.lock(),
            vec![json!({"scope":"sessions","projectId":f.project})]
        );
        f.assert_busy().await?;
        if target == "child" || target == "resume" {
            f.core.abort(sid).await?;
        }
    }
    Ok(())
}

#[tokio::test]
async fn runtime_prompt_rejection_preserves_the_archived_owner() -> Result<()> {
    let f = Family::new()?;
    let archived = f.core.set_session_archived(&f.main, true).await?;
    f.changes.lock().clear();
    let entered = Arc::new(tokio::sync::Notify::new());
    let finish = Arc::new(tokio::sync::Notify::new());
    let _peer = attach_with(
        &f.core,
        "local",
        Arc::new({
            let entered = entered.clone();
            let finish = finish.clone();
            move |method, params| {
                let entered = entered.clone();
                let finish = finish.clone();
                async move {
                    match method.as_str() {
                        "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                        "session.prompt" => {
                            entered.notify_one();
                            finish.notified().await;
                            bail!("model unavailable")
                        }
                        _ => bail!("unexpected {method}"),
                    }
                }
                .boxed()
            }
        }),
    );
    let prompt = f.core.prompt(&f.main, "run", None, Default::default());
    tokio::pin!(prompt);
    tokio::select! {
        _ = entered.notified() => (),
        result = &mut prompt => panic!("prompt returned before reaching runtime: {result:?}"),
    }
    let row = f.core.db.get(Sessions, &f.main)?;
    assert_eq!(row["status"], "running");
    assert_eq!(row["archivedAt"], json!(archived.archived_at));
    assert_eq!(row["archiveRevision"], json!(archived.archive_revision));
    assert!(f.core.db.try_turn_lock(&f.main)?.is_none());
    assert_eq!(
        f.core
            .set_session_archived(&f.main, true)
            .await
            .unwrap_err()
            .to_string(),
        db::ARCHIVE_BUSY
    );
    finish.notify_one();
    assert!(prompt
        .await
        .unwrap_err()
        .to_string()
        .contains("model unavailable"));
    let row = f.core.db.get(Sessions, &f.main)?;
    assert_eq!(row["status"], "error");
    assert_eq!(row["archivedAt"], json!(archived.archived_at));
    assert_eq!(row["archiveRevision"], json!(archived.archive_revision));
    assert!(f.changes.lock().is_empty());
    Ok(())
}

#[tokio::test]
async fn rejected_resume_configuration_preserves_the_archived_owner() -> Result<()> {
    let f = Family::new()?;
    let archived = f.core.set_session_archived(&f.main, true).await?;
    f.changes.lock().clear();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let _peer = attach_with(
        &f.core,
        "local",
        Arc::new({
            let calls = calls.clone();
            move |method, params| {
                calls.lock().push(method.clone());
                async move {
                    match method.as_str() {
                        "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                        "session.updateConfig" => bail!("model unavailable"),
                        _ => bail!("unexpected {method}"),
                    }
                }
                .boxed()
            }
        }),
    );
    f.core.open(&f.leaf).await?;
    let child = f
        .core
        .resume_subagent(&f.leaf, &json!({"wait":true,"model":"missing/model"}))
        .await?;
    assert_eq!(child["status"], "error");
    assert_eq!(*calls.lock(), ["session.open", "session.updateConfig"]);
    let row = f.core.db.get(Sessions, &f.main)?;
    assert_eq!(row["archivedAt"], json!(archived.archived_at));
    assert_eq!(row["archiveRevision"], json!(archived.archive_revision));
    assert!(f.changes.lock().is_empty());
    Ok(())
}

#[tokio::test]
async fn runtime_running_before_prompt_reply_restores_owner_only_once() -> Result<()> {
    let f = Family::new()?;
    let archived = f.core.set_session_archived(&f.main, true).await?;
    f.changes.lock().clear();
    let _peer = attach_with(
        &f.core,
        "local",
        Arc::new({
            let core = f.core.clone();
            move |method, params| {
                let core = core.clone();
                async move {
                    match method.as_str() {
                        "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                        "session.prompt" => {
                            let id = field(&params, "sessionId")?;
                            let generation = core.live_node(id).unwrap().generation.clone();
                            let event = json!({
                                "sessionId": id, "rootSessionId": id, "timestamp": "now",
                                "payload": {"kind": "status_changed", "status": "running", "turnId": 1}
                            });
                            core.incoming(&generation, "event.session", event)?;
                            assert_eq!(core.db.get(Sessions, id)?["archiveRevision"], 2);
                            Ok(json!({"accepted":true}))
                        }
                        _ => bail!("unexpected {method}"),
                    }
                }
                .boxed()
            }
        }),
    );
    assert_eq!(archived.archive_revision, Some(1));
    assert!(
        f.core
            .prompt(&f.main, "run", None, Default::default())
            .await?
    );
    let row = f.core.db.get(Sessions, &f.main)?;
    assert!(row["archivedAt"].is_null());
    assert_eq!(row["archiveRevision"], 2);
    assert_eq!(
        *f.changes.lock(),
        vec![json!({"scope":"sessions","projectId":f.project})]
    );
    Ok(())
}

#[tokio::test]
async fn unconfirmed_archive_close_pins_only_that_session_until_cleanup_succeeds() -> Result<()> {
    let f = Family::new()?;
    let entered = Arc::new(tokio::sync::Notify::new());
    let finish = Arc::new(tokio::sync::Notify::new());
    let _peer = attach_with(
        &f.core,
        "local",
        Arc::new({
            let entered = entered.clone();
            let finish = finish.clone();
            let closes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            move |method, params| {
                let closes = closes.clone();
                let entered = entered.clone();
                let finish = finish.clone();
                async move {
                    match method.as_str() {
                        "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                        "session.prompt" => Ok(json!({"accepted":true})),
                        "session.close" => match closes.fetch_add(1, Ordering::SeqCst) {
                            0 => {
                                entered.notify_one();
                                finish.notified().await;
                                bail!("MCP shutdown failed")
                            }
                            1 => Ok(json!({"closed":"invalid"})),
                            _ => Ok(json!({"closed":true})),
                        },
                        _ => bail!("unexpected {method}"),
                    }
                }
                .boxed()
            }
        }),
    );
    let sibling = f.core.db.session(
        &json!({"scope":"project","projectId":f.project,"title":"Sibling"}),
        None,
    )?;
    let sibling = field(&sibling, "id")?;
    assert!(
        f.core
            .prompt(sibling, "work", None, Default::default())
            .await?
    );
    f.core.open(&f.main).await?;
    let other = Core::new(
        f.dir.path().into(),
        f.dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let (_other_peer, _calls) = attach_role(&other, "local", true);
    let archiving = tokio::spawn({
        let core = f.core.clone();
        let id = f.main.clone();
        async move { core.set_session_archived(&id, true).await }
    });
    tokio::time::timeout(Duration::from_secs(3), entered.notified()).await?;
    let generation = f.core.bound_node(&f.main).unwrap().generation.clone();
    f.core.incoming(&generation, "event.jsonlAppend", json!({"sessionId":f.main,"lines":[json!({"id":"tail","type":"message","message":{"role":"assistant","content":"final flush"}}).to_string()]}))?;
    f.core.incoming(&generation,"event.session",json!({"sessionId":f.main,"rootSessionId":f.main,"timestamp":"now","payload":{"kind":"status_changed","status":"closed"}}))?;
    let result = other
        .prompt(&f.main, "racing", None, Default::default())
        .await;
    assert_eq!(result.unwrap_err().to_string(), "Session is busy");
    finish.notify_one();
    assert!(archiving.await??.archived_at.is_some());
    assert_eq!(f.core.db.get(Sessions, &f.main)?["status"], "idle");
    assert_eq!(f.core.history.messages(&f.main)?[0].content, "final flush");
    assert!(other.db.try_turn_lock(&f.main)?.is_none());
    let reopen = f
        .core
        .prompt(&f.main, "retry", None, Default::default())
        .await;
    assert!(reopen
        .unwrap_err()
        .to_string()
        .contains("cleanup unconfirmed"));
    assert!(other.db.try_turn_lock(&f.main)?.is_none());
    assert_eq!(f.core.live_node(sibling).unwrap().generation, generation);
    assert_eq!(f.core.db.get(Sessions, sibling)?["status"], "running");
    assert!(
        f.core
            .prompt(sibling, "continue", Some("steer"), Default::default())
            .await?
    );
    assert!(
        f.core
            .prompt(&f.main, "retry again", None, Default::default())
            .await?
    );
    assert_eq!(f.core.live_node(&f.main).unwrap().generation, generation);
    assert!(
        other
            .prompt(&f.side, "after archive", None, Default::default())
            .await?
    );
    f.assert_busy().await?;
    Ok(())
}

#[tokio::test]
async fn timed_out_archive_close_allows_reopen_when_runtime_reports_already_closed() -> Result<()> {
    let f = Family::new()?;
    check_archive_close_retry(&f, &f.main, true).await
}

#[tokio::test]
async fn quarantined_subagent_retries_cleanup_before_reserving_a_turn() -> Result<()> {
    for lost_close_reply in [false, true] {
        let f = Family::new()?;
        check_archive_close_retry(&f, &f.leaf, lost_close_reply).await?;
    }
    Ok(())
}

async fn check_archive_close_retry(f: &Family, id: &str, lost_close_reply: bool) -> Result<()> {
    let child = id != f.main;
    let closes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let _peer = attach_with_timeout(
        &f.core,
        "local",
        Arc::new({
            let target = id.to_owned();
            let closes = closes.clone();
            let sessions = Arc::new(Mutex::new(HashSet::<String>::new()));
            move |method, params| {
                let target = target.clone();
                let closes = closes.clone();
                let sessions = sessions.clone();
                async move {
                    if method == "session.open" {
                        let id = field(&params["session"], "id")?;
                        ensure!(sessions.lock().insert(id.to_owned()), "duplicate open");
                        return Ok(json!({"sessionId":id}));
                    }
                    let id = field(&params, "sessionId")?;
                    match method.as_str() {
                        "session.close" => {
                            ensure!(id == target, "closed an unrelated session");
                            let attempt = closes.fetch_add(1, Ordering::SeqCst);
                            if attempt == 0 && lost_close_reply {
                                assert!(sessions.lock().remove(id));
                                return std::future::pending().await;
                            }
                            if attempt == 0 || (child && attempt == 1) {
                                bail!("runtime cleanup failed");
                            }
                            let closed = sessions.lock().remove(id);
                            assert_eq!(closed, !lost_close_reply);
                            Ok(json!({"closed":closed}))
                        }
                        "session.prompt" => Ok(json!({"accepted":sessions.lock().contains(id)})),
                        "session.abort" => Ok(json!({"aborted":sessions.lock().contains(id)})),
                        _ => bail!("unexpected {method}"),
                    }
                }
                .boxed()
            }
        }),
        Duration::from_millis(250),
    );
    let sibling = f.core.db.session(
        &json!({"scope":"project","projectId":f.project,"title":"Sibling"}),
        None,
    )?;
    let sibling = field(&sibling, "id")?;
    assert!(
        f.core
            .prompt(sibling, "work", None, Default::default())
            .await?
    );
    let node = f.core.open(id).await?;
    assert!(Arc::ptr_eq(&node, &f.core.live_node(sibling).unwrap()));
    let archived = f.core.set_session_archived(&f.main, true).await?;
    assert!(archived.archived_at.is_some());
    assert!(f.core.bindings.lock()[id].closing_for_archive);
    assert!(f.core.db.try_turn_lock(id)?.is_none());

    if child {
        let error = f.core.resume_subagent(id, &json!({})).await.unwrap_err();
        assert_eq!(error.to_string(), "Archived session cleanup unconfirmed");
        assert!(format!("{error:#}").contains("runtime cleanup failed"));
        assert!(f.core.bindings.lock()[id].closing_for_archive);
        assert!(f.core.db.try_turn_lock(id)?.is_none());
        assert_eq!(
            f.core.db.get(Sessions, &f.main)?["archivedAt"],
            json!(archived.archived_at)
        );
        assert_eq!(
            f.core.resume_subagent(id, &json!({})).await?["status"],
            "starting"
        );
        let mut ready = f.core.turns.lock()[id].ready.clone();
        tokio::time::timeout(Duration::from_secs(3), ready.wait_for(|v| *v)).await??;
    } else {
        assert!(
            f.core
                .prompt(id, "reopen", None, Default::default())
                .await?
        );
    }
    assert_eq!(closes.load(Ordering::SeqCst), if child { 3 } else { 2 });
    assert!(!f.core.bindings.lock()[id].closing_for_archive);
    assert!(Arc::ptr_eq(&node, &f.core.live_node(id).unwrap()));
    let owner = f.core.db.get(Sessions, &f.main)?;
    assert!(owner.get("archivedAt").is_none());
    assert_eq!(owner["archiveRevision"], 2);
    assert!(Arc::ptr_eq(&node, &f.core.live_node(sibling).unwrap()));
    assert_eq!(f.core.db.get(Sessions, sibling)?["status"], "running");
    assert!(
        f.core
            .prompt(sibling, "continue", Some("steer"), Default::default())
            .await?
    );
    if child {
        f.core.abort(id).await?;
    }
    Ok(())
}

#[tokio::test]
async fn archive_waits_for_reserved_side_chat_to_finish_opening() -> Result<()> {
    archive_during_side_chat_ping(true).await
}

#[tokio::test]
async fn failed_side_chat_open_can_delete_its_reservation_while_archiving() -> Result<()> {
    archive_during_side_chat_ping(false).await
}

async fn archive_during_side_chat_ping(supported: bool) -> Result<()> {
    let f = Family::new()?;
    let ping = CancellationToken::new();
    let allow_open = CancellationToken::new();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let _runtime = attach_role_with_timeout(
        &f.core,
        "local",
        true,
        Arc::new({
            let ping = ping.clone();
            let allow_open = allow_open.clone();
            let calls = calls.clone();
            move |method, params| {
                let ping = ping.clone();
                let allow_open = allow_open.clone();
                let calls = calls.clone();
                async move {
                    match method.as_str() {
                        "runtime.ping" => {
                            ping.cancel();
                            allow_open.cancelled().await;
                            Ok(json!({"sideChatTools":supported,"sideChatHistory":supported}))
                        }
                        "session.open" => {
                            calls.lock().push((method, params["session"]["id"].clone()));
                            Ok(json!({"sessionId":params["session"]["id"]}))
                        }
                        "session.close" => {
                            calls.lock().push((method, params["sessionId"].clone()));
                            Ok(json!({"closed":true}))
                        }
                        _ => bail!("unexpected {method}"),
                    }
                }
                .boxed()
            }
        }),
        Duration::from_secs(3),
    );
    let input = CreateSideChatInput {
        parent_session_id: f.main.clone(),
        title: Some("opening".into()),
        model: None,
        thinking_level: None,
    };
    let create = f.core.create_side_chat(&input);
    tokio::pin!(create);
    tokio::select! {
        result = tokio::time::timeout(Duration::from_secs(3), ping.cancelled()) => result?,
        result = &mut create => panic!("creation finished before ping: {result:?}"),
    }
    let row = f
        .core
        .db
        .list(Sessions, Some(&f.project))?
        .into_iter()
        .find(|s| s["title"] == "opening")
        .unwrap();
    let sid = field(&row, "id")?;
    assert!(!f.core.bindings.lock().contains_key(sid));
    // A second instance must also see the opening child's TurnLock and reject archiving.
    let other = Core::new(
        f.dir.path().to_path_buf(),
        f.dir.path().to_path_buf(),
        Arc::new(|_, _| Ok(())),
    )?;
    assert!(other
        .set_session_archived(&f.main, true)
        .await
        .unwrap_err()
        .to_string()
        .contains("会话正在运行"));
    let archive = f.core.set_session_archived(&f.main, true);
    tokio::pin!(archive);
    assert!(futures_util::poll!(&mut archive).is_pending());
    allow_open.cancel();
    let (created, archived) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(create, archive)
    })
    .await?;
    assert!(archived?.archived_at.is_some());
    assert!(!f.core.bindings.lock().contains_key(sid));
    if supported {
        assert_eq!(created?.id, sid);
        assert_eq!(
            *calls.lock(),
            [
                ("session.open".into(), json!(sid)),
                ("session.close".into(), json!(sid))
            ]
        );
        assert!(f.core.db.try_turn_lock(sid)?.is_some());
    } else {
        assert!(created.unwrap_err().to_string().contains("Side Chat tools"));
        assert!(calls.lock().is_empty());
        assert!(f.core.db.get(Sessions, sid).is_err());
    }
    Ok(())
}

#[tokio::test]
async fn prompt_recovers_after_disconnect_watcher_times_out() -> Result<()> {
    recover_after_late_exit(false).await
}

#[tokio::test]
async fn resume_subagent_recovers_after_disconnect_watcher_times_out() -> Result<()> {
    recover_after_late_exit(true).await
}

async fn recover_after_late_exit(child: bool) -> Result<()> {
    let f = Family::new()?;
    let id = if child { &f.leaf } else { &f.main };
    let _old_runtime = attach_with(
        &f.core,
        "local",
        Arc::new(|m, p| {
            async move {
                match m.as_str() {
                    "session.open" => Ok(json!({"sessionId":p["session"]["id"]})),
                    "session.close" => bail!("close unconfirmed"),
                    _ => bail!("unexpected {m}"),
                }
            }
            .boxed()
        }),
    );
    let (exit, exited) = watch::channel(false);
    Arc::get_mut(
        f.core
            .nodes
            .lock()
            .current
            .get_mut(&("local".into(), false))
            .unwrap(),
    )
    .unwrap()
    .exited = Some(exited);
    let old = f.core.open(id).await?;
    assert!(f
        .core
        .set_session_archived(&f.main, true)
        .await?
        .archived_at
        .is_some());
    let sibling = f
        .core
        .db
        .session(&json!({"scope":"project","projectId":f.project}), None)?;
    let sibling = field(&sibling, "id")?;
    let (_side, _calls) = attach_role(&f.core, "local", true);
    let side = f.core.db.session(
        &json!({"scope":"project","sessionKind":"side_chat","projectId":f.project}),
        Some(sibling),
    )?;
    let watcher = f.core.watch_node_disconnect("local", &old);
    old.peer.close();
    tokio::time::timeout(Duration::from_secs(3), async {
        while !f.core.bindings.lock()[id].retiring {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    assert!(
        tokio::time::timeout(
            Duration::from_secs(3),
            f.core
                .prompt(field(&side, "id")?, "work", None, Default::default())
        )
        .await??
    );
    assert!(!watcher.is_finished());
    tokio::time::timeout(Duration::from_secs(15), watcher).await??;
    assert!(f.core.bindings.lock()[id].closing_for_archive);
    assert!(f.core.db.try_turn_lock(id)?.is_none());

    // Put a serving replacement in the same host/role slot before the late
    // exit. Recovery must address the quarantined generation by identity.
    let (_replacement, _calls) = attach(&f.core, "local");
    assert!(
        f.core
            .prompt(sibling, "work", None, Default::default())
            .await?
    );
    let current = f.core.live_node(sibling).unwrap();
    let error = if child {
        f.core.resume_subagent(id, &json!({})).await.unwrap_err()
    } else {
        f.core
            .prompt(id, "retry", None, Default::default())
            .await
            .unwrap_err()
    };
    assert_eq!(error.to_string(), "Archived session cleanup unconfirmed");
    assert!(f.core.db.try_turn_lock(id)?.is_none());
    assert_eq!(f.core.bindings.lock()[id].generation, old.generation);
    exit.send(true)?;
    if child {
        assert_eq!(
            f.core.resume_subagent(id, &json!({})).await?["status"],
            "starting"
        );
        let mut ready = f.core.turns.lock()[id].ready.clone();
        tokio::time::timeout(Duration::from_secs(3), ready.wait_for(|v| *v)).await??;
    } else {
        assert!(f.core.prompt(id, "retry", None, Default::default()).await?);
    }
    assert!(Arc::ptr_eq(&current, &f.core.live_node(id).unwrap()));
    assert!(!f
        .core
        .bindings
        .lock()
        .values()
        .any(|b| b.generation == old.generation));
    assert_eq!(f.core.db.get(Sessions, &f.main)?["archiveRevision"], 2);
    assert!(Arc::ptr_eq(&current, &f.core.live_node(sibling).unwrap()));
    assert!(
        f.core
            .prompt(sibling, "continue", Some("steer"), Default::default())
            .await?
    );
    if child {
        f.core.abort(id).await?;
    }
    Ok(())
}

#[tokio::test]
async fn archive_close_timeout_keeps_turn_until_disconnected_peer_is_released() -> Result<()> {
    let f = Family::new()?;
    let _peer = attach_with_timeout(
        &f.core,
        "local",
        Arc::new(|method, params| {
            async move {
                match method.as_str() {
                    "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                    "session.close" => std::future::pending().await,
                    _ => bail!("unexpected {method}"),
                }
            }
            .boxed()
        }),
        Duration::from_millis(250),
    );
    let node = f.core.open(&f.main).await?;
    let archived = f.core.set_session_archived(&f.main, true).await?;
    assert!(archived.archived_at.is_some());
    assert!(node.peer.alive() && f.core.db.try_turn_lock(&f.main)?.is_none());
    node.peer.close();
    f.core
        .stop_peer("local", false, NodeStop::Disconnected)
        .await?;
    assert!(f.core.bound_node(&f.main).is_none());
    assert!(f.core.db.try_turn_lock(&f.main)?.is_some());
    assert_eq!(
        f.core.db.get(Sessions, &f.main)?["archiveRevision"],
        json!(archived.archive_revision)
    );
    Ok(())
}

#[tokio::test]
async fn archive_holds_disconnected_binding_until_runtime_exit() -> Result<()> {
    for disconnect_before_archive in [true, false] {
        let f = Family::new()?;
        let other = Core::new(
            f.dir.path().into(),
            f.dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let closing = CancellationToken::new();
        let _peer = attach_with(
            &f.core,
            "local",
            Arc::new({
                let closing = closing.clone();
                move |method, params| {
                    let closing = closing.clone();
                    async move {
                        match method.as_str() {
                            "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                            "session.close" => {
                                closing.cancel();
                                std::future::pending().await
                            }
                            _ => bail!("unexpected {method}"),
                        }
                    }
                    .boxed()
                }
            }),
        );
        let (exit, exited) = watch::channel(false);
        {
            let mut nodes = f.core.nodes.lock();
            Arc::get_mut(nodes.current.get_mut(&("local".into(), false)).unwrap())
                .unwrap()
                .exited = Some(exited);
        }
        let node = f.core.open(&f.main).await?;
        if disconnect_before_archive {
            node.peer.close();
        }
        let archive = f.core.set_session_archived(&f.main, true);
        tokio::pin!(archive);
        if !disconnect_before_archive {
            tokio::select! {
                result = tokio::time::timeout(Duration::from_secs(3), closing.cancelled()) => result?,
                record = &mut archive => panic!("archive returned before close: {record:?}"),
            }
            node.peer.close();
        }
        assert!(archive.await?.archived_at.is_some());
        let stop = f.core.stop_peer("local", false, NodeStop::Disconnected);
        tokio::pin!(stop);
        assert!(futures_util::poll!(&mut stop).is_pending());
        assert!(!node.peer.alive());
        assert!(f.core.bindings.lock()[&f.main].closing_for_archive);
        assert!(other.db.try_turn_lock(&f.main)?.is_none());
        exit.send(true)?;
        stop.await?;
        assert!(!f.core.bindings.lock().contains_key(&f.main));
        assert!(other.db.try_turn_lock(&f.main)?.is_some());
    }
    Ok(())
}

#[tokio::test]
async fn cancelling_archive_request_preserves_family_quarantine_and_finishes_cleanup() -> Result<()>
{
    let f = Family::new()?;
    let other = Core::new(
        f.dir.path().into(),
        f.dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let (closing, mut calls) = tokio::sync::mpsc::unbounded_channel();
    let finish = CancellationToken::new();
    let _peer = attach_with(
        &f.core,
        "local",
        Arc::new({
            let finish = finish.clone();
            move |method, params| {
                let closing = closing.clone();
                let finish = finish.clone();
                async move {
                    match method.as_str() {
                        "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                        "session.close" => {
                            closing.send(field(&params, "sessionId")?.to_owned())?;
                            finish.cancelled().await;
                            Ok(json!({"closed":true}))
                        }
                        _ => bail!("unexpected {method}"),
                    }
                }
                .boxed()
            }
        }),
    );
    f.core.open(&f.main).await?;
    f.core.open(&f.child).await?;
    let request = tokio::spawn({
        let core = f.core.clone();
        let id = f.main.clone();
        async move { core.set_session_archived(&id, true).await }
    });
    let first = tokio::time::timeout(Duration::from_secs(3), calls.recv())
        .await?
        .unwrap();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    assert!(other.db.get(Sessions, &f.main)?["archivedAt"].is_string());
    assert_eq!(
        *f.changes.lock(),
        [json!({"scope":"sessions","projectId":f.project})]
    );
    for sid in [&f.main, &f.child] {
        assert!(f.core.bindings.lock()[sid].closing_for_archive);
        assert!(other.db.try_turn_lock(sid)?.is_none());
    }
    assert!(other.db.try_turn_lock(&f.side)?.is_some());
    assert!(f.core.deletion_lock.try_lock().is_ok());
    assert!(f.core.policy_tree(&f.main)?.try_write().is_ok());
    finish.cancel();
    let second = tokio::time::timeout(Duration::from_secs(3), calls.recv())
        .await?
        .unwrap();
    assert_eq!(
        HashSet::from([first, second]),
        HashSet::from([f.main.clone(), f.child.clone()])
    );
    for sid in [&f.main, &f.child] {
        let _done = tokio::time::timeout(
            Duration::from_secs(3),
            f.core.lock(format!("session/{sid}")).lock_owned(),
        )
        .await?;
        assert!(!f.core.bindings.lock().contains_key(sid));
        assert!(other.db.try_turn_lock(sid)?.is_some());
    }
    assert_eq!(f.changes.lock().len(), 1);
    Ok(())
}

#[tokio::test]
async fn archive_close_retry_allows_another_prompt_on_the_same_peer() -> Result<()> {
    for child in [false, true] {
        let f = Family::new()?;
        let target = if child { &f.leaf } else { &f.main };
        let retrying = CancellationToken::new();
        let finish = CancellationToken::new();
        let _peer = attach_with(
            &f.core,
            "local",
            Arc::new({
                let retrying = retrying.clone();
                let finish = finish.clone();
                let first = Arc::new(AtomicBool::new(true));
                move |method, params| {
                    let retrying = retrying.clone();
                    let finish = finish.clone();
                    let first = first.clone();
                    async move {
                        match method.as_str() {
                            "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                            "session.prompt" => Ok(json!({"accepted":true})),
                            "session.abort" => Ok(json!({"aborted":true})),
                            "session.close" if first.swap(false, Ordering::SeqCst) => {
                                bail!("close failed")
                            }
                            "session.close" => {
                                retrying.cancel();
                                finish.cancelled().await;
                                Ok(json!({"closed":true}))
                            }
                            _ => bail!("unexpected {method}"),
                        }
                    }
                    .boxed()
                }
            }),
        );
        let node = f.core.open(target).await?;
        f.core.set_session_archived(&f.main, true).await?;
        let sibling = f
            .core
            .db
            .session(&json!({"scope":"project","projectId":f.project}), None)?;
        let sibling = field(&sibling, "id")?;
        let reopen = f.core.prompt(target, "resume", None, Default::default());
        tokio::pin!(reopen);
        tokio::select! {
            result = tokio::time::timeout(Duration::from_secs(3), retrying.cancelled()) => result?,
            result = &mut reopen => panic!("reopen returned before retry: {result:?}"),
        }
        assert!(
            tokio::time::timeout(
                Duration::from_secs(3),
                f.core.prompt(sibling, "work", None, Default::default()),
            )
            .await??
        );
        assert!(Arc::ptr_eq(&node, &f.core.live_node(sibling).unwrap()));
        assert!(f.core.db.try_turn_lock(target)?.is_none());
        finish.cancel();
        assert!(reopen.await?);
        if child {
            let mut ready = f.core.turns.lock()[target].ready.clone();
            tokio::time::timeout(Duration::from_secs(3), ready.wait_for(|v| *v)).await??;
            f.core.abort(target).await?;
        }
    }
    Ok(())
}

#[tokio::test]
async fn promoting_side_chat_of_archived_session_creates_unarchived_main() -> Result<()> {
    let f = Family::new()?;
    let owner = f.core.set_session_archived(&f.main, true).await?;
    f.core.db.update::<AgentSessionRecord>(
        Sessions,
        &f.side,
        json!({"archivedAt":owner.archived_at,"archiveRevision":17}),
        &["archivedAt", "archiveRevision"],
    )?;
    let promoted = f.core.promote_side_chat(&f.side, None).await?;
    assert!(promoted.archive_revision.is_none());
    assert_eq!(promoted.session_kind, Some(SessionKind::Standard));
    assert!(promoted.parent_session_id.is_none() && promoted.archived_at.is_none());
    assert_eq!(
        f.core.db.get(Sessions, &f.main)?["archivedAt"],
        json!(owner.archived_at)
    );
    Ok(())
}

#[tokio::test]
async fn child_accepted_after_archive_snapshot_restores_owner_before_cleanup_finishes() -> Result<()>
{
    let f = Family::new()?;
    let other = Core::new(
        f.dir.path().into(),
        f.dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let (_runtime, _calls) = attach(&other, "local");
    let (_owner_runtime, _owner_calls) = attach(&f.core, "local");
    f.core.open(&f.main).await?;
    let cleanup = f
        .core
        .lock(format!("open-cleanup/{}", f.main))
        .lock_owned()
        .await;
    let archive = f.core.set_session_archived(&f.main, true);
    tokio::pin!(archive);
    assert!(futures_util::poll!(&mut archive).is_pending());
    let main = other.db.get(Sessions, &f.main)?;
    assert!(main["archivedAt"].is_string());
    let scheduled = other
        .subagent(
            &main,
            "create",
            &json!({"folderIdOrAlias":"work","prompt":"start"}),
        )
        .await?;
    let child = field(&scheduled, "subSessionId")?;
    assert_eq!(scheduled["status"], "starting");
    assert_eq!(
        other.db.get(Sessions, &f.main)?["archivedAt"],
        main["archivedAt"]
    );
    let mut ready = other.turns.lock()[child].ready.clone();
    ready.wait_for(|v| *v).await?;
    assert!(other.db.get(Sessions, &f.main)?.get("archivedAt").is_none());
    drop(cleanup);
    assert!(archive.await?.archived_at.is_none());
    f.assert_busy().await?;
    other.abort(child).await?;
    Ok(())
}
