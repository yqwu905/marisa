use super::*;
use anyhow::{anyhow, Result};
use assets::{Asset, Assets};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use hyper::header;
use reqwest::{RequestBuilder, Response};
use std::{
    collections::{BTreeSet, HashSet},
    time::Duration,
};
use tokio::time::timeout;
use tokio_tungstenite::{
    tungstenite::{protocol::Role, Message},
    WebSocketStream,
};

type Socket = WebSocketStream<reqwest::Upgraded>;
fn assets() -> Assets {
    Assets::new(
        Arc::new(|path: &str| {
            let (bytes, mime) = match path {
                "index.html" => ("<head></HEAD><body>Marisa</body>", "text/html"),
                "assets/app.js" => ("sample", "text/javascript"),
                _ => return None,
            };
            Some(Asset {
                bytes: Bytes::from_static(bytes.as_bytes()),
                mime: mime.into(),
            })
        }),
        None,
    )
    .unwrap()
}
fn free_port() -> u16 {
    std::net::TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}
fn config(enabled: bool, port: u16, password: Option<&str>) -> UpdateWebHostConfigInput {
    UpdateWebHostConfigInput {
        enabled,
        listen_addr: " Localhost ".into(),
        port,
        password: password.map(str::to_owned),
    }
}
struct Fixture {
    host: Arc<WebHostManager>,
    dir: tempfile::TempDir,
    client: reqwest::Client,
    base: String,
    port: u16,
}
impl Fixture {
    async fn new(password: Option<&str>) -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let hub = EventHub::new();
        let core = Core::new(
            dir.path().join("app"),
            dir.path().into(),
            hub.events(Arc::new(|_, _| Ok(()))),
        )?;
        // The Windows system vault is shared by OS account, including across test processes.
        let credential_key = format!("web-host-test-{}", uuid::Uuid::new_v4());
        let host = WebHostManager::with_credential_key(core, hub, assets(), credential_key);
        let port = free_port();
        let status = host.configure(config(true, port, password)).await?;
        let base = status.urls[0].clone();
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()?;
        Ok(Self {
            host,
            dir,
            client,
            base,
            port,
        })
    }
    fn post(&self, path: &str, data: Value) -> RequestBuilder {
        self.client
            .post(format!("{}{path}", self.base))
            .header("X-Marisa-Client", "web")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ORIGIN, &self.base)
            .body(data.to_string())
    }
    async fn login(&self, password: &str) -> Result<String> {
        let r = self
            .post("/api/auth/login", json!({"password":password}))
            .send()
            .await?;
        assert_eq!(r.status(), 200);
        let value = r.headers()[header::SET_COOKIE].to_str()?.to_owned();
        assert!(value.ends_with("; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800"));
        assert_eq!(parse(r).await?["authenticated"], true);
        Ok(value.split(';').next().unwrap().to_owned())
    }
    fn invoke(&self, command: &str, args: Value) -> RequestBuilder {
        self.post("/api/invoke", json!({"command":command,"args":args}))
    }
    fn upgrade(&self) -> RequestBuilder {
        self.client
            .get(format!("{}/api/ws", self.base))
            .header(header::UPGRADE, "websocket")
            .header(header::CONNECTION, "Upgrade")
            .header(header::SEC_WEBSOCKET_VERSION, "13")
            .header(header::SEC_WEBSOCKET_KEY, "dGhlIHNhbXBsZSBub25jZQ==")
    }
    async fn socket(&self, cookie: Option<&str>) -> Result<(Socket, String)> {
        let mut req = self.upgrade().header(header::ORIGIN, &self.base);
        if let Some(cookie) = cookie {
            req = req.header(header::COOKIE, cookie);
        }
        let response = req.send().await?;
        assert_eq!(response.status(), 101);
        assert_eq!(
            response.headers()[header::SEC_WEBSOCKET_ACCEPT],
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        let mut ws =
            WebSocketStream::from_raw_socket(response.upgrade().await?, Role::Client, None).await;
        let first = next_frame(&mut ws).await?;
        assert_eq!(first["type"], "connected");
        Ok((ws, first["clientId"].as_str().unwrap().into()))
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.host.core.vault.set(&self.host.credential_key, None);
    }
}
async fn parse(response: Response) -> Result<Value> {
    Ok(serde_json::from_slice(&response.bytes().await?)?)
}
async fn next_frame(ws: &mut Socket) -> Result<Value> {
    timeout(Duration::from_secs(5), async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(s))) => return Ok(serde_json::from_str(&s)?),
                Some(Ok(Message::Ping(_))) => continue,
                other => return Err(anyhow!("unexpected WS frame {other:?}")),
            }
        }
    })
    .await?
}
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for ch in chars.by_ref() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    let mut prev_esc = false;
                    for ch in chars.by_ref() {
                        if ch == '\x07' || (prev_esc && ch == '\\') {
                            break;
                        }
                        prev_esc = ch == '\x1b';
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
            continue;
        }
        out.push(c);
    }
    out
}

#[tokio::test]
async fn anonymous_http_static_and_invoke_contract() -> Result<()> {
    let f = Fixture::new(None).await?;
    let res = f
        .client
        .get(format!("{}/api/auth/status", f.base))
        .send()
        .await?;
    assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(
        parse(res).await?,
        json!({"authenticated":true,"passwordRequired":false,"version":env!("CARGO_PKG_VERSION")})
    );
    let foreign = f
        .client
        .get(format!("{}/api/auth/status", f.base))
        .header(header::HOST, "untrusted.example")
        .send()
        .await?;
    assert_eq!(foreign.status(), 403);
    for path in ["/", "/project/workspace"] {
        let res = f.client.get(format!("{}{path}", f.base)).send().await?;
        assert_eq!(res.status(), 200);
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-cache");
        assert_eq!(res.headers()["x-frame-options"], "DENY");
        let csp = res.headers()["content-security-policy"].to_str()?;
        assert!(csp.contains(&format!(
            "connect-src 'self' ws://127.0.0.1:{0} wss://127.0.0.1:{0};",
            f.port
        )));
        assert!(csp.ends_with("script-src 'self'"));
        let html = res.text().await?;
        assert!(html.contains(r#"<meta name="marisa-web-host" content="1"></HEAD>"#));
        let head = f.client.head(format!("{}{path}", f.base)).send().await?;
        assert_eq!(
            head.headers()[header::CONTENT_LENGTH].to_str()?,
            html.len().to_string()
        );
        assert!(head.bytes().await?.is_empty());
    }
    let js = f
        .client
        .get(format!("{}/assets/app.js", f.base))
        .send()
        .await?;
    assert!(js.headers()[header::CACHE_CONTROL]
        .to_str()?
        .contains("immutable"));
    for raw in [
        "/%2e%2e%2fsecret",
        "/bad%5cfile",
        "/bad%00file",
        "/a//b",
        "/%252e%252e/secret",
    ] {
        let res = f.client.get(format!("{}{raw}", f.base)).send().await?;
        assert_eq!(res.status(), 400, "{raw}");
    }
    for command in [
        "get_web_host_status",
        "save_web_host_config",
        "install_update",
        "download_update",
        "cancel_update_download",
        "open_update_release_page",
        "open_external_url",
    ] {
        let r = f.invoke(command, json!({})).send().await?;
        assert_eq!(r.status(), 403);
        assert_eq!(parse(r).await?["error"], "该操作仅支持在桌面端执行");
    }
    let r = f.invoke("future_command", json!({})).send().await?;
    assert_eq!(r.status(), 404);
    assert_eq!(parse(r).await?["error"], "Unknown command: future_command");
    for (cmd, data) in [
        ("list_projects", json!([])),
        ("get_pending_notification_click", Value::Null),
        ("ack_notification_click", json!(true)),
    ] {
        assert_eq!(
            parse(f.invoke(cmd, json!({})).send().await?).await?,
            json!({"ok":true,"data":data})
        );
    }
    let r = f
        .invoke(
            "update_settings",
            json!({"settings":{"webHostEnabled":false}}),
        )
        .send()
        .await?;
    assert_eq!(r.status(), 200);
    assert_eq!(parse(r).await?["ok"], false);
    assert!(f.host.status().running && f.host.status().enabled);
    for path in ["/api/auth/login", "/api/auth/logout", "/api/invoke"] {
        let url = format!("{}{path}", f.base);
        assert_eq!(f.client.post(&url).send().await?.status(), 403);
        let r = f
            .client
            .post(&url)
            .header("X-Marisa-Client", "web")
            .header(header::ORIGIN, "https://other.test")
            .send()
            .await?;
        assert_eq!(r.status(), 403);
        assert!(!r
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
    }
    assert_eq!(f.upgrade().send().await?.status(), 403);
    assert_eq!(
        f.upgrade()
            .header(header::ORIGIN, "http://other.test")
            .send()
            .await?
            .status(),
        403
    );
    assert_eq!(
        f.post("/api/auth/login", json!({"password":"a".repeat(4096)}))
            .send()
            .await?
            .status(),
        413
    );
    let oversized = f
        .client
        .post(format!("{}/api/invoke", f.base))
        .header("X-Marisa-Client", "web")
        .body(vec![b' '; 16 * 1024 * 1024 + 1])
        .send()
        .await?;
    assert_eq!(oversized.status(), 413);
    f.host.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn password_rotation_logout_and_rate_limiting() -> Result<()> {
    let f = Fixture::new(None).await?;
    let (mut anonymous, _) = f.socket(None).await?;
    f.host
        .configure(config(true, f.port, Some("first-secret")))
        .await?;
    assert_eq!(next_frame(&mut anonymous).await?["type"], "auth_revoked");
    assert_eq!(
        f.upgrade()
            .header(header::ORIGIN, &f.base)
            .send()
            .await?
            .status(),
        401
    );
    assert_eq!(
        f.invoke("list_projects", json!({})).send().await?.status(),
        401
    );
    let first = f.login("first-secret").await?;
    let (mut old, _) = f.socket(Some(&first)).await?;
    f.host
        .configure(config(true, f.port, Some("second-secret")))
        .await?;
    assert_eq!(next_frame(&mut old).await?["type"], "auth_revoked");
    assert_eq!(
        f.invoke("get_settings", json!({}))
            .header(header::COOKIE, &first)
            .send()
            .await?
            .status(),
        401
    );
    let disk = std::fs::read_to_string(f.host.core.root.join("settings.json"))?;
    assert!(!disk.contains("secret") && !disk.contains("pbkdf2"));
    let second = f.login("second-secret").await?;
    let (mut ws, _) = f.socket(Some(&second)).await?;
    let (mut other_tab, _) = f.socket(Some(&second)).await?;
    let other = f.login("second-secret").await?;
    let res = f
        .post("/api/auth/logout", json!({}))
        .header(header::COOKIE, &second)
        .send()
        .await?;
    assert_eq!(res.headers()[header::SET_COOKIE], auth::CLEAR_COOKIE);
    for socket in [&mut ws, &mut other_tab] {
        assert_eq!(next_frame(socket).await?["type"], "auth_revoked");
    }
    assert_eq!(
        f.invoke("get_settings", json!({}))
            .header(header::COOKIE, other)
            .send()
            .await?
            .status(),
        200
    );
    for attempt in 1..=11 {
        let r = f
            .post("/api/auth/login", json!({"password":"wrong"}))
            .send()
            .await?;
        if attempt < 10 {
            assert_eq!(r.status(), 401);
            assert_eq!(parse(r).await?["error"], "密码错误");
        } else {
            assert_eq!(r.status(), 429);
            assert!(r.headers()[header::RETRY_AFTER].to_str()?.parse::<u64>()? > 0);
        }
    }
    assert_eq!(
        f.post("/api/auth/login", json!({"password":"second-secret"}))
            .send()
            .await?
            .status(),
        429
    );
    f.host.configure(config(true, f.port, Some(""))).await?;
    let r = f.invoke("get_settings", json!({})).send().await?;
    assert_eq!(r.status(), 200);
    assert_eq!(f.host.core.vault.read(&f.host.credential_key)?, None);
    f.host.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn fork_session_dispatch_returns_created_session_and_emits_project_change() -> Result<()> {
    let f = Fixture::new(None).await?;
    let core = &f.host.core;
    let project = core.db.project(
        None,
        &json!({"name":"Test"}),
        &crate::models::ApprovalMode::Ask,
    )?;
    let source = core
        .db
        .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
    core.history.append(source["id"].as_str().unwrap(), &[json!({"type":"message","id":"reply","message":{"role":"assistant","content":"answer"}}).to_string()])?;
    let (mut ws, _) = f.socket(None).await?;
    let result = parse(
        f.invoke(
            "fork_session",
            json!({"input":{"sourceSessionId":source["id"],"messageId":"reply"}}),
        )
        .send()
        .await?,
    )
    .await?;
    assert_eq!(result["ok"], true, "{result}");
    assert_ne!(result["data"]["id"], source["id"]);
    assert_eq!(result["data"]["titleSource"], "auto");
    assert_eq!(
        next_frame(&mut ws).await?,
        json!({"type":"event","event":"marisa://state-changed","payload":{"scope":"sessions","projectId":project["id"]}})
    );
    Ok(())
}

#[tokio::test]
async fn archive_dispatch_returns_session_and_broadcasts_each_change() -> Result<()> {
    let f = Fixture::new(None).await?;
    let db = &f.host.core.db;
    let project = db.project(
        None,
        &json!({"name":"Test"}),
        &crate::models::ApprovalMode::Ask,
    )?;
    let session = db.session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
    let (mut ws, _) = f.socket(None).await?;
    for archived in [true, false] {
        let result = parse(
            f.invoke(
                "set_session_archived",
                json!({"sessionId":session["id"],"archived":archived}),
            )
            .send()
            .await?,
        )
        .await?;
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["data"]["id"], session["id"]);
        assert_eq!(result["data"]["archivedAt"].is_string(), archived);
        assert_eq!(
            next_frame(&mut ws).await?,
            json!({"type":"event","event":"marisa://state-changed","payload":{"scope":"sessions","projectId":project["id"]}})
        );
    }
    Ok(())
}

#[tokio::test]
async fn mutations_and_terminal_lifetime_follow_the_socket() -> Result<()> {
    let f = Fixture::new(Some("test")).await?;
    let cookie = f.login("test").await?;
    let (mut ws, client_id) = f.socket(Some(&cookie)).await?;
    assert_eq!(f.host.status().connected_clients, 1);
    (f.host.core.events())("marisa://notification-clicked", json!({}))?;
    let project = parse(
        f.invoke("create_project", json!({"input":{"name":"web project"}}))
            .header(header::COOKIE, &cookie)
            .send()
            .await?,
    )
    .await?["data"]
        .clone();
    assert!(project["id"].is_string());
    assert_eq!(
        next_frame(&mut ws).await?,
        json!({"type":"event","event":"marisa://state-changed","payload":{"scope":"projects","projectId":project["id"]}})
    );
    let parent = f
        .host
        .core
        .db
        .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
    let save_config = |args: Value| {
        f.invoke("update_session_config", args)
            .header(header::COOKIE, &cookie)
    };
    let initial = parse(
        save_config(json!({"sessionId":parent["id"],"model":"demo","thinkingLevel":"high"}))
            .send()
            .await?,
    )
    .await?;
    assert_eq!(initial["data"]["model"], "demo");
    let partial = parse(
        save_config(json!({"sessionId":parent["id"],"thinkingLevel":null,"title":"ignore"}))
            .send()
            .await?,
    )
    .await?;
    assert!(partial["data"]["thinkingLevel"].is_null());
    assert_eq!(partial["data"]["model"], "demo");
    assert_ne!(partial["data"]["title"], "ignore");
    let child = f.host.core.db.session(
        &json!({"projectId":project["id"],"scope":"project","sessionKind":"side_chat"}),
        parent["id"].as_str(),
    )?;
    for cmd in ["delete_session", "send_session_prompt", "compact_session"] {
        let r = f
            .invoke(
                cmd,
                json!({"sessionId":child["id"],"expectedParentSessionId":null,"text":"test"}),
            )
            .header(header::COOKIE, &cookie)
            .send()
            .await?;
        assert!(parse(r).await?["error"]
            .as_str()
            .unwrap()
            .contains("Session role changed"));
    }
    let omitted = f
        .invoke(
            "send_session_prompt",
            json!({"sessionId":child["id"],"text":"test","streamingBehavior":"invalid"}),
        )
        .header(header::COOKIE, &cookie)
        .send()
        .await?;
    assert!(parse(omitted).await?["error"]
        .as_str()
        .unwrap()
        .contains("streaming behavior"));
    let r = f
        .invoke("delete_session", json!({"sessionId":child["id"]}))
        .header(header::COOKIE, &cookie)
        .send()
        .await?;
    assert_eq!(parse(r).await?["data"]["deleted"], true);
    let folder=f.host.core.db.folder(None,&json!({"projectId":project["id"],"alias":"tmp","locationType":"local","path":f.dir.path()}))?;
    let different = f.login("test").await?;
    let args = json!({"folderId":folder["id"],"cols":80,"rows":24});
    let open = |cookie: &str| {
        f.invoke("open_terminal", args.clone())
            .header(header::COOKIE, cookie)
            .header("X-Marisa-Web-Client-Id", &client_id)
    };
    assert_eq!(parse(open(&different).send().await?).await?["ok"], false);
    let r = parse(open(&cookie).send().await?).await?;
    let terminal = r["data"]["id"]
        .as_str()
        .with_context(|| format!("PTY open failed: {r}"))?;
    assert_eq!(f.host.core.active_work_count(), 1);
    let result: Result<()> = async {
        for msg in [
            json!({"type":"terminal_resize","terminalId":terminal,"cols":95,"rows":32}),
            json!({"type":"terminal_write","terminalId":terminal,"data":"echo marisa-ws-pty\r"}),
        ] {
            ws.send(Message::text(msg.to_string())).await?;
        }
        timeout(Duration::from_secs(15), async {
            let mut output = String::new();
            let mut answered_dsr = false;
            loop {
                let msg = next_frame(&mut ws).await?;
                if msg["event"] == "marisa://terminal-output"
                    && msg["payload"]["terminalId"] == terminal
                {
                    if let Some(data) = msg["payload"]["data"].as_str() {
                        output.push_str(data);
                        if !answered_dsr && output.contains("\x1b[6n") {
                            answered_dsr = true;
                            for reply in ["\x1b[1;1R", "echo marisa-ws-pty\r"] {
                                ws.send(Message::text(
                                    json!({"type":"terminal_write","terminalId":terminal,"data":reply})
                                        .to_string(),
                                ))
                                .await?;
                            }
                        }
                        if strip_ansi(&output).contains("marisa-ws-pty") {
                            break;
                        }
                    }
                }
            }
            Ok::<(), anyhow::Error>(())
        })
        .await??;
        let _ = timeout(Duration::from_secs(5), ws.close(None)).await;
        timeout(Duration::from_secs(5), async {
            while f.host.status().connected_clients != 0 || f.host.core.active_work_count() != 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await?;
        anyhow::ensure!(!f.host.core.close_terminal(terminal).await?);
        Ok(())
    }
    .await;
    f.host.shutdown().await;
    result
}

#[tokio::test]
async fn logout_reclaims_terminal_and_preserves_another_login() -> Result<()> {
    let f = Fixture::new(Some("local-test")).await?;
    let cookie = f.login("local-test").await?;
    let (mut ws, client_id) = f.socket(Some(&cookie)).await?;
    let other_cookie = f.login("local-test").await?;
    let (mut other_ws, _) = f.socket(Some(&other_cookie)).await?;
    let project = f.host.core.db.project(
        None,
        &json!({"name":"logout-test"}),
        &crate::models::ApprovalMode::Ask,
    )?;
    let folder = f.host.core.db.folder(None,&json!({"projectId":project["id"],"alias":"tmp","locationType":"local","path":f.dir.path()}))?;
    let result = parse(
        f.invoke(
            "open_terminal",
            json!({"folderId":folder["id"],"cols":80,"rows":25}),
        )
        .header(header::COOKIE, &cookie)
        .header("X-Marisa-Web-Client-Id", client_id)
        .send()
        .await?,
    )
    .await?;
    assert_eq!(result["ok"], true);
    assert_eq!(f.host.core.active_work_count(), 1);
    f.post("/api/auth/logout", json!({}))
        .header(header::COOKIE, &cookie)
        .send()
        .await?
        .error_for_status()?;
    timeout(Duration::from_secs(5), async {
        while next_frame(&mut ws).await?["type"] != "auth_revoked" {}
        while f.host.core.active_work_count() != 0 || f.host.status().connected_clients != 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    other_ws.close(None).await?;
    f.host.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn slow_subscriber_receives_resync_before_replay() -> Result<()> {
    let f = Fixture::new(None).await?;
    let folder = f.folder()?;
    let (mut ws, client) = f.socket(None).await?;
    let mut probe = f.host.hub.0.subscribe();
    let result: Result<()> = async {
        let exited = f
            .invoke(
                "open_terminal",
                json!({"folderId": folder, "cols": 80, "rows": 24}),
            )
            .header("X-Marisa-Web-Client-Id", &client)
            .send()
            .await?;
        anyhow::ensure!(exited.headers()["x-marisa-resync-seq"] == "0");
        let exited_id = parse(exited).await?["data"]["id"]
            .as_str()
            .context("missing exited terminal id")?
            .to_owned();
        let live = f
            .invoke(
                "open_terminal",
                json!({"folderId": folder, "cols": 80, "rows": 24}),
            )
            .header("X-Marisa-Web-Client-Id", &client)
            .send()
            .await?;
        anyhow::ensure!(live.headers()["x-marisa-resync-seq"] == "0");
        let live_id = parse(live).await?["data"]["id"]
            .as_str()
            .context("missing live terminal id")?
            .to_owned();

        // Wait for the shell to finish startup (and answer Windows ConPTY's
        // initial cursor query if emitted) before exiting without yielding.
        let mut boot_output = String::new();
        let mut answered_dsr = false;
        let _ = timeout(Duration::from_secs(10), async {
            while let Ok(ev) = probe.recv().await {
                if ev.name != "marisa://terminal-output" || ev.payload["terminalId"] != exited_id {
                    continue;
                }
                if let Some(data) = ev.payload["data"].as_str() {
                    boot_output.push_str(data);
                    if !answered_dsr && boot_output.contains("\x1b[6n") {
                        answered_dsr = true;
                        let _ = f
                            .host
                            .core
                            .write_terminal(&exited_id, "\x1b[1;1R".into())
                            .await;
                        continue;
                    }
                    if !strip_ansi(&boot_output).trim().is_empty() {
                        break;
                    }
                }
            }
        })
        .await;

        // Exit the first terminal without yielding to the current-thread runtime,
        // then overflow the broadcast buffer so its terminal-closed event is
        // evicted before the WebSocket task consumes it.
        f.host
            .core
            .write_terminal(&exited_id, "exit\r".into())
            .await?;
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        let mut saw_closed = false;
        while std::time::Instant::now() < deadline {
            match probe.try_recv() {
                Ok(ev)
                    if ev.name == "marisa://terminal-closed"
                        && ev.payload["terminalId"] == exited_id =>
                {
                    saw_closed = true;
                    break;
                }
                Ok(_) => continue,
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(err) => return Err(err.into()),
            }
        }
        anyhow::ensure!(saw_closed, "expected PTY to emit terminal-closed");
        anyhow::ensure!(!f.host.core.has_terminal(&exited_id));
        anyhow::ensure!(
            f.host
                .state
                .lock()
                .clients
                .get(&client)
                .context("missing client")?
                .terminals
                .contains_key(&exited_id),
            "WS task should not have consumed terminal-closed before lag burst"
        );

        for i in 0..2200 {
            (f.host.core.events())("marisa://test", json!(i))?;
        }
        let resync = timeout(Duration::from_secs(5), async {
            loop {
                let frame = next_frame(&mut ws).await?;
                if frame["type"] == "event"
                    && frame["event"] == "marisa://terminal-closed"
                    && frame["payload"]["terminalId"] == exited_id
                {
                    anyhow::bail!("terminal-closed should have been dropped by broadcast lag");
                }
                if frame["type"] == "resync" {
                    return Ok(frame);
                }
            }
        })
        .await??;
        assert_eq!(resync["resyncSeq"], 1);
        let active: Vec<&str> = resync["activeTerminalIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert!(!active.contains(&exited_id.as_str()));
        assert!(active.contains(&live_id.as_str()));
        assert!(
            !f.host
                .state
                .lock()
                .clients
                .get(&client)
                .unwrap()
                .terminals
                .contains_key(&exited_id),
            "resync should prune exited terminal from client ownership"
        );
        let after_resync = f
            .invoke(
                "open_terminal",
                json!({"folderId": folder, "cols": 80, "rows": 24}),
            )
            .header("X-Marisa-Web-Client-Id", &client)
            .send()
            .await?;
        assert_eq!(after_resync.headers()["x-marisa-resync-seq"], "1");
        assert_eq!(parse(after_resync).await?["ok"], true);
        Ok(())
    }
    .await;

    drop(ws);
    f.host.shutdown().await;
    result
}

#[tokio::test]
async fn hot_rebind_failure_preserves_configuration_and_stop_releases_port() -> Result<()> {
    let f = Fixture::new(None).await?;
    let occupied = TcpListener::bind(("127.0.0.1", 0)).await?;
    assert!(f
        .host
        .configure(config(true, occupied.local_addr()?.port(), Some("unused")))
        .await
        .is_err());
    let unchanged = f.host.status();
    assert_eq!(unchanged.port, f.port);
    assert!(unchanged.running && !unchanged.has_password && unchanged.last_error.is_some());
    let (mut ws, _) = f.socket(None).await?;
    let port = free_port();
    let next = f.host.configure(config(true, port, None)).await?;
    assert_eq!(
        next.bound_addr.as_deref(),
        Some(format!("127.0.0.1:{port}").as_str())
    );
    assert!(next.last_error.is_none());
    assert_eq!(next_frame(&mut ws).await?["type"], "auth_revoked");
    let _old = TcpListener::bind(("127.0.0.1", f.port)).await?;
    assert_eq!(
        f.client
            .get(format!("{}/api/auth/status", next.urls[0]))
            .send()
            .await?
            .status(),
        200
    );
    f.host.shutdown().await;
    let status = f.host.status();
    assert!(status.enabled && !status.running);
    f.host.start_if_enabled().await;
    assert!(f.host.status().running);
    f.host.configure(config(false, port, None)).await?;
    let _released = TcpListener::bind(("127.0.0.1", port)).await?;
    assert!(!f.host.status().enabled);
    Ok(())
}

#[tokio::test]
async fn saved_host_starts_with_its_vault_credential() -> Result<()> {
    let f = Fixture::new(Some("persisted")).await?;
    f.host.shutdown().await;
    let hub = EventHub::new();
    let core = Core::new(
        f.host.core.root.clone(),
        f.dir.path().into(),
        hub.events(Arc::new(|_, _| Ok(()))),
    )?;
    let reopened =
        WebHostManager::with_credential_key(core, hub, assets(), f.host.credential_key.clone());
    reopened.start_if_enabled().await;
    let status = reopened.status();
    assert!(status.enabled && status.running && status.has_password);
    assert_eq!(
        f.invoke("get_settings", json!({})).send().await?.status(),
        401
    );
    let cookie = f.login("persisted").await?;
    assert_eq!(
        f.invoke("get_settings", json!({}))
            .header(header::COOKIE, cookie)
            .send()
            .await?
            .status(),
        200
    );
    reopened.shutdown().await;
    Ok(())
}

#[test]
fn legacy_settings_and_ip_literals() -> Result<()> {
    let mut old = json!(crate::coordinator::defaults());
    for key in ["webHostPort", "webHostEnabled", "webHostListenAddr"] {
        old.as_object_mut().unwrap().remove(key);
    }
    let s: crate::models::AppSettings = serde_json::from_value(old)?;
    assert!(!s.web_host_enabled);
    assert_eq!(
        (s.web_host_listen_addr.as_str(), s.web_host_port),
        ("127.0.0.1", 14200)
    );
    assert!(net::parse_listen_addr("").is_err());
    assert!(net::parse_listen_addr("example.org").is_err());
    assert_eq!(net::parse_listen_addr(" LOCALhost ")?.0, "127.0.0.1");
    for (addr, url) in [
        ("192.0.2.1:42", "http://192.0.2.1:42"),
        ("[2001:db8::2]:42", "http://[2001:db8::2]:42"),
        ("[::]:42", "http://[::1]:42"),
        ("0.0.0.0:42", "http://127.0.0.1:42"),
    ] {
        assert_eq!(net::build_accessible_urls(addr.parse()?)[0], url);
    }
    Ok(())
}

#[test]
fn web_dispatch_covers_the_registered_desktop_commands() {
    let registered: BTreeSet<_> = crate::COMMANDS.iter().map(|s| s.to_string()).collect();
    let code = include_str!("dispatch.rs");
    let mut dispatched = BTreeSet::new();
    let arms = regex::Regex::new(r#"(?m)^\s*("[a-z_]+"(?:\s*\|\s*"[a-z_]+")*)\s*=>"#).unwrap();
    let names = regex::Regex::new(r#""([a-z_]+)""#).unwrap();
    for arm in arms.captures_iter(code) {
        for name in names.captures_iter(&arm[1]) {
            dispatched.insert(name[1].to_owned());
        }
    }

    assert_eq!(registered, dispatched);
}

#[cfg(debug_assertions)]
#[tokio::test]
async fn development_proxy_preserves_query_head_and_embedded_fallback() -> Result<()> {
    use http_body_util::BodyExt;
    use hyper::{server::conn::http1, service::service_fn, Method, StatusCode};
    let dev = TcpListener::bind(("127.0.0.1", 0)).await?;
    let addr = dev.local_addr()?;
    let proxy = Assets::new(
        Arc::new(|_: &str| {
            Some(Asset {
                mime: "text/html".into(),
                bytes: Bytes::from_static(b"<head></head>fallback"),
            })
        }),
        Some(format!("http://localhost:{}", addr.port()).parse()?),
    )?;
    let backend = tokio::spawn(async move {
        for _ in 0..2 {
            let (stream, _) = dev.accept().await.unwrap();
            http1::Builder::new()
                .keep_alive(false)
                .serve_connection(
                    hyper_util::rt::TokioIo::new(stream),
                    service_fn(
                        move |req: hyper::Request<hyper::body::Incoming>| async move {
                            assert_eq!(
                                req.headers()[header::HOST].to_str().unwrap(),
                                addr.to_string()
                            );
                            assert_eq!(req.uri().to_string(), "/@vite/client?v=123");
                            Ok::<_, std::convert::Infallible>(
                                hyper::Response::builder()
                                    .header(header::CONTENT_TYPE, "text/javascript")
                                    .header(header::CONTENT_LENGTH, "4")
                                    .body(http_body_util::Full::new(
                                        if req.method() == Method::HEAD {
                                            Bytes::new()
                                        } else {
                                            Bytes::from_static(b"vite")
                                        },
                                    ))
                                    .unwrap(),
                            )
                        },
                    ),
                )
                .await
                .unwrap();
        }
    });
    for path in ["/__open-in-editor", "/src-tauri/Cargo.toml", "/.git/config"] {
        assert_eq!(
            proxy
                .serve(&Method::GET, &path.parse()?, None)
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
    }
    let uri = "/@vite/client?v=123".parse()?;
    let res = proxy.serve(&Method::GET, &uri, None).await;
    assert_eq!(res.into_body().collect().await?.to_bytes(), "vite");
    let res = proxy.serve(&Method::HEAD, &uri, None).await;
    assert_eq!(res.headers()[header::CONTENT_LENGTH], "4");
    assert!(res.into_body().collect().await?.to_bytes().is_empty());
    backend.await?;
    let fallback = proxy.serve(&Method::GET, &"/".parse()?, None).await;
    assert_eq!(fallback.status(), StatusCode::OK);
    assert!(
        std::str::from_utf8(&fallback.into_body().collect().await?.to_bytes())?
            .contains("fallback")
    );
    Ok(())
}

impl Fixture {
    fn folder(&self) -> Result<String> {
        let project = self.host.core.db.project(
            None,
            &json!({"name":"PTY"}),
            &crate::models::ApprovalMode::Ask,
        )?;
        let folder = self.host.core.db.folder(None,&json!({"projectId":project["id"],"alias":"tmp","locationType":"local","path":self.dir.path()}))?;
        Ok(crate::db::field(&folder, "id")?.to_owned())
    }

    async fn terminal(&self, folder: &str, cookie: &str, client: &str) -> Result<String> {
        let reply = parse(
            self.invoke(
                "open_terminal",
                json!({"folderId":folder, "cols":80, "rows":24}),
            )
            .header(header::COOKIE, cookie)
            .header("X-Marisa-Web-Client-Id", client)
            .send()
            .await?,
        )
        .await?;
        Ok(reply["data"]["id"]
            .as_str()
            .with_context(|| format!("opening PTY: {reply}"))?
            .to_owned())
    }
}

#[tokio::test]
async fn terminal_streams_match_source_only_on_the_owning_socket() -> Result<()> {
    let f = Fixture::new(Some("pty")).await?;
    let folder = f.folder()?;
    let cookie = f.login("pty").await?;
    let other = f.login("pty").await?;
    let mut source = f.host.hub.0.subscribe();
    let mut sockets = Vec::new();
    for grant in [&cookie, &cookie, &other] {
        sockets.push((f.socket(Some(grant)).await?, grant));
    }

    let result: Result<()> = async {
        let desktop = f
            .host
            .core
            .open_terminal(crate::db::id(), &folder, 80, 24)
            .await?;
        let mut web = Vec::new();
        for ((_, client), grant) in &sockets {
            web.push(f.terminal(&folder, grant, client).await?);
        }
        let all_ids: Vec<String> = web.iter().cloned().chain([desktop.id.clone()]).collect();
        // Record every source frame, including the prompt and the final close. A
        // common marker then delimits the same interval on all three real sockets.
        let mut expected: HashMap<String, Vec<Value>> = HashMap::new();
        let mut seen_output: HashMap<String, String> = HashMap::new();
        let mut dsr_answered = HashSet::new();
        let mut sent_commands = HashSet::new();
        let mut closed = HashSet::new();

        // Wait briefly for each shell to print its initial prompt (and reply to
        // Windows ConPTY's initial cursor query if emitted) before writing.
        let _ = timeout(Duration::from_secs(5), async {
            while sent_commands.len() < all_ids.len() {
                let event = source.recv().await?;
                if !matches!(
                    event.name.as_str(),
                    "marisa://terminal-output" | "marisa://terminal-closed"
                ) {
                    continue;
                }
                let id = event.payload["terminalId"]
                    .as_str()
                    .context("missing terminalId")?
                    .to_owned();
                expected
                    .entry(id.clone())
                    .or_default()
                    .push(json!({"type":"event", "event":event.name, "payload":event.payload}));
                if event.name == "marisa://terminal-closed" {
                    closed.insert(id.clone());
                    sent_commands.insert(id);
                    continue;
                }
                if let Some(data) = event.payload["data"].as_str() {
                    let buf = seen_output.entry(id.clone()).or_default();
                    buf.push_str(data);
                    if !dsr_answered.contains(&id) && buf.contains("\x1b[6n") {
                        dsr_answered.insert(id.clone());
                        let _ = f.host.core.write_terminal(&id, "\x1b[1;1R".into()).await;
                        continue;
                    }
                    if !sent_commands.contains(&id) && !strip_ansi(buf).trim().is_empty() {
                        sent_commands.insert(id.clone());
                        f.host
                            .core
                            .write_terminal(&id, format!("echo {id}\r"))
                            .await?;
                        f.host.core.write_terminal(&id, "exit\r".into()).await?;
                    }
                }
            }
            Ok::<_, anyhow::Error>(())
        })
        .await;

        for id in &all_ids {
            if sent_commands.insert(id.clone()) {
                f.host
                    .core
                    .write_terminal(id, format!("echo {id}\r"))
                    .await?;
                f.host.core.write_terminal(id, "exit\r".into()).await?;
            }
        }

        timeout(Duration::from_secs(20), async {
            while closed.len() < all_ids.len() {
                let event = source.recv().await?;
                if !matches!(
                    event.name.as_str(),
                    "marisa://terminal-output" | "marisa://terminal-closed"
                ) {
                    continue;
                }
                let id = event.payload["terminalId"]
                    .as_str()
                    .context("missing terminalId")?
                    .to_owned();
                if event.name == "marisa://terminal-closed" {
                    closed.insert(id.clone());
                } else if let Some(data) = event.payload["data"].as_str() {
                    let buf = seen_output.entry(id.clone()).or_default();
                    buf.push_str(data);
                    if !dsr_answered.contains(&id) && buf.contains("\x1b[6n") {
                        dsr_answered.insert(id.clone());
                        let _ = f.host.core.write_terminal(&id, "\x1b[1;1R".into()).await;
                        let _ = f
                            .host
                            .core
                            .write_terminal(&id, format!("echo {id}\r"))
                            .await;
                        let _ = f.host.core.write_terminal(&id, "exit\r".into()).await;
                    }
                }
                expected
                    .entry(id)
                    .or_default()
                    .push(json!({"type":"event", "event":event.name, "payload":event.payload}));
            }
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        (f.host.core.events())("marisa://stream-test-end", Value::Null)?;
        for (((mut socket, _), _), id) in sockets.into_iter().zip(web) {
            let mut got = Vec::new();
            loop {
                let frame = next_frame(&mut socket).await?;
                if frame["event"] == "marisa://stream-test-end" {
                    break;
                }
                got.push(frame);
            }
            anyhow::ensure!(got == expected[&id], "socket frames mismatch for {id}");
            let combined: String = got
                .iter()
                .filter(|v| v["event"] == "marisa://terminal-output")
                .filter_map(|v| v["payload"]["data"].as_str())
                .collect();
            anyhow::ensure!(
                strip_ansi(&combined).contains(&id),
                "missing terminal echo for {id}: {combined:?}"
            );
            let _ = timeout(Duration::from_secs(5), socket.close(None)).await;
        }
        Ok(())
    }
    .await;
    f.host.shutdown().await;
    result
}

#[tokio::test]
async fn relogin_revokes_only_the_cookie_it_replaces() -> Result<()> {
    let f = Fixture::new(Some("test")).await?;
    let old = f.login("test").await?;
    let other = f.login("test").await?;
    let (mut first, _) = f.socket(Some(&old)).await?;
    let (mut tab, _) = f.socket(Some(&old)).await?;
    let (mut independent, _) = f.socket(Some(&other)).await?;
    let res = f
        .post("/api/auth/login", json!({"password":"test"}))
        .header(header::COOKIE, &old)
        .send()
        .await?
        .error_for_status()?;
    let new = res.headers()[header::SET_COOKIE]
        .to_str()?
        .split(';')
        .next()
        .unwrap();
    for socket in [&mut first, &mut tab] {
        assert_eq!(next_frame(socket).await?["type"], "auth_revoked");
        assert!(matches!(
            timeout(Duration::from_secs(2), socket.next()).await?,
            Some(Ok(Message::Close(_))) | None
        ));
    }
    for (cookie, status) in [(old.as_str(), 401), (new, 200), (other.as_str(), 200)] {
        assert_eq!(
            f.invoke("get_settings", json!({}))
                .header(header::COOKIE, cookie)
                .send()
                .await?
                .status(),
            status
        );
    }
    (f.host.core.events())("marisa://still-connected", Value::Null)?;
    assert_eq!(
        next_frame(&mut independent).await?["event"],
        "marisa://still-connected"
    );
    f.host.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn excess_login_is_rejected_while_admitted_requests_are_waiting() -> Result<()> {
    let f = Fixture::new(Some("test")).await?;
    let workers = f.host.login_workers.acquire_many(4).await?;
    let mut waiting = Vec::new();
    for _ in 0..20 {
        waiting.push(tokio::spawn(
            f.post("/api/auth/login", json!({"password":"wrong"}))
                .send(),
        ));
    }
    timeout(Duration::from_secs(3), async {
        while f.host.login_admission.available_permits() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    let excess = timeout(
        Duration::from_secs(2),
        f.post("/api/auth/login", json!({"password":"test"})).send(),
    )
    .await??;
    assert_eq!(excess.status(), 429);
    assert_eq!(excess.headers()[header::RETRY_AFTER], "1");
    drop(workers);
    let mut rejected = 0;
    for task in waiting {
        match task.await??.status().as_u16() {
            429 => rejected += 1,
            401 => (),
            other => panic!("unexpected login response {other}"),
        }
    }
    assert_eq!(rejected, 11);
    f.host.shutdown().await;
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn failed_same_port_wildcard_rebind_keeps_session_socket_and_terminal() -> Result<()> {
    use std::os::fd::AsRawFd;
    let f = Fixture::new(Some("rollback")).await?;
    let cookie = f.login("rollback").await?;
    let (mut socket, client) = f.socket(Some(&cookie)).await?;
    let terminal = f.terminal(&f.folder()?, &cookie, &client).await?;
    // An IPv6-only wildcard occupies the requested port even after the IPv4
    // accept loop has released it, and allows the IPv4 listener to be restored.
    let v6 = tokio::net::TcpSocket::new_v6()?;
    let only_v6: libc::c_int = 1;
    // SAFETY: v6 owns a live socket and the option points to an initialized int.
    let rc = unsafe {
        libc::setsockopt(
            v6.as_raw_fd(),
            libc::IPPROTO_IPV6,
            libc::IPV6_V6ONLY,
            (&only_v6 as *const libc::c_int).cast(),
            std::mem::size_of_val(&only_v6) as _,
        )
    };
    if rc != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    v6.bind(format!("[::]:{}", f.port).parse()?)?;
    let _occupied = v6.listen(1)?;
    let mut change = config(true, f.port, Some("uncommitted"));
    change.listen_addr = "::".into();
    let error = f.host.configure(change).await.unwrap_err();
    assert_eq!(
        f.host.status().bound_addr,
        Some(format!("127.0.0.1:{}", f.port)),
        "{error:#}"
    );
    let (mut fresh, _) = f.socket(Some(&cookie)).await?;
    fresh.close(None).await?;
    socket.send(Message::text(json!({"type":"terminal_write","terminalId":terminal,"data":"printf 'restored-%s\\n' pty\r"}).to_string())).await?;
    let mut output = String::new();
    while !output.contains("restored-pty") {
        let frame = next_frame(&mut socket).await?;
        assert_eq!(frame["type"], "event");
        if frame["event"] == "marisa://terminal-output" {
            assert_eq!(frame["payload"]["terminalId"], terminal);
            output.push_str(frame["payload"]["data"].as_str().unwrap());
        }
    }
    f.host.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn remove_folder_emits_sessions_change_and_unknown_ws_terminal_write_returns_error(
) -> Result<()> {
    let f = Fixture::new(None).await?;
    let folder = f.folder()?;
    let project_id = f.host.core.folder(&folder)?.project_id;
    let session = f.host.core.db.session(
        &json!({"projectId":project_id,"scope":"folder","folderId":folder}),
        None,
    )?;
    let (mut ws, _) = f.socket(None).await?;

    let removed = f
        .invoke("remove_folder", json!({"id": folder}))
        .send()
        .await?;
    assert_eq!(removed.status(), 200);
    let body = parse(removed).await?;
    assert_eq!(body["ok"], true);
    assert_eq!(body["data"]["deletedSessionIds"], json!([session["id"]]));

    let mut scopes = Vec::new();
    while scopes.len() < 2 {
        let frame = next_frame(&mut ws).await?;
        assert_eq!(frame["type"], "event");
        if frame["event"] == "marisa://state-changed" {
            scopes.push(frame["payload"]["scope"].as_str().unwrap().to_owned());
        }
    }
    assert!(scopes.contains(&"folders".to_owned()));
    assert!(scopes.contains(&"sessions".to_owned()));

    ws.send(Message::text(
        json!({"type":"terminal_write","terminalId":"missing-term","data":"ls\n"}).to_string(),
    ))
    .await?;
    let err_frame = next_frame(&mut ws).await?;
    assert_eq!(err_frame["type"], "terminal_error");
    assert_eq!(err_frame["terminalId"], "missing-term");
    assert!(!err_frame["error"].as_str().unwrap().is_empty());

    drop(ws);
    f.host.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn global_agents_settings_create_update_and_clear_the_pi_file() -> Result<()> {
    let f = Fixture::new(None).await?;
    let read = || f.invoke("read_global_agents", json!({})).send();
    let save = |content: &str, expected: &str| {
        f.invoke(
            "save_global_agents",
            json!({"content":content,"expectedContent":expected}),
        )
        .send()
    };
    let path = f.dir.path().join("app").join("pi-agent").join("AGENTS.md");
    assert_eq!(
        parse(read().await?).await?["data"],
        json!({"path":path,"content":""})
    );
    assert!(!path.exists());
    let content = "# 全局指令\n\n  Markdown 保留空白。\n";
    assert_eq!(parse(save(content, "").await?).await?["ok"], true);
    assert_eq!(std::fs::read_to_string(&path)?, content);
    assert_eq!(parse(read().await?).await?["data"]["content"], content);
    assert_eq!(parse(save("stale", "").await?).await?["ok"], false);
    assert_eq!(std::fs::read_to_string(&path)?, content);
    assert_eq!(parse(save("", content).await?).await?["ok"], true);
    assert_eq!(std::fs::read_to_string(&path)?, "");
    f.host.shutdown().await;
    Ok(())
}

async fn invoke(f: &Fixture, command: &str, args: Value) -> Result<Value> {
    let response = parse(f.invoke(command, args).send().await?).await?;
    assert_eq!(response["ok"], true, "{command}: {response}");
    Ok(response["data"].clone())
}

#[tokio::test]
async fn experiments_share_project_data_and_plugin_gating_with_agent_tools() -> Result<()> {
    let f = Fixture::new(None).await?;
    let core = &f.host.core;
    let project = invoke(&f, "create_project", json!({"input":{"name":"Research"}})).await?;
    let pid = &project["id"];
    let session = core
        .db
        .session(&json!({"scope":"project","projectId":pid}), None)?;
    let sid = crate::db::field(&session, "id")?;
    let (peer, mut calls) = crate::coordinator::tests::attach(core, "local");
    let list = json!({"projectId":pid});
    let create = json!({"projectId":pid,"sessionId":sid,"name":"Baseline"});
    let toggle = |enabled: bool| {
        invoke(
            &f,
            "set_plugin_enabled",
            json!({
                "id":crate::plugins::EXPERIMENTS_ID,"enabled":enabled
            }),
        )
    };

    core.open(sid).await?;
    assert_eq!(calls.try_recv()?.1["context"]["experimentsEnabled"], false);
    assert!(peer
        .request("host.experiment.create", create.clone())
        .await
        .is_err());
    assert!(invoke(&f, "list_experiments", list.clone())
        .await?
        .is_null());

    toggle(true).await?;
    assert_eq!(
        timeout(Duration::from_secs(3), calls.recv())
            .await?
            .unwrap()
            .0,
        "session.close"
    );
    core.open(sid).await?;
    assert_eq!(calls.try_recv()?.1["context"]["experimentsEnabled"], true);
    let mut events = f.host.hub.0.subscribe();
    let root = peer
        .request("host.experiment.create", create.clone())
        .await?["experiment"]
        .clone();
    let event = events.try_recv()?;
    assert_eq!(event.name, "marisa://state-changed");
    assert_eq!(
        event.payload,
        json!({"scope":"experiments","projectId":pid})
    );
    assert_eq!(
        invoke(&f, "list_experiments", list.clone()).await?,
        json!([root])
    );
    let child = invoke(
        &f,
        "create_experiment",
        json!({"input":{
            "projectId":pid,"name":"Ablation","parentId":root["id"]
        }}),
    )
    .await?;
    let updated = peer
        .request(
            "host.experiment.update",
            json!({
                "projectId":pid, "sessionId":sid, "experimentIdOrKey":child["key"],
                "patch":{"status":"completed","metrics":{"acc":0.91}}
            }),
        )
        .await?;
    assert_eq!(updated["experiment"]["status"], "completed");
    let query = json!({"projectId":pid,"experimentIdOrKey":child["id"]});
    let edited = invoke(
        &f,
        "update_experiment",
        json!({
            "projectId":pid, "experimentIdOrKey":child["id"], "patch":{"conclusion":"better"}
        }),
    )
    .await?;
    assert_eq!(edited["metrics"]["acc"], 0.91);
    assert_eq!(
        peer.request("host.experiment.get", query.clone()).await?["experiment"],
        edited
    );
    assert_eq!(
        peer.request("host.experiment.list", list.clone()).await?["experiments"],
        json!([root, edited])
    );
    let mut forged = create;
    forged["sessionId"] = json!("unknown");
    assert!(peer
        .request("host.experiment.create", forged)
        .await
        .is_err());

    toggle(false).await?;
    assert!(invoke(&f, "list_experiments", list.clone())
        .await?
        .is_null());
    assert_eq!(
        parse(f.invoke("delete_experiment", query.clone()).send().await?).await?["ok"],
        false
    );
    toggle(true).await?;
    assert_eq!(invoke(&f, "delete_experiment", query).await?, true);
    assert_eq!(invoke(&f, "list_experiments", list).await?, json!([root]));
    f.host.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn plugins_skills_and_mcp_settings_are_available_over_web_ipc() -> Result<()> {
    let f = Fixture::new(None).await?;
    let plugins = invoke(&f, "get_plugins", json!({})).await?;
    let package = std::path::Path::new(plugins["directory"].as_str().unwrap()).join("sample");
    std::fs::create_dir_all(&package)?;
    std::fs::write(
        package.join("plugin.json"),
        r#"{"schemaVersion":1,"id":"sample","name":"Sample","version":"1","mcpServers":{"sample":{"command":"test"}}}"#,
    )?;
    let enabled = invoke(
        &f,
        "set_plugin_enabled",
        json!({"id":"sample","enabled":true}),
    )
    .await?;
    assert_eq!(enabled["plugins"][0]["serverNames"], json!(["sample"]));
    assert_eq!(enabled["plugins"][0]["enabled"], true);
    let skill = invoke(
        &f,
        "create_skill",
        json!({"input":{"name":"sample","description":"fixture","body":"example"}}),
    )
    .await?;
    let id = &skill["id"];
    assert_eq!(
        invoke(&f, "get_skills_overview", json!({})).await?["skills"][0]["name"],
        "sample"
    );
    assert_eq!(
        invoke(&f, "read_skill_content", json!({"id":id})).await?["editable"],
        true
    );
    let updated = invoke(
        &f,
        "update_skill",
        json!({"input":{"id":id,"content":"---\ndescription: modified\n---\ntext"}}),
    )
    .await?;
    assert_eq!(updated["description"], "modified");
    assert_eq!(
        invoke(
            &f,
            "set_skill_enabled",
            json!({"input":{"id":id,"enabled":false}})
        )
        .await?["skills"][0]["enabled"],
        false
    );
    invoke(
        &f,
        "save_skill_extra_paths",
        json!({"input":{"extraPaths":["missing"]}}),
    )
    .await?;
    assert_eq!(invoke(&f, "delete_skill", json!({"id":id})).await?, true);
    assert_eq!(
        invoke(&f, "get_mcp_settings", json!({})).await?["exists"],
        false
    );
    invoke(&f,"save_mcp_server",json!({"input":{"name":"sample","transport":"stdio","command":"cat","enabled":true,"exposure":"direct"}})).await?;
    assert_eq!(
        invoke(
            &f,
            "set_mcp_server_enabled",
            json!({"input":{"name":"sample","enabled":false}})
        )
        .await?["servers"][0]["enabled"],
        false
    );
    invoke(
        &f,
        "import_mcp_json",
        json!({"input":{"mode":"merge","json":"{}"}}),
    )
    .await?;
    let response = parse(
        f.invoke("test_mcp_server", json!({"input":{"name":"missing"}}))
            .send()
            .await?,
    )
    .await?;
    assert_eq!(response["ok"], false);
    assert!(response["error"].as_str().unwrap().contains("服务器不存在"));
    assert_eq!(
        invoke(&f, "delete_mcp_server", json!({"name":"sample"})).await?["servers"],
        json!([])
    );
    f.host.shutdown().await;
    Ok(())
}

/// Run the packaged frontend in Chromium against a disposable Web Host with a
/// real local runtime. The Node test supplies a loopback model and a bare remote.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires pnpm build:desktop, Playwright, Chromium, Git and the Node runtime"]
async fn workbench_browser_smoke() -> Result<()> {
    let dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../dist")
        .canonicalize()?;
    let assets = Assets::new(
        Arc::new(move |name: &str| {
            let path = dist.join(name).canonicalize().ok()?;
            if !path.starts_with(&dist) {
                return None;
            }
            let mime = match path.extension()?.to_str()? {
                "html" => "text/html",
                "js" => "text/javascript",
                "css" => "text/css",
                "svg" => "image/svg+xml",
                "woff2" => "font/woff2",
                "woff" => "font/woff",
                "png" => "image/png",
                _ => "application/octet-stream",
            };
            Some(Asset {
                mime: mime.into(),
                bytes: Bytes::from(std::fs::read(path).ok()?),
            })
        }),
        None,
    )?;
    let tmp = tempfile::tempdir()?;
    let hub = EventHub::new();
    let core = Core::new(
        tmp.path().join("app"),
        tmp.path().into(),
        hub.events(Arc::new(|_, _| Ok(()))),
    )?;
    let model_port = free_port();
    core.update_settings(&json!({"defaultUpstreamProxyMode":"custom",
        "defaultUpstreamProxyUrl":format!("http://127.0.0.1:{model_port}"),"proxyNoProxy":"127.0.0.1,localhost"}))?;
    let model = crate::tests::offline_model(&core, model_port)?;
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    let project = core.db.project(
        None,
        &json!({"name":"Atlas","defaultModel":model}),
        &crate::models::ApprovalMode::Auto,
    )?;
    let pid = &project["id"];
    let folder = core.save_folder(
        None,
        &json!({"projectId":pid,"alias":"source","locationType":"local","path":repo}),
    )?;
    let session=core.db.session(&json!({"projectId":pid,"scope":"folder","folderId":folder["id"],"title":"Smoke main","model":model}),None)?;
    let sid = crate::db::field(&session, "id")?;
    let child=core.db.session(&json!({"projectId":pid,"scope":"subagent","folderId":folder["id"],"title":"Smoke child","model":model}),Some(sid))?;
    core.history.append(crate::db::field(&child,"id")?,&[json!({"type":"message","id":"hit","timestamp":"2026-01-01T12:00:00Z","message":{"role":"user","content":"Nebula 子任务证据"}}).to_string()])?;
    let server = crate::db::id();
    core.db.server(&server,false,&json!({"name":"Example","host":"example.invalid","username":"fixture","authMethod":"key","defaultApprovalMode":"ask"}),false,&core.settings.lock())?;
    core.save_folder(None,&json!({"projectId":pid,"alias":"z-remote","locationType":"ssh","sshServerId":server,"path":"/srv/source"}))?;
    for source in [Value::Null, json!(server)] {
        core.scoped_memory(&json!({"projectId":pid,"serverId":source,"action":"write","path":"demo.md","content":if source.is_null(){"Project note\nAlpha 范围"}else{"Server note\nBeta 范围"}}))?;
    }
    let base = core.root.join("plugins/loopback");
    std::fs::create_dir_all(&base)?;
    for file in ["plugin.json", "adapter.mjs"] {
        std::fs::copy(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../../examples/plugins/loopback")
                .join(file),
            base.join(file),
        )?;
    }
    crate::plugins::set_enabled(&core.root, "loopback", true)?;
    let host = WebHostManager::with_credential_key(
        core.clone(),
        hub,
        assets,
        format!("ui-{}", crate::db::id()),
    );
    let status = host.configure(config(true, free_port(), None)).await?;
    let run = tokio::process::Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../scripts/workbench-smoke.cjs"
        ))
        .env("MARISA_TEST_URL", &status.urls[0])
        .env("MARISA_TEST_DIR", tmp.path())
        .env("MARISA_TEST_PORT", model_port.to_string())
        .kill_on_drop(true)
        .status()
        .await;
    host.shutdown().await;
    core.shutdown().await;
    ensure!(run?.success(), "workbench UI verification failed");
    Ok(())
}
