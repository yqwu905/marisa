use super::*;

impl Core {
    pub async fn create_side_chat(
        self: &Arc<Self>,
        input: &CreateSideChatInput,
    ) -> Result<AgentSessionRecord> {
        let _permit = self.admit_work().await?;
        let _tree = self
            .policy_tree(&input.parent_session_id)?
            .read_owned()
            .await;
        let chat = {
            // Reserve before a cascade takes its snapshot, or after it has deleted the parent.
            let _deletion = self.deletion_lock.lock().await;
            let parent = self.db.get(Sessions, &input.parent_session_id)?;
            self.reserve_session(&json!({
                "sessionKind":"side_chat", "scope":parent["scope"], "projectId":parent["projectId"],
                "folderId":parent["folderId"], "linkedTaskId":parent["linkedTaskId"],
                "model":input.model.as_deref().filter(|m| !m.trim().is_empty()),
                "thinkingLevel":input.thinking_level.as_deref().filter(|v| !v.trim().is_empty()),
                "title":input.title.as_deref().unwrap_or("Side Chat")
            }), Some(&input.parent_session_id))?
        };
        let id = field(&chat, "id")?;
        if let Err(error) = self
            .open_admitted(
                id,
                &ExpectedRole::default(),
                &CancellationToken::new(),
                None,
            )
            .await
        {
            self.delete_session(id).await?;
            return Err(error);
        }
        Ok(serde_json::from_value(self.get_session(id)?)?)
    }

    pub async fn promote_side_chat(
        &self,
        id: &str,
        title: Option<String>,
    ) -> Result<AgentSessionRecord> {
        let _permit = self.admit_work().await?;
        let turn = Arc::new(self.db.try_turn_lock(id)?.context("Side Chat is busy")?);
        let _tree = self.policy_tree(id)?.write_owned().await;
        let _deletion = self.deletion_lock.lock().await;
        let prompt = self.lock(format!("prompt/{id}"));
        let _prompt = prompt.lock().await;
        let session = self.lock(format!("session/{id}"));
        let _session = session.lock().await;
        let cleanup = self.lock(format!("open-cleanup/{id}"));
        let _cleanup = cleanup.lock().await;
        let s = self.db.get(Sessions, id)?;
        ensure!(s["sessionKind"] == "side_chat", "Expected a Side Chat");
        ensure!(
            !self.bindings.lock().get(id).is_some_and(|b| b.busy),
            "Side Chat is busy"
        );
        let host = field(&s, "nodeHost")?;
        let lifecycle = self.lock(format!("node/{host}"));
        let _connected = lifecycle.lock().await;
        if let Some(n) = self.bound_node(id) {
            ensure!(
                self.close_session_or_retire(host, &n, id, Some(&turn))
                    .await?,
                "Runtime retired after unconfirmed session.close"
            );
        }
        self.release(id);
        let current_lines = self.history.line_count(id).ok();
        let conversation_tokens = current_lines
            .filter(|&lines| lines > 0)
            .and_then(|_| {
                self.history
                    .estimate_context_usage(id, None, None)
                    .ok()
                    .flatten()
            })
            .and_then(|u| u.conversation_tokens);
        let (promoted, invalidated_context) = {
            let mut floors = self.context_revisions.lock();
            let (promoted, invalidated_context) =
                self.db
                    .promote_side_chat(id, title, &turn, current_lines, conversation_tokens)?;
            let entry = floors.entry(id.to_owned()).or_default();
            entry.pending_live = None;
            entry.clear_legacy_open_state();
            entry.fallback_seq = 0;
            if let Some(rev) = invalidated_context.as_ref().and_then(|c| c.revision) {
                if rev > entry.persisted_rev {
                    entry.persisted_rev = rev;
                }
            }
            (promoted, invalidated_context)
        };
        if let Some(context_usage) = invalidated_context {
            if let Err(error) = self.stream(
                &promoted,
                json!({"kind": "context_updated", "contextUsage": context_usage}),
            ) {
                log::warn!("Could not emit promoted context invalidation for {id}: {error:#}");
            }
        }
        Ok(serde_json::from_value(promoted)?)
    }

    pub(super) fn parent_transcript(&self, session: &Value) -> Result<String> {
        self.parent_transcript_until(session, None)
    }

    pub(super) fn parent_transcript_until(
        &self,
        session: &Value,
        cutoff: Option<chrono::DateTime<chrono::Utc>>,
    ) -> Result<String> {
        let parent_id = field(session, "parentSessionId")?;
        let messages = match cutoff {
            Some(limit) => self.history.messages_until(parent_id, limit)?,
            None => self.history.messages(parent_id)?,
        };
        let mut remaining = 28_000;
        let mut blocks = Vec::new();
        for msg in messages.into_iter().rev() {
            let role = match msg.role {
                ChatMessageViewRole::User => "User",
                ChatMessageViewRole::Assistant => "Assistant",
                ChatMessageViewRole::System => "System",
            };
            let mut body = crate::composer::compact_prompt_text(&msg.content);
            for call in msg.tool_calls.into_iter().flatten() {
                let intent: String = call.intent.unwrap_or_default().chars().take(160).collect();
                let args: String = serde_json::to_string(&call.args)?
                    .chars()
                    .take(240)
                    .collect();
                body.push_str(&format!(
                    "\n[{} {:?}] {} {args}",
                    call.tool_name, call.status, intent
                ));
                for excerpt in [
                    Some(call.output.as_str()),
                    call.diff.as_deref(),
                    call.patch
                        .as_deref()
                        .filter(|patch| Some(*patch) != call.diff.as_deref()),
                ]
                .into_iter()
                .flatten()
                .filter(|s| !s.is_empty())
                {
                    body.push('\n');
                    body.extend(excerpt.chars().take(1_200));
                }
            }
            if body.trim().is_empty() {
                continue;
            }
            let prefix = role.len() + 2;
            if remaining <= prefix {
                break;
            }
            let count = remaining - prefix;
            let start = body
                .char_indices()
                .rev()
                .nth(count - 1)
                .map_or(0, |(i, _)| i);
            let block = format!("{role}: {}", &body[start..]);
            remaining = remaining.saturating_sub(block.chars().count() + 2);
            blocks.push(block);
        }
        blocks.reverse();
        Ok(blocks.join("\n\n"))
    }
}
