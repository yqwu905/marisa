use crate::{
    models::{MessageTokenUsage, SessionContextUsage},
    token_usage::{timestamp, MAX_SAFE_INT},
};
use chrono::SecondsFormat;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

fn active_branch(entries: &[(usize, Value)]) -> Vec<&(usize, Value)> {
    // Older remote histories have no tree metadata.
    if entries.iter().any(|(_, e)| e["id"].as_str().is_none())
        || !entries.iter().any(|(_, e)| e.get("parentId").is_some())
    {
        return entries.iter().collect();
    }
    let by_id: HashMap<_, _> = entries
        .iter()
        .filter_map(|row| Some((row.1["id"].as_str()?, row)))
        .collect();
    let mut seen = HashSet::new();
    let mut branch = Vec::new();
    let mut next = entries.last();
    while let Some(row @ (_, entry)) = next {
        if !seen.insert(entry["id"].as_str()) {
            break;
        }
        branch.push(row);
        next = entry["parentId"]
            .as_str()
            .and_then(|id| by_id.get(id).copied());
    }
    branch.reverse();
    branch
}

// The breakdown uses a CJK-aware estimate. The tail after measured provider usage
// uses Pi's estimateTokens (ceil of UTF-16 length / 4) to agree with live sessions.
#[derive(Default)]
struct Size {
    quarters: i64,
    utf16: i64,
    images: i64,
}

impl Size {
    fn text(&mut self, value: &str) {
        for ch in value.chars() {
            self.quarters += match ch as u32 {
                0x3400..=0x4dbf | 0x4e00..=0x9fff | 0x3040..=0x30ff | 0xac00..=0xd7af => 3,
                _ => 1,
            };
            self.utf16 += ch.len_utf16() as i64;
        }
    }
    fn content(&mut self, value: &Value) {
        if let Some(s) = value.as_str() {
            self.text(s);
        }
        for b in value.as_array().into_iter().flatten() {
            match b["type"].as_str() {
                Some("text") => self.text(b["text"].as_str().unwrap_or_default()),
                Some("thinking") => self.text(b["thinking"].as_str().unwrap_or_default()),
                Some("toolCall") => {
                    self.text(b["name"].as_str().unwrap_or_default());
                    if let Some(args) = b.get("arguments") {
                        self.text(&args.to_string());
                    }
                }
                Some("image") => self.images += 1,
                _ => {}
            }
        }
    }
    fn estimated(&self) -> i64 {
        let text = if self.quarters == 0 {
            0
        } else {
            ((self.quarters + 2) / 4).max(1)
        };
        text + self.images * 1200
    }
    fn pi_estimated(&self) -> i64 {
        (self.utf16 + 3) / 4 + self.images * 1200
    }
}

fn model_name(provider: &Value, model: &Value) -> Option<String> {
    let name = model.as_str().filter(|s| !s.is_empty())?;
    match provider
        .as_str()
        .filter(|p| !p.is_empty() && !name.starts_with(&format!("{p}/")))
    {
        Some(p) => Some(format!("{p}/{name}")),
        None => Some(name.into()),
    }
}

// Pi appends content, patches named sections, and applies tool removals before additions.
// Tool declarations follow JS Map insertion order (`delete` then `set` moves a tool to the end).
#[derive(Clone, Default)]
struct SystemState<'a> {
    content: Vec<String>,
    sections: HashMap<&'a str, &'a str>,
    tools: Vec<(&'a str, &'a Value)>,
}

fn upsert_ordered<'a, V>(entries: &mut Vec<(&'a str, V)>, key: &'a str, value: V) {
    if let Some((_, existing)) = entries.iter_mut().find(|(k, _)| *k == key) {
        *existing = value;
    } else {
        entries.push((key, value));
    }
}

fn remove_ordered<V>(entries: &mut Vec<(&str, V)>, key: &str) -> bool {
    if let Some(pos) = entries.iter().position(|(k, _)| *k == key) {
        entries.remove(pos);
        true
    } else {
        false
    }
}

#[derive(Clone, Copy, Default)]
struct SystemApplyDelta {
    prompt_changed: bool,
    tools_changed: bool,
    removed_unknown_prompt: bool,
    removed_unknown_tools: bool,
}

impl SystemApplyDelta {
    fn any_change(self) -> bool {
        self.prompt_changed
            || self.tools_changed
            || self.removed_unknown_prompt
            || self.removed_unknown_tools
    }
}

impl<'a> SystemState<'a> {
    fn apply(
        &mut self,
        message: &'a Value,
        had_prior_prompt: bool,
        had_prior_tools: bool,
    ) -> SystemApplyDelta {
        let before = self.clone();
        let mut removed_unknown_prompt = false;
        let mut removed_unknown_tools = false;
        let content = &message["content"];
        let text = match content.as_str() {
            Some(text) => text.to_owned(),
            None => content
                .as_array()
                .into_iter()
                .flatten()
                .filter(|block| block["type"] == "text")
                .filter_map(|block| block["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
        };
        if !text.is_empty() {
            self.content.push(text);
        }
        for (name, value) in message["sections"].as_object().into_iter().flatten() {
            if let Some(text) = value.as_str() {
                self.sections.insert(name, text);
            } else if value.is_null() {
                let existed = self.sections.remove(name.as_str()).is_some();
                if !existed && !had_prior_prompt {
                    removed_unknown_prompt = true;
                }
            }
        }
        for tool in message["toolsRemoved"].as_array().into_iter().flatten() {
            if let Some(name) = tool["name"].as_str() {
                let existed = remove_ordered(&mut self.tools, name);
                if !existed && !had_prior_tools {
                    removed_unknown_tools = true;
                }
            }
        }
        for tool in message["toolsAdded"].as_array().into_iter().flatten() {
            if let Some(name) = tool["name"].as_str() {
                upsert_ordered(&mut self.tools, name, tool);
            }
        }
        SystemApplyDelta {
            prompt_changed: removed_unknown_prompt || !before.same_prompt(self),
            tools_changed: removed_unknown_tools || !before.same_tools(self),
            removed_unknown_prompt,
            removed_unknown_tools,
        }
    }

    fn has_prompt(&self) -> bool {
        !self.content.is_empty() || !self.sections.is_empty()
    }

    fn has_tools(&self) -> bool {
        !self.tools.is_empty()
    }

    fn normalized_content(&self) -> String {
        self.content.join("\n\n")
    }

    fn same_prompt(&self, other: &Self) -> bool {
        self.normalized_content() == other.normalized_content() && self.sections == other.sections
    }

    fn same_tools(&self, other: &Self) -> bool {
        self.tools == other.tools
    }

    fn tokens(&self) -> (i64, i64) {
        let mut prompt = Size::default();
        for part in self
            .content
            .iter()
            .map(String::as_str)
            .chain(self.sections.values().copied())
            .filter(|s| !s.is_empty())
        {
            if prompt.quarters > 0 {
                prompt.text("\n\n");
            }
            prompt.text(part);
        }
        let tools = self
            .tools
            .iter()
            .map(|(_, tool)| {
                let mut size = Size::default();
                size.text(&tool.to_string());
                size.estimated()
            })
            .sum();
        (prompt.estimated(), tools)
    }
}

fn project_entries<'a>(branch: &[&'a Value]) -> (Option<usize>, Vec<(usize, &'a Value)>) {
    let compact = branch.iter().rposition(|e| e["type"] == "compaction");
    let mut projected = Vec::new();
    if let Some(index) = compact {
        projected.push((index, branch[index]));
        let keep = branch[index]["firstKeptEntryId"].as_str();
        if let Some(start) = keep.and_then(|id| branch[..index].iter().position(|e| e["id"] == id))
        {
            projected.extend(
                branch[start..index]
                    .iter()
                    .enumerate()
                    .filter(|(_, e)| e["type"] != "compaction" && e["message"]["role"] != "system")
                    .map(|(i, &e)| (start + i, e)),
            );
        }
    }
    let start = compact.map_or(0, |i| i + 1);
    projected.extend(
        branch[start..]
            .iter()
            .enumerate()
            .map(|(i, &e)| (start + i, e)),
    );
    (compact, projected)
}

fn context_edits<'a>(projected: &[(usize, &'a Value)]) -> HashMap<&'a str, &'a Value> {
    projected
        .iter()
        .filter(|(_, e)| e["type"] == "context_edit")
        .filter_map(|(_, e)| Some((e["targetId"].as_str()?, e.get("replacement")?)))
        .collect()
}

struct SystemReplay<'a> {
    state: SystemState<'a>,
    had_prompt: bool,
    had_tools: bool,
    removed_unknown_prompt: bool,
    removed_unknown_tools: bool,
}

fn replay_system_state<'a>(
    projected: &[(usize, &'a Value)],
    edits: &HashMap<&'a str, &'a Value>,
    seed: Option<SystemState<'a>>,
    had_prior_prompt_seed: bool,
    had_prior_tools_seed: bool,
) -> SystemReplay<'a> {
    let mut state = seed.unwrap_or_default();
    let mut had_prompt = had_prior_prompt_seed;
    let mut had_tools = had_prior_tools_seed;
    let mut removed_unknown_prompt = false;
    let mut removed_unknown_tools = false;
    for &(_, e) in projected {
        let replacement = e["id"].as_str().and_then(|id| edits.get(id).copied());
        if replacement.is_some_and(Value::is_null) {
            continue;
        }
        let message = if e["type"] == "compaction" && e["systemMessage"].is_object() {
            &e["systemMessage"]
        } else if e["type"] == "message" && e["message"]["role"] == "system" {
            &e["message"]
        } else {
            continue;
        };
        let delta = state.apply(message, had_prompt, had_tools);
        if delta.removed_unknown_prompt && !had_prompt && !state.has_prompt() {
            // Track prompt section removals against an absent JSONL prompt baseline.
            removed_unknown_prompt = true;
        }
        if delta.removed_unknown_tools && !had_tools && !state.has_tools() {
            // Track tool removals against an absent JSONL tool baseline.
            removed_unknown_tools = true;
        }
        if state.has_prompt() {
            had_prompt = true;
        }
        if state.has_tools() {
            had_tools = true;
        }
    }
    SystemReplay {
        state,
        had_prompt,
        had_tools,
        removed_unknown_prompt,
        removed_unknown_tools,
    }
}

fn assistant_model(message: &Value) -> Option<String> {
    model_name(&message["provider"], &message["model"])
        .or_else(|| model_name(&message["provider"], &message["responseModel"]))
}

/// Returns `Some(reply_model)` when an `event.jsonlAppend` batch is valid JSONL containing a
/// positive-usage assistant reply without a matching `marisa-context-inputs` signature entry in
/// the same batch.
pub(crate) fn unsigned_assistant_reply_model(lines: &[String]) -> Option<Option<String>> {
    let parsed: Vec<Value> = lines
        .iter()
        .map(|line| serde_json::from_str::<Value>(line).ok())
        .collect::<Option<Vec<_>>>()?;
    let signed_ids: HashSet<&str> = parsed
        .iter()
        .filter(|e| e["type"] == "custom" && e["customType"] == "marisa-context-inputs")
        .filter_map(|e| e["data"]["entryId"].as_str())
        .collect();
    parsed.iter().rev().find_map(|e| {
        let m = &e["message"];
        let valid = e["type"] == "message"
            && m["role"] == "assistant"
            && m["stopReason"] != "aborted"
            && m["stopReason"] != "error"
            && MessageTokenUsage::from_pi(m).is_some_and(|u| u.counts.total_tokens > 0);
        if !valid {
            return None;
        }
        if e["id"].as_str().is_some_and(|id| signed_ids.contains(id)) {
            return None;
        }
        Some(assistant_model(m))
    })
}

pub(crate) fn matches_model(expected: &str, reported: Option<&str>) -> bool {
    reported.is_some_and(|id| {
        id == expected
            || (!expected.contains('/')
                && id
                    .split_once('/')
                    .is_some_and(|(_, model)| model == expected))
    })
}

pub(super) fn from_entries(
    entries: &[(usize, Value)],
    expected_model: Option<&str>,
    snapshot: Option<(&SessionContextUsage, Option<usize>)>,
) -> Option<SessionContextUsage> {
    let path = active_branch(entries);
    // Preserve the session's authoritative model and cursor across sibling branches;
    // only branch-specific prompt, tool, and signature data is scoped to the same branch.
    let session_previous = snapshot.map(|(usage, _)| usage);
    let session_cursor = snapshot.and_then(|(_, lines)| lines);
    // A snapshot from another branch cannot describe this leaf's prompt or tools.
    let same_branch = snapshot.filter(|(_, lines)| {
        let Some(lines) = lines else {
            return true;
        };
        let prior_leaf = entries.iter().rev().find(|(line, _)| line < lines);
        prior_leaf.is_none_or(|leaf| path.iter().any(|row| row.0 == leaf.0))
    });
    let cursor = same_branch.and_then(|(_, lines)| lines);
    let previous = same_branch.map(|(usage, _)| usage);
    let snapshot_boundary =
        session_previous
            .filter(|p| p.is_estimated)
            .and_then(|_| match session_cursor {
                Some(cursor) => path.iter().rposition(|(line, _)| *line < cursor),
                None => Some(path.len()),
            });
    let branch: Vec<_> = path.iter().map(|(_, entry)| entry).collect();
    let (compact, projected) = project_entries(&branch);
    let boundary = branch.iter().rposition(|e| {
        matches!(
            e["type"].as_str(),
            Some("context_edit" | "compaction" | "model_change")
        )
    });
    let edits = context_edits(&projected);
    let persisted_signatures: HashMap<&str, &str> = branch
        .iter()
        .filter(|e| e["type"] == "custom" && e["customType"] == "marisa-context-inputs")
        .filter_map(|e| {
            let data = e["data"].as_object()?;
            Some((
                data.get("entryId")?.as_str()?,
                data.get("signature")?.as_str()?,
            ))
        })
        .collect();
    let mut measured: Option<i64> = None;
    let mut conversation = 0;
    let mut has_messages = false;
    // Compaction can discard the entry that selected the current model. Model selection
    // follows the entire branch even while token accounting uses the projected messages,
    // and entries prior to the snapshot cursor cannot override a newer snapshot's model.
    let post_cursor_selected = session_cursor.and_then(|cursor| {
        path.iter().rev().find_map(|(line, e)| {
            (*line >= cursor && e["type"] == "model_change")
                .then(|| model_name(&e["provider"], &e["modelId"]))
                .flatten()
        })
    });
    let selected_model = branch.iter().rev().find_map(|e| {
        (e["type"] == "model_change")
            .then(|| model_name(&e["provider"], &e["modelId"]))
            .flatten()
    });
    let reported_model = branch.iter().rev().find_map(|e| {
        let m = &e["message"];
        (e["type"] == "message"
            && m["role"] == "assistant"
            && m["stopReason"] != "error"
            && m["stopReason"] != "aborted"
            && MessageTokenUsage::from_pi(m).is_some_and(|u| u.counts.total_tokens > 0))
        .then(|| assistant_model(m))
        .flatten()
    });
    let model = post_cursor_selected
        .or_else(|| session_previous.and_then(|p| p.model.clone()))
        .or(selected_model)
        .or(reported_model);
    let model = match expected_model {
        Some(expected) if !matches_model(expected, model.as_deref()) => Some(expected.to_owned()),
        _ => model,
    };
    let same_model = previous.filter(|p| p.model == model);
    let session_same_model = session_previous.filter(|p| p.model == model);
    let (new_prompt, new_tools) = match cursor {
        None => (false, false),
        Some(cursor) => {
            let before_branch: Vec<_> = path
                .iter()
                .filter(|(line, _)| *line < cursor)
                .map(|(_, entry)| entry)
                .collect();
            let (_, before_projected) = project_entries(&before_branch);
            let before_edits = context_edits(&before_projected);
            let before = replay_system_state(&before_projected, &before_edits, None, false, false);
            let post_cursor_compaction = compact.filter(|&index| path[index].0 >= cursor);
            if let Some(compact_index) = post_cursor_compaction {
                if branch[compact_index]["systemMessage"].is_object() {
                    let after = replay_system_state(
                        &projected,
                        &edits,
                        None,
                        before.had_prompt,
                        before.had_tools,
                    );
                    (
                        after.removed_unknown_prompt || !before.state.same_prompt(&after.state),
                        after.removed_unknown_tools || !before.state.same_tools(&after.state),
                    )
                } else {
                    let post_compaction: Vec<_> = projected
                        .iter()
                        .copied()
                        .filter(|&(index, _)| index > compact_index)
                        .collect();
                    let after = replay_system_state(
                        &post_compaction,
                        &edits,
                        Some(before.state.clone()),
                        before.had_prompt,
                        before.had_tools,
                    );
                    (
                        after.removed_unknown_prompt || !before.state.same_prompt(&after.state),
                        after.removed_unknown_tools || !before.state.same_tools(&after.state),
                    )
                }
            } else {
                let after = replay_system_state(&projected, &edits, None, false, false);
                let post_cursor: Vec<_> = projected
                    .iter()
                    .copied()
                    .filter(|&(index, _)| path[index].0 >= cursor)
                    .collect();
                let post = replay_system_state(
                    &post_cursor,
                    &edits,
                    None,
                    before.had_prompt,
                    before.had_tools,
                );
                (
                    (!before.had_prompt && post.removed_unknown_prompt)
                        || !before.state.same_prompt(&after.state),
                    (!before.had_tools && post.removed_unknown_tools)
                        || !before.state.same_tools(&after.state),
                )
            }
        }
    };
    let new_system = new_prompt || new_tools;
    let active_signature = same_model
        .filter(|_| !new_system)
        .and_then(|p| p.input_signature.as_deref())
        .filter(|s| !s.is_empty());
    let mut system = None::<SystemState>;
    let mut had_prompt = false;
    let mut had_tools = false;
    let mut updated = branch
        .iter()
        .filter(|e| {
            matches!(
                e["type"].as_str(),
                Some("compaction" | "model_change" | "context_edit")
            )
        })
        .filter_map(|e| timestamp(&e["timestamp"]))
        .max();
    for (index, e) in projected {
        let m = &e["message"];
        let replacement = e["id"].as_str().and_then(|id| edits.get(id).copied());
        if replacement.is_some_and(Value::is_null) {
            continue;
        }
        let content = replacement.and_then(|r| r.get("content"));
        let mut size = Size::default();

        let mut usage_tokens = None;
        match e["type"].as_str() {
            Some("compaction") => {
                if e["systemMessage"].is_object() {
                    let state = system.get_or_insert_with(Default::default);
                    state.apply(&e["systemMessage"], had_prompt, had_tools);
                    if state.has_prompt() {
                        had_prompt = true;
                    }
                    if state.has_tools() {
                        had_tools = true;
                    }
                }
                size.text(e["summary"].as_str().unwrap_or_default())
            }
            Some("branch_summary") => size.text(e["summary"].as_str().unwrap_or_default()),
            Some("custom") if e["customType"] == "marisa-side-message" => {
                size.content(content.unwrap_or(&e["data"]["content"]));
            }
            Some("custom_message") => size.content(content.unwrap_or(&e["content"])),
            Some("message") => match m["role"].as_str().unwrap_or_default() {
                "system" => {
                    let state = system.get_or_insert_with(Default::default);
                    if state.apply(m, had_prompt, had_tools).any_change() {
                        measured = None;
                    }
                    if state.has_prompt() {
                        had_prompt = true;
                    }
                    if state.has_tools() {
                        had_tools = true;
                    }
                    updated = updated
                        .max(timestamp(&e["timestamp"]).or_else(|| timestamp(&m["timestamp"])));
                    continue;
                }
                "assistant" | "user" | "toolResult" | "custom" => {
                    size.content(content.unwrap_or(&m["content"]));
                    if m["role"] == "assistant"
                        && m["stopReason"] != "aborted"
                        && m["stopReason"] != "error"
                        && boundary.max(snapshot_boundary).is_none_or(|i| index > i)
                    {
                        usage_tokens = MessageTokenUsage::from_pi(m)
                            .map(|u| u.counts.total_tokens)
                            .filter(|n| *n > 0);
                        if usage_tokens.is_some() {
                            let model_mismatch = model.as_deref().is_some_and(|active| {
                                !matches_model(active, assistant_model(m).as_deref())
                            });
                            let signature_mismatch = active_signature.is_some_and(|expected| {
                                let recorded = e["id"]
                                    .as_str()
                                    .and_then(|id| persisted_signatures.get(id).copied());
                                recorded != Some(expected)
                            });
                            if model_mismatch || signature_mismatch {
                                usage_tokens = None;
                                measured = None;
                            }
                        }
                    }
                }
                "branchSummary" | "compactionSummary" => {
                    size.text(m["summary"].as_str().unwrap_or_default())
                }
                "bashExecution" if m["excludeFromContext"] != true => {
                    size.text(m["command"].as_str().unwrap_or_default());
                    size.text(m["output"].as_str().unwrap_or_default());
                }
                _ => continue,
            },
            _ => continue,
        }
        has_messages = true;
        conversation = (conversation + size.estimated()).min(MAX_SAFE_INT);
        measured = usage_tokens
            .or_else(|| measured.map(|tokens| (tokens + size.pi_estimated()).min(MAX_SAFE_INT)));
        updated = updated.max(timestamp(&e["timestamp"]).or_else(|| timestamp(&m["timestamp"])));
    }
    let components = system.as_ref().map(SystemState::tokens);
    let mut system_prompt_tokens = components.map(|c| c.0);
    let mut tool_definitions_tokens = components.map(|c| c.1);
    if let Some(p) = previous.filter(|_| same_model.is_some() || measured.is_none()) {
        // Live forced prompts (including Side Chat transcripts) and live tool definitions
        // may be absent from Pi's JSONL; preserve each unchanged component independently.
        if !new_prompt {
            system_prompt_tokens = p.system_prompt_tokens.or(system_prompt_tokens);
        }
        if !new_tools {
            tool_definitions_tokens = p.tool_definitions_tokens.or(tool_definitions_tokens);
        }
    }
    let overhead = system_prompt_tokens
        .unwrap_or(0)
        .saturating_add(tool_definitions_tokens.unwrap_or(0));
    let measured = measured.filter(|&n| n >= overhead);
    (has_messages || system.is_some() || boundary.is_some()).then(|| SessionContextUsage {
        used_tokens: Some(
            measured.unwrap_or(conversation.saturating_add(overhead).min(MAX_SAFE_INT)),
        ),
        context_window: session_same_model.and_then(|p| p.context_window),
        system_prompt_tokens,
        tool_definitions_tokens,
        conversation_tokens: Some(conversation),
        is_estimated: measured.is_none(),
        model,
        input_signature: active_signature.map(str::to_owned),
        updated_at: updated.map(|t| t.to_rfc3339_opts(SecondsFormat::Millis, true)),
        ..Default::default()
    })
}
