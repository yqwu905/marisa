use crate::{
    credentials::{component, private_dir},
    models::*,
    token_usage::UsageEntry,
};
use anyhow::{ensure, Result};
use parking_lot::Mutex;
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, ErrorKind, Write},
    path::{Path, PathBuf},
};
pub struct SessionStore {
    dir: PathBuf,
    gate: Mutex<()>,
}
impl SessionStore {
    pub fn new(root: &Path) -> Result<Self> {
        let dir = root.join("sessions");
        private_dir(&dir)?;
        Ok(Self {
            dir,
            gate: Mutex::new(()),
        })
    }
    fn path(&self, id: &str) -> Result<PathBuf> {
        Ok(self.dir.join(format!("{}.jsonl", component(id)?)))
    }
    pub fn append(&self, id: &str, lines: &[String]) -> Result<Vec<UsageEntry>> {
        let path = self.path(id)?;
        let mut entries = Vec::new();
        for (idx, line) in lines.iter().enumerate() {
            let value: Value = serde_json::from_str(line)?;
            ensure!(
                !line.contains(['\r', '\n']) && value.is_object(),
                "invalid JSONL entry"
            );
            entries.extend(UsageEntry::parse(&value, idx));
        }
        if lines.is_empty() {
            return Ok(entries);
        }
        let _g = self.gate.lock();
        let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
        let len = file.metadata()?.len();
        if len > 0 && entries.iter().any(|entry| entry.id.is_none()) {
            // Line numbers only link the stats index to history views.
            // A write-only history can still accept the chat append.
            match fs::File::open(&path).and_then(|f| {
                BufReader::new(f)
                    .split(b'\n')
                    .try_fold(0usize, |n, line| line.map(|_| n + 1))
            }) {
                Ok(previous) => {
                    for entry in &mut entries {
                        entry.line_index += previous;
                    }
                }
                Err(e) => {
                    log::warn!("Could not locate idless token usage in {id}: {e}");
                    entries.retain(|entry| entry.id.is_some());
                }
            }
        }
        let mut data = lines.join("\n");
        data.push('\n');
        if let Err(e) = file
            .write_all(data.as_bytes())
            .and_then(|_| file.sync_data())
        {
            file.set_len(len)?;
            return Err(e.into());
        }
        Ok(entries)
    }
    pub fn usage_entries(&self, id: &str) -> Result<Vec<UsageEntry>> {
        let _g = self.gate.lock();
        let file = match fs::File::open(self.path(id)?) {
            Ok(file) => file,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.into()),
        };
        let mut entries = Vec::new();
        for (idx, line) in BufReader::new(file).split(b'\n').enumerate() {
            match serde_json::from_slice(&line?) {
                Ok(value) => entries.extend(UsageEntry::parse(&value, idx)),
                Err(e) => log::warn!("Invalid history entry for {id} at line {}: {e}", idx + 1),
            }
        }
        Ok(entries)
    }
    pub fn contents(&self, id: &str) -> Result<String> {
        let _g = self.gate.lock();
        match fs::read_to_string(self.path(id)?) {
            Ok(s) => Ok(s),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(String::new()),
            Err(e) => Err(e.into()),
        }
    }
    pub fn lines(&self, id: &str) -> Result<Vec<String>> {
        Ok(self
            .contents(id)?
            .split_terminator('\n')
            .map(str::to_owned)
            .collect())
    }
    pub fn remove(&self, id: &str) -> Result<()> {
        let _g = self.gate.lock();
        if let Err(e) = fs::remove_file(self.path(id)?) {
            if e.kind() != ErrorKind::NotFound {
                return Err(e.into());
            }
        }
        Ok(())
    }
    pub fn todos(&self, id: &str) -> Result<SessionTodoState> {
        let mut fallback = None;
        for line in self.lines(id)?.iter().rev() {
            let Ok(entry) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if entry["type"] == "custom" && entry["customType"] == "rpiv-todo-state" {
                if let Ok(state) = serde_json::from_value(entry["data"].clone()) {
                    return Ok(state);
                }
            } else if fallback.is_none() && entry["type"] == "message" {
                let msg = &entry["message"];
                if msg["role"] == "toolResult" && msg["toolName"] == "todo" {
                    fallback = serde_json::from_value(msg["details"].clone()).ok();
                }
            }
        }
        Ok(fallback.unwrap_or(SessionTodoState {
            tasks: vec![],
            next_id: 1,
        }))
    }
    pub fn messages(&self, id: &str) -> Result<Vec<ChatMessageView>> {
        parse(&self.lines(id)?)
    }
}
fn content(v: &Value, kind: &str) -> String {
    if let Some(s) = v.as_str() {
        return if kind == "text" {
            s.into()
        } else {
            String::new()
        };
    }
    v.as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["type"] == kind)
        .filter_map(|b| b[kind].as_str())
        .collect::<Vec<_>>()
        .join("")
}
fn parse(lines: &[String]) -> Result<Vec<ChatMessageView>> {
    let mut out: Vec<ChatMessageView> = Vec::new();
    let mut calls = HashMap::<String, (usize, usize)>::new();
    for (idx, line) in lines.iter().enumerate() {
        let e: Value = serde_json::from_str(line)?;
        if e["type"] != "message" {
            continue;
        }
        let m = &e["message"];
        let body = &m["content"];
        let role = match m["role"].as_str() {
            Some("user") => ChatMessageViewRole::User,
            Some("assistant") => ChatMessageViewRole::Assistant,
            Some("system") => ChatMessageViewRole::System,
            Some("toolResult") => {
                if let Some((i, j)) = m["toolCallId"].as_str().and_then(|s| calls.get(s)).copied() {
                    let t = &mut out[i].tool_calls.as_mut().unwrap()[j];
                    let err = m["isError"].as_bool().unwrap_or(false);
                    t.status = if err {
                        ChatToolCallViewStatus::Error
                    } else {
                        ChatToolCallViewStatus::Done
                    };
                    t.is_error = Some(err);
                    t.output = content(body, "text");
                    t.details = m["details"].is_object().then(|| m["details"].clone());
                    t.diff = m["details"]["diff"].as_str().map(str::to_owned);
                    t.patch = m["details"]["patch"].as_str().map(str::to_owned);
                }
                continue;
            }
            _ => continue,
        };
        let mut ts = vec![];
        for b in body
            .as_array()
            .into_iter()
            .flatten()
            .filter(|b| b["type"] == "toolCall")
        {
            if let (Some(id), Some(name)) = (b["id"].as_str(), b["name"].as_str()) {
                calls.insert(id.into(), (out.len(), ts.len()));
                let mut args = b["arguments"].as_object().cloned().unwrap_or_default();
                let intent = args.remove("intent").and_then(|value| {
                    value
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                });
                ts.push(ChatToolCallView {
                    tool_call_id: id.into(),
                    tool_name: name.into(),
                    args,
                    intent,
                    status: ChatToolCallViewStatus::Running,
                    output: String::new(),
                    diff: None,
                    patch: None,
                    details: None,
                    is_error: None,
                })
            }
        }
        let thinking = content(body, "thinking");
        out.push(ChatMessageView {
            id: e["id"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("line-{idx}")),
            usage: if role == ChatMessageViewRole::Assistant {
                MessageTokenUsage::from_pi(m)
            } else {
                None
            },
            role,
            content: content(body, "text"),
            thinking: (!thinking.is_empty()).then_some(thinking),
            tool_calls: (!ts.is_empty()).then_some(ts),
            timestamp: e["timestamp"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| {
                    chrono::DateTime::from_timestamp_millis(m["timestamp"].as_i64()?)
                        .map(|t| t.to_rfc3339())
                })
                .unwrap_or_default(),
        });
    }
    Ok(out)
}
