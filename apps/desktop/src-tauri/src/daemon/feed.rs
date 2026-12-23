//! The desktop stream is independent of Web Host credentials and browser sessions.
use crate::{models::TerminalSessionInfo, terminal::SubscriptionCli};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};
use tokio::sync::broadcast;

pub const SYNC: &str = "marisa://daemon-sync";
pub const NOTIFY: &str = "marisa://desktop-notification";
const SCROLLBACK: usize = 256 * 1024;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct PartialMessage {
    message_id: String,
    timestamp: String,
    content: String,
    thinking: String,
}

#[derive(Default)]
struct Terminal {
    provider: Option<SubscriptionCli>,
    info: Option<TerminalSessionInfo>,
    sequence: u64,
    output: String,
}

#[derive(Default)]
struct State {
    live: HashMap<String, PartialMessage>,
    terminals: HashMap<String, Terminal>,
}

pub type Event = (String, Value);
pub struct Feed {
    tx: broadcast::Sender<Arc<Event>>,
    state: Mutex<State>,
}

impl Feed {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            tx: broadcast::channel(2048).0,
            state: Default::default(),
        })
    }

    pub fn publish(&self, name: &str, mut payload: Value) {
        // Serialize publication with taking a snapshot and subscribing, so deltas
        // cannot fall in the gap or be present on both sides of the boundary.
        let mut state = self.state.lock();
        match name {
            "marisa://session-stream" => {
                if let Some(id) = payload["sessionId"].as_str() {
                    let event = &payload["payload"];
                    let kind = event["kind"].as_str().unwrap_or_default();
                    if matches!(kind, "thinking_delta" | "text_delta") {
                        let message = event["messageId"].as_str().unwrap_or_default();
                        let partial = state.live.entry(id.to_owned()).or_default();
                        if partial.message_id != message {
                            *partial = PartialMessage {
                                message_id: message.into(),
                                timestamp: payload["timestamp"].as_str().unwrap_or_default().into(),
                                ..Default::default()
                            };
                        }
                        let text = if kind == "text_delta" {
                            &mut partial.content
                        } else {
                            &mut partial.thinking
                        };
                        text.push_str(event["delta"].as_str().unwrap_or_default());
                    } else if kind == "message_end"
                        || (kind == "status_changed"
                            && matches!(
                                event["status"].as_str(),
                                Some("closed" | "error" | "idle" | "paused")
                            ))
                    {
                        state.live.remove(id);
                    }
                }
            }
            "marisa://terminal-output" => {
                if let Some(t) = payload["terminalId"]
                    .as_str()
                    .and_then(|id| state.terminals.get_mut(id))
                {
                    t.output
                        .push_str(payload["data"].as_str().unwrap_or_default());
                    if t.output.len() > SCROLLBACK {
                        let cut = t.output.ceil_char_boundary(t.output.len() - SCROLLBACK);
                        t.output.drain(..cut);
                    }
                    t.sequence += 1;
                    payload["sequence"] = json!(t.sequence);
                }
            }
            "marisa://terminal-closed" => {
                if let Some(id) = payload["terminalId"].as_str() {
                    state.terminals.remove(id);
                }
            }
            // The desktop has its own version and installer state.
            "marisa://update-status" => return,
            _ => {}
        }
        let _ = self.tx.send(Arc::new((name.to_owned(), payload)));
    }

    pub fn subscribe(&self) -> (Event, broadcast::Receiver<Arc<Event>>) {
        let state = self.state.lock();
        let snapshot =
            json!({"messages":state.live, "terminals": state.terminals.keys().collect::<Vec<_>>()});
        ((SYNC.into(), snapshot), self.tx.subscribe())
    }

    pub fn subscription(&self, provider: SubscriptionCli) -> Option<TerminalSessionInfo> {
        self.state
            .lock()
            .terminals
            .values()
            .find(|t| t.provider == Some(provider))?
            .info
            .clone()
    }
    pub fn reserve(&self, id: &str, provider: Option<SubscriptionCli>) {
        self.state.lock().terminals.insert(
            id.into(),
            Terminal {
                provider,
                ..Default::default()
            },
        );
    }
    pub fn opened(&self, id: &str, info: Option<TerminalSessionInfo>) {
        let mut state = self.state.lock();
        if let Some(info) = info {
            if let Some(t) = state.terminals.get_mut(id) {
                t.info = Some(info);
            }
        } else {
            state.terminals.remove(id);
        }
    }
    pub fn terminals(&self) -> Vec<TerminalSessionInfo> {
        self.state
            .lock()
            .terminals
            .values()
            .filter(|t| t.provider.is_none())
            .filter_map(|t| t.info.clone())
            .collect()
    }
    pub fn attach(&self, id: &str) -> Option<Value> {
        let state = self.state.lock();
        let t = state.terminals.get(id)?;
        Some(json!({"info":t.info.as_ref()?, "output":t.output,"sequence":t.sequence}))
    }
}
