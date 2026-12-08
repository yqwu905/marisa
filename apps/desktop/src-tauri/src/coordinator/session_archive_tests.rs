use super::{
    tests::{approval_params, attach, attach_role, attach_with},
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
    assert!(serde_json::from_value::<AgentSessionRecord>(old.clone())?
        .archived_at
        .is_none());
    let archived = f.core.set_session_archived(id, true).await?;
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
    assert!(db.get(Sessions, id)?.get("archivedAt").is_none());
    assert_eq!(restored, f.core.set_session_archived(id, false).await?);
    assert!(f.core.nodes.lock().is_empty() && other.nodes.lock().is_empty());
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
async fn archive_owner_restored_and_broadcast_at_admission_for_all_roles() -> Result<()> {
    for target in ["main", "side", "child", "resume"] {
        let f = Family::new()?;
        let (_standard, _calls) = attach(&f.core, "local");
        let (_readonly, _calls) = attach_role(&f.core, "local", true);
        let sid = match target {
            "main" => &f.main,
            "side" => &f.side,
            _ => &f.leaf,
        };
        let stamped = f.core.set_session_archived(&f.main, true).await?;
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
            let mut ready = f.core.turns.lock()[sid].ready.clone();
            ready.wait_for(|v| *v).await?;
            f.core.abort(sid).await?;
        }
    }
    Ok(())
}

#[tokio::test]
async fn archive_holds_family_turn_locks_during_close_and_tolerates_close_failure() -> Result<()> {
    let f = Family::new()?;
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
                        "session.close" => {
                            entered.notify_one();
                            finish.notified().await;
                            bail!("connection lost")
                        }
                        _ => bail!("unexpected {method}"),
                    }
                }
                .boxed()
            }
        }),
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
        .prompt(&f.side, "racing", None, Default::default())
        .await;
    assert_eq!(result.unwrap_err().to_string(), "Session is busy");
    finish.notify_one();
    assert!(archiving.await??.archived_at.is_some());
    assert_eq!(f.core.db.get(Sessions, &f.main)?["status"], "idle");
    assert_eq!(f.core.history.messages(&f.main)?[0].content, "final flush");
    assert!(f.core.bound_node(&f.main).is_none());
    assert!(
        other
            .prompt(&f.side, "after archive", None, Default::default())
            .await?
    );
    f.assert_busy().await?;
    Ok(())
}

#[tokio::test]
async fn promoting_side_chat_of_archived_session_creates_unarchived_main() -> Result<()> {
    let f = Family::new()?;
    let owner = f.core.set_session_archived(&f.main, true).await?;
    let promoted = f.core.promote_side_chat(&f.side, None).await?;
    assert_eq!(promoted.session_kind, Some(SessionKind::Standard));
    assert!(promoted.parent_session_id.is_none() && promoted.archived_at.is_none());
    assert_eq!(
        f.core.db.get(Sessions, &f.main)?["archivedAt"],
        json!(owner.archived_at)
    );
    Ok(())
}

#[tokio::test]
async fn child_reserved_after_archive_snapshot_restores_owner_before_starting() -> Result<()> {
    let f = Family::new()?;
    let other = Core::new(
        f.dir.path().into(),
        f.dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let (_runtime, _calls) = attach(&other, "local");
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
    assert!(other.db.get(Sessions, &f.main)?.get("archivedAt").is_none());
    drop(cleanup);
    assert!(archive.await?.archived_at.is_none());
    f.assert_busy().await?;
    let mut ready = other.turns.lock()[child].ready.clone();
    ready.wait_for(|v| *v).await?;
    other.abort(child).await?;
    Ok(())
}
