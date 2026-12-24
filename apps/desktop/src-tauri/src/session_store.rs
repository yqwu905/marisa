use crate::{
    credentials::{component, private_dir},
    models::*,
    token_usage::{ToolDurationEntry, UsageEntry},
};
use anyhow::{ensure, Context, Result};
use parking_lot::Mutex;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};
mod context_estimate;
mod search;
pub(crate) use context_estimate::{matches_model, unsigned_assistant_reply_model};

#[derive(Default)]
pub struct HistoryEntries {
    pub usage: Vec<UsageEntry>,
    pub tools: Vec<ToolDurationEntry>,
    pub mentioned_tasks: HashSet<String>,
    pub updated_tasks: HashSet<String>,
    pub assistant_ids: HashSet<String>,
    pub team_mail_ids: Vec<String>,
}
fn team_mail_id(entry: &Value) -> Option<&str> {
    if entry["type"] == "custom_message" && entry["customType"] == "marisa-team-message" {
        entry["details"]["id"].as_str()
    } else {
        None
    }
}

impl HistoryEntries {
    fn collect(&mut self, entry: &Value, idx: usize) {
        if entry["type"] == "message" {
            let message = &entry["message"];
            match message["role"].as_str() {
                Some("assistant") => {
                    if let Some(id) = entry["id"].as_str() {
                        self.assistant_ids.insert(id.to_owned());
                    }
                }
                Some("user") => {
                    let text = content(&message["content"], "text");
                    self.mentioned_tasks
                        .extend(crate::composer::mentioned_task_ids(&text));
                }
                Some("toolResult")
                    if message["toolName"] == "task_update" && message["isError"] != true =>
                {
                    if let Some(id) = message["details"]["task"]["id"].as_str() {
                        self.updated_tasks.insert(id.to_owned());
                    }
                }
                _ => {}
            }
        }
        if let Some(id) = team_mail_id(entry) {
            self.team_mail_ids.push(id.to_owned());
        }
        self.usage.extend(UsageEntry::parse(entry, idx));
        self.tools.extend(ToolDurationEntry::parse(entry, idx));
    }
}

pub struct SessionStore {
    search_cache: Mutex<search::SearchCache>,
    dir: PathBuf,
    // Cache physical line counts by file length. Multiple app instances can append to
    // the same history, so validate the byte length before reusing a count.
    line_counts: Mutex<HashMap<PathBuf, (u64, usize)>>,
}
impl SessionStore {
    pub fn new(root: &Path) -> Result<Self> {
        let dir = root.join("sessions");
        private_dir(&dir)?;
        Ok(Self {
            dir,
            line_counts: Mutex::new(HashMap::new()),
            search_cache: Mutex::default(),
        })
    }
    fn path(&self, id: &str) -> Result<PathBuf> {
        Ok(self.dir.join(format!("{}.jsonl", component(id)?)))
    }
    pub fn append(&self, id: &str, lines: &[String]) -> Result<HistoryEntries> {
        let path = self.path(id)?;
        let mut entries = HistoryEntries::default();
        for (idx, line) in lines.iter().enumerate() {
            let value: Value = serde_json::from_str(line)?;
            ensure!(
                !line.contains(['\r', '\n']) && value.is_object(),
                "invalid JSONL entry"
            );
            entries.collect(&value, idx);
        }
        if lines.is_empty() {
            return Ok(entries);
        }
        let mut counts = self.line_counts.lock();
        let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
        let len = file.metadata()?.len();
        let previous = cached_count(&mut counts, &path, len);
        match previous.as_ref() {
            Ok(n) => {
                for entry in &mut entries.tools {
                    entry.line_index += n;
                }
                for entry in &mut entries.usage {
                    entry.line_index += n;
                }
            }
            Err(error) => {
                // Preserve the chat append even for write-only histories.
                log::warn!("Could not locate anonymous entries in {id}: {error}");
                entries.usage.retain(|e| e.id.is_some());
                entries.tools.retain(|e| e.digest.is_none());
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
        if let Ok(n) = previous {
            counts.insert(path, (len + data.len() as u64, n + lines.len()));
        }
        self.search_cache.lock().forget(id);
        Ok(entries)
    }
    pub(super) fn recorded_team_mail(&self, id: &str) -> Result<HashSet<String>> {
        let mut ids = HashSet::new();
        self.visit_entries(id, |_, entry| {
            if let Some(id) = team_mail_id(&entry) {
                ids.insert(id.to_owned());
            }
        })?;
        Ok(ids)
    }

    pub fn history_entries(&self, id: &str, inherited: usize) -> Result<HistoryEntries> {
        let mut entries = HistoryEntries::default();
        self.visit_entries(id, |idx, value| {
            if idx >= inherited {
                entries.collect(&value, idx);
            }
        })?;
        Ok(entries)
    }

    fn visit_entries(&self, id: &str, mut visit: impl FnMut(usize, Value)) -> Result<()> {
        let _guard = self.line_counts.lock();
        let file = match fs::File::open(self.path(id)?) {
            Ok(file) => file,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        for (idx, line) in BufReader::new(file).split(b'\n').enumerate() {
            match serde_json::from_slice(&line?) {
                Ok(value) => visit(idx, value),
                Err(e) => log::warn!("Invalid history entry for {id} at line {}: {e}", idx + 1),
            }
        }
        Ok(())
    }
    pub fn line_count(&self, id: &str) -> Result<usize> {
        let mut counts = self.line_counts.lock();
        let path = self.path(id)?;
        match fs::metadata(&path) {
            Ok(metadata) => {
                ensure!(metadata.is_file(), "history path is not a regular file");
                Ok(cached_count(&mut counts, &path, metadata.len())?)
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(0),
            Err(e) => Err(e.into()),
        }
    }
    pub fn estimate_context_usage(
        &self,
        id: &str,
        expected_model: Option<&str>,
        snapshot: Option<(&SessionContextUsage, Option<usize>)>,
    ) -> Result<Option<SessionContextUsage>> {
        self.estimate_context_usage_up_to(id, None, expected_model, snapshot)
    }

    pub fn estimate_context_usage_up_to(
        &self,
        id: &str,
        max_lines: Option<usize>,
        expected_model: Option<&str>,
        snapshot: Option<(&SessionContextUsage, Option<usize>)>,
    ) -> Result<Option<SessionContextUsage>> {
        let mut entries = Vec::new();
        self.visit_entries(id, |line, entry| {
            if max_lines.is_none_or(|limit| line < limit)
                && entry.is_object()
                && entry["type"] != "session"
            {
                entries.push((line, entry));
            }
        })?;
        Ok(context_estimate::from_entries(
            &entries,
            expected_model,
            snapshot,
        ))
    }
    pub fn history_bytes(&self, id: &str) -> Result<u64> {
        let _guard = self.line_counts.lock();
        match fs::metadata(self.path(id)?) {
            Ok(meta) => {
                ensure!(meta.is_file(), "Invalid session history");
                Ok(meta.len())
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(0),
            Err(e) => Err(e.into()),
        }
    }

    // Parent JSONL is append-only. Bound every read to the size captured when the
    // side prompt was submitted, even if the parent is still streaming.
    pub fn history_chunk(&self, id: &str, offset: u64, end: u64, limit: usize) -> Result<String> {
        ensure!(offset < end, "Invalid parent history offset");
        let _guard = self.line_counts.lock();
        let mut file = fs::File::open(self.path(id)?)?;
        ensure!(
            end <= file.metadata()?.len(),
            "Parent history was truncated"
        );
        file.seek(SeekFrom::Start(offset))?;
        let mut bytes = vec![0; (end - offset).min(limit as u64) as usize];
        file.read_exact(&mut bytes)?;
        if let Err(error) = std::str::from_utf8(&bytes) {
            ensure!(
                error.error_len().is_none()
                    && error.valid_up_to() > 0
                    && offset + (bytes.len() as u64) < end,
                "Invalid UTF-8 in parent history"
            );
            bytes.truncate(error.valid_up_to());
        }
        Ok(String::from_utf8(bytes)?)
    }

    pub fn contents(&self, id: &str) -> Result<String> {
        let _g = self.line_counts.lock();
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
    pub fn fork_lines(
        &self,
        source_id: &str,
        message_id: &str,
        new_id: &str,
        fallback_cwd: &str,
        legacy_context: Option<&dyn Fn() -> Result<Option<String>>>,
    ) -> Result<Vec<String>> {
        let lines = self.lines(source_id)?;
        let entries = lines
            .iter()
            .map(|line| serde_json::from_str(line))
            .collect::<serde_json::Result<Vec<Value>>>()?;
        let target = entries
            .iter()
            .enumerate()
            .position(|(idx, e)| {
                e["type"] == "message"
                    && e["id"].as_str().map_or_else(
                        || format!("line-{idx}") == message_id,
                        |id| id == message_id,
                    )
            })
            .context("Fork target message was not found")?;
        ensure!(
            entries[target]["message"]["role"] == "assistant",
            "Only assistant messages can be forked"
        );
        let header = entries.iter().find(|e| e["type"] == "session");
        let version = header
            .and_then(|h| h["version"].as_u64())
            .unwrap_or_else(|| {
                if header.is_none()
                    && entries[target]["id"].is_string()
                    && entries[target].get("parentId").is_some()
                {
                    3
                } else {
                    1
                }
            });
        let path = fork_path(&entries, target, version)?;
        let cwd = header
            .and_then(|h| h["cwd"].as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(fallback_cwd);
        let mut snapshot = vec![serde_json::json!({
            "type":"session","version":version,"id":new_id,"timestamp":crate::db::now(),"cwd":cwd,"parentSession":source_id
        }).to_string()];
        // New Side Chats already contain the exact reference messages visible at
        // this reply. An old reply in a migrated chat can still need its snapshot.
        let has_history = path
            .iter()
            .any(|&i| entries[i]["customType"] == "marisa-side-sync");
        let extra_ctx = match legacy_context {
            Some(load) if !has_history => load()?.filter(|s| !s.trim().is_empty()),
            _ => None,
        };
        if let Some(ctx) = extra_ctx {
            let used_ids: HashSet<&str> = path
                .iter()
                .filter_map(|&idx| entries[idx]["id"].as_str())
                .collect();
            let mut ctx_id = format!("fork-ctx-{}", &crate::db::id()[..8]);
            while used_ids.contains(ctx_id.as_str()) {
                ctx_id = format!("fork-ctx-{}", &crate::db::id()[..8]);
            }
            snapshot.push(
                serde_json::json!({
                    "type": "custom",
                    "customType": "marisa-fork-context",
                    "id": ctx_id,
                    "parentId": Value::Null,
                    "timestamp": crate::db::now(),
                    "data": { "mainSessionContext": ctx }
                })
                .to_string(),
            );
            if version >= 2
                && path.first().is_some_and(|&idx| {
                    entries[idx]["id"].is_string()
                        && entries[idx].get("parentId").is_some_and(Value::is_null)
                })
            {
                let mut first = entries[path[0]].clone();
                first["parentId"] = serde_json::json!(ctx_id);
                snapshot.push(first.to_string());
                snapshot.extend(path.into_iter().skip(1).map(|idx| lines[idx].clone()));
                return Ok(snapshot);
            }
        }
        snapshot.extend(path.into_iter().map(|idx| lines[idx].clone()));
        Ok(snapshot)
    }

    pub fn write_lines(&self, id: &str, lines: &[String]) -> Result<()> {
        let mut counts = self.line_counts.lock();
        let path = self.path(id)?;
        counts.remove(&path);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        let mut data = lines.join("\n");
        data.push('\n');
        if let Err(error) = file
            .write_all(data.as_bytes())
            .and_then(|_| file.sync_data())
        {
            drop(file);
            fs::remove_file(path)
                .with_context(|| format!("Failed to clean up fork after {error}"))?;
            return Err(error.into());
        }
        Ok(())
    }

    pub fn remove(&self, id: &str) -> Result<()> {
        let mut counts = self.line_counts.lock();
        self.search_cache.lock().forget(id);
        let path = self.path(id)?;
        counts.remove(&path);
        if let Err(e) = fs::remove_file(path) {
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
        parse_until(&self.lines(id)?, None)
    }

    pub fn messages_until(
        &self,
        id: &str,
        cutoff: chrono::DateTime<chrono::Utc>,
    ) -> Result<Vec<ChatMessageView>> {
        parse_until(&self.lines(id)?, Some(cutoff))
    }

    pub fn entry_timestamp(&self, id: &str, message_id: &str) -> Result<Option<String>> {
        for (idx, line) in self.lines(id)?.iter().enumerate() {
            let Ok(e) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if e["type"] != "message" {
                continue;
            }
            let matches = e["id"].as_str().map_or_else(
                || format!("line-{idx}") == message_id,
                |entry_id| entry_id == message_id,
            );
            if matches {
                return Ok(e["timestamp"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
                    .or_else(|| {
                        chrono::DateTime::from_timestamp_millis(e["message"]["timestamp"].as_i64()?)
                            .map(|t| t.to_rfc3339())
                    }));
            }
        }
        Ok(None)
    }
}
// Pi stores branches interleaved on disk. Only ancestors of the selected leaf
// belong in its context, including changes to the model, todos and compactions.
fn fork_path(entries: &[Value], target: usize, version: u64) -> Result<Vec<usize>> {
    let by_id: HashMap<_, _> = entries
        .iter()
        .enumerate()
        .filter(|(_, e)| e["type"] != "session")
        .filter_map(|(i, e)| Some((e["id"].as_str()?, i)))
        .collect();
    let branch_to = |leaf: usize| -> Result<Vec<usize>> {
        let prefix = || {
            (0..=leaf)
                .filter(|&i| entries[i]["type"] != "session")
                .collect()
        };
        if !entries[leaf]["id"].is_string() || entries[leaf].get("parentId").is_none() {
            return Ok(prefix());
        }
        let mut path = Vec::new();
        let mut seen = HashSet::new();
        let mut idx = leaf;
        loop {
            ensure!(seen.insert(idx), "Cycle in fork history");
            path.push(idx);
            let parent = &entries[idx]["parentId"];
            if parent.is_null() {
                break;
            }
            let parent_id = parent
                .as_str()
                .context("Invalid parentId in fork history")?;
            if let Some(&parent_idx) = by_id.get(parent_id) {
                idx = parent_idx;
            } else if version == 1 {
                // Pi assigns fresh in-memory IDs when opening a v1 history. A
                // newly appended entry may reference one of those transient IDs.
                return Ok(prefix());
            } else {
                anyhow::bail!("Missing parent entry in fork history");
            }
        }
        path.reverse();
        Ok(path)
    };
    let needed = entries[target]["message"]["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| part["type"] == "toolCall")
        .map(|part| {
            part["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .context("Missing tool call ID")
        })
        .collect::<Result<HashSet<_>>>()?;
    if needed.is_empty() {
        return branch_to(target);
    }
    fn role(entry: &Value) -> Option<&str> {
        if entry["type"] == "message" {
            entry["message"]["role"].as_str()
        } else {
            None
        }
    }
    let tree_target = entries[target]["id"]
        .as_str()
        .filter(|_| version >= 2 && entries[target].get("parentId").is_some());
    let remaining = entries.iter().enumerate().skip(target + 1);
    if let Some(target_id) = tree_target {
        // Parents precede their children in Pi's append-only log. Track only
        // uninterrupted paths from the target, sharing the set across custom entries.
        let mut descendants = HashMap::from([(target_id, std::rc::Rc::new(HashSet::new()))]);
        for (idx, entry) in remaining {
            let (Some(id), Some(parent)) = (entry["id"].as_str(), entry["parentId"].as_str())
            else {
                continue;
            };
            let Some(mut found) = descendants.get(parent).cloned() else {
                continue;
            };
            match role(entry) {
                Some("assistant" | "user") => continue,
                Some("toolResult") => {
                    if let Some(call) = entry["message"]["toolCallId"]
                        .as_str()
                        .filter(|id| needed.contains(id))
                    {
                        std::rc::Rc::make_mut(&mut found).insert(call);
                        if found.len() == needed.len() {
                            return branch_to(idx);
                        }
                    }
                }
                _ => {}
            }
            descendants.insert(id, found);
        }
    } else {
        // Legacy Pi histories may mix idless entries and resumed tree entries.
        let mut found = HashSet::new();
        for (idx, entry) in remaining {
            match role(entry) {
                Some("user" | "assistant") => break,
                Some("toolResult") => {
                    let Some(call) = entry["message"]["toolCallId"]
                        .as_str()
                        .filter(|id| needed.contains(id))
                    else {
                        continue;
                    };
                    found.insert(call);
                    if found.len() == needed.len() {
                        let path = branch_to(idx)?;
                        if let Some(start) = path.iter().position(|&i| i == target) {
                            let results = path[start + 1..]
                                .iter()
                                .filter(|&&i| role(&entries[i]) == Some("toolResult"))
                                .filter_map(|&i| entries[i]["message"]["toolCallId"].as_str())
                                .collect();
                            if needed.is_subset(&results) {
                                return Ok(path);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
    anyhow::bail!("Cannot fork before all tool results have been recorded on the selected branch")
}

fn cached_count(
    counts: &mut HashMap<PathBuf, (u64, usize)>,
    path: &Path,
    len: u64,
) -> std::io::Result<usize> {
    if len == 0 {
        return Ok(0);
    }
    if let Some((_, n)) = counts.get(path).filter(|(bytes, _)| *bytes == len) {
        return Ok(*n);
    }
    let mut reader = BufReader::new(fs::File::open(path)?);
    let mut count = 0;
    while reader.skip_until(b'\n')? != 0 {
        count += 1;
    }
    counts.insert(path.to_owned(), (len, count));
    Ok(count)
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
fn entry_utc(e: &Value) -> Option<chrono::DateTime<chrono::Utc>> {
    e["timestamp"]
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&chrono::Utc))
        .or_else(|| {
            e["message"]["timestamp"]
                .as_i64()
                .and_then(chrono::DateTime::from_timestamp_millis)
        })
}

fn parse_until(
    lines: &[String],
    cutoff: Option<chrono::DateTime<chrono::Utc>>,
) -> Result<Vec<ChatMessageView>> {
    let mut out: Vec<ChatMessageView> = Vec::new();
    let mut calls = HashMap::<String, (usize, usize)>::new();
    for (idx, line) in lines.iter().enumerate() {
        let e: Value = serde_json::from_str(line)?;
        if e["type"] != "message" {
            continue;
        }
        if let Some(limit) = cutoff {
            if entry_utc(&e).is_none_or(|ts| ts > limit) {
                continue;
            }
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
        let stop_reason = if role == ChatMessageViewRole::Assistant {
            m["stopReason"].as_str()
        } else {
            None
        };
        out.push(ChatMessageView {
            entry_id: None,
            id: e["id"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("line-{idx}")),
            usage: if role == ChatMessageViewRole::Assistant {
                MessageTokenUsage::from_pi(m)
            } else {
                None
            },
            stop_reason: stop_reason.map(str::to_owned),
            error_message: if stop_reason == Some("error") {
                m["errorMessage"].as_str().map(str::to_owned)
            } else {
                None
            },
            role,
            images: body
                .as_array()
                .into_iter()
                .flatten()
                .filter(|v| v["type"] == "image")
                .filter_map(|v| serde_json::from_value(v.clone()).ok())
                .collect(),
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
