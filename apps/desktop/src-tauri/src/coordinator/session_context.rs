use super::*;

const DEFAULT_LIST_LIMIT: usize = 50;
const MAX_LIST_LIMIT: usize = 200;
const DEFAULT_READ_MESSAGES: usize = 30;
const MAX_READ_MESSAGES: usize = 200;
const DEFAULT_READ_MAX_CHARS: usize = 40_000;
const MIN_READ_MAX_CHARS: usize = 500;
const MAX_READ_MAX_CHARS: usize = 120_000;
const SUMMARY_MAX_CHARS: usize = 400;
const TOOL_INTENT_MAX_CHARS: usize = 200;
const TOOL_ARGS_MAX_CHARS: usize = 400;
const TOOL_BODY_MAX_CHARS: usize = 1_200;
const THINKING_MAX_CHARS: usize = 4_000;

fn truncate_chars(text: &str, max_chars: usize) -> (String, bool) {
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        (format!("{head}…"), true)
    } else {
        (head, false)
    }
}

fn truncate_tail_chars(text: &str, max_chars: usize) -> (String, bool) {
    let total = text.chars().count();
    if total <= max_chars {
        return (text.to_owned(), false);
    }
    if max_chars == 0 {
        return ("…".to_owned(), true);
    }
    let start = text
        .char_indices()
        .rev()
        .nth(max_chars - 1)
        .map_or(0, |(idx, _)| idx);
    (format!("…{}", &text[start..]), true)
}

struct FormattedToolCall {
    tool_name: String,
    status: ChatToolCallViewStatus,
    intent: Option<String>,
    args: Option<String>,
    output: Option<String>,
    diff: Option<String>,
    is_error: Option<bool>,
}

impl FormattedToolCall {
    fn char_cost(&self) -> usize {
        self.tool_name.chars().count()
            + self.intent.as_deref().map_or(0, |s| s.chars().count())
            + self.args.as_deref().map_or(0, |s| s.chars().count())
            + self.output.as_deref().map_or(0, |s| s.chars().count())
            + self.diff.as_deref().map_or(0, |s| s.chars().count())
    }

    fn to_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert("toolName".into(), json!(self.tool_name));
        obj.insert("status".into(), json!(self.status));
        if let Some(intent) = &self.intent {
            obj.insert("intent".into(), json!(intent));
        }
        if let Some(args) = &self.args {
            obj.insert("args".into(), json!(args));
        }
        if let Some(output) = &self.output {
            obj.insert("output".into(), json!(output));
        }
        if let Some(diff) = &self.diff {
            obj.insert("diff".into(), json!(diff));
        }
        if let Some(is_error) = self.is_error {
            obj.insert("isError".into(), json!(is_error));
        }
        Value::Object(obj)
    }
}

struct FormattedMessage {
    index: usize,
    role: ChatMessageViewRole,
    text: String,
    thinking: Option<String>,
    tool_calls: Vec<FormattedToolCall>,
    timestamp: String,
}

impl FormattedMessage {
    fn char_cost(&self) -> usize {
        let tools_cost: usize = self
            .tool_calls
            .iter()
            .map(FormattedToolCall::char_cost)
            .sum();
        (self.text.chars().count()
            + self.thinking.as_deref().map_or(0, |s| s.chars().count())
            + tools_cost)
            .max(1)
    }

    fn clip_to_budget(&mut self, max_chars: usize, keep_tail: bool) {
        self.thinking = None;
        let mut remaining = max_chars;
        if self.text.chars().count() > remaining {
            self.text = if keep_tail {
                truncate_tail_chars(&self.text, remaining).0
            } else {
                truncate_chars(&self.text, remaining).0
            };
            self.tool_calls.clear();
            return;
        }
        remaining = remaining.saturating_sub(self.text.chars().count());
        let mut kept_calls = Vec::new();
        for mut call in std::mem::take(&mut self.tool_calls) {
            if remaining == 0 {
                break;
            }
            if call.char_cost() <= remaining {
                remaining -= call.char_cost();
                kept_calls.push(call);
                continue;
            }
            let base = call.tool_name.chars().count()
                + call.intent.as_deref().map_or(0, |s| s.chars().count())
                + call.args.as_deref().map_or(0, |s| s.chars().count());
            if base >= remaining {
                call.output = None;
                call.diff = None;
                if call.tool_name.chars().count() <= remaining {
                    call.args = call.args.map(|a| truncate_chars(&a, 120).0);
                    kept_calls.push(call);
                }
                break;
            }
            let body_budget = remaining - base;
            if let Some(output) = call.output.take() {
                call.output = Some(truncate_chars(&output, body_budget).0);
                call.diff = None;
            } else if let Some(diff) = call.diff.take() {
                call.diff = Some(truncate_chars(&diff, body_budget).0);
            }
            kept_calls.push(call);
            break;
        }
        self.tool_calls = kept_calls;
    }

    fn to_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert("index".into(), json!(self.index));
        obj.insert("role".into(), json!(self.role));
        obj.insert("text".into(), json!(self.text));
        if let Some(thinking) = &self.thinking {
            obj.insert("thinking".into(), json!(thinking));
        }
        if !self.tool_calls.is_empty() {
            obj.insert(
                "toolCalls".into(),
                Value::Array(
                    self.tool_calls
                        .iter()
                        .map(FormattedToolCall::to_json)
                        .collect(),
                ),
            );
        }
        obj.insert("timestamp".into(), json!(self.timestamp));
        Value::Object(obj)
    }
}

impl Core {
    pub(super) fn list_project_sessions(
        &self,
        gen: &str,
        project: &str,
        p: &Value,
    ) -> Result<Value> {
        let caller_id = field(p, "sessionId")?;
        let caller = self.owned(gen, caller_id)?;
        ensure!(caller["projectId"] == project, "foreign session");

        let folder_key = match p.get("folderIdOrAlias") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let s = v
                    .as_str()
                    .context("folderIdOrAlias must be a string")?
                    .trim();
                ensure!(!s.is_empty(), "folderIdOrAlias cannot be empty");
                Some(s)
            }
        };
        let current_folder_only = match p.get("currentFolderOnly") {
            None | Some(Value::Null) => false,
            Some(v) => v.as_bool().context("currentFolderOnly must be a boolean")?,
        };
        ensure!(
            !(folder_key.is_some() && current_folder_only),
            "cannot combine folderIdOrAlias and currentFolderOnly"
        );

        let scope = match p.get("scope") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let s = v.as_str().context("scope must be a string")?;
                ensure!(
                    matches!(s, "project" | "folder" | "subagent"),
                    "invalid scope: {s}"
                );
                Some(s)
            }
        };
        let include_subagents = match p.get("includeSubagents") {
            None | Some(Value::Null) => false,
            Some(v) => v.as_bool().context("includeSubagents must be a boolean")?,
        } || scope == Some("subagent");
        let include_side_chats = match p.get("includeSideChats") {
            None | Some(Value::Null) => false,
            Some(v) => v.as_bool().context("includeSideChats must be a boolean")?,
        };
        let include_archived = p
            .get("includeArchived")
            .map(|v| v.as_bool().context("includeArchived must be a boolean"))
            .transpose()?
            .unwrap_or(false);
        let query = match p.get("query") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let q = v
                    .as_str()
                    .context("query must be a string")?
                    .trim()
                    .to_lowercase();
                (!q.is_empty()).then_some(q)
            }
        };
        let limit = p
            .get("limit")
            .filter(|v| !v.is_null())
            .map(|n| {
                n.as_u64()
                    .filter(|n| *n > 0)
                    .context("limit must be a positive integer")
            })
            .transpose()?
            .unwrap_or(DEFAULT_LIST_LIMIT as u64)
            .min(MAX_LIST_LIMIT as u64) as usize;

        let folders = self.db.list(Folders, Some(project))?;
        let mut folder_aliases = HashMap::with_capacity(folders.len());
        for f in &folders {
            if let (Some(id), Some(alias)) = (f["id"].as_str(), f["alias"].as_str()) {
                folder_aliases.insert(id.to_owned(), alias.to_owned());
            }
        }

        let target_folder_id = if current_folder_only {
            Some(
                caller["folderId"]
                    .as_str()
                    .context("current session does not belong to a folder")?
                    .to_owned(),
            )
        } else if let Some(key) = folder_key {
            let folder = folders
                .iter()
                .find(|f| f["id"] == key || f["alias"] == key)
                .context("folder not found")?;
            Some(field(folder, "id")?.to_owned())
        } else {
            None
        };

        let sessions = self.list_sessions(Some(project))?;
        let mut hidden = HashSet::new();
        if !include_archived && sessions.iter().any(|row| row["archivedAt"].is_string()) {
            let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
            let mut pending = Vec::new();
            for row in &sessions {
                let id = field(row, "id")?;
                if row["archivedAt"].is_string() {
                    pending.push(id);
                }
                if let Some(parent) = row["parentSessionId"].as_str() {
                    children.entry(parent).or_default().push(id);
                }
            }
            while let Some(id) = pending.pop() {
                if hidden.insert(id.to_owned()) {
                    pending.extend(children.remove(id).unwrap_or_default());
                }
            }
        }
        let mut rows: Vec<Value> = sessions
            .into_iter()
            .filter(|s| {
                if s["id"]
                    .as_str()
                    .is_some_and(|id| id != caller_id && hidden.contains(id))
                {
                    return false;
                }
                if !include_side_chats && s["sessionKind"] == "side_chat" {
                    return false;
                }
                if !include_subagents && s["scope"] == "subagent" {
                    return false;
                }
                if let Some(expected_scope) = scope {
                    if s["scope"] != expected_scope {
                        return false;
                    }
                }
                if let Some(ref fid) = target_folder_id {
                    if s["folderId"].as_str() != Some(fid.as_str()) {
                        return false;
                    }
                }
                if let Some(ref q) = query {
                    let title_match = s["title"]
                        .as_str()
                        .is_some_and(|t| t.to_lowercase().contains(q));
                    let folder_match = s["folderId"]
                        .as_str()
                        .and_then(|fid| folder_aliases.get(fid))
                        .is_some_and(|a| a.to_lowercase().contains(q));
                    if !title_match
                        && !folder_match
                        && !s["id"].as_str().is_some_and(|id| {
                            self.history
                                .find_message(id, |text| {
                                    text.to_lowercase().contains(q).then(String::new)
                                })
                                .is_ok_and(|hit| hit.is_some())
                        })
                    {
                        return false;
                    }
                }
                true
            })
            .collect();

        rows.sort_by(|a, b| {
            let a_upd = a["updatedAt"].as_str().unwrap_or("");
            let b_upd = b["updatedAt"].as_str().unwrap_or("");
            b_upd
                .cmp(a_upd)
                .then_with(|| {
                    let a_crt = a["createdAt"].as_str().unwrap_or("");
                    let b_crt = b["createdAt"].as_str().unwrap_or("");
                    b_crt.cmp(a_crt)
                })
                .then_with(|| {
                    let a_id = a["id"].as_str().unwrap_or("");
                    let b_id = b["id"].as_str().unwrap_or("");
                    a_id.cmp(b_id)
                })
        });

        let total = rows.len();
        let truncated = total > limit;
        let mut sessions = Vec::with_capacity(total.min(limit));
        for row in rows.into_iter().take(limit) {
            let sid = field(&row, "id")?;
            let folder_alias = row["folderId"]
                .as_str()
                .and_then(|fid| folder_aliases.get(fid).cloned());
            let messages = match self.history.messages(sid) {
                Ok(msgs) => msgs,
                Err(error) => {
                    log::warn!("Could not read history for session {sid}: {error:#}");
                    Vec::new()
                }
            };
            let message_count = messages.len();
            let latest_summary = messages
                .iter()
                .rev()
                .filter(|m| m.role == ChatMessageViewRole::Assistant)
                .map(|m| crate::composer::compact_prompt_text(&m.content))
                .find(|text| !text.trim().is_empty())
                .map(|text| truncate_chars(text.trim(), SUMMARY_MAX_CHARS).0);

            sessions.push(json!({
                "session": row,
                "folderAlias": folder_alias,
                "isCurrent": sid == caller_id,
                "messageCount": message_count,
                "latestSummary": latest_summary,
            }));
        }

        Ok(json!({
            "sessions": sessions,
            "total": total,
            "truncated": truncated,
        }))
    }

    pub(super) fn read_project_session(
        &self,
        gen: &str,
        project: &str,
        p: &Value,
    ) -> Result<Value> {
        let caller_id = field(p, "callerSessionId")?;
        let caller = self.owned(gen, caller_id)?;
        ensure!(caller["projectId"] == project, "foreign caller session");

        let target_id = field(p, "sessionId")?;
        let target = self.get_session(target_id)?;
        ensure!(target["projectId"] == project, "foreign session");

        let from_start = match p.get("from") {
            None | Some(Value::Null) => false,
            Some(v) => match v.as_str().context("from must be a string")? {
                "end" => false,
                "start" => true,
                other => bail!("invalid from value: {other}"),
            },
        };
        let offset = p
            .get("offset")
            .filter(|v| !v.is_null())
            .map(|n| n.as_u64().context("offset must be a non-negative integer"))
            .transpose()?
            .unwrap_or(0) as usize;
        let max_messages = p
            .get("maxMessages")
            .filter(|v| !v.is_null())
            .map(|n| {
                n.as_u64()
                    .filter(|n| *n > 0)
                    .context("maxMessages must be a positive integer")
            })
            .transpose()?
            .unwrap_or(DEFAULT_READ_MESSAGES as u64)
            .min(MAX_READ_MESSAGES as u64) as usize;
        let max_chars = p
            .get("maxChars")
            .filter(|v| !v.is_null())
            .map(|n| {
                n.as_u64()
                    .filter(|n| *n >= MIN_READ_MAX_CHARS as u64)
                    .context("maxChars must be an integer >= 500")
            })
            .transpose()?
            .unwrap_or(DEFAULT_READ_MAX_CHARS as u64)
            .min(MAX_READ_MAX_CHARS as u64) as usize;
        let include_tool_calls = match p.get("includeToolCalls") {
            None | Some(Value::Null) => true,
            Some(v) => v.as_bool().context("includeToolCalls must be a boolean")?,
        };
        let include_thinking = match p.get("includeThinking") {
            None | Some(Value::Null) => false,
            Some(v) => v.as_bool().context("includeThinking must be a boolean")?,
        };

        let folder_alias = target["folderId"]
            .as_str()
            .map(|fid| self.folder(fid).map(|f| f.alias))
            .transpose()?;
        let linked_task = target["linkedTaskId"]
            .as_str()
            .and_then(|tid| self.db.get(Tasks, tid).ok())
            .filter(|task| task["projectId"] == project)
            .map(|task| {
                json!({
                    "id": task["id"],
                    "key": task["key"],
                    "title": task["title"],
                    "status": task["status"],
                })
            });
        let todos = self.history.todos(target_id)?;
        let all_messages = self.history.messages(target_id)?;
        let total_messages = all_messages.len();

        let (win_start, win_end) = if from_start {
            let start = offset.min(total_messages);
            let end = start.saturating_add(max_messages).min(total_messages);
            (start, end)
        } else {
            let end = total_messages.saturating_sub(offset);
            let start = end.saturating_sub(max_messages);
            (start, end)
        };

        let mut window = Vec::with_capacity(win_end.saturating_sub(win_start));
        for (idx, msg) in all_messages
            .into_iter()
            .enumerate()
            .skip(win_start)
            .take(win_end.saturating_sub(win_start))
        {
            let text = crate::composer::compact_prompt_text(&msg.content);
            let thinking = if include_thinking {
                msg.thinking
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| truncate_chars(s, THINKING_MAX_CHARS).0)
            } else {
                None
            };
            let mut tool_calls = Vec::new();
            if include_tool_calls {
                for call in msg.tool_calls.into_iter().flatten() {
                    let intent = call
                        .intent
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .map(|s| truncate_chars(s, TOOL_INTENT_MAX_CHARS).0);
                    let args = if call.args.is_empty() {
                        None
                    } else {
                        Some(
                            truncate_chars(
                                &serde_json::to_string(&call.args)?,
                                TOOL_ARGS_MAX_CHARS,
                            )
                            .0,
                        )
                    };
                    let output = (!call.output.is_empty())
                        .then(|| truncate_chars(&call.output, TOOL_BODY_MAX_CHARS).0);
                    let diff = call
                        .diff
                        .as_deref()
                        .or(call.patch.as_deref())
                        .filter(|s| !s.is_empty())
                        .map(|s| truncate_chars(s, TOOL_BODY_MAX_CHARS).0);
                    tool_calls.push(FormattedToolCall {
                        tool_name: call.tool_name,
                        status: call.status,
                        intent,
                        args,
                        output,
                        diff,
                        is_error: call.is_error,
                    });
                }
            }
            window.push(FormattedMessage {
                index: idx,
                role: msg.role,
                text,
                thinking,
                tool_calls,
                timestamp: msg.timestamp,
            });
        }

        let mut kept: Vec<FormattedMessage> = Vec::with_capacity(window.len());
        let mut used_chars = 0usize;
        let mut truncated = false;

        if from_start {
            for mut msg in window {
                let cost = msg.char_cost();
                if !kept.is_empty() && used_chars + cost > max_chars {
                    truncated = true;
                    break;
                }
                if kept.is_empty() && cost > max_chars {
                    msg.clip_to_budget(max_chars, false);
                    truncated = true;
                    kept.push(msg);
                    break;
                }
                used_chars += cost;
                kept.push(msg);
            }
        } else {
            for mut msg in window.into_iter().rev() {
                let cost = msg.char_cost();
                if !kept.is_empty() && used_chars + cost > max_chars {
                    truncated = true;
                    break;
                }
                if kept.is_empty() && cost > max_chars {
                    msg.clip_to_budget(max_chars, true);
                    truncated = true;
                    kept.push(msg);
                    break;
                }
                used_chars += cost;
                kept.push(msg);
            }
            kept.reverse();
        }

        let (range_start, range_end) = match (kept.first(), kept.last()) {
            (Some(first), Some(last)) => (first.index, last.index + 1),
            _ => (win_start, win_start),
        };
        let has_more_before = range_start > 0;
        let has_more_after = range_end < total_messages;
        let returned_count = kept.len();

        Ok(json!({
            "session": target,
            "folderAlias": folder_alias,
            "linkedTask": linked_task,
            "todos": todos,
            "totalMessages": total_messages,
            "returnedCount": returned_count,
            "rangeStart": range_start,
            "rangeEnd": range_end,
            "hasMoreBefore": has_more_before,
            "hasMoreAfter": has_more_after,
            "truncated": truncated,
            "messages": kept.iter().map(FormattedMessage::to_json).collect::<Vec<_>>(),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{attach_role, attach_with_abort};
    use super::*;

    fn text_entry(id: &str, role: &str, text: &str, ts: &str) -> String {
        json!({
            "type": "message",
            "id": id,
            "timestamp": ts,
            "message": {
                "role": role,
                "content": [{ "type": "text", "text": text }]
            }
        })
        .to_string()
    }

    #[tokio::test]
    async fn session_list_and_read_cover_project_folder_pagination_and_isolation() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let (peer, _calls) = attach_with_abort(&core, "local", || Ok(true));
        let (ro_peer, _ro_calls) = attach_role(&core, "local", true);

        let project = core
            .db
            .project(None, &json!({"name": "Alpha"}), &ApprovalMode::Smart)?;
        let pid = field(&project, "id")?.to_owned();
        let other_project =
            core.db
                .project(None, &json!({"name": "Beta"}), &ApprovalMode::Smart)?;
        let other_pid = field(&other_project, "id")?.to_owned();

        let backend = core.db.folder(
            None,
            &json!({"projectId": pid, "alias": "backend", "locationType": "local", "path": tmp.path()}),
        )?;
        let backend_id = field(&backend, "id")?.to_owned();
        let frontend = core.db.folder(
            None,
            &json!({"projectId": pid, "alias": "frontend", "locationType": "local", "path": tmp.path()}),
        )?;
        let frontend_id = field(&frontend, "id")?.to_owned();

        let task = core.task(
            None,
            &json!({"projectId": pid, "title": "Implement API", "status": "in_progress"}),
            None,
        )?;
        let task_id = field(&task, "id")?.to_owned();

        let proj_session = core.db.session(
            &json!({"projectId": pid, "scope": "project", "title": "Project Plan"}),
            None,
        )?;
        let proj_sid = field(&proj_session, "id")?.to_owned();

        let backend_s1 = core.db.session(
            &json!({
                "projectId": pid,
                "scope": "folder",
                "folderId": backend_id,
                "linkedTaskId": task_id,
                "title": "Auth refactor"
            }),
            None,
        )?;
        let backend_s1_id = field(&backend_s1, "id")?.to_owned();

        let backend_s2 = core.db.session(
            &json!({
                "projectId": pid,
                "scope": "folder",
                "folderId": backend_id,
                "title": "Database migration"
            }),
            None,
        )?;
        let backend_s2_id = field(&backend_s2, "id")?.to_owned();

        let frontend_s1 = core.db.session(
            &json!({
                "projectId": pid,
                "scope": "folder",
                "folderId": frontend_id,
                "title": "UI polish"
            }),
            None,
        )?;
        let frontend_s1_id = field(&frontend_s1, "id")?.to_owned();

        let subagent_s = core.db.session(
            &json!({
                "projectId": pid,
                "scope": "subagent",
                "folderId": backend_id,
                "title": "Helper subagent"
            }),
            Some(&proj_sid),
        )?;
        let subagent_sid = field(&subagent_s, "id")?.to_owned();

        let side_chat_s = core.db.session(
            &json!({
                "projectId": pid,
                "sessionKind": "side_chat",
                "scope": "folder",
                "folderId": backend_id,
                "title": "Quick question"
            }),
            Some(&backend_s1_id),
        )?;
        let side_chat_sid = field(&side_chat_s, "id")?.to_owned();

        let foreign_s = core.db.session(
            &json!({"projectId": other_pid, "scope": "project", "title": "Foreign secret"}),
            None,
        )?;
        let foreign_sid = field(&foreign_s, "id")?.to_owned();

        // Populate history + tool call + thinking + todos on backend_s1
        core.history.append(
            &backend_s1_id,
            &[
                text_entry(
                    "m1",
                    "user",
                    "Please refactor auth middleware",
                    "2026-12-01T10:00:00Z",
                ),
                json!({
                    "type": "message",
                    "id": "m2",
                    "timestamp": "2026-12-01T10:00:05Z",
                    "message": {
                        "role": "assistant",
                        "content": [
                            { "type": "thinking", "thinking": "Inspecting auth.rs first" },
                            { "type": "text", "text": "Checking the auth file." },
                            {
                                "type": "toolCall",
                                "id": "tc1",
                                "name": "read",
                                "arguments": { "path": "src/auth.rs", "intent": "Read auth module" }
                            }
                        ]
                    }
                })
                .to_string(),
                json!({
                    "type": "message",
                    "id": "m3",
                    "timestamp": "2026-12-01T10:00:06Z",
                    "message": {
                        "role": "toolResult",
                        "toolCallId": "tc1",
                        "toolName": "read",
                        "isError": false,
                        "content": [{ "type": "text", "text": "fn verify_token() {}" }],
                        "details": { "diff": "@@ -1 +1 @@\n-old\n+new" }
                    }
                })
                .to_string(),
                text_entry(
                    "m4",
                    "user",
                    "Looks good, finish up",
                    "2026-12-01T10:01:00Z",
                ),
                text_entry(
                    "m5",
                    "assistant",
                    "Refactored auth middleware and added unit tests.",
                    "2026-12-01T10:02:00Z",
                ),
                json!({
                    "type": "custom",
                    "customType": "rpiv-todo-state",
                    "data": {
                        "tasks": [{ "id": 1, "subject": "Refactor auth", "status": "completed" }],
                        "nextId": 2
                    }
                })
                .to_string(),
            ],
        )?;

        core.history.append(
            &foreign_sid,
            &[text_entry(
                "f1",
                "user",
                "Top secret",
                "2026-12-01T10:00:00Z",
            )],
        )?;

        core.open(&proj_sid).await?;
        core.open(&backend_s2_id).await?;
        core.open(&side_chat_sid).await?;

        // 1. Project session lists all standard project + folder sessions (excluding subagents & side chats by default)
        let listed = peer
            .request(
                "host.session.list",
                json!({"projectId": pid, "sessionId": proj_sid}),
            )
            .await?;
        assert_eq!(listed["total"], 4);
        assert_eq!(listed["truncated"], false);
        let ids: Vec<&str> = listed["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["session"]["id"].as_str().unwrap())
            .collect();
        assert!(ids.contains(&proj_sid.as_str()));
        assert!(ids.contains(&backend_s1_id.as_str()));
        assert!(ids.contains(&backend_s2_id.as_str()));
        assert!(ids.contains(&frontend_s1_id.as_str()));
        assert!(!ids.contains(&subagent_sid.as_str()));
        assert!(!ids.contains(&side_chat_sid.as_str()));
        assert!(!ids.contains(&foreign_sid.as_str()));

        let s1_entry = listed["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["session"]["id"] == backend_s1_id)
            .unwrap();
        assert_eq!(s1_entry["folderAlias"], "backend");
        assert_eq!(s1_entry["isCurrent"], false);
        assert_eq!(s1_entry["messageCount"], 4);
        assert_eq!(
            s1_entry["latestSummary"],
            "Refactored auth middleware and added unit tests."
        );

        let self_entry = listed["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["session"]["id"] == proj_sid)
            .unwrap();
        assert_eq!(self_entry["isCurrent"], true);
        assert!(self_entry["folderAlias"].is_null());

        // 2. Folder filtering by alias and by currentFolderOnly
        let by_alias = peer
            .request(
                "host.session.list",
                json!({"projectId": pid, "sessionId": proj_sid, "folderIdOrAlias": "backend"}),
            )
            .await?;
        assert_eq!(by_alias["total"], 2);
        assert!(by_alias["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["folderAlias"] == "backend"));

        let same_folder = peer
            .request(
                "host.session.list",
                json!({"projectId": pid, "sessionId": backend_s2_id, "currentFolderOnly": true}),
            )
            .await?;
        assert_eq!(same_folder["total"], 2);

        // Project session cannot use currentFolderOnly
        assert!(peer
            .request(
                "host.session.list",
                json!({"projectId": pid, "sessionId": proj_sid, "currentFolderOnly": true}),
            )
            .await
            .is_err());

        // Cannot combine folderIdOrAlias and currentFolderOnly
        assert!(peer
            .request(
                "host.session.list",
                json!({
                    "projectId": pid,
                    "sessionId": backend_s2_id,
                    "folderIdOrAlias": "backend",
                    "currentFolderOnly": true
                }),
            )
            .await
            .is_err());

        // Unknown folder errors cleanly
        assert!(peer
            .request(
                "host.session.list",
                json!({"projectId": pid, "sessionId": proj_sid, "folderIdOrAlias": "nonexistent"}),
            )
            .await
            .is_err());

        // 3. Scope, includeSubagents, includeSideChats, query, and limit
        let subagents_only = peer
            .request(
                "host.session.list",
                json!({"projectId": pid, "sessionId": proj_sid, "scope": "subagent"}),
            )
            .await?;
        assert_eq!(subagents_only["total"], 1);
        assert_eq!(subagents_only["sessions"][0]["session"]["id"], subagent_sid);

        let with_all = peer
            .request(
                "host.session.list",
                json!({
                    "projectId": pid,
                    "sessionId": proj_sid,
                    "includeSubagents": true,
                    "includeSideChats": true,
                    "limit": 2
                }),
            )
            .await?;
        assert_eq!(with_all["total"], 6);
        assert_eq!(with_all["truncated"], true);
        assert_eq!(with_all["sessions"].as_array().unwrap().len(), 2);

        let queried = peer
            .request(
                "host.session.list",
                json!({"projectId": pid, "sessionId": proj_sid, "query": "polish"}),
            )
            .await?;
        assert_eq!(queried["total"], 1);
        assert_eq!(queried["sessions"][0]["session"]["id"], frontend_s1_id);

        // 4. Read full session context including tool calls, todos, linkedTask, and optional thinking
        let read_full = peer
            .request(
                "host.session.read",
                json!({
                    "projectId": pid,
                    "callerSessionId": backend_s2_id,
                    "sessionId": backend_s1_id,
                    "includeThinking": true
                }),
            )
            .await?;
        assert_eq!(read_full["session"]["id"], backend_s1_id);
        assert_eq!(read_full["folderAlias"], "backend");
        assert_eq!(read_full["linkedTask"]["title"], "Implement API");
        assert_eq!(read_full["todos"]["tasks"][0]["subject"], "Refactor auth");
        assert_eq!(read_full["totalMessages"], 4);
        assert_eq!(read_full["returnedCount"], 4);
        assert_eq!(read_full["rangeStart"], 0);
        assert_eq!(read_full["rangeEnd"], 4);
        assert_eq!(read_full["hasMoreBefore"], false);
        assert_eq!(read_full["hasMoreAfter"], false);
        assert_eq!(read_full["truncated"], false);
        assert_eq!(
            read_full["messages"][1]["thinking"],
            "Inspecting auth.rs first"
        );
        assert_eq!(read_full["messages"][1]["toolCalls"][0]["toolName"], "read");
        assert_eq!(
            read_full["messages"][1]["toolCalls"][0]["intent"],
            "Read auth module"
        );
        assert_eq!(
            read_full["messages"][1]["toolCalls"][0]["output"],
            "fn verify_token() {}"
        );
        assert!(read_full["messages"][1]["toolCalls"][0]["diff"]
            .as_str()
            .unwrap()
            .contains("+new"));

        // 5. Pagination from end & start, and includeToolCalls: false
        let page_end = peer
            .request(
                "host.session.read",
                json!({
                    "projectId": pid,
                    "callerSessionId": proj_sid,
                    "sessionId": backend_s1_id,
                    "from": "end",
                    "offset": 1,
                    "maxMessages": 2,
                    "includeToolCalls": false
                }),
            )
            .await?;
        assert_eq!(page_end["rangeStart"], 1);
        assert_eq!(page_end["rangeEnd"], 3);
        assert_eq!(page_end["hasMoreBefore"], true);
        assert_eq!(page_end["hasMoreAfter"], true);
        assert_eq!(page_end["messages"].as_array().unwrap().len(), 2);
        assert_eq!(page_end["messages"][0]["index"], 1);
        assert!(page_end["messages"][0].get("toolCalls").is_none());
        assert!(page_end["messages"][0].get("thinking").is_none());
        assert_eq!(page_end["messages"][1]["index"], 2);

        let page_start = peer
            .request(
                "host.session.read",
                json!({
                    "projectId": pid,
                    "callerSessionId": proj_sid,
                    "sessionId": backend_s1_id,
                    "from": "start",
                    "offset": 0,
                    "maxMessages": 2
                }),
            )
            .await?;
        assert_eq!(page_start["rangeStart"], 0);
        assert_eq!(page_start["rangeEnd"], 2);
        assert_eq!(page_start["hasMoreBefore"], false);
        assert_eq!(page_start["hasMoreAfter"], true);

        // 6. UTF-8 safe maxChars truncation
        core.history.append(
            &frontend_s1_id,
            &[
                text_entry("u1", "user", &"甲".repeat(400), "2026-12-01T11:00:00Z"),
                text_entry("u2", "assistant", &"乙".repeat(800), "2026-12-01T11:00:05Z"),
            ],
        )?;
        let clipped = peer
            .request(
                "host.session.read",
                json!({
                    "projectId": pid,
                    "callerSessionId": proj_sid,
                    "sessionId": frontend_s1_id,
                    "maxChars": 500
                }),
            )
            .await?;
        assert_eq!(clipped["truncated"], true);
        assert_eq!(clipped["returnedCount"], 1);
        assert_eq!(clipped["messages"][0]["index"], 1);
        assert!(clipped["messages"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with('…'));

        // 7. Cross-project isolation
        assert!(peer
            .request(
                "host.session.read",
                json!({
                    "projectId": pid,
                    "callerSessionId": proj_sid,
                    "sessionId": foreign_sid
                }),
            )
            .await
            .unwrap_err()
            .to_string()
            .contains("foreign session"));

        // 8. Read-only Side Chat peer is allowed to call host.session.list and host.session.read
        let ro_list = ro_peer
            .request(
                "host.session.list",
                json!({"projectId": pid, "sessionId": side_chat_sid, "currentFolderOnly": true}),
            )
            .await?;
        assert_eq!(ro_list["total"], 2);
        let ro_read = ro_peer
            .request(
                "host.session.read",
                json!({
                    "projectId": pid,
                    "callerSessionId": side_chat_sid,
                    "sessionId": backend_s1_id
                }),
            )
            .await?;
        assert_eq!(ro_read["session"]["id"], backend_s1_id);
        assert_eq!(ro_read["totalMessages"], 4);

        // Archive two different families; query from a third one to check inherited visibility.
        core.set_session_archived(&proj_sid, true).await?;
        core.set_session_archived(&backend_s1_id, true).await?;
        let filters = json!({"projectId":pid, "sessionId":backend_s2_id,"includeSideChats":true,"includeSubagents":true});
        let listed = peer.request("host.session.list", filters.clone()).await?;
        assert_eq!(listed["total"], 2);
        for item in listed["sessions"].as_array().unwrap() {
            assert!(
                item["session"]["id"] == backend_s2_id || item["session"]["id"] == frontend_s1_id
            );
        }
        let mut include = filters.clone();
        include["includeArchived"] = json!(true);
        assert_eq!(
            peer.request("host.session.list", include.clone()).await?["total"],
            6
        );
        for invalid in [Value::Null, json!("true"), json!(1)] {
            include["includeArchived"] = invalid;
            assert!(peer
                .request("host.session.list", include.clone())
                .await
                .unwrap_err()
                .to_string()
                .contains("includeArchived must be a boolean"));
        }
        let read = peer
            .request(
                "host.session.read",
                json!({"projectId":pid,"callerSessionId":backend_s2_id,"sessionId":backend_s1_id}),
            )
            .await?;
        assert!(read["session"]["archivedAt"].is_string());
        assert_eq!(read["totalMessages"], 4);
        core.open(&side_chat_sid).await?;
        let mut from_side = filters;
        from_side["sessionId"] = json!(side_chat_sid);
        let mine = ro_peer.request("host.session.list", from_side).await?;
        assert_eq!(mine["total"], 3);
        assert!(mine["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["session"]["id"] == side_chat_sid && item["isCurrent"] == true));

        Ok(())
    }
}
