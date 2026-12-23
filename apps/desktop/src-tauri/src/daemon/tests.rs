use super::*;
use crate::{coordinator::tests::attach, db, models::ApprovalMode};
use tempfile::tempdir;

fn fixture() -> Result<(tempfile::TempDir, Arc<Service>)> {
    let root = tempdir()?;
    let bundle = Bundle {
        version: "0.1.0".into(),
        id: "a".repeat(64),
    };
    let assets = Assets::new(Arc::new(|_: &str| None), None)?;
    let service = Service::new(root.path().into(), bundle, assets)?;
    Ok((root, service))
}

fn staged(root: &std::path::Path, version: &str, tag: &str) -> Result<Bundle> {
    let bundle = Bundle {
        version: version.into(),
        id: tag.repeat(64),
    };
    let dir = bundle.path(root);
    std::fs::create_dir_all(dir.join("agents"))?;
    let name = format!("marisa-daemon{}", std::env::consts::EXE_SUFFIX);
    std::fs::write(dir.join(name), "#!/bin/sh\necho \"$1\" > started\n")?;
    std::fs::write(dir.join("bundle.json"), serde_json::to_vec(&bundle)?)?;
    std::fs::File::create(dir.join("desktop.lock"))?;
    Ok(bundle)
}

#[test]
fn cleanup_preserves_the_owner_and_open_desktops() -> Result<()> {
    let root = tempdir()?;
    let root = root.path();
    let owner = staged(root, "0.3.0", "c")?;
    let older = staged(root, "0.2.0", "b")?;
    let lease = credentials::settings_lock(&older.path(root).join("desktop.lock"), false)?;
    let other = bundle::directory(root).join("versions").join("unrelated");
    std::fs::create_dir(&other)?;
    owner.prune(root)?;
    assert!(older.path(root).is_dir());
    drop(lease);
    owner.prune(root)?;
    assert!(!older.path(root).exists());
    assert!(owner.path(root).is_dir() && other.is_dir());
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn upgrade_waits_for_inflight_calls_and_launches_latest_version() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let (root, service) = fixture()?;
    let older = staged(root.path(), "0.2.0", "b")?;
    let newer = staged(root.path(), "0.3.0", "c")?;
    let dir = newer.path(root.path());
    std::fs::set_permissions(
        dir.join("marisa-daemon"),
        std::fs::Permissions::from_mode(0o700),
    )?;
    service.attach(newer.clone()).await?;
    service.attach(older).await?;
    {
        let _call = service.host.calls.read().await;
        assert!(service.upgrade_if_idle().await?.is_none());
        assert!(!dir.join("started").exists());
    }
    assert_eq!(service.upgrade_if_idle().await?, Some(newer));
    assert!(service.core.ensure_accepting_work().is_err());
    timeout(Duration::from_secs(3), async {
        while std::fs::read_to_string(dir.join("started"))
            .unwrap_or_default()
            .trim()
            != "--marisa-daemon"
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
    Ok(())
}

async fn server(service: Arc<Service>) -> Result<(Endpoint, tokio::task::JoinHandle<()>)> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let address = Endpoint::new(listener.local_addr()?.port());
    let endpoint = address.clone();
    Ok((
        address,
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let address = endpoint.clone();
                let service = service.clone();
                tokio::spawn(async move {
                    let _ = service.handle(socket, &address).await;
                });
            }
        }),
    ))
}

async fn call(address: &Endpoint, command: &str, args: Value) -> Result<Value> {
    let mut socket = address.connect().await?;
    wire::send(
        &mut socket,
        &Request::Invoke {
            command: command.into(),
            args,
        },
        REQUEST_LIMIT,
    )
    .await?;
    wire::read::<Reply>(&mut socket, RESPONSE_LIMIT)
        .await?
        .map_err(anyhow::Error::msg)
}

#[tokio::test]
async fn singleton_and_authentication_reject_untrusted_clients() -> Result<()> {
    let (root, service) = fixture()?;
    let lock = bundle::owner(root.path())?.unwrap();
    assert!(bundle::owner(root.path())?.is_none());
    drop(lock);
    assert!(bundle::owner(root.path())?.is_some());
    let (address, task) = server(service).await?;
    let wrong = Endpoint::new(address.port);
    assert!(wrong.connect().await.is_err());
    let mut old = address.clone();
    old.protocol += 1;
    assert!(old.connect().await.is_err());
    let mut socket = address.connect().await?;
    socket.write_u32((REQUEST_LIMIT + 1) as u32).await?;
    assert!(socket.read_u8().await.is_err());
    assert!(call(&address, "install_update", json!({})).await.is_err());
    assert_eq!(call(&address, "list_projects", json!({})).await?, json!([]));
    task.abort();
    Ok(())
}

#[tokio::test]
async fn disconnected_desktop_catches_up_then_receives_only_new_deltas() -> Result<()> {
    let (_root, service) = fixture()?;
    let (address, task) = server(service.clone()).await?;
    let mut first = address.connect().await?;
    wire::send(&mut first, &Request::Subscribe, REQUEST_LIMIT).await?;
    let (name, initial): feed::Event = wire::read(&mut first, RESPONSE_LIMIT).await?;
    assert_eq!(name, feed::SYNC);
    assert_eq!(initial["messages"], json!({}));
    let delta = |text: &str| {
        service.feed.publish("marisa://session-stream",
        json!({"sessionId":"s","timestamp":"now","payload":{"kind":"text_delta","messageId":"m","delta":text}}))
    };
    delta("before ");
    let (_, message): feed::Event = wire::read(&mut first, RESPONSE_LIMIT).await?;
    assert_eq!(message["payload"]["delta"], "before ");
    drop(first);
    delta("重启");
    let mut next = address.connect().await?;
    wire::send(&mut next, &Request::Subscribe, REQUEST_LIMIT).await?;
    let (name, snapshot): feed::Event = wire::read(&mut next, RESPONSE_LIMIT).await?;
    assert_eq!(name, feed::SYNC);
    assert_eq!(snapshot["messages"]["s"]["content"], "before 重启");
    delta(" after");
    let (_, message): feed::Event = wire::read(&mut next, RESPONSE_LIMIT).await?;
    assert_eq!(message["payload"]["delta"], " after");
    service.feed.publish(
        "marisa://session-stream",
        json!({"sessionId":"s","payload":{"kind":"message_end"}}),
    );
    assert_eq!(service.feed.subscribe().0 .1["messages"], json!({}));
    task.abort();
    Ok(())
}

#[tokio::test]
async fn reattach_preserves_pending_approval_and_routes_new_work_to_new_peer() -> Result<()> {
    let (root, service) = fixture()?;
    let (address, task) = server(service.clone()).await?;
    let core = &service.core;
    let project = core
        .db
        .project(None, &json!({"name":"Upgrade"}), &ApprovalMode::Ask)?;
    let session = || {
        core.db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)
    };
    let first = session()?;
    let id = db::field(&first, "id")?;
    let (old, mut old_calls) = attach(core, "local");
    core.open(id).await?;
    old.notify(
        "event.session",
        json!({"sessionId":id,"rootSessionId":id,"timestamp":"now",
        "payload":{"kind":"status_changed","status":"running","turnId":1}}),
    )
    .await?;
    let approval = old.request(
        "host.approval.request",
        json!({"turnId":1,"request":{
        "id":"pending","sessionId":id,"rootSessionId":id,"toolCallId":"tool","toolName":"write",
        "args":{},"cwd":"/","nodeHost":"local","source":"ask_mode","createdAt":"now"}}),
    );
    tokio::pin!(approval);
    tokio::select! {
        result = &mut approval => panic!("premature resolution: {result:?}"),
        _ = timeout(Duration::from_secs(3),async {
            while core.approval_list().is_empty() { tokio::task::yield_now().await; }
        }) => {}
    }
    assert_eq!(core.approval_list().len(), 1);
    service.attach(staged(root.path(), "0.2.0", "b")?).await?;
    assert!(service.upgrade_if_idle().await?.is_none());
    let (new, mut new_calls) = attach(core, "local");
    let second = session()?;
    let second_id = db::field(&second, "id")?;
    core.open(second_id).await?;
    let opened = |calls: &mut tokio::sync::mpsc::UnboundedReceiver<(String, Value)>| {
        std::iter::from_fn(|| calls.try_recv().ok())
            .find(|(m, _)| m == "session.open")
            .unwrap()
            .1
    };
    assert_eq!(opened(&mut new_calls)["session"]["id"], second_id);
    assert_eq!(opened(&mut old_calls)["session"]["id"], id);
    assert!(old.alive() && new.alive());
    assert!(core.pause_if_idle().await.is_none());
    assert_eq!(
        call(&address, "list_pending_approvals", json!({})).await?[0]["id"],
        "pending"
    );
    let decision = call(
        &address,
        "respond_approval",
        json!({"decision":{"requestId":"pending","approved":true}}),
    )
    .await?;
    assert_eq!(decision, true);
    assert_eq!(approval.await?["approved"], true);
    assert!(
        core.prompt(id, "continue", Some("steer"), Default::default())
            .await?
    );
    let (method, args) = old_calls.try_recv()?;
    assert_eq!(method, "session.prompt");
    assert_eq!(args["streamingBehavior"], "steer");
    assert!(new_calls.try_recv().is_err());
    assert!(old.alive() && new.alive());
    task.abort();
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn terminal_survives_disconnect_and_blocks_service_replacement() -> Result<()> {
    let (root, service) = fixture()?;
    let (address, task) = server(service.clone()).await?;
    let db = &service.core.db;
    let project = db.project(None, &json!({"name":"Terminal"}), &ApprovalMode::Ask)?;
    let folder = db.folder(
        None,
        &json!({"projectId":project["id"],"alias":"F","locationType":"local","path":root.path()}),
    )?;
    let opened = call(
        &address,
        "open_terminal",
        json!({"folderId":folder["id"],"cols":80,"rows":24}),
    )
    .await?;
    let id = &opened["id"];
    assert!(service.core.pause_if_idle().await.is_none());
    assert_eq!(
        call(&address, "list_desktop_terminals", json!({})).await?[0]["info"]["id"],
        *id
    );
    call(
        &address,
        "write_terminal",
        json!({"terminalId":id,"data":"printf 'marisa-%s\\n' recovered\n"}),
    )
    .await?;
    timeout(Duration::from_secs(5), async {
        loop {
            let snapshot = call(
                &address,
                "attach_desktop_terminal",
                json!({"terminalId":id}),
            )
            .await?;
            if snapshot["output"]
                .as_str()
                .unwrap()
                .contains("marisa-recovered")
            {
                assert!(snapshot["sequence"].as_u64().unwrap() > 0);
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    call(&address, "close_terminal", json!({"terminalId":id})).await?;
    assert!(service.core.pause_if_idle().await.is_some());
    task.abort();
    Ok(())
}
