use super::*;

impl Core {
    pub async fn fork_session(
        self: &Arc<Self>,
        input: &ForkSessionInput,
    ) -> Result<AgentSessionRecord> {
        let _permit = self.admit_work().await?;
        let _deletion = self.deletion_lock.lock().await;
        let source = self.db.get(Sessions, &input.source_session_id)?;
        let message_id = input.message_id.trim();
        ensure!(!message_id.is_empty(), "Fork target message ID is required");
        let folder = source["folderId"]
            .as_str()
            .map(|id| self.folder(id))
            .transpose()?;
        let root = self.root.to_string_lossy();
        let cwd = folder.as_ref().map(|f| f.path.as_str()).unwrap_or(&root);
        let id = db::id();
        let inherited_context = if source["sessionKind"] == "side_chat" {
            let transcript = match self
                .db
                .side_chat_reply_context(&input.source_session_id, message_id)?
            {
                Some(recorded) => recorded,
                None => match self
                    .history
                    .entry_timestamp(&input.source_session_id, message_id)?
                    .and_then(|ts| chrono::DateTime::parse_from_rfc3339(&ts).ok())
                    .map(|dt| dt.with_timezone(&chrono::Utc))
                {
                    Some(cutoff) => self.parent_transcript_until(&source, Some(cutoff))?,
                    None => String::new(),
                },
            };
            (!transcript.trim().is_empty()).then_some(transcript)
        } else {
            None
        };
        let lines = self.history.fork_lines(
            &input.source_session_id,
            message_id,
            &id,
            cwd,
            inherited_context.as_deref(),
        )?;
        let manual_title = input
            .title
            .as_deref()
            .and_then(|s| session_titles::normalize_session_title(s, db::MAX_MANUAL_TITLE_CHARS));
        self.history.write_lines(&id, &lines)?;
        match self.db.record_session_fork(
            &id,
            &input.source_session_id,
            message_id,
            manual_title,
            lines.len(),
        ) {
            Ok(session) => Ok(session),
            Err(error) => {
                self.history
                    .remove(&id)
                    .with_context(|| format!("Failed to clean up fork after {error}"))?;
                Err(error)
            }
        }
    }
}
