//! Single LF reader and writer per transport. Requests may call back into the same peer.
use anyhow::{anyhow, bail, ensure, Context, Result};
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot},
    time::{timeout_at, Instant},
};
use tokio_util::sync::CancellationToken;

// RpcTransport.consume counts UTF-8 bytes before the terminating LF.
const MAX_RUNTIME_FRAME_BYTES: usize = 16 * 1024 * 1024;

pub type Handler = Arc<dyn Fn(String, Value) -> BoxFuture<'static, Result<Value>> + Send + Sync>;
/// An error reply from the remote handler, received for this request.
#[derive(Debug)]
pub(crate) struct RpcResponseError(pub(crate) String);

impl std::fmt::Display for RpcResponseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for RpcResponseError {}

/// The request never entered the writer channel and cannot reach the runtime.
#[derive(Debug)]
pub struct RpcUnsentError(pub(crate) String);

impl std::fmt::Display for RpcUnsentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for RpcUnsentError {}

type PendingReply = oneshot::Sender<Result<(Value, u64)>>;

struct Inner {
    send: mpsc::Sender<Vec<u8>>,
    pending: Mutex<HashMap<String, PendingReply>>,
    seq: AtomicU64,
    frame_seq: AtomicU64,
    request_timeout: Duration,
    cancel: CancellationToken,
}
impl Drop for Inner {
    fn drop(&mut self) {
        self.cancel.cancel()
    }
}
#[derive(Clone)]
pub struct Peer(Arc<Inner>);
impl Peer {
    pub fn spawn<R, W>(read: R, write: W, handler: Handler) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::spawn_with_timeout(read, write, handler, Duration::from_secs(120))
    }

    pub(crate) fn spawn_with_timeout<R, W>(
        read: R,
        mut write: W,
        handler: Handler,
        request_timeout: Duration,
    ) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(64);
        let cancel = CancellationToken::new();
        let p = Self(Arc::new(Inner {
            send: tx,
            pending: Mutex::new(HashMap::new()),
            seq: AtomicU64::new(1),
            frame_seq: AtomicU64::new(0),
            request_timeout,
            cancel: cancel.clone(),
        }));
        let wc = cancel.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {biased;_=wc.cancelled()=>break,frame=rx.recv()=>match frame{Some(b)=>{if write.write_all(&b).await.is_err()||write.flush().await.is_err(){break}},None=>break}}
            }
            wc.cancel();
            let _ = write.shutdown().await;
        });
        let weak = Arc::downgrade(&p.0);
        tokio::spawn(async move {
            let mut r = BufReader::new(read);
            let mut buf = Vec::new();
            loop {
                let line = tokio::select! {_=cancel.cancelled()=>break,res=read_frame(&mut r,&mut buf)=>res};
                if !matches!(line, Ok(true)) {
                    break;
                }
                let Ok(v) = serde_json::from_slice::<Value>(&buf) else {
                    break;
                };
                buf.clear();
                if v["jsonrpc"] != "2.0" {
                    break;
                }
                let Some(inner) = weak.upgrade() else { break };
                let frame_seq = inner.frame_seq.fetch_add(1, Ordering::AcqRel) + 1;
                if let Some(method) = v.get("method") {
                    let Some(m) = method.as_str() else { break };
                    if v.get("result").is_some() || v.get("error").is_some() {
                        break;
                    }
                    let params = v.get("params").cloned().unwrap_or(json!({}));
                    let h = handler.clone();
                    if let Some(id) = v.get("id").cloned() {
                        if !(id.is_string() || id.is_number()) {
                            break;
                        }
                        let m = m.to_owned();
                        let stop = cancel.clone();
                        let request = h(m, params);
                        tokio::spawn(async move {
                            let result = tokio::select! {_=stop.cancelled()=>return,r=request=>r};
                            let resp = match result {
                                Ok(r) => json!({"jsonrpc":"2.0","id":id,"result":r}),
                                Err(e) => {
                                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":e.to_string()}})
                                }
                            };
                            let _ = send(&inner, resp).await;
                        });
                    } else if !m.starts_with("event.") || h(m.into(), params).await.is_err() {
                        break;
                    }
                } else if v.get("params").is_some() {
                    break;
                } else if let Some(id) = v["id"].as_str() {
                    let reply = inner.pending.lock().remove(id);
                    if let Some(tx) = reply {
                        let r = match (v.get("result"), v.get("error")) {
                            (Some(result), None) => Ok((result.clone(), frame_seq)),
                            (None, Some(e)) if e["code"].is_i64() && e["message"].is_string() => {
                                Err(RpcResponseError(e["message"].as_str().unwrap().into()).into())
                            }
                            _ => Err(anyhow!("invalid response")),
                        };
                        let _ = tx.send(r);
                    }
                } else if v.get("id") == Some(&Value::Null)
                    && v.get("result").is_none()
                    && v["error"]["code"].is_i64()
                    && v["error"]["message"].is_string()
                {
                    log::warn!(
                        "Received an uncorrelated JSON-RPC error (code {})",
                        v["error"]["code"]
                    );
                } else {
                    break;
                }
            }
            cancel.cancel();
            if let Some(i) = weak.upgrade() {
                i.pending.lock().clear();
            }
        });
        p
    }
    pub fn alive(&self) -> bool {
        !self.0.cancel.is_cancelled()
    }
    pub fn closed(&self) -> CancellationToken {
        self.0.cancel.clone()
    }
    pub fn close(&self) {
        self.0.cancel.cancel()
    }
    pub fn current_frame_seq(&self) -> u64 {
        self.0.frame_seq.load(Ordering::Acquire)
    }
    pub async fn request(&self, m: &str, p: Value) -> Result<Value> {
        self.request_with_seq(m, p).await.map(|(v, _)| v)
    }
    pub async fn request_with_seq(&self, m: &str, p: Value) -> Result<(Value, u64)> {
        // Pi owns MCP cancellation and per-server timeouts (up to one hour).
        // Allow its terminal result to reach SSH even for long-running tools.
        let timeout = if m == "runtime.requestMcp" && p["request"]["method"] == "tools/call" {
            Duration::from_secs(3610)
        } else {
            self.0.request_timeout
        };
        let deadline = Instant::now() + timeout;
        if !self.alive() {
            return Err(RpcUnsentError("runtime disconnected".into()).into());
        }
        let id = format!("host-{}", self.0.seq.fetch_add(1, Ordering::Relaxed));
        let frame = encode_frame(&json!({"jsonrpc":"2.0","id":id,"method":m,"params":p}))
            .map_err(|e| RpcUnsentError(e.to_string()))?;
        let (tx, rx) = oneshot::channel();
        self.0.pending.lock().insert(id.clone(), tx);
        let _clean = Pending(&self.0, id);
        tokio::select! {
            biased;
            _ = self.0.cancel.cancelled() => return Err(RpcUnsentError("runtime disconnected".into()).into()),
            r = timeout_at(deadline, self.0.send.send(frame)) => {
                r.map_err(|_| RpcUnsentError("runtime RPC timed out".into()))?
                    .map_err(|_| RpcUnsentError("runtime writer closed".into()))?;
            }
        }
        // Once enqueued, a lost reply cannot tell us whether the runtime applied the request.
        tokio::select! {
            biased;
            r = timeout_at(deadline, rx) => r.context("runtime RPC timed out")?
                .map_err(|_| anyhow!("runtime disconnected"))?,
            _ = self.0.cancel.cancelled() => bail!("runtime disconnected"),
        }
    }
}
struct Pending<'a>(&'a Inner, String);
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.0.pending.lock().remove(&self.1);
    }
}
fn encode_frame(v: &Value) -> Result<Vec<u8>> {
    let mut b = serde_json::to_vec(v)?;
    ensure!(
        b.len() <= MAX_RUNTIME_FRAME_BYTES,
        "RPC frame exceeds size limit ({} bytes, maximum {MAX_RUNTIME_FRAME_BYTES})",
        b.len()
    );
    b.push(b'\n');
    Ok(b)
}
async fn send(i: &Inner, v: Value) -> Result<()> {
    // An oversized callback result must still settle the runtime's pending request.
    let b = match encode_frame(&v) {
        Err(error) if v.get("id").is_some() && v.get("method").is_none() => {
            encode_frame(&json!({"jsonrpc":"2.0","id":v["id"],
                "error":{"code":-32000,"message":error.to_string()}}))?
        }
        frame => frame?,
    };
    tokio::select! {_=i.cancel.cancelled()=>bail!("runtime closed"),r=i.send.send(b)=>r.map_err(|_|anyhow!("runtime writer closed"))}
}
async fn read_frame<R: AsyncRead + Unpin>(r: &mut BufReader<R>, buf: &mut Vec<u8>) -> Result<bool> {
    loop {
        let data = r.fill_buf().await?;
        if data.is_empty() {
            ensure!(buf.is_empty(), "incomplete RPC frame");
            return Ok(false);
        }
        let end = data.iter().position(|b| *b == b'\n');
        let n = end.unwrap_or(data.len());
        ensure!(n + buf.len() <= 32 * 1024 * 1024, "RPC frame too large");
        buf.extend_from_slice(&data[..n]);
        r.consume(n + usize::from(end.is_some()));
        if end.is_some() {
            ensure!(!buf.ends_with(b"\r"), "expected LF");
            return Ok(true);
        }
    }
}

#[cfg(test)]
impl Peer {
    pub(crate) async fn notify(&self, method: &str, params: Value) -> Result<()> {
        send(
            &self.0,
            json!({"jsonrpc":"2.0","method":method,"params":params}),
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn oversized_requests_and_callback_results_leave_the_peer_usable() -> Result<()> {
        let (desktop, runtime) = tokio::io::duplex(4096);
        let (r, w) = tokio::io::split(desktop);
        let host = Peer::spawn(
            r,
            w,
            Arc::new(|_, _| {
                Box::pin(async { Ok(Value::String("x".repeat(MAX_RUNTIME_FRAME_BYTES))) })
            }),
        );
        let (r, w) = tokio::io::split(runtime);
        let agent = Peer::spawn(
            r,
            w,
            Arc::new(|method, _| Box::pin(async move { Ok(json!(method)) })),
        );

        // The text fits before JSON escaping. The actual request does not.
        let request = json!({"text":"\n".repeat(MAX_RUNTIME_FRAME_BYTES / 2)});
        let err = host.request("session.prompt", request).await.unwrap_err();
        assert!(err.is::<RpcUnsentError>() && err.to_string().contains("size limit"));
        assert!(host.0.pending.lock().is_empty());
        let err = agent.request("host.large", json!({})).await.unwrap_err();
        assert!(err.is::<RpcResponseError>() && err.to_string().contains("size limit"));
        assert_eq!(
            host.request("runtime.ping", json!({})).await?,
            "runtime.ping"
        );
        Ok(())
    }

    #[tokio::test]
    async fn only_timeout_before_writer_enqueue_is_unsent() -> Result<()> {
        let (send, mut writer) = mpsc::channel(1);
        let peer = Peer(Arc::new(Inner {
            send,
            pending: Mutex::default(),
            seq: AtomicU64::new(1),
            frame_seq: AtomicU64::new(0),
            request_timeout: Duration::from_millis(20),
            cancel: CancellationToken::new(),
        }));
        let slot = peer.0.send.reserve().await.unwrap();
        let error = peer.request("blocked", Value::Null).await.unwrap_err();
        assert!(error.is::<RpcUnsentError>());
        assert!(peer.0.pending.lock().is_empty());
        drop(slot);
        assert!(matches!(
            writer.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));

        let request = peer.request("sent", Value::Null);
        tokio::pin!(request);
        assert!(futures_util::poll!(&mut request).is_pending());
        let frame = writer.try_recv()?;
        assert_eq!(serde_json::from_slice::<Value>(&frame)?["method"], "sent");
        let error = request.await.unwrap_err();
        assert!(!error.is::<RpcUnsentError>());
        assert!(error.to_string().contains("timed out"));
        assert!(peer.0.pending.lock().is_empty());
        Ok(())
    }
}
