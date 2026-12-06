use super::*;
use anyhow::{anyhow, Result};
use assets::{Asset, Assets};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use hyper::header;
use reqwest::{RequestBuilder, Response};
use std::{collections::BTreeSet, time::Duration};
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
    for cmd in ["delete_session", "send_session_prompt"] {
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
    for msg in [
        json!({"type":"terminal_resize","terminalId":terminal,"cols":95,"rows":32}),
        json!({"type":"terminal_write","terminalId":terminal,"data":"echo marisa-ws-pty\r"}),
    ] {
        ws.send(Message::text(msg.to_string())).await?;
    }
    timeout(Duration::from_secs(8), async {
        loop {
            let msg = next_frame(&mut ws).await?;
            if msg["event"] == "marisa://terminal-output"
                && msg["payload"]["terminalId"] == terminal
                && msg["payload"]["data"]
                    .as_str()
                    .is_some_and(|s| s.contains("marisa-ws-pty"))
            {
                break;
            }
        }
        Ok::<(), anyhow::Error>(())
    })
    .await??;
    ws.close(None).await?;
    timeout(Duration::from_secs(5), async {
        while f.host.status().connected_clients != 0 || f.host.core.active_work_count() != 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
    assert!(!f.host.core.close_terminal(terminal).await?);
    f.host.shutdown().await;
    Ok(())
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
    let (mut ws, _) = f.socket(None).await?;
    // A missed burst should trigger a single resync before replay resumes.
    for i in 0..2100 {
        (f.host.core.events())("marisa://test", json!(i))?;
    }
    assert_eq!(next_frame(&mut ws).await?["type"], "resync");

    drop(ws);
    f.host.shutdown().await;
    Ok(())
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
    let handlers = include_str!("../lib.rs")
        .split_once("tauri::generate_handler![")
        .unwrap()
        .1
        .split_once(']')
        .unwrap()
        .0;
    let registered: BTreeSet<_> = regex::Regex::new(r"commands::(\w+)")
        .unwrap()
        .captures_iter(handlers)
        .map(|c| c[1].to_owned())
        .collect();
    let commands: BTreeSet<_> = regex::Regex::new(
        r"(?s)#\[tauri::command\]\s*(?:#\[allow\([^\]]*\)\]\s*)?pub (?:async )?fn (\w+)",
    )
    .unwrap()
    .captures_iter(include_str!("../commands.rs"))
    .map(|c| c[1].to_owned())
    .collect();
    let code = include_str!("dispatch.rs");
    let mut dispatched = BTreeSet::new();
    let arms = regex::Regex::new(r#"(?m)^\s*("[a-z_]+"(?:\s*\|\s*"[a-z_]+")*)\s*=>"#).unwrap();
    let names = regex::Regex::new(r#""([a-z_]+)""#).unwrap();
    for arm in arms.captures_iter(code) {
        for name in names.captures_iter(&arm[1]) {
            dispatched.insert(name[1].to_owned());
        }
    }
    assert_eq!(registered, commands);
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
            proxy.serve(&Method::GET, &path.parse()?).await.status(),
            StatusCode::NOT_FOUND
        );
    }
    let uri = "/@vite/client?v=123".parse()?;
    let res = proxy.serve(&Method::GET, &uri).await;
    assert_eq!(res.into_body().collect().await?.to_bytes(), "vite");
    let res = proxy.serve(&Method::HEAD, &uri).await;
    assert_eq!(res.headers()[header::CONTENT_LENGTH], "4");
    assert!(res.into_body().collect().await?.to_bytes().is_empty());
    backend.await?;
    let fallback = proxy.serve(&Method::GET, &"/".parse()?).await;
    assert_eq!(fallback.status(), StatusCode::OK);
    assert!(
        std::str::from_utf8(&fallback.into_body().collect().await?.to_bytes())?
            .contains("fallback")
    );
    Ok(())
}
