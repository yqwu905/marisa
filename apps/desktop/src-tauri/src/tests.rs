use super::*;
use crate::{
    coordinator::defaults,
    db::{Db, Table::*},
    models::*,
    rpc_peer::Peer,
};
use anyhow::{Context, Result};
use futures_util::FutureExt;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[test]
fn database_relations_survive_restart_and_cascade_atomically() -> Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("marisa.db");
    let db = Db::open(&path)?;
    let project = db.project(None, &json!({"name":"app"}), &ApprovalMode::Auto)?;
    let p = project["id"].as_str().unwrap();
    let other = db.project(None, &json!({"name":"other"}), &ApprovalMode::Smart)?;
    let s=db.server("host",false,&json!({"name":"build","host":"example.test","defaultApprovalMode":"ask","username":"user","authMethod":"key","privateKeyPath":"/private/identity","upstreamProxyUrl":"http://sensitive","notes":"owned"}),true,&defaults())?;
    assert_eq!(s["hasStoredSecret"], true);
    assert!(db
        .server("host", true, &json!({"secret":"unsafe"}), true, &defaults())
        .is_err());
    let f=db.folder(None,&json!({"projectId":p,"locationType":"ssh","sshServerId":"host","alias":"api","path":"/app"}))?;
    let public = db.public_servers(p)?;
    assert_eq!(public.len(), 1);
    for field in [
        "secret",
        "privateKeyPath",
        "hasStoredSecret",
        "authMethod",
        "upstreamProxyUrl",
        "lastError",
    ] {
        assert!(public[0].get(field).is_none())
    }
    assert_eq!(db.public_servers(other["id"].as_str().unwrap())?.len(), 0);
    assert!(db.delete(Servers, "host").is_err());
    let a = db.task(
        None,
        &json!({"projectId":p,"title":"API","folderIds":[f["id"]]}),
        None,
    )?;
    assert_eq!(a["key"], "TASK-1");
    let b = db.task(
        None,
        &json!({"projectId":p,"parentTaskId":a["id"],"title":"child","blockedBy":[a["id"]]}),
        None,
    )?;
    assert_eq!(b["key"], "TASK-2");
    assert!(db
        .task(
            None,
            &json!({"projectId":p,"parentTaskId":b["id"],"title":"third level"}),
            None
        )
        .is_err());
    assert!(db
        .task(
            None,
            &json!({"projectId":other["id"],"parentTaskId":a["id"],"title":"foreign"}),
            None
        )
        .is_err());
    let aid = a["id"].as_str().unwrap();
    assert!(db
        .task(Some(aid), &json!({"blockedBy":[b["id"]]}), None)
        .is_err());
    assert_eq!(db.get(Tasks, aid)?["blockedBy"], json!([]));
    let session = db.session(
        &json!({"projectId":p,"scope":"folder","folderId":f["id"],"linkedTaskId":a["id"]}),
        None,
    )?;
    assert_eq!(session["nodeHost"], "host");
    assert_eq!(session["approvalMode"], "ask");
    let explicit = db.session(
        &json!({"projectId":p,"scope":"folder","folderId":f["id"],
        "linkedTaskId":a["id"],"approvalMode":"auto"}),
        None,
    )?;
    assert_eq!(explicit["approvalMode"], "ask");
    db.delete(Sessions, explicit["id"].as_str().unwrap())?;
    assert_eq!(db.get(Tasks, aid)?["sessionIds"], json!([session["id"]]));
    for note in ["one", "two"] {
        db.task(Some(aid),&json!({"status":"in_review","appendNote":{"author":"agent","sessionId":session["id"],"content":note}}),None)?;
    }
    assert!(db.task(Some(aid), &json!({"notes":[]}), None).is_err());
    assert!(db
        .task(Some(aid), &json!({"status":"invalid"}), None)
        .is_err());
    drop(db);
    let db = Db::open(&path)?;
    let saved = db.get(Tasks, aid)?;
    assert_eq!(saved["notes"][0]["content"], "one");
    assert_eq!(saved["notes"][1]["content"], "two");
    assert_eq!(saved["folderIds"], json!([f["id"]]));
    assert!(db.delete(Tasks, aid)?);
    assert!(db.list(Tasks, Some(p))?.is_empty());
    assert!(db.get(Sessions, session["id"].as_str().unwrap())?["linkedTaskId"].is_null());
    assert_eq!(
        db.task(None, &json!({"title":"next","projectId":p}), None)?["key"],
        "TASK-3"
    );
    assert!(db.delete(Projects, p)?);
    assert!(db.delete(Servers, "host")?);
    let raw = rusqlite::Connection::open(path)?;
    assert_eq!(
        raw.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))?,
        "wal"
    );
    Ok(())
}

#[test]
fn task_conversations_survive_upgrade_and_only_include_actual_activity() -> Result<()> {
    let dir = tempdir()?;
    let path = dir.path().join("marisa.db");
    let db = Db::open(&path)?;
    let history = session_store::SessionStore::new(dir.path())?;
    let project = db.project(None, &json!({"name":"app"}), &ApprovalMode::Auto)?;
    let pid = db::field(&project, "id")?;
    let other = db.project(None, &json!({"name":"other"}), &ApprovalMode::Auto)?;
    let foreign = db.task(
        None,
        &json!({"projectId":other["id"],"title":"Other"}),
        None,
    )?;
    let session = || db.session(&json!({"projectId":pid,"scope":"project"}), None);
    let creator = session()?;
    let editor = session()?;
    let reader = session()?;
    let task = db.task(
        None,
        &json!({"projectId":pid,"title":"Original"}),
        Some(db::field(&creator, "id")?),
    )?;
    let tid = db::field(&task, "id")?;
    let sid = db::field(&editor, "id")?;
    assert_eq!(task["updatedSessionIds"], json!([]));
    let changed = db.task(Some(tid), &json!({"status":"done"}), Some(sid))?;
    assert_eq!(changed["updatedSessionIds"], json!([sid]));
    let linked = db.session(
        &json!({"projectId":pid,"scope":"project","linkedTaskId":tid}),
        None,
    )?;
    let refs = json!({"refs":[
        {"kind":"task","taskId":tid,"key":"TASK-1","title":"Original"},
        {"kind":"task","taskId":foreign["id"],"key":"TASK-1","title":"Other"}
    ]});
    let prompt =
        format!("<marisa_context>\n<!--marisa_refs:{refs}-->\n</marisa_context>\n\nReview");
    let user = json!({"type":"message","message":{"role":"user","content":[{"type":"text","text":prompt}]}}).to_string();
    let result = |name: &str, error: bool| {
        json!({"type":"message","message":{
            "role":"toolResult","toolName":name,"isError":error,"details":{"task":{"id":tid}}
        }})
        .to_string()
    };
    history.append(sid, &[result("task_update", false)])?;
    history.append(
        db::field(&creator, "id")?,
        &[
            result("task_create", false),
            result("task_get", false),
            result("task_update", true),
            json!({"type":"message","message":{"role":"user","content":"@TASK-1 Original"}})
                .to_string(),
            json!({"type":"message","message":{"role":"assistant","content":prompt}}).to_string(),
        ],
    )?;
    let reader_id = db::field(&reader, "id")?;
    history.append(reader_id, &[user.clone(), user.clone()])?;
    let fork = session()?;
    let fork_id = db::field(&fork, "id")?;
    history.append(fork_id, std::slice::from_ref(&user))?;
    db.0.lock().execute(
        "INSERT INTO session_forks VALUES(?1,?2,'m',1)",
        [fork_id, reader_id],
    )?;
    // Simulate the pre-upgrade table, which did not distinguish creates from updates.
    db.0.lock().execute_batch(
        "ALTER TABLE task_sessions DROP COLUMN mentioned;
         ALTER TABLE task_sessions DROP COLUMN updated;",
    )?;
    drop(db);
    let db = Db::open(&path)?;
    for _ in 0..2 {
        db.backfill_history(&history)?;
        let saved = db.get(Tasks, tid)?;
        assert_eq!(saved["mentionedSessionIds"], json!([reader_id]));
        assert_eq!(saved["updatedSessionIds"], json!([sid]));
        assert_eq!(saved["updatedAt"], changed["updatedAt"]);
        assert!(saved["sessionIds"]
            .as_array()
            .unwrap()
            .contains(&linked["id"]));
        assert_eq!(
            db.get(Tasks, db::field(&foreign, "id")?)?["mentionedSessionIds"],
            json!([])
        );
    }

    let entries = history.append(sid, &[user])?;
    assert!(db.index_task_activity(sid, &entries)?);
    assert!(!db.index_task_activity(sid, &entries)?);
    db.delete(Sessions, reader_id)?;
    let saved = db.task(Some(tid), &json!({"title":"Renamed"}), Some(sid))?;
    assert_eq!(saved["mentionedSessionIds"], json!([sid]));
    assert_eq!(saved["updatedSessionIds"], json!([sid]));
    db.delete(Tasks, tid)?;
    assert!(!db.index_task_activity(sid, &entries)?);
    Ok(())
}

#[test]
fn memory_is_confined_and_edits_are_exact() -> Result<()> {
    let tmp = tempdir()?;
    let m = memory::Memory::new(tmp.path())?;
    assert_eq!(m.list("p")?[0].path, "MEMORY.md");
    assert!(m.read("p", "missing.md")?.is_none());
    assert_eq!(
        m.write("p", "topics/hello.md", "日本語 world")?.size_bytes,
        15
    );
    assert_eq!(m.edit("p", "topics/hello.md", "world", "Pi")?, (true, 12));
    assert_eq!(m.edit("p", "topics/hello.md", "absent", "X")?, (false, 12));
    assert_eq!(
        m.read("p", "topics/hello.md")?.as_deref(),
        Some("日本語 Pi")
    );
    for p in [
        "../bad.md",
        "nested/../../bad.md",
        "/etc/private.md",
        "C:\\bad.md",
        "payload.js",
        "a.md/../../bad.md",
    ] {
        assert!(m.write("p", p, "x").is_err(), "{p}");
        assert!(m.read("p", p).is_err());
    }
    assert!(m.write("../p", "bad.md", "x").is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(tmp.path(), tmp.path().join("projects/p/memory/escape"))?;
        assert!(m.write("p", "escape/out.md", "x").is_err());
        assert!(!tmp.path().join("out.md").exists());
    }
    assert!(m.delete("p", "topics/hello.md")?);
    assert!(!m.delete("p", "topics/hello.md")?);
    assert!(m.delete("p", "MEMORY.md")?);
    assert!(m.read("p", "MEMORY.md")?.is_none());
    Ok(())
}

#[test]
fn private_vault_replaces_and_removes_secrets() -> Result<()> {
    let tmp = tempdir()?;
    let vault = credentials::Vault::new(tmp.path())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        vault.set("id", Some("original"))?;
        vault.set("id", Some("new"))?;
        assert_eq!(vault.read("id")?.as_deref(), Some("new"));
        assert_eq!(
            std::fs::metadata(tmp.path().join("credentials/id"))?
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    assert!(vault.read("../invalid").is_err());
    vault.set("id", None)?;
    assert!(vault.read("id")?.is_none());
    Ok(())
}

#[test]
fn history_reads_pi_text_thinking_and_tool_results_offline() -> Result<()> {
    let tmp = tempdir()?;
    let store = session_store::SessionStore::new(tmp.path())?;
    let entries = [
        json!({"type":"session","id":"s"}),
        json!({"type":"message","id":"u","timestamp":"now","message":{"role":"user","content":"Hello\u{2028}world"}}),
        json!({"type":"message","id":"a","message":{"role":"assistant","timestamp":1000,"content":[{"type":"thinking","thinking":"think"},{"type":"text","text":"answer"},{"type":"toolCall","id":"tool","name":"edit","arguments":{"path":"a","intent":" Update the requested file. "}},{"type":"toolCall","id":"legacy","name":"read","arguments":{"path":"b"}}]}}),
        json!({"type":"message","id":"r","message":{"role":"toolResult","toolCallId":"tool","content":[{"type":"text","text":"failed"}],"isError":true,"details":{"diff":"diff","patch":"patch"}}}),
    ];
    let lines: Vec<_> = entries.iter().map(Value::to_string).collect();
    store.append("s", &lines[..2])?;
    store.append("s", &lines[2..])?;
    assert!(store.append("s", &["{}".into(), "{\n}".into()]).is_err());
    drop(store);
    let store = session_store::SessionStore::new(tmp.path())?;
    assert_eq!(store.lines("s")?, lines);
    let m = store.messages("s")?;
    assert_eq!(m.len(), 2);
    assert_eq!(m[0].content, "Hello\u{2028}world");
    assert_eq!(m[1].thinking.as_deref(), Some("think"));
    let t = &m[1].tool_calls.as_ref().unwrap()[0];
    assert_eq!(t.status, ChatToolCallViewStatus::Error);
    assert_eq!(t.diff.as_deref(), Some("diff"));
    assert_eq!(t.output, "failed");
    assert_eq!(t.intent.as_deref(), Some("Update the requested file."));
    assert_eq!(json!(t.args), json!({"path":"a"}));
    assert!(m[1].tool_calls.as_ref().unwrap()[1].intent.is_none());
    assert!(store.lines("../s").is_err());
    Ok(())
}

#[tokio::test]
async fn rpc_correlates_out_of_order_and_services_callbacks_on_same_stream() -> Result<()> {
    let (host, agent) = tokio::io::duplex(1024);
    let (r, w) = tokio::io::split(host);
    let peer = Peer::spawn(
        r,
        w,
        Arc::new(|m, p| {
            async move {
                assert_eq!(m, "host.echo");
                Ok(p)
            }
            .boxed()
        }),
    );
    let (r, mut w) = tokio::io::split(agent);
    let mut lines = BufReader::new(r).lines();
    let a = peer.clone();
    let b = peer.clone();
    let x = tokio::spawn(async move { a.request("first", json!({})).await });
    let y = tokio::spawn(async move { b.request("second", json!({})).await });
    let mut pending = vec![];
    for _ in 0..2 {
        let req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
        assert!(req["id"].as_str().unwrap().starts_with("host-"));
        pending.push(req)
    }
    let sample = "a\u{2028}b\u{2029}c";
    let callback = format!(
        "{}\n",
        json!({"jsonrpc":"2.0","id":"rt-9","method":"host.echo","params":{"s":sample}})
    );
    for chunk in callback.as_bytes().chunks(3) {
        w.write_all(chunk).await?;
    }
    let reply: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
    assert_eq!(reply["id"], "rt-9");
    assert_eq!(reply["result"]["s"], sample);
    w.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32700,\"message\":\"parse error\"}}\n").await?;
    for req in pending.iter().rev() {
        w.write_all(
            format!(
                "{}\n",
                json!({"jsonrpc":"2.0","id":req["id"],"result":req["method"]})
            )
            .as_bytes(),
        )
        .await?;
    }
    assert_eq!(x.await??, "first");
    assert_eq!(y.await??, "second");
    let p = peer.clone();
    let waiting = tokio::spawn(async move { p.request("blocked", json!({})).await });
    lines.next_line().await?;
    w.write_all(b"{\"jsonrpc\":\"2.0\"}\r\n").await?;
    assert!(tokio::time::timeout(Duration::from_secs(2), waiting)
        .await??
        .is_err());
    assert!(!peer.alive());
    Ok(())
}

#[tokio::test]
async fn malformed_rpc_frames_close_peer_without_rejecting_pending_config() -> Result<()> {
    let error = json!({"code":-32000,"message":"model unavailable"});
    for mut frame in [
        json!({"method":null,"error":error}),
        json!({"method":"host.echo","error":error}),
        json!({"method":"host.echo","result":null}),
        json!({"params":null,"error":error}),
        json!({"params":{},"result":null}),
    ] {
        let (host, agent) = tokio::io::duplex(1024);
        let (r, w) = tokio::io::split(host);
        let peer = Peer::spawn(
            r,
            w,
            Arc::new(|_, _| panic!("malformed request dispatched")),
        );
        let (r, mut w) = tokio::io::split(agent);
        let mut lines = BufReader::new(r).lines();
        let reply = async {
            let request: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
            frame["jsonrpc"] = json!("2.0");
            frame["id"] = request["id"].clone();
            w.write_all(format!("{frame}\n").as_bytes()).await
        };
        let (result, sent) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(peer.request("session.updateConfig", json!({})), reply)
        })
        .await?;
        sent?;
        assert!(!result.unwrap_err().is::<rpc_peer::RpcResponseError>());
        assert!(!peer.alive());
    }
    Ok(())
}

#[tokio::test]
async fn local_file_preview_respects_folder_and_binary_limits() -> Result<()> {
    let tmp = tempdir()?;
    std::fs::write(tmp.path().join("file"), "ABC東京")?;
    std::fs::write(tmp.path().join("binary"), b"A\0B")?;
    let f: ProjectFolder = serde_json::from_value(
        json!({"id":"f","projectId":"p","alias":"F","locationType":"local","sshServerId":null,"path":tmp.path(),"description":"","createdAt":"","updatedAt":""}),
    )?;
    assert_eq!(files::list(&f, "", None).await?.len(), 2);
    let text = files::preview(&f, "file", Some(4), None).await?;
    assert_eq!(text.content, "ABC");
    assert!(text.truncated && !text.is_binary);
    assert!(files::preview(&f, "binary", None, None).await?.is_binary);
    assert!(files::preview(&f, "../outside", None, None).await.is_err());
    Ok(())
}

// Sidecar fixtures must not depend on the developer's Pi logins or credentials.
pub(crate) fn offline_model(core: &coordinator::Core, model_port: u16) -> Result<String> {
    let provider = format!("marisa-custom-{}", uuid::Uuid::new_v4());
    let model = format!("{provider}/test");
    core.model_settings.save(serde_json::from_value(json!({"builtinProviders":{},"customProviders":[{
        "id":provider,"name":"Offline","enabled":true,"baseUrl":format!("http://127.0.0.1:{model_port}/v1"),
        "maxTokensField":"max_tokens","models":[{"id":"test","name":"Offline","enabled":true,"contextWindow":131072,
        "maxTokens":4096,"modalities":["text","image"],"thinkingLevels":["off"],"defaultThinkingLevel":"off"}]
    }]}))?)?;
    Ok(model)
}

// Runs only when a local Pi runtime is supplied by the enclosing workspace.
#[tokio::test]
#[ignore = "requires built Marisa Pi runtime or a development Node installation"]
async fn workspace_sidecar_rpc_smoke() -> Result<()> {
    let root = tempdir()?;
    let core = coordinator::Core::new(
        root.path().join("app"),
        Path::new(".").into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let model = offline_model(&core, 1)?;
    let models = core.models().await?;
    assert!(!models.is_empty());
    let project = core
        .db
        .project(None, &json!({"name":"smoke"}), &ApprovalMode::Ask)?;
    let folder=core.db.folder(None,&json!({"projectId":project["id"],"alias":"work","path":root.path(),"locationType":"local"}))?;
    let session = core.db.session(
        &json!({"projectId":project["id"],"scope":"folder","folderId":folder["id"],"model":model}),
        None,
    )?;
    let sid = session["id"].as_str().unwrap();
    let node = core.open(sid).await?;
    assert_eq!(
        node.peer.request("runtime.ping", json!({})).await?["activeSessions"],
        1
    );
    let history = core.history.lines(sid)?;
    assert_eq!(
        serde_json::from_str::<Value>(&history[0])?["type"],
        "session"
    );
    let side = core
        .create_side_chat(&serde_json::from_value(json!({"parentSessionId":sid}))?)
        .await?;
    let side_node = core.open(&side.id).await?;
    assert_eq!(
        side_node.peer.request("runtime.ping", json!({})).await?["activeSessions"],
        1
    );
    assert_eq!(
        node.peer.request("runtime.ping", json!({})).await?["activeSessions"],
        1
    );
    let side_closed = side_node.peer.closed();
    drop(side_node);
    let closed = node.peer.closed();
    drop(node);
    core.update_settings(&json!({"sidecarIdleTimeoutSec":1}))?;
    core.start_reaper();
    tokio::time::timeout(Duration::from_secs(6), closed.cancelled()).await?;
    tokio::time::timeout(Duration::from_secs(6), side_closed.cancelled()).await?;
    let _resumed = core.open(sid).await?;
    let resumed_side = core.open(&side.id).await?;
    let side_closed = resumed_side.peer.closed();
    drop(resumed_side);
    assert_eq!(
        core.history
            .lines(sid)?
            .iter()
            .filter(|l| serde_json::from_str::<Value>(l).unwrap()["type"] == "session")
            .count(),
        1
    );
    assert!(core.delete_session(sid).await?.deleted);
    core.shutdown().await;
    assert!(side_closed.is_cancelled());
    Ok(())
}

#[test]
fn registers_the_entire_ipc_contract_once() {
    use std::collections::BTreeSet;
    let ipc = include_str!("../../../../packages/shared/src/ipc.ts")
        .split("export interface TauriCommandMap {")
        .nth(1)
        .unwrap()
        .split("\n}")
        .next()
        .unwrap();
    let expected: BTreeSet<_> = ipc
        .lines()
        .filter_map(|l| {
            let s = l.strip_prefix("  ")?;
            if s.starts_with(' ') {
                return None;
            }
            let (k, _) = s.split_once(": {")?;
            Some(k)
        })
        .collect();
    let lib = include_str!("lib.rs");
    let handlers: Vec<_> = lib
        .lines()
        .filter_map(|l| {
            l.trim()
                .strip_prefix("commands::")
                .map(|s| s.trim_end_matches(','))
        })
        .collect();
    let actual: BTreeSet<_> = handlers.iter().copied().collect();
    assert_eq!(handlers.len(), actual.len());
    assert_eq!(expected, actual);
}

#[cfg(unix)]
#[tokio::test]
async fn local_terminal_accepts_input_resize_and_reports_exit() -> Result<()> {
    let tmp = tempdir()?;
    let folder = serde_json::from_value(
        json!({"id":"f","projectId":"p","alias":"F","locationType":"local","sshServerId":null,"path":tmp.path(),"description":"","createdAt":"","updatedAt":""}),
    )?;
    let terms = terminal::Terminals::default();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let events: Events = Arc::new(move |name, v| {
        tx.send((name.to_string(), v))?;
        Ok(())
    });
    let info = terms
        .open(crate::db::id(), folder, None, 80, 24, events)
        .await?;
    terms.resize(&info.id, 79, 23).await?;
    terms
        .write(&info.id, "printf 'PTY-%s\\n' ready; exit 3\n".into())
        .await?;
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        let mut output = String::new();
        while let Some((event, v)) = rx.recv().await {
            assert_eq!(v["terminalId"], info.id);
            if event == "marisa://terminal-output" {
                output.push_str(v["data"].as_str().unwrap())
            } else {
                assert!(output.contains("PTY-ready"));
                assert_eq!(v["exitCode"], 3);
                return true;
            }
        }
        false
    })
    .await;
    let _ = terms.close(&info.id).await;
    assert!(result?);
    Ok(())
}

#[tokio::test]
#[ignore = "requires built Marisa Pi runtime or a development Node installation"]
async fn workspace_custom_provider_discovery_and_streaming() -> Result<()> {
    use http_body_util::{BodyExt, Full};
    use hyper::{body::Incoming, service::service_fn, Method, Request, Response, StatusCode};
    use hyper_util::rt::TokioIo;
    use tokio::{net::TcpListener, sync::mpsc};

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let base_url = format!("http://{}/api/v1", listener.local_addr()?);
    let (sent, mut received) = mpsc::unbounded_channel();
    let upstream = tokio::spawn(async move {
        while let Ok((conn, _)) = listener.accept().await {
            let sent = sent.clone();
            tokio::spawn(async move {
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(
                    TokioIo::new(conn),
                    service_fn(move |req: Request<Incoming>| {
                        let sent = sent.clone();
                        async move {
                            let (parts, body) = req.into_parts();
                            let body = body.collect().await?.to_bytes();
                            let _ = sent.send((parts.method.clone(), parts.uri.path().to_owned(), parts.headers, body));
                            let mut response = Response::builder();
                            let data = match (parts.method, parts.uri.path()) {
                                (Method::GET, "/api/v1/models") => {
                                    response = response.header("content-type", "application/json");
                                    r#"{"data":[{"id":"team/reasoner","name":"Reasoner","context_length":32000,"max_output_tokens":768,"architecture":{"input_modalities":["text","image"]}},{"id":"team/reasoner"}]}"#
                                }
                                (Method::POST, "/api/v1/chat/completions") => {
                                    response = response.header("content-type", "text/event-stream");
                                    concat!(
                                        "data: {\"id\":\"completion\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"team/reasoner\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"Custom model reply\"},\"finish_reason\":null}]}\n\n",
                                        "data: {\"id\":\"completion\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"team/reasoner\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                                        "data: [DONE]\n\n"
                                    )
                                }
                                _ => {
                                    response = response.status(StatusCode::NOT_FOUND);
                                    ""
                                }
                            };
                            Ok::<_, hyper::Error>(response.body(Full::new(bytes::Bytes::from_static(data.as_bytes()))).unwrap())
                        }
                    }),
                ).await;
            });
        }
    });
    let root = tempdir()?;
    let (events, mut stream) = mpsc::unbounded_channel();
    let open_desktop = || {
        let events = events.clone();
        coordinator::Core::new(
            root.path().join("app"),
            Path::new(".").into(),
            Arc::new(move |name, value| {
                if name == "marisa://session-stream" {
                    let _ = events.send(value);
                }
                Ok(())
            }),
        )
    };
    let core = open_desktop()?;
    core.update_settings(&json!({"defaultUpstreamProxyMode":"direct"}))?;
    let provider = format!("marisa-custom-{}", uuid::Uuid::new_v4());
    let model = format!("{provider}/team/reasoner");
    let request_headers = json!([
        {"name": "X-Codehub-Token", "value": "fixture-codehub-token"},
        {"name": "X-Client", "value": "fixture-client"}
    ]);
    let discovery = core.model_settings.discover(
        serde_json::from_value(json!({
            "id":provider,"baseUrl":base_url,"apiKey":"fixture-key","requestHeaders":request_headers
        }))?,
        core.settings.lock().clone(),
    );
    let detected = serde_json::to_value(discovery.await?)?;
    assert_eq!(detected.as_array().unwrap().len(), 1);
    assert_eq!(detected[0]["modalities"], json!(["text", "image"]));
    assert_eq!(detected[0]["contextWindow"], 32000);
    let (method, path, headers, _) = received.recv().await.unwrap();
    assert_eq!((method, path.as_str()), (Method::GET, "/api/v1/models"));
    assert_eq!(headers["authorization"], "Bearer fixture-key");
    assert_eq!(headers["x-codehub-token"], "fixture-codehub-token");
    assert_eq!(headers["x-client"], "fixture-client");

    let mut configured = detected[0].clone();
    configured["enabled"] = json!(true);
    configured["thinkingLevels"] = json!(["off", "high", "low"]);
    configured["defaultThinkingLevel"] = json!("high");
    let mut input = json!({
        "builtinProviders": {},
        "customProviders": [{
            "id":provider, "name":"Local Fixture", "baseUrl":base_url, "enabled":true,
            "maxTokensField":"max_completion_tokens","apiKey":"fixture-key","models":[configured],
            "requestHeaders": request_headers
        }]
    });
    let saved = core
        .model_settings
        .save(serde_json::from_value(input.clone())?)?;
    assert_eq!(saved["customProviders"][0]["hasApiKey"], true);
    assert!(!saved.to_string().contains("fixture-key"));
    assert!(
        !std::fs::read_to_string(core.root.join("model-settings.json"))?.contains("fixture-key")
    );
    let settings = core.settings.lock().clone();
    core.model_settings.discover(serde_json::from_value(json!({
        "id":provider,"baseUrl":base_url,
        "requestHeaders":[{"name":"x-codehub-token"},{"name":"X-Client","value":"draft-client"}]
    }))?, settings).await?;
    let (method, path, headers, _) = received.recv().await.unwrap();
    assert_eq!((method, path.as_str()), (Method::GET, "/api/v1/models"));
    assert_eq!(headers["authorization"], "Bearer fixture-key");
    assert_eq!(headers["x-codehub-token"], "fixture-codehub-token");
    assert_eq!(headers["x-client"], "draft-client");

    let project = core.db.project(
        None,
        &json!({"name":"custom provider","defaultModel":model}),
        &ApprovalMode::Ask,
    )?;
    let folder = core.db.folder(
        None,
        &json!({
            "projectId":project["id"],"alias":"work","path":root.path(),"locationType":"local"
        }),
    )?;
    let session = core
        .create_session(&serde_json::from_value(json!({
            "projectId": project["id"], "scope": "folder", "folderId": folder["id"], "title": "Provider streaming fixture"
        }))?)
        .await?;
    assert_eq!(session.model.as_deref(), Some(model.as_str()));

    let other = open_desktop()?;
    let mut expected_users = Vec::new();
    for (desktop, text, max_tokens, effort) in [
        (&core, "Warmup", 768, "high"),
        (&core, "A1", 512, "low"),
        (&other, "B1", 512, "low"),
        (&core, "A2", 512, "high"),
        (&core, "Fork follow-up", 512, "high"),
    ] {
        // Reopen the first turn through the ordinary prompt path after three later turns.
        let mut session_id = session.id.clone();
        if text == "Fork follow-up" {
            let messages = core.history.messages(&session.id)?;
            let reply = messages
                .iter()
                .find(|m| m.role == ChatMessageViewRole::Assistant)
                .unwrap();
            let fork = core
                .fork_session(&ForkSessionInput {
                    source_session_id: session.id.clone(),
                    message_id: reply.id.clone(),
                    title: None,
                })
                .await?;
            session_id = fork.id;
            expected_users.truncate(1);
        }
        if text == "A2" {
            let before = core.history.contents(&session.id)?;
            core.config(&session.id, json!({"thinkingLevel":"high"}))
                .await?;
            assert_eq!(core.history.contents(&session.id)?, before);
        }
        assert!(
            desktop
                .prompt(&session_id, text, None, Default::default())
                .await?
        );
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut reply = false;
            let mut ended = false;
            while let Some(event) = stream.recv().await {
                let payload = &event["payload"];
                if payload["kind"] == "error" {
                    anyhow::bail!("runtime error: {payload}");
                }
                if payload["kind"] == "message_end" && payload["text"] == "Custom model reply" {
                    reply = true;
                }
                if payload["kind"] == "agent_end" {
                    anyhow::ensure!(reply, "missing streamed model reply");
                    ended = true;
                }
                if ended && payload["kind"] == "status_changed" && payload["status"] == "idle" {
                    return Ok(());
                }
            }
            anyhow::bail!("runtime event pipe closed");
        })
        .await??;
        let (method, path, headers, body) = received.recv().await.unwrap();
        assert_eq!(
            (method, path.as_str()),
            (Method::POST, "/api/v1/chat/completions")
        );
        assert_eq!(headers["authorization"], "Bearer fixture-key");
        assert_eq!(headers["x-codehub-token"], "fixture-codehub-token");
        assert_eq!(headers["x-client"], "fixture-client");
        let body: Value = serde_json::from_slice(&body)?;
        assert_eq!(body["model"], "team/reasoner");
        assert_eq!(body["max_completion_tokens"], max_tokens);
        assert_eq!(body["reasoning_effort"], effort);
        expected_users.push(text);
        let model_users: Vec<_> = body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["role"] == "user")
            .map(|m| {
                m["content"]
                    .as_str()
                    .or_else(|| m["content"][0]["text"].as_str())
                    .unwrap()
            })
            .collect();
        assert_eq!(model_users, expected_users);
        if text == "Fork follow-up" {
            let assistants: Vec<_> = body["messages"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|m| m["role"] == "assistant")
                .collect();
            assert_eq!(assistants.len(), 1);
            assert!(assistants[0]["content"]
                .to_string()
                .contains("Custom model reply"));
        }
        let context = desktop
            .session_token_stats(&session_id)?
            .context_usage
            .unwrap();
        assert_eq!(context.model.as_deref(), Some(model.as_str()));
        assert_eq!(context.context_window, Some(32000));
        assert!(context.system_prompt_tokens.unwrap() > 0);
        assert!(context.tool_definitions_tokens.unwrap() > 0);
        assert!(context.conversation_tokens.unwrap() > 0);

        if text != "Warmup" {
            continue;
        }
        // Reopen the sidecar session with new settings and verify the subsequent
        // model requests still see the full conversation and the updated model limits.
        crate::commands::save_skill_extra_paths(
            crate::commands::App(&core),
            crate::models::SaveSkillPathsInput {
                extra_paths: vec![root
                    .path()
                    .join("new-skills")
                    .to_string_lossy()
                    .into_owned()],
            },
        )
        .await
        .map_err(|e| e.0)?;
        input["customProviders"][0]
            .as_object_mut()
            .unwrap()
            .remove("apiKey");
        input["customProviders"][0]
            .as_object_mut()
            .unwrap()
            .remove("requestHeaders");
        input["customProviders"][0]["models"][0]["maxTokens"] = json!(512);
        input["customProviders"][0]["models"][0]["defaultThinkingLevel"] = json!("low");
        core.model_settings
            .save(serde_json::from_value(input.clone())?)?;
    }
    // Exercise background completion across the real host, sidecar and model HTTP boundary.
    let worker = core.db.session(
        &json!({"projectId":project["id"],"scope":"subagent","folderId":folder["id"],"title":"Reviewer"}),
        Some(&session.id),
    )?;
    let worker_id = crate::db::field(&worker, "id")?;
    core.resume_subagent(worker_id, &json!({"prompt":"Review the workspace"}))
        .await?;
    tokio::time::timeout(Duration::from_secs(15), async {
        let (_, _, _, first) = received.recv().await.context("missing worker request")?;
        assert!(serde_json::from_slice::<Value>(&first)?["messages"]
            .to_string()
            .contains("Review the workspace"));
        let (_, _, _, second) = received
            .recv()
            .await
            .context("missing parent continuation")?;
        let parent_request: Value = serde_json::from_slice(&second)?;
        let context = parent_request["messages"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()
            .to_string();
        assert!(
            context.contains("Custom model reply") && context.contains(worker_id),
            "{context}"
        );
        while let Some(event) = stream.recv().await {
            if event["sessionId"] == session.id
                && event["payload"]["kind"] == "status_changed"
                && event["payload"]["status"] == "idle"
                && event["payload"]["turnId"].is_number()
                && !core.history.recorded_team_mail(&session.id)?.is_empty()
            {
                break;
            }
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    assert_eq!(core.history.recorded_team_mail(&session.id)?.len(), 1);
    other.shutdown().await;
    core.shutdown().await;
    upstream.abort();
    Ok(())
}

#[test]
fn folder_updates_normalize_paths_validate_hosts_and_preserve_session_bindings() -> Result<()> {
    let root = tempdir()?;
    let db = Db::open(&root.path().join("marisa.db"))?;
    let project = db.project(None, &json!({"name":"app"}), &ApprovalMode::Ask)?;
    let other = db.project(None, &json!({"name":"other"}), &ApprovalMode::Ask)?;
    let local_root = if cfg!(windows) { "C:\\" } else { "/" };
    let local_input = if cfg!(windows) { r"C:\\\" } else { "///" };
    for host in ["build", "deploy"] {
        db.server(
            host,
            false,
            &json!({"name":host,"host":"example.test","username":"user","authMethod":"key"}),
            false,
            &defaults(),
        )?;
    }
    let folder = db.folder(None, &json!({"projectId":project["id"],"alias":" api ","path":local_input,"locationType":"local"}))?;
    assert_eq!(folder["alias"], "api");
    assert_eq!(folder["path"], local_root);
    let id = folder["id"].as_str().unwrap();
    assert!(db.folder(None, &json!({"projectId":project["id"],"alias":"api","path":local_root,"locationType":"local"})).unwrap_err().to_string().contains("alias already exists"));
    db.folder(
        None,
        &json!({"projectId":other["id"],"alias":"api","path":local_root,"locationType":"local"}),
    )?;
    db.folder(
        None,
        &json!({"projectId":project["id"],"alias":"ops","path":local_root,"locationType":"local"}),
    )?;
    for (input, error) in [
        (json!({"alias":" \t "}), "alias cannot be empty"),
        (json!({"alias":" ops "}), "alias already exists"),
        (json!({"path":"relative"}), "absolute folder path"),
        (json!({"path":" \t "}), "absolute folder path"),
        (
            json!({"path":format!("{local_root}a\0b")}),
            "absolute folder path",
        ),
        (
            json!({"sshServerId":"build"}),
            "Local folders cannot reference",
        ),
        (
            json!({"locationType":"ssh","path":"/app"}),
            "SSH folders require",
        ),
        (
            json!({"locationType":"ssh","path":"/app","sshServerId":"missing"}),
            "SSH server not found",
        ),
        (
            json!({"projectId":other["id"]}),
            "immutable field projectId",
        ),
    ] {
        assert!(
            db.folder(Some(id), &input)
                .unwrap_err()
                .to_string()
                .contains(error),
            "{input}"
        );
        assert_eq!(db.get(Folders, id)?, folder);
    }
    let remote = db.folder(
        Some(id),
        &json!({"locationType":"ssh","sshServerId":"build","path":"/data/app///"}),
    )?;
    assert_eq!(remote["path"], "/data/app");
    assert_eq!(remote["sshServerId"], "build");
    let session = db.session(
        &json!({"projectId":project["id"],"scope":"folder","folderId":id}),
        None,
    )?;
    let edited = db.folder(
        Some(id),
        &json!({"alias":" service ","description":"new details"}),
    )?;
    assert_eq!(edited["alias"], "service");
    assert_eq!(edited["description"], "new details");
    let normalized_noop = db.folder(Some(id), &json!({"path":"/data/app/"}))?;
    assert_eq!(normalized_noop["path"], "/data/app");
    for change in [
        json!({"path":"/data/new"}),
        json!({"sshServerId":"deploy"}),
        json!({"locationType":"local","path":local_root}),
    ] {
        assert!(
            db.folder(Some(id), &change)
                .unwrap_err()
                .to_string()
                .contains("bound sessions"),
            "{change}"
        );
        assert_eq!(db.get(Folders, id)?, normalized_noop);
    }
    db.delete(Sessions, session["id"].as_str().unwrap())?;
    let local = db.folder(Some(id), &json!({"locationType":"local","path":local_root}))?;
    assert_eq!(local["locationType"], "local");
    assert_eq!(local["path"], local_root);
    assert!(local["sshServerId"].is_null());
    assert_eq!(local["createdAt"], folder["createdAt"]);
    Ok(())
}

#[test]
fn folder_edits_preserve_legacy_paths_with_bound_sessions() -> Result<()> {
    let root = tempdir()?;
    let path = root.path().join("marisa.db");
    let db = Db::open(&path)?;
    let project = db.project(None, &json!({"name":"legacy"}), &ApprovalMode::Ask)?;
    let local = if cfg!(windows) { "C:/work" } else { "/work" };
    let folder = db.folder(
        None,
        &json!({"projectId":project["id"],"alias":"api","path":local,"locationType":"local"}),
    )?;
    let id = folder["id"].as_str().unwrap();
    let legacy_path = format!("{local}/with space ");
    rusqlite::Connection::open(&path)?.execute(
        "UPDATE folders SET doc=json_set(doc, '$.path', ?1, '$.alias', ' api ') WHERE id=?2",
        [&legacy_path, id],
    )?;
    let _session = db.session(
        &json!({"projectId":project["id"],"scope":"folder","folderId":id}),
        None,
    )?;
    let duplicate = db
        .folder(
            None,
            &json!({"projectId":project["id"],"alias":"api","path":local,"locationType":"local"}),
        )
        .unwrap_err();
    assert!(duplicate.to_string().contains("alias already exists"));
    let edited = db.folder(Some(id), &json!({"alias":"api","description":"renamed"}))?;
    assert_eq!(edited["alias"], "api");
    assert_eq!(edited["path"], legacy_path);
    let unchanged = db.folder(Some(id), &json!({"path":legacy_path}))?;
    assert_eq!(unchanged["path"], legacy_path);
    let changed = db
        .folder(Some(id), &json!({"path":legacy_path.trim_end()}))
        .unwrap_err();
    assert!(changed.to_string().contains("bound sessions"));
    Ok(())
}

#[test]
fn folder_paths_preserve_trailing_spaces_and_posix_backslashes() -> Result<()> {
    let root = tempdir()?;
    let db = Db::open(&root.path().join("marisa.db"))?;
    let project = db.project(None, &json!({"name":"paths"}), &ApprovalMode::Ask)?;
    db.server(
        "build",
        false,
        &json!({"name":"Build","host":"example.test","username":"user","authMethod":"key"}),
        false,
        &defaults(),
    )?;
    let local = if cfg!(windows) {
        "C:/work/repo "
    } else {
        "/work/repo "
    };
    let paths = [
        ("ssh", Some("build"), "/home/u/repo ", "/home/u/repo "),
        ("ssh", Some("build"), "/home/u/repo\\///", "/home/u/repo\\"),
        ("ssh", Some("build"), "///", "/"),
        ("local", None, local, local),
        #[cfg(not(windows))]
        ("local", None, "/work/repo\\///", "/work/repo\\"),
    ];
    for (index, (location, server, input, expected)) in paths.into_iter().enumerate() {
        let folder = db.folder(
            None,
            &json!({"projectId":project["id"],"alias":format!("folder-{index}"),
                "locationType":location,"sshServerId":server,"path":input}),
        )?;
        assert_eq!(folder["path"], expected);
    }
    Ok(())
}

#[cfg(windows)]
#[test]
fn local_folder_paths_keep_windows_drive_roots_absolute() -> Result<()> {
    let root = tempdir()?;
    let db = Db::open(&root.path().join("marisa.db"))?;
    let project = db.project(None, &json!({"name":"drives"}), &ApprovalMode::Ask)?;
    for (index, (input, expected)) in [
        (r"C:\", r"C:\"),
        (r"C:\\\", r"C:\"),
        ("C:/", "C:/"),
        ("C:///\\", "C:/"),
    ]
    .into_iter()
    .enumerate()
    {
        let folder = db.folder(
            None,
            &json!({"projectId":project["id"],"alias":format!("drive-{index}"),
                "locationType":"local","path":input}),
        )?;
        assert_eq!(folder["path"], expected);
    }
    assert!(db
        .folder(
            None,
            &json!({"projectId":project["id"],"alias":"relative",
        "locationType":"local","path":"C:"})
        )
        .is_err());
    Ok(())
}

#[test]
fn settings_theme_sidebar_and_notifications_default_and_persist() -> Result<()> {
    let legacy = json!({
        "defaultModel": "anthropic/claude-sonnet-4-5",
        "defaultApprovalMode": "smart",
        "defaultUpstreamProxyMode": "system",
        "defaultUpstreamProxyUrl": "",
        "sidecarIdleTimeoutSec": 1800,
        "remoteBaseDir": "~/.marisa",
        "autoCheckUpdates": true,
        "includePrereleaseUpdates": false
    });
    let parsed: AppSettings = serde_json::from_value(legacy)?;
    assert_eq!(parsed.theme_mode, ThemeMode::Dark);
    assert_eq!(parsed.sidebar_project_mode, SidebarProjectMode::All);
    assert!(parsed.notify_on_approval && parsed.notify_on_completion);

    let root = tempdir()?;
    let app_dir = root.path().join("app");
    let core = coordinator::Core::new(
        app_dir.clone(),
        Path::new(".").into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let initial = core.settings.lock().clone();
    assert_eq!(initial.theme_mode, ThemeMode::Dark);
    assert_eq!(initial.sidebar_project_mode, SidebarProjectMode::All);
    assert!(initial.notify_on_approval && initial.notify_on_completion);

    let updated = core.update_settings(&json!({
        "themeMode": "light",
        "sidebarProjectMode": "single",
        "notifyOnApproval": false,
        "notifyOnCompletion": false
    }))?;
    assert_eq!(updated.theme_mode, ThemeMode::Light);
    assert_eq!(updated.sidebar_project_mode, SidebarProjectMode::Single);
    assert!(!updated.notify_on_approval && !updated.notify_on_completion);

    drop(core);
    let reopened = coordinator::Core::new(app_dir, Path::new(".").into(), Arc::new(|_, _| Ok(())))?;
    let persisted = reopened.settings.lock().clone();
    assert_eq!(persisted.theme_mode, ThemeMode::Light);
    assert_eq!(persisted.sidebar_project_mode, SidebarProjectMode::Single);
    assert!(!persisted.notify_on_approval && !persisted.notify_on_completion);
    Ok(())
}

#[test]
fn todo_history_prefers_custom_snapshots_and_preserves_tool_details() -> Result<()> {
    let dir = tempdir()?;
    let store = crate::session_store::SessionStore::new(dir.path())?;
    let snapshot =
        |id| json!({"tasks":[{"id":id,"subject":"test","status":"pending"}],"nextId":id+1});
    let tool = |value| json!({"type":"message","message":{"role":"toolResult","toolCallId":"t","toolName":"todo","details":value,"content":"ok"}});
    let custom = |value| json!({"type":"custom","customType":"rpiv-todo-state","data":value});
    assert_eq!(store.todos("new")?.next_id, 1);
    store.append("s", &[json!({"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"t","name":"todo"}]}}).to_string(),
        tool(snapshot(1)).to_string(), tool(snapshot(2)).to_string()])?;
    assert_eq!(json!(store.todos("s")?), snapshot(2));
    let messages = store.messages("s")?;
    assert_eq!(
        messages[0].tool_calls.as_ref().unwrap()[0].details,
        Some(snapshot(2))
    );
    for entry in [
        custom(snapshot(3)),
        custom(snapshot(4)),
        custom(json!({"tasks":[null],"nextId":12})),
        tool(snapshot(8)),
    ] {
        store.append("s", &[entry.to_string()])?;
    }
    assert_eq!(json!(store.todos("s")?), snapshot(4));
    Ok(())
}
