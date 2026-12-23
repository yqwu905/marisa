use super::{
    tests::{attach_with, attach_with_abort, attach_with_abort_reply},
    *,
};
use crate::notifications::DesktopNotificationKind::*;
use tempfile::TempDir;
use tokio::sync::mpsc;

struct Fixture {
    _dir: TempDir,
    core: Arc<Core>,
    notices: mpsc::UnboundedReceiver<DesktopNotification>,
    root: String,
    child: String,
    project: String,
    gen: String,
    runtime: Peer,
    calls: mpsc::UnboundedReceiver<(String, Value)>,
}

impl Fixture {
    async fn new() -> Result<Self> {
        Self::with_abort_reply(|| Ok(true)).await
    }

    async fn with_abort_reply(
        abort_reply: impl Fn() -> std::result::Result<bool, &'static str> + Send + Sync + 'static,
    ) -> Result<Self> {
        Self::with_runtime(|core| attach_with_abort(core, "local", abort_reply)).await
    }

    async fn with_runtime(
        attach: impl FnOnce(&Arc<Core>) -> (Peer, mpsc::UnboundedReceiver<(String, Value)>),
    ) -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let (notices, rx) = mpsc::unbounded_channel();
        let core = Core::new_with_version(
            dir.path().into(),
            dir.path().into(),
            env!("CARGO_PKG_VERSION").into(),
            Arc::new(|_, _| Ok(())),
            Some(Arc::new(move |n| notices.send(n).unwrap())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"通知测试"}), &ApprovalMode::Ask)?;
        let project = field(&project, "id")?.to_owned();
        let root = core.db.session(
            &json!({"projectId":project,"scope":"project","title":"主 对话"}),
            None,
        )?;
        let root = field(&root, "id")?.to_owned();
        let folder = core.db.folder(
            None,
            &json!({"projectId":project,"alias":"work","locationType":"local","path":dir.path()}),
        )?;
        let child = core.db.session(
            &json!({"projectId":project,"scope":"subagent","folderId":folder["id"],"title":"子 对话"}),
            Some(&root),
        )?;
        let child = field(&child, "id")?.to_owned();
        let (runtime, calls) = attach(&core);
        core.open(&root).await?;
        core.open(&child).await?;
        let gen = core.bindings.lock()[&root].generation.clone();
        Ok(Self {
            _dir: dir,
            core,
            notices: rx,
            root,
            child,
            project,
            gen,
            runtime,
            calls,
        })
    }

    fn event(&self, id: &str, payload: Value) -> Result<()> {
        self.core.incoming(
            &self.gen,
            "event.session",
            json!({"sessionId":id,"rootSessionId":"forged","timestamp":"now","payload":payload}),
        )?;
        Ok(())
    }

    fn status(&self, id: &str, status: &str, turn: Option<u64>) -> Result<()> {
        self.event(
            id,
            json!({"kind":"status_changed","status":status,"turnId":turn}),
        )
    }

    fn watch_disconnect(&self, host: &str) -> tokio::task::JoinHandle<()> {
        self.core.watch_node_disconnect(
            host,
            &self.core.nodes.lock().current[&(host.to_owned(), false)],
        )
    }

    fn empty(&mut self) {
        assert_eq!(
            self.notices.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );
    }

    fn assert_notice(
        &mut self,
        kind: notifications::DesktopNotificationKind,
        title: &str,
        body: &str,
    ) -> Result<()> {
        let n = self.notices.try_recv()?;
        assert_eq!(n.kind, kind);
        assert_eq!(n.title(), title);
        assert_eq!(n.body, body);
        assert_eq!(n.target.project_id, self.project);
        assert_eq!(n.target.session_id, self.root);
        self.empty();
        Ok(())
    }
}

async fn wait_for_abort_request(
    calls: &mut mpsc::UnboundedReceiver<(String, Value)>,
    id: &str,
) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some((method, params)) = calls.recv().await {
            if method == "session.abort" && params["sessionId"] == id {
                return Ok(());
            }
        }
        bail!("runtime closed before receiving session.abort")
    })
    .await?
}

#[tokio::test]
async fn approval_and_question_target_the_root_session_and_respect_settings() -> Result<()> {
    let mut f = Fixture::new().await?;
    let (core, gen) = (f.core.clone(), f.gen.clone());
    f.status(&f.root, "running", Some(1))?;
    f.status(&f.child, "running", Some(1))?;
    for (sequence, child, enabled, intent) in [
        (1, false, true, " 写入\n文件 "),
        (2, true, true, " "),
        (3, true, false, "修改文件"),
    ] {
        core.update_settings(&json!({"notifyOnApproval":enabled}))?;
        let session = if child { &f.child } else { &f.root };
        let id = format!("approval-{sequence}");
        let call = core.callback(
            &gen,
            "host.approval.request",
            json!({"turnId":1,"request":{"id":id,"sessionId":session,"rootSessionId":"forged","toolCallId":"tool","toolName":"write","args":{},
                "intent":intent,"riskSummary":"替换现有文件","cwd":"/","nodeHost":"forged","source":"ask_mode","createdAt":"now"}}),
        );
        tokio::pin!(call);
        assert!(futures_util::poll!(&mut call).is_pending());
        assert_eq!(
            core.db.get(Sessions, session)?["status"],
            "waiting_approval"
        );
        assert_eq!(core.approval_list()[0].root_session_id, f.root);
        if enabled {
            let body = if child {
                "子 对话 · write · 替换现有文件"
            } else {
                "主 对话 · write · 写入 文件"
            };
            f.assert_notice(ApprovalRequired, "需要审批", body)?;
        } else {
            f.empty();
        }
        assert!(core.approve(ApprovalDecision {
            request_id: id,
            approved: true,
            approved_by_user: None,
            recheck: None,
            reason: None,
        })?);
        assert_eq!(call.await?["approved"], true);
    }

    for enabled in [true, false] {
        core.update_settings(&json!({"notifyOnApproval":enabled}))?;
        let call = core.callback(
            &gen,
            "host.question.request",
            json!({"turnId":1,"request":{"id":"question","sessionId":f.child,"rootSessionId":"forged","toolCallId":"tool","cwd":"/",
                "nodeHost":"forged","createdAt":"now","questions":[{"question":" 是否\t继续？ ","header":" ","options":[]},{"question":"第二个问题","header":"第二个","options":[]}]}}),
        );
        tokio::pin!(call);
        assert!(futures_util::poll!(&mut call).is_pending());
        assert_eq!(core.db.get(Sessions, &f.child)?["status"], "waiting_input");
        if enabled {
            f.assert_notice(QuestionRequired, "需要确认", "子 对话 · 是否 继续？")?;
        } else {
            f.empty();
        }
        assert!(core.respond_question(AskUserQuestionResponse {
            request_id: "question".into(),
            answers: vec![],
            unanswered: None,
            cancelled: false,
            global_note: None,
        })?);
        assert_eq!(call.await?["cancelled"], false);
    }
    Ok(())
}

#[tokio::test]
async fn completion_requires_an_active_root_turn_and_consumes_it_once() -> Result<()> {
    let mut f = Fixture::new().await?;
    f.status(&f.root, "idle", None)?;
    f.status(&f.root, "error", None)?;
    f.empty();

    f.status(&f.root, "running", Some(1))?;
    f.status(&f.root, "idle", Some(1))?;
    f.assert_notice(SessionCompleted, "对话已完成", "主 对话")?;
    f.status(&f.root, "idle", Some(1))?;
    f.status(&f.root, "idle", None)?;
    f.empty();

    f.status(&f.root, "running", Some(2))?;
    f.event(&f.root, json!({"kind":"error","message":"前一次错误"}))?;
    f.event(&f.root, json!({"kind":"error","message":"发生\n错误 🙂"}))?;
    f.status(&f.root, "error", Some(2))?;
    f.assert_notice(SessionFailed, "对话出错", "主 对话 · 发生 错误 🙂")?;

    f.status(&f.root, "running", Some(3))?;
    f.status(&f.root, "error", Some(3))?;
    f.assert_notice(SessionFailed, "对话出错", "主 对话")?;

    f.status(&f.child, "running", Some(1))?;
    f.status(&f.child, "idle", Some(1))?;
    f.status(&f.child, "running", Some(2))?;
    f.status(&f.child, "error", Some(2))?;
    f.empty();

    f.core
        .update_settings(&json!({"notifyOnCompletion":false}))?;
    f.status(&f.root, "running", Some(4))?;
    f.status(&f.root, "idle", Some(4))?;
    f.core
        .update_settings(&json!({"notifyOnCompletion":true}))?;
    f.status(&f.root, "idle", None)?;
    f.empty();
    Ok(())
}

#[tokio::test]
async fn project_side_chat_inherits_policy_and_receives_its_own_turn_notifications() -> Result<()> {
    let mut f = Fixture::new().await?;
    let (peer, mut calls) = super::tests::attach_role(&f.core, "local", true);
    let chat = f
        .core
        .create_side_chat(&serde_json::from_value(json!({
            "parentSessionId":f.root, "title":"旁聊",
        }))?)
        .await?;
    assert_eq!(calls.try_recv()?.0, "runtime.ping");
    let (_, opened) = calls.try_recv()?;
    assert!(opened.get("readOnly").is_none());

    f.core
        .config(&f.root, json!({"approvalMode":"smart"}))
        .await?;
    let (method, params) = calls.try_recv()?;
    assert_eq!(method, "session.updateConfig");
    assert_eq!(params["approvalMode"], "smart");
    for (turn, outcome, kind) in [
        (1, "completed", SessionCompleted),
        (2, "failed", SessionFailed),
    ] {
        let status = |status, outcome| {
            json!({"sessionId":chat.id, "rootSessionId":f.root, "timestamp":"now",
            "payload":{"kind":"status_changed", "status":status, "turnId":turn, "outcome":outcome}})
        };
        peer.request("event.session", status("running", None))
            .await?;
        peer.request("event.session", status("idle", Some(outcome)))
            .await?;
        let notice = f.notices.try_recv()?;
        assert_eq!(notice.kind, kind);
        assert_eq!(notice.target.session_id, chat.id);
        assert_eq!(notice.target.project_id, f.project);
        f.empty();
    }
    Ok(())
}

#[tokio::test]
async fn settlement_reports_the_final_attempt_for_new_and_legacy_runtimes() -> Result<()> {
    let mut f = Fixture::new().await?;
    for (i, (outcome, retry, status, expected)) in [
        (
            Some("failed"),
            false,
            "idle",
            Some((SessionFailed, "对话出错", "主 对话 · 最终错误")),
        ),
        (
            Some("completed"),
            true,
            "idle",
            Some((SessionCompleted, "对话已完成", "主 对话")),
        ),
        (
            Some("completed"),
            false,
            "idle",
            Some((SessionCompleted, "对话已完成", "主 对话")),
        ),
        (
            Some("completed"),
            true,
            "error",
            Some((SessionFailed, "对话出错", "主 对话")),
        ),
        (
            None,
            false,
            "idle",
            Some((SessionFailed, "对话出错", "主 对话 · 模型错误")),
        ),
        (
            None,
            true,
            "idle",
            Some((SessionCompleted, "对话已完成", "主 对话")),
        ),
        (Some("aborted"), false, "idle", None),
        (Some("aborted"), false, "error", None),
    ]
    .into_iter()
    .enumerate()
    {
        let turn = i as u64 + 1;
        f.status(&f.root, "running", Some(turn))?;
        f.event(
            &f.root,
            json!({"kind":"message_start","role":"assistant","messageId":"first"}),
        )?;
        f.event(
            &f.root,
            json!({"kind":"message_end","messageId":"first","text":""}),
        )?;
        f.event(&f.root, json!({"kind":"error","message":"模型错误"}))?;
        if retry {
            f.event(
                &f.root,
                json!({"kind":"message_start","role":"assistant","messageId":"retry"}),
            )?;
            f.event(
                &f.root,
                json!({"kind":"message_end","messageId":"retry","text":"ok"}),
            )?;
        }
        let mut terminal = json!({"kind":"status_changed","status":status,"turnId":turn});
        if let Some(outcome) = outcome {
            terminal["outcome"] = json!(outcome);
        }
        if outcome == Some("failed") {
            terminal["detail"] = json!("最终错误");
        }
        f.event(&f.root, terminal)?;
        if let Some((kind, title, body)) = expected {
            f.assert_notice(kind, title, body)?;
        } else {
            f.empty();
        }
    }
    Ok(())
}

#[tokio::test]
async fn unsuccessful_abort_keeps_the_running_turn_for_completion() -> Result<()> {
    for reply in [Err("abort rejected"), Ok(false)] {
        let mut f = Fixture::with_abort_reply(move || reply).await?;
        f.status(&f.root, "running", Some(1))?;
        let result = f.core.abort(&f.root).await;
        if reply.is_err() {
            assert!(result.unwrap_err().to_string().contains("abort rejected"));
        } else {
            assert!(!result?);
        }
        f.empty();
        f.status(&f.root, "idle", Some(1))?;
        f.assert_notice(SessionCompleted, "对话已完成", "主 对话")?;
    }
    Ok(())
}

#[tokio::test]
async fn terminal_notification_waits_for_the_abort_reply() -> Result<()> {
    for (reply, status) in [
        (Err("abort rejected"), "idle"),
        (Ok(false), "error"),
        (Ok(true), "idle"),
    ] {
        let mut f = Fixture::with_abort_reply(move || reply).await?;
        let (core, root) = (f.core.clone(), f.root.clone());
        f.status(&root, "running", Some(1))?;
        let abort = core.abort(&root);
        tokio::pin!(abort);
        assert!(futures_util::poll!(&mut abort).is_pending());
        f.status(&root, status, Some(1))?;
        f.status(&root, "idle", None)?;
        f.empty();

        let result = abort.await;
        match reply {
            Err(message) => {
                assert!(result.unwrap_err().to_string().contains(message));
                f.assert_notice(SessionCompleted, "对话已完成", "主 对话")?;
            }
            Ok(false) => {
                assert!(!result?);
                f.assert_notice(SessionFailed, "对话出错", "主 对话")?;
            }
            Ok(true) => {
                assert!(result?);
                f.empty();
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn explicit_turn_outcomes_take_precedence_over_abort_replies() -> Result<()> {
    for reply in [false, true] {
        for outcome in ["completed", "failed", "aborted"] {
            let mut f = Fixture::with_abort_reply(move || Ok(reply)).await?;
            let (core, root) = (f.core.clone(), f.root.clone());
            f.status(&root, "running", Some(1))?;
            let abort = core.abort(&root);
            tokio::pin!(abort);
            assert!(futures_util::poll!(&mut abort).is_pending());
            f.event(
                &root,
                json!({"kind":"status_changed","status":"idle","turnId":1,
                    "outcome":outcome,"detail":"最终错误"}),
            )?;
            f.empty();

            assert_eq!(abort.await?, reply);
            match outcome {
                "completed" => f.assert_notice(SessionCompleted, "对话已完成", "主 对话")?,
                "failed" => f.assert_notice(SessionFailed, "对话出错", "主 对话 · 最终错误")?,
                _ => f.empty(),
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn concurrent_aborts_replay_only_after_the_last_guard() -> Result<()> {
    for (first_reply, last_reply) in [(false, false), (true, false), (false, true)] {
        let reply = Arc::new(AtomicBool::new(first_reply));
        let mut f = Fixture::with_abort_reply({
            let reply = reply.clone();
            move || Ok(reply.load(Ordering::SeqCst))
        })
        .await?;
        let (core, root) = (f.core.clone(), f.root.clone());
        f.status(&root, "running", Some(1))?;
        let first = core.abort(&root);
        let last = core.abort(&root);
        tokio::pin!(first, last);
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut last).is_pending());
        f.status(&root, "idle", Some(1))?;
        assert_eq!(first.await?, first_reply);
        f.empty();
        reply.store(last_reply, Ordering::SeqCst);
        assert_eq!(last.await?, last_reply);
        if first_reply || last_reply {
            f.empty();
        } else {
            f.assert_notice(SessionCompleted, "对话已完成", "主 对话")?;
        }
    }
    Ok(())
}

#[tokio::test]
async fn a_new_turn_supersedes_a_deferred_notification() -> Result<()> {
    let mut f = Fixture::with_abort_reply(|| Ok(false)).await?;
    let (core, root) = (f.core.clone(), f.root.clone());
    f.status(&root, "running", Some(1))?;
    let abort = core.abort(&root);
    tokio::pin!(abort);
    assert!(futures_util::poll!(&mut abort).is_pending());
    f.status(&root, "idle", Some(1))?;
    f.status(&root, "running", Some(2))?;
    assert!(!abort.await?);
    f.empty();
    f.status(&root, "error", Some(2))?;
    f.assert_notice(SessionFailed, "对话出错", "主 对话")?;
    Ok(())
}

#[tokio::test]
async fn abort_pause_close_and_delete_do_not_notify() -> Result<()> {
    let mut f = Fixture::new().await?;
    let core = f.core.clone();
    f.status(&f.root, "running", Some(1))?;
    let root = f.root.clone();
    let abort = core.abort(&root);
    tokio::pin!(abort);
    assert!(futures_util::poll!(&mut abort).is_pending());
    f.status(&f.root, "idle", Some(1))?;
    f.empty();
    assert!(abort.await?);

    f.status(&f.root, "running", Some(2))?;
    assert!(core.abort(&f.root).await?);
    f.status(&f.root, "idle", Some(2))?;
    f.status(&f.root, "error", None)?;
    f.empty();

    assert!(
        core.prompt(&f.root, "再试一次", None, Default::default())
            .await?
    );
    f.status(&f.root, "idle", Some(2))?;
    f.empty();
    f.status(&f.root, "idle", None)?;
    f.assert_notice(SessionCompleted, "对话已完成", "主 对话")?;

    f.status(&f.root, "running", Some(3))?;
    f.status(&f.root, "paused", Some(3))?;
    f.status(&f.root, "idle", None)?;
    f.empty();
    assert!(
        core.prompt(&f.root, "继续", None, Default::default())
            .await?
    );
    f.status(&f.root, "running", Some(4))?;
    f.status(&f.root, "closed", Some(4))?;
    f.status(&f.root, "idle", None)?;
    f.empty();

    f.status(&f.child, "running", Some(1))?;
    assert!(core.delete_session(&f.root).await?.deleted);
    assert!(core.bindings.lock().is_empty());
    f.empty();
    Ok(())
}

#[tokio::test]
async fn unexpected_local_disconnect_only_notifies_for_an_active_root() -> Result<()> {
    for (root_running, enabled) in [(true, true), (false, true), (true, false)] {
        let mut f = Fixture::new().await?;
        let (core, root) = (f.core.clone(), f.root.clone());
        core.update_settings(&json!({"notifyOnCompletion":enabled}))?;
        if root_running {
            f.status(&root, "running", Some(1))?;
        }
        f.status(&f.child, "running", Some(1))?;
        let watcher = f.watch_disconnect("local");
        f.runtime.close();
        tokio::time::timeout(Duration::from_secs(5), watcher).await??;

        if root_running && enabled {
            f.assert_notice(
                SessionFailed,
                "对话出错",
                "主 对话 · 本地 Agent 进程意外退出",
            )?;
        } else {
            f.empty();
        }
        assert!(core.bindings.lock().is_empty());
        assert_eq!(core.db.get(Sessions, &root)?["status"], "idle");
        assert_eq!(core.db.get(Sessions, &f.child)?["status"], "idle");
    }
    Ok(())
}

#[tokio::test]
async fn node_release_preserves_an_explicit_outcome_during_pending_abort() -> Result<()> {
    for requested in [false, true] {
        let mut f = Fixture::with_runtime(|core| {
            attach_with_abort_reply(core, "local", std::future::pending)
        })
        .await?;
        let (core, root) = (f.core.clone(), f.root.clone());
        f.status(&root, "running", Some(1))?;
        let abort = core.abort(&root);
        tokio::pin!(abort);
        tokio::select! {
            result = &mut abort => bail!("abort finished before node release: {result:?}"),
            request = wait_for_abort_request(&mut f.calls, &root) => request?,
        }
        f.event(
            &root,
            json!({"kind":"status_changed","status":"idle","turnId":1,"outcome":"completed"}),
        )?;
        f.empty();

        let watcher = f.watch_disconnect("local");
        if requested {
            let lock = core.lock("node/local".into());
            let _guard = lock.lock().await;
            core.stop_node("local", NodeStop::Requested).await?;
        } else {
            f.runtime.close();
        }
        tokio::time::timeout(Duration::from_secs(5), watcher).await??;
        assert!(core.bindings.lock().is_empty());
        f.assert_notice(SessionCompleted, "对话已完成", "主 对话")?;

        assert!(tokio::time::timeout(Duration::from_secs(5), abort)
            .await?
            .is_err());
        f.empty();
    }
    Ok(())
}

#[tokio::test]
async fn ssh_disconnect_during_pending_abort_only_notifies_on_failure() -> Result<()> {
    for requested in [false, true] {
        let mut f = Fixture::new().await?;
        f.core.db.server(
            "remote",
            false,
            &json!({"name":"R","host":"localhost","username":"fixture","authMethod":"key"}),
            false,
            &defaults(),
        )?;
        let folder = f.core.db.folder(
            None,
            &json!({"projectId":f.project,"alias":"remote","locationType":"ssh",
                "sshServerId":"remote","path":"/work"}),
        )?;
        let session = f.core.db.session(
            &json!({"projectId":f.project,"scope":"folder","folderId":folder["id"],"title":"远程对话"}),
            None,
        )?;
        let root = field(&session, "id")?;
        let core = f.core.clone();
        let (runtime, mut calls) = attach_with_abort_reply(&core, "remote", std::future::pending);
        assert!(core.prompt(root, "运行", None, Default::default()).await?);
        let abort = core.abort(root);
        tokio::pin!(abort);
        tokio::select! {
            result = &mut abort => bail!("abort finished before disconnect: {result:?}"),
            request = wait_for_abort_request(&mut calls, root) => request?,
        }
        f.empty();
        let watcher = f.watch_disconnect("remote");
        if requested {
            assert_eq!(core.disconnect("remote").await?["status"], "disconnected");
        } else {
            runtime.close();
        }
        tokio::time::timeout(Duration::from_secs(5), watcher).await??;

        assert_eq!(f.core.db.get(Sessions, root)?["status"], "idle");
        if !requested {
            let notice = f.notices.try_recv()?;
            assert_eq!(notice.kind, SessionFailed);
            assert_eq!(notice.title(), "对话出错");
            assert_eq!(notice.body, "远程对话 · SSH 连接已断开");
            assert_eq!(notice.target.project_id, f.project);
            assert_eq!(notice.target.session_id, root);
        }
        f.empty();
        assert!(tokio::time::timeout(Duration::from_secs(5), abort)
            .await?
            .is_err());
        f.empty();
    }
    Ok(())
}

#[tokio::test]
async fn disconnect_during_prompt_admission_settles_the_turn_once() -> Result<()> {
    let mut f = Fixture::new().await?;
    let core = f.core.clone();
    let started = CancellationToken::new();
    let runtime = attach_with(
        &core,
        "local",
        Arc::new({
            let started = started.clone();
            move |method, params| {
                let started = started.clone();
                async move {
                    match method.as_str() {
                        "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                        "session.prompt" => {
                            started.cancel();
                            std::future::pending().await
                        }
                        _ => bail!("unexpected RPC {method}"),
                    }
                }
                .boxed()
            }
        }),
    );
    let root = f.root.clone();
    let prompt = core.prompt(&root, "运行", None, Default::default());
    tokio::pin!(prompt);
    tokio::select! {
        _ = tokio::time::timeout(Duration::from_secs(5), started.cancelled()) => {
            assert!(started.is_cancelled(), "prompt RPC did not reach the runtime");
        }
        result = &mut prompt => bail!("prompt finished before disconnect: {result:?}"),
    }
    let watcher = f.watch_disconnect("local");
    runtime.close();
    assert!(prompt.await.is_err());
    tokio::time::timeout(Duration::from_secs(5), watcher).await??;

    assert_eq!(core.db.get(Sessions, &root)?["status"], "idle");
    f.assert_notice(
        SessionFailed,
        "对话出错",
        "主 对话 · 本地 Agent 进程意外退出",
    )
}

#[tokio::test]
async fn shutdown_does_not_notify_for_an_active_root() -> Result<()> {
    let mut f = Fixture::new().await?;
    f.status(&f.root, "running", Some(1))?;
    let watcher = f.watch_disconnect("local");
    f.core.shutdown().await;
    tokio::time::timeout(Duration::from_secs(5), watcher).await??;
    assert_eq!(f.core.db.get(Sessions, &f.root)?["status"], "idle");
    f.empty();
    Ok(())
}

#[tokio::test]
async fn abort_waiting_on_prompt_lock_preserves_disconnect_notification() -> Result<()> {
    let mut f = Fixture::new().await?;
    let (core, root, child) = (f.core.clone(), f.root.clone(), f.child.clone());
    f.status(&root, "running", Some(1))?;

    let node_lock = core.lock("node/local".into());
    let node_guard = node_lock.lock().await;
    let root_prompt_lock = core.lock(format!("prompt/{root}"));
    let root_prompt_guard = root_prompt_lock.lock().await;
    let child_prompt_lock = core.lock(format!("prompt/{child}"));
    let child_prompt_guard = child_prompt_lock.lock().await;

    let abort = core.abort(&root);
    tokio::pin!(abort);
    assert!(futures_util::poll!(&mut abort).is_pending());

    let watcher = f.watch_disconnect("local");
    f.runtime.close();
    // Wait until the peer is marked closed before letting abort acquire prompt locks.
    while core.live_node(&root).is_some() {
        tokio::task::yield_now().await;
    }

    drop(root_prompt_guard);
    drop(child_prompt_guard);
    assert!(!tokio::time::timeout(Duration::from_secs(5), abort).await??);
    f.empty();

    drop(node_guard);
    tokio::time::timeout(Duration::from_secs(5), watcher).await??;
    assert_eq!(core.db.get(Sessions, &root)?["status"], "idle");
    f.assert_notice(
        SessionFailed,
        "对话出错",
        "主 对话 · 本地 Agent 进程意外退出",
    )
}

#[tokio::test]
async fn agent_hook_wakes_an_idle_session_for_another_teams_child() -> Result<()> {
    let mut f = Fixture::new().await?;
    let watcher = f
        .core
        .db
        .session(&json!({"projectId":f.project,"scope":"project"}), None)?;
    let me = field(&watcher, "id")?;
    f.core.open(me).await?;
    let request = json!({"projectId":f.project,"parentSessionId":me,"source":f.child,
        "events":["failed","completed"],"prompt":"Check results"});
    let hook = f
        .runtime
        .request("host.subagent.subscribe", request.clone())
        .await?;
    assert_eq!(hook["once"], true);
    assert_eq!(
        hook,
        f.runtime
            .request("host.subagent.subscribe", request.clone())
            .await?
    );
    f.status(&f.child, "idle", None)?;
    f.status(&f.child, "running", Some(1))?;
    assert_eq!(
        f.runtime
            .request("host.subagent.subscriptions", request.clone())
            .await?["subscriptions"],
        json!([hook])
    );
    f.status(&f.child, "idle", Some(1))?;
    let p = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (method, p) = f.calls.recv().await.unwrap();
            if method == "session.teamMessage" {
                break p;
            }
        }
    })
    .await?;
    assert_eq!(p["sessionId"], me);
    assert_ne!(p["queueOnly"], true);
    let mail = &p["message"];
    assert_eq!(mail["kind"], "hook");
    assert_eq!(mail["senderId"], f.child);
    assert_eq!(mail["event"], "completed");
    assert_eq!(mail["subscriptionId"], hook["subscriptionId"]);
    assert_eq!(mail["reminder"], "Check results");
    assert_eq!(
        f.runtime
            .request("host.subagent.subscriptions", request)
            .await?["subscriptions"],
        json!([])
    );
    Ok(())
}

#[tokio::test]
async fn agent_hook_guards_project_ownership_cycles_and_custom_events() -> Result<()> {
    let f = Fixture::new().await?;
    let core = &f.core;
    let root = core.get_session(&f.root)?;
    let child = core.get_session(&f.child)?;
    let project = core
        .db
        .project(None, &json!({"name":"other"}), &ApprovalMode::Ask)?;
    let outside = core
        .db
        .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
    let watch = |caller: &Value, source: &str| {
        core.agent_hook(
            caller,
            "subscribe",
            &json!({"source":source,"events":["custom.ready","failed","aborted"],"once":false}),
        )
    };
    assert!(watch(&root, field(&outside, "id")?).is_err());
    assert!(watch(&root, &f.root).is_err());
    assert!(watch(&child, &f.root).is_err());
    let watcher = core
        .db
        .session(&json!({"projectId":f.project,"scope":"project"}), None)?;
    let me = field(&watcher, "id")?;
    core.set_status(me, "paused")?;
    let hook = watch(&watcher, &f.root)?;
    assert!(watch(&root, me).is_err());
    assert_eq!(
        core.agent_hook(&root, "unsubscribe", &hook)?["removed"],
        false
    );
    assert!(core
        .agent_hook(&root, "emit", &json!({"event":"failed","prompt":"forged"}))
        .is_err());
    let emit = || {
        core.agent_hook(
            &root,
            "emit",
            &json!({"event":"custom.ready","prompt":"ready"}),
        )
    };
    assert_eq!(emit()?["queued"], 1);
    f.status(&f.root, "running", Some(1))?;
    f.event(
        &f.root,
        json!({"kind":"status_changed","status":"idle","turnId":1,"outcome":"failed"}),
    )?;
    f.status(&f.root, "idle", Some(1))?;
    f.status(&f.root, "running", Some(2))?;
    f.event(
        &f.root,
        json!({"kind":"status_changed","status":"idle","turnId":2,"outcome":"aborted"}),
    )?;
    let events = core
        .db
        .0
        .lock()
        .prepare("SELECT message->>'event' FROM agent_mailbox WHERE recipient=?1 ORDER BY rowid")?
        .query_map([me], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    assert_eq!(events, ["custom.ready", "failed", "aborted"]);
    assert_eq!(
        core.agent_hook(&watcher, "unsubscribe", &hook)?["removed"],
        true
    );
    assert_eq!(emit()?["queued"], 0);
    Ok(())
}

#[tokio::test]
async fn agent_hook_keeps_one_shot_on_archive_and_mailbox_failure() -> Result<()> {
    let f = Fixture::new().await?;
    let core = &f.core;
    let sender = core.get_session(&f.root)?;
    let watcher = core
        .db
        .session(&json!({"projectId":f.project,"scope":"project"}), None)?;
    let me = field(&watcher, "id")?;
    let hook = core.agent_hook(
        &watcher,
        "subscribe",
        &json!({"source":f.root,"events":["custom.build"]}),
    )?;
    let emit = || {
        core.agent_hook(
            &sender,
            "emit",
            &json!({"event":"custom.build","prompt":"done"}),
        )
    };
    core.set_session_archived(me, true).await?;
    assert_eq!(emit()?["queued"], 0);
    core.set_session_archived(me, false).await?;
    core.set_status(me, "paused")?;
    core.db.0.lock().execute_batch(
        "CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON agent_mailbox
         BEGIN SELECT RAISE(ABORT, 'mailbox unavailable'); END;",
    )?;
    assert!(emit().is_err());
    core.db.0.lock().execute_batch("DROP TRIGGER fail_insert")?;
    assert_eq!(
        core.agent_hook(&watcher, "subscriptions", &json!({}))?["subscriptions"],
        json!([hook])
    );
    assert_eq!(emit()?["queued"], 1);
    assert_eq!(emit()?["queued"], 0);
    Ok(())
}
