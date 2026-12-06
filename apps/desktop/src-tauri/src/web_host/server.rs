use super::{
    assets::{empty, HttpResponse},
    auth::{self, Identity},
    dispatch::{self, Dispatch},
    Client, WebHostManager,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::Incoming, header, server::conn::http1, service::service_fn, HeaderMap, Method, Request,
    Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use ring::digest;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{convert::Infallible, net::IpAddr, sync::Arc, time::Duration};
use tokio::{
    net::TcpListener,
    sync::broadcast,
    time::{timeout, Instant},
};
use tokio_tungstenite::{
    tungstenite::{
        protocol::{Role, WebSocketConfig},
        Message,
    },
    WebSocketStream,
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

pub(super) async fn listen(
    host: Arc<WebHostManager>,
    listener: TcpListener,
    accept_stop: CancellationToken,
    conn_stop: CancellationToken,
    tasks: TaskTracker,
) {
    loop {
        let socket = tokio::select! { biased;
            _ = accept_stop.cancelled() => break,
            socket = listener.accept() => socket,
        };
        let (stream, peer) = match socket {
            Ok(socket) => socket,
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let host = host.clone();
        let stopping = conn_stop.clone();
        let upgrades = tasks.clone();
        tasks.spawn(async move {
            let cancel = stopping.clone();
            let service = service_fn(move |req| {
                let ctx = HttpContext {
                    host: host.clone(),
                    stop: cancel.clone(),
                    tasks: upgrades.clone(),
                    ip: peer.ip(),
                };
                async move { Ok::<_, Infallible>(ctx.route(req).await) }
            });
            let connection = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(15))
                .serve_connection(TokioIo::new(stream), service)
                .with_upgrades();
            tokio::pin!(connection);
            tokio::select! {
                _ = &mut connection => {},
                _ = stopping.cancelled() => {
                    connection.as_mut().graceful_shutdown();
                    let _ = timeout(Duration::from_secs(5), connection).await;
                }
            }
        });
    }
}

fn json_response(status: StatusCode, data: Value) -> HttpResponse {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(Full::new(Bytes::from(data.to_string())))
        .unwrap()
}
fn error(status: StatusCode, message: &str) -> HttpResponse {
    json_response(status, json!({"ok":false, "error":message}))
}
fn unauthorized() -> HttpResponse {
    error(StatusCode::UNAUTHORIZED, "未登录或会话已失效")
}
fn limited(seconds: u64) -> HttpResponse {
    let mut res = error(StatusCode::TOO_MANY_REQUESTS, "请求过于频繁，请稍后再试");
    res.headers_mut()
        .insert(header::RETRY_AFTER, seconds.into());
    res
}

async fn body<T: serde::de::DeserializeOwned>(
    req: Request<Incoming>,
    limit: usize,
) -> Result<T, HttpResponse> {
    let data = timeout(
        Duration::from_secs(30),
        Limited::new(req.into_body(), limit).collect(),
    )
    .await
    .map_err(|_| error(StatusCode::REQUEST_TIMEOUT, "请求超时"))?
    .map_err(|_| error(StatusCode::PAYLOAD_TOO_LARGE, "请求体过大或不完整"))?;
    serde_json::from_slice(&data.to_bytes())
        .map_err(|_| error(StatusCode::BAD_REQUEST, "无效的 JSON 请求"))
}

struct HttpContext {
    host: Arc<WebHostManager>,
    stop: CancellationToken,
    tasks: TaskTracker,
    ip: IpAddr,
}
impl HttpContext {
    async fn route(self, mut req: Request<Incoming>) -> HttpResponse {
        let path = req.uri().path();
        let method = req.method();
        if self.stop.is_cancelled() {
            return empty(StatusCode::SERVICE_UNAVAILABLE);
        }
        if self.host.auth.lock().password.is_none() && !auth::direct_host(req.headers()) {
            return error(
                StatusCode::FORBIDDEN,
                "请使用监听 IP 地址或 localhost 访问免密网页",
            );
        }
        if method == Method::GET && path == "/api/auth/status" {
            let mut auth = self.host.auth.lock();
            let authenticated = auth.authenticate(req.headers()).is_some();
            return json_response(
                StatusCode::OK,
                json!({"authenticated": authenticated, "passwordRequired":auth.password.is_some(), "version":self.host.core.updater.state().current_version}),
            );
        }
        if method == Method::GET && path == "/api/ws" {
            if auth::same_origin(req.headers(), true).is_err() {
                return error(StatusCode::FORBIDDEN, "跨站请求已拒绝");
            }
            let Some(identity) = self.host.auth.lock().authenticate(req.headers()) else {
                return unauthorized();
            };
            let Some(accept) = upgrade_key(req.headers()) else {
                return error(StatusCode::BAD_REQUEST, "无效的 WebSocket 握手");
            };
            let upgraded = hyper::upgrade::on(&mut req);
            self.tasks.spawn(async move {
                if let Ok(Ok(io)) = timeout(Duration::from_secs(5), upgraded).await {
                    websocket(self.host, identity, io, self.stop).await;
                }
            });
            return Response::builder()
                .status(StatusCode::SWITCHING_PROTOCOLS)
                .header(header::UPGRADE, "websocket")
                .header(header::CONNECTION, "Upgrade")
                .header(header::SEC_WEBSOCKET_ACCEPT, accept)
                .body(Full::new(Bytes::new()))
                .unwrap();
        }
        if method == Method::POST
            && matches!(path, "/api/auth/login" | "/api/auth/logout" | "/api/invoke")
        {
            if auth::same_origin(req.headers(), false).is_err() {
                return error(StatusCode::FORBIDDEN, "跨站请求已拒绝");
            }
            return match path {
                "/api/auth/login" => self.login(req).await,
                "/api/auth/logout" => {
                    self.host.auth.lock().logout(req.headers());
                    let mut res = json_response(StatusCode::OK, json!({"ok":true}));
                    res.headers_mut()
                        .insert(header::SET_COOKIE, auth::CLEAR_COOKIE.parse().unwrap());
                    res
                }
                _ => self.invoke(req).await,
            };
        }
        if path.starts_with("/api/") {
            return error(StatusCode::NOT_FOUND, "Unknown endpoint");
        }
        if method == Method::GET || method == Method::HEAD {
            return self
                .host
                .assets
                .serve(
                    method,
                    req.uri(),
                    auth::distinct_header(req.headers(), "host").ok().flatten(),
                )
                .await;
        }
        empty(StatusCode::METHOD_NOT_ALLOWED)
    }
    async fn login(&self, req: Request<Incoming>) -> HttpResponse {
        #[derive(Deserialize)]
        struct Login {
            password: String,
        }
        let Ok(admission) = self.host.login_admission.clone().try_acquire_owned() else {
            return limited(1);
        };
        let direct = auth::direct_host(req.headers());
        let old_cookie = auth::cookie_key(req.headers());
        let input: Login = match body(req, 4096).await {
            Ok(input) => input,
            Err(response) => return response,
        };
        let worker = tokio::select! {
            _ = self.stop.cancelled() => return unauthorized(),
            permit = self.host.login_workers.clone().acquire_owned() => permit.expect("login workers stay open"),
        };
        let host = self.host.clone();
        let stop = self.stop.clone();
        let ip = self.ip;
        // The blocking job owns both permits even if the HTTP request disconnects.
        tokio::task::spawn_blocking(move || {
            let (_admission, _worker) = (admission, worker);
            let stored = {
                let mut auth = host.auth.lock();
                if stop.is_cancelled() { return unauthorized(); }
                if let Err(seconds) = auth.begin_attempt(ip) { return limited(seconds); }
                auth.password.clone()
            };
            let valid = stored.as_ref().is_none_or(|hash| auth::verify_password(hash, &input.password));
            let mut auth = host.auth.lock();
            auth.end_attempt(ip);
            if stop.is_cancelled() || stored != auth.password || (stored.is_none() && !direct) {
                return unauthorized();
            }
            if !valid {
                auth.fail(ip);
                if let Some(seconds) = auth.retry_after(ip) { return limited(seconds); }
                return error(StatusCode::UNAUTHORIZED, "密码错误");
            }
            auth.revoke_cookie(old_cookie);
            let mut res = json_response(
                StatusCode::OK,
                json!({"ok":true,"authenticated":true,"passwordRequired":stored.is_some(),"version":host.core.updater.state().current_version}),
            );
            res.headers_mut().insert(header::SET_COOKIE, auth.issue(ip).parse().unwrap());
            res
        }).await.unwrap_or_else(|_| empty(StatusCode::INTERNAL_SERVER_ERROR))
    }
    async fn invoke(&self, req: Request<Incoming>) -> HttpResponse {
        #[derive(Deserialize)]
        struct Invoke {
            command: String,
            #[serde(default)]
            args: Value,
        }
        let Some(identity) = self.host.auth.lock().authenticate(req.headers()) else {
            return unauthorized();
        };
        let client_id = req
            .headers()
            .get("x-marisa-web-client-id")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let input: Invoke = match body(req, 16 * 1024 * 1024).await {
            Ok(v) => v,
            Err(r) => return r,
        };
        if self.stop.is_cancelled() || identity.revoked.is_cancelled() {
            return unauthorized();
        }
        match dispatch::invoke(
            &self.host,
            &identity,
            &client_id,
            &input.command,
            &input.args,
        )
        .await
        {
            Ok(Dispatch::Data(data)) => {
                json_response(StatusCode::OK, json!({"ok":true,"data":data}))
            }
            Ok(Dispatch::DataWithResyncSeq(data, seq)) => {
                let mut res = json_response(StatusCode::OK, json!({"ok":true,"data":data}));
                res.headers_mut().insert(
                    header::HeaderName::from_static("x-marisa-resync-seq"),
                    header::HeaderValue::from_str(&seq.to_string()).unwrap(),
                );
                res
            }
            Ok(Dispatch::Forbidden) => error(StatusCode::FORBIDDEN, "该操作仅支持在桌面端执行"),
            Ok(Dispatch::Unknown) => error(
                StatusCode::NOT_FOUND,
                &format!("Unknown command: {}", input.command),
            ),
            Err(e) => error(StatusCode::OK, &format!("{e:#}")),
        }
    }
}
fn upgrade_key(headers: &HeaderMap) -> Option<String> {
    let has_token = |name, token: &str| {
        headers
            .get_all(name)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .any(|v| v.trim().eq_ignore_ascii_case(token))
    };
    if !has_token(header::CONNECTION, "upgrade")
        || !has_token(header::UPGRADE, "websocket")
        || auth::distinct_header(headers, "sec-websocket-version").ok()?? != "13"
    {
        return None;
    }
    let key = auth::distinct_header(headers, "sec-websocket-key").ok()??;
    if STANDARD.decode(key).ok()?.len() != 16 {
        return None;
    }
    let mut sha = digest::Context::new(&digest::SHA1_FOR_LEGACY_USE_ONLY);
    sha.update(key.as_bytes());
    sha.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    Some(STANDARD.encode(sha.finish().as_ref()))
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum TerminalFrame {
    TerminalWrite {
        terminal_id: String,
        data: String,
    },
    TerminalResize {
        terminal_id: String,
        cols: u16,
        rows: u16,
    },
}

async fn terminal_frame(
    host: &WebHostManager,
    client: &str,
    identity: &Identity,
    text: &str,
) -> Option<Value> {
    match serde_json::from_str::<TerminalFrame>(text) {
        Ok(TerminalFrame::TerminalWrite { terminal_id, data }) => {
            if !host.authorized_client(client, identity, Some(&terminal_id)) {
                return Some(json!({
                    "type": "terminal_error",
                    "terminalId": terminal_id,
                    "error": "终端连接已断开"
                }));
            }
            if let Err(err) = host.core.write_terminal(&terminal_id, data).await {
                return Some(json!({
                    "type": "terminal_error",
                    "terminalId": terminal_id,
                    "error": format!("{err:#}")
                }));
            }
            None
        }
        Ok(TerminalFrame::TerminalResize {
            terminal_id,
            cols,
            rows,
        }) if host.authorized_client(client, identity, Some(&terminal_id)) => {
            let _ = host.core.resize_terminal(&terminal_id, cols, rows).await;
            None
        }
        _ => None,
    }
}

type Socket = WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>;
async fn send(ws: &mut Socket, msg: Message) -> bool {
    matches!(
        timeout(Duration::from_secs(3), ws.send(msg)).await,
        Ok(Ok(()))
    )
}
fn frame(value: Value) -> Message {
    Message::text(value.to_string())
}

async fn websocket(
    host: Arc<WebHostManager>,
    identity: Identity,
    io: hyper::upgrade::Upgraded,
    stop: CancellationToken,
) {
    let mut config = WebSocketConfig::default();
    config.max_message_size = Some(1024 * 1024);
    config.max_frame_size = config.max_message_size;
    let mut ws =
        WebSocketStream::from_raw_socket(TokioIo::new(io), Role::Server, Some(config)).await;
    let mut events = host.hub.0.subscribe();
    let id = uuid::Uuid::new_v4().to_string();
    host.state.lock().clients.insert(
        id.clone(),
        Client {
            identity: identity.clone(),
            terminals: Default::default(),
            resync_seq: 0,
        },
    );
    host.notify();
    let connected = send(&mut ws, frame(json!({"type":"connected","clientId":id}))).await;
    let mut ping = tokio::time::interval_at(
        Instant::now() + Duration::from_secs(25),
        Duration::from_secs(25),
    );
    let mut last_response = Instant::now();
    if !connected {
        host.disconnect(&id).await;
        return;
    }
    loop {
        if stop.is_cancelled() || identity.revoked.is_cancelled() {
            let _ = send(
                &mut ws,
                frame(json!({"type":"auth_revoked","reason":"会话已失效"})),
            )
            .await;
            break;
        }
        let outgoing = tokio::select! {
            _ = stop.cancelled() => continue,
            _ = identity.revoked.cancelled() => continue,
            _ = tokio::time::sleep_until(last_response+Duration::from_secs(60)) => break,
            _ = ping.tick() => {
                host.auth.lock().maintain();
                if identity.revoked.is_cancelled() { continue; }
                Message::Ping(Bytes::new())
            }
            event = events.recv() => match event {
                Ok(e) if matches!(e.name.as_str(), "marisa://notification-clicked" | "marisa://web-host-status") => continue,
                Ok(e) if matches!(e.name.as_str(), "marisa://terminal-output" | "marisa://terminal-closed") && !host.forward_terminal_event(&id, &e) => continue,
                Ok(e) => frame(json!({"type":"event", "event":e.name, "payload":e.payload})),
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    let (resync_seq, active_terminal_ids) = host.client_resync(&id);
                    frame(json!({
                        "type": "resync",
                        "resyncSeq": resync_seq,
                        "activeTerminalIds": active_terminal_ids,
                    }))
                }
                Err(_) => break,
            },
            incoming = ws.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        host.auth.lock().touch(&identity);
                        let reply = tokio::select! {
                            _ = stop.cancelled() => continue,
                            _ = identity.revoked.cancelled() => continue,
                            result = timeout(Duration::from_secs(60), terminal_frame(&host, &id, &identity, &text)) => {
                                match result {
                                    Ok(reply) => reply,
                                    Err(_) => break,
                                }
                            }
                        };
                        if let Some(err_frame) = reply {
                            if !identity.revoked.is_cancelled() && !send(&mut ws, frame(err_frame)).await {
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Ping(data))) => { if !send(&mut ws,Message::Pong(data)).await { break; } }
                    Some(Ok(Message::Pong(_))) => {}
                    _ => break
                }
                last_response = Instant::now();
                continue;
            }
        };
        if !identity.revoked.is_cancelled() && !send(&mut ws, outgoing).await {
            break;
        }
    }
    host.disconnect(&id).await;
    let _ = timeout(Duration::from_secs(1), ws.close(None)).await;
}
