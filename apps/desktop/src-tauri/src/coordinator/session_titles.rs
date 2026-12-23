use super::*;

use crate::db::MAX_MANUAL_TITLE_CHARS;
const MAX_GENERATED_TITLE_CHARS: usize = 60;
const MAX_INITIAL_PROMPT_CHARS: usize = 2_000;
const MAX_RECAP_MESSAGE_CHARS: usize = 1_200;
const MAX_RECAP_TOTAL_CHARS: usize = 8_000;

pub(super) fn normalize_session_title(raw: &str, max_chars: usize) -> Option<String> {
    let collapsed = raw
        .split(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let clipped: String = collapsed.chars().take(max_chars).collect();
    let trimmed = clipped.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn clip_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

pub(super) fn build_recap_messages(messages: &[ChatMessageView]) -> Vec<Value> {
    let mut cleaned: Vec<(&'static str, String)> = Vec::new();
    for msg in messages {
        let role = match msg.role {
            ChatMessageViewRole::User => "user",
            ChatMessageViewRole::Assistant => "assistant",
            ChatMessageViewRole::System => continue,
        };
        let compact = crate::composer::compact_prompt_text(&msg.content);
        let trimmed = compact.trim();
        if trimmed.is_empty() {
            continue;
        }
        cleaned.push((role, clip_chars(trimmed, MAX_RECAP_MESSAGE_CHARS)));
    }
    if cleaned.is_empty() {
        return Vec::new();
    }

    let total_chars: usize = cleaned.iter().map(|(_, text)| text.chars().count()).sum();
    if total_chars <= MAX_RECAP_TOTAL_CHARS {
        return cleaned
            .into_iter()
            .map(|(role, text)| json!({ "role": role, "text": text }))
            .collect();
    }

    // Preserve the opening user message and pack as many of the latest turns as fit.
    let first_user_idx = cleaned.iter().position(|(role, _)| *role == "user");
    let mut selected_indices = Vec::new();
    let mut budget = MAX_RECAP_TOTAL_CHARS;

    if let Some(idx) = first_user_idx {
        let len = cleaned[idx].1.chars().count();
        budget = budget.saturating_sub(len);
        selected_indices.push(idx);
    }

    let mut tail_indices = Vec::new();
    for idx in (0..cleaned.len()).rev() {
        if Some(idx) == first_user_idx {
            continue;
        }
        let len = cleaned[idx].1.chars().count();
        if len > budget {
            if tail_indices.is_empty() && budget > 0 {
                tail_indices.push((idx, budget));
            }
            break;
        }
        budget -= len;
        tail_indices.push((idx, len));
    }
    tail_indices.reverse();

    let mut result = Vec::new();
    if let Some(idx) = first_user_idx {
        let (role, text) = &cleaned[idx];
        result.push(json!({ "role": role, "text": text }));
    }
    for (idx, limit) in tail_indices {
        let (role, text) = &cleaned[idx];
        result.push(json!({ "role": role, "text": clip_chars(text, limit) }));
    }
    result
}

struct AutoNamingGuard {
    core: Arc<Core>,
    session_id: String,
}

impl Drop for AutoNamingGuard {
    fn drop(&mut self) {
        self.core
            .auto_naming_sessions
            .lock()
            .remove(&self.session_id);
    }
}

impl Core {
    pub(super) fn title_revision(&self, id: &str) -> u64 {
        self.title_revisions.lock().get(id).copied().unwrap_or(0)
    }

    pub(super) fn bump_title_revision(&self, id: &str) -> u64 {
        let mut revs = self.title_revisions.lock();
        let entry = revs.entry(id.to_owned()).or_insert(0);
        *entry = entry.saturating_add(1);
        *entry
    }

    pub(super) fn cleanup_session_title_state(&self, ids: &[String]) {
        let mut revs = self.title_revisions.lock();
        let mut active = self.auto_naming_sessions.lock();
        for id in ids {
            revs.remove(id);
            active.remove(id);
        }
    }

    pub fn rename_session(&self, id: &str, raw_title: &str) -> Result<AgentSessionRecord> {
        let title = normalize_session_title(raw_title, MAX_MANUAL_TITLE_CHARS)
            .context("会话名称不能为空")?;
        self.bump_title_revision(id);
        let updated = self.db.update::<AgentSessionRecord>(
            Sessions,
            id,
            json!({
                "title": title,
                "titleSource": SessionTitleSource::User,
            }),
            &["title", "titleSource"],
        )?;
        let _ = self.stream(
            &updated,
            json!({
                "kind": "title_updated",
                "title": updated["title"],
                "titleSource": SessionTitleSource::User,
            }),
        );
        Ok(serde_json::from_value(updated)?)
    }

    async fn request_generated_title(
        self: &Arc<Self>,
        local_node: &Arc<Node>,
        session: &Value,
        project: &Value,
        mode: &str,
        hint: Option<&str>,
        messages: Vec<Value>,
    ) -> Result<String> {
        let (model, _) = self.effective_settings(session, project)?;
        let custom_gateway = self.model_gateway(local_node, &model).await?;
        let folder_alias = session["folderId"]
            .as_str()
            .and_then(|fid| self.db.get(Folders, fid).ok())
            .and_then(|f| f["alias"].as_str().map(str::to_owned));
        let mut params = json!({
            "model": model,
            "customModelGateway": custom_gateway,
            "projectName": project["name"],
            "folderAlias": folder_alias,
            "currentTitle": session["title"],
            "mode": mode,
            "messages": messages,
        });
        if let Some(h) = hint.map(str::trim).filter(|s| !s.is_empty()) {
            params["hint"] = json!(clip_chars(h, 240));
        }
        let reply = local_node
            .peer
            .request("runtime.generateSessionTitle", params)
            .await?;
        let raw_title = reply["title"]
            .as_str()
            .context("模型未返回有效的会话名称")?;
        normalize_session_title(raw_title, MAX_GENERATED_TITLE_CHARS)
            .context("模型返回了空的会话名称")
    }

    pub async fn recap_session_title(
        self: &Arc<Self>,
        id: &str,
        hint: Option<&str>,
    ) -> Result<AgentSessionRecord> {
        let _permit = self.admit_work().await?;
        let session = self.db.get(Sessions, id)?;
        let project = self.db.get(Projects, field(&session, "projectId")?)?;
        let history = self.history.messages(id)?;
        let payload_messages = build_recap_messages(&history);
        ensure!(
            !payload_messages.is_empty(),
            "当前会话还没有对话内容，无法重新命名"
        );
        let start_rev = self.title_revision(id);
        let local_node = self.node("local", false).await?;
        let title = self
            .request_generated_title(
                &local_node,
                &session,
                &project,
                "recap",
                hint,
                payload_messages,
            )
            .await?;

        // Respect a concurrent manual rename that landed while the recap request was in flight.
        if self.title_revision(id) != start_rev {
            return Ok(serde_json::from_value(self.get_session(id)?)?);
        }

        let updated = self.db.update::<AgentSessionRecord>(
            Sessions,
            id,
            json!({
                "title": title,
                "titleSource": SessionTitleSource::Auto,
            }),
            &["title", "titleSource"],
        )?;
        let _ = self.stream(
            &updated,
            json!({
                "kind": "title_updated",
                "title": updated["title"],
                "titleSource": SessionTitleSource::Auto,
            }),
        );
        Ok(serde_json::from_value(updated)?)
    }

    pub(super) fn spawn_initial_session_title(self: &Arc<Self>, id: &str, prompt_text: &str) {
        let compact = crate::composer::compact_prompt_text(prompt_text);
        let trimmed = compact.trim();
        if trimmed.is_empty() {
            return;
        }
        let prompt_excerpt = clip_chars(trimmed, MAX_INITIAL_PROMPT_CHARS);
        if !self.auto_naming_sessions.lock().insert(id.to_owned()) {
            return;
        }
        let start_rev = self.title_revision(id);
        let core = Arc::clone(self);
        let session_id = id.to_owned();
        tokio::spawn(async move {
            let _guard = AutoNamingGuard {
                core: Arc::clone(&core),
                session_id: session_id.clone(),
            };
            if core.exiting.load(Ordering::SeqCst) {
                return;
            }
            let Ok(session) = core.db.get(Sessions, &session_id) else {
                return;
            };
            if session["titleSource"] != "default" {
                return;
            }
            let Ok(project_id) = field(&session, "projectId") else {
                return;
            };
            let Ok(project) = core.db.get(Projects, project_id) else {
                return;
            };

            let local_node = {
                let existing = core
                    .nodes
                    .lock()
                    .current
                    .get(&("local".into(), false))
                    .cloned();
                match existing {
                    Some(node) if node.peer.alive() => node,
                    _ => {
                        #[cfg(test)]
                        {
                            return;
                        }
                        #[cfg(not(test))]
                        match core.node("local", false).await {
                            Ok(node) => node,
                            Err(e) => {
                                log::warn!(
                                    "Could not connect local sidecar for auto title on {session_id}: {e:#}"
                                );
                                return;
                            }
                        }
                    }
                }
            };
            if !local_node.supports_session_title {
                return;
            }

            let title = match core
                .request_generated_title(
                    &local_node,
                    &session,
                    &project,
                    "initial",
                    None,
                    vec![json!({ "role": "user", "text": prompt_excerpt })],
                )
                .await
            {
                Ok(t) => t,
                Err(e) => {
                    log::warn!("Auto session title generation failed for {session_id}: {e:#}");
                    return;
                }
            };

            if core.title_revision(&session_id) != start_rev {
                return;
            }
            match core.db.update_if::<AgentSessionRecord>(
                Sessions,
                &session_id,
                json!({
                    "title": title,
                    "titleSource": SessionTitleSource::Auto,
                }),
                &["title", "titleSource"],
                |cur| {
                    ensure!(
                        cur["titleSource"] == "default",
                        "session title already updated"
                    );
                    Ok(())
                },
            ) {
                Ok(updated) => {
                    let _ = core.stream(
                        &updated,
                        json!({
                            "kind": "title_updated",
                            "title": updated["title"],
                            "titleSource": SessionTitleSource::Auto,
                        }),
                    );
                }
                Err(_) => {
                    // Session was deleted or renamed in the meantime; ignore cleanly.
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    type RecordedEvents = Arc<Mutex<Vec<(String, Value)>>>;

    fn make_core() -> Result<(tempfile::TempDir, Arc<Core>, RecordedEvents)> {
        let dir = tempfile::tempdir()?;
        let emitted = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&emitted);
        let events: Events = Arc::new(move |name, payload| {
            sink.lock().push((name.to_owned(), payload));
            Ok(())
        });
        let core = Core::new(dir.path().to_path_buf(), dir.path().to_path_buf(), events)?;
        Ok((dir, core, emitted))
    }

    fn attach_title_node(core: &Arc<Core>, handler: Handler, supports_session_title: bool) -> Peer {
        let (desktop, runtime) = tokio::io::duplex(131072);
        let (r, w) = tokio::io::split(desktop);
        let generation = db::id();
        let peer = Peer::spawn(r, w, core.handler(generation.clone()));
        core.nodes.lock().current.insert(
            ("local".into(), false),
            Arc::new(Node {
                side_chat: false,
                supports_session_title,
                supports_context_usage: false,
                supports_remote_mcp_bridge: false,
                supports_inline_skills: false,
                remote_channel: None,
                last_used: Mutex::new(Instant::now()),
                exited: None,
                remote: None,
                generation,
                peer,
                local_model_gateway: OnceCell::new(),
                local_fetch_proxy: tokio::sync::OnceCell::new(),
                supports_network_settings: false,
            }),
        );
        let (r, w) = tokio::io::split(runtime);
        Peer::spawn(r, w, handler)
    }

    #[test]
    fn default_session_title_and_manual_rename_emit_title_updated() -> Result<()> {
        let (_dir, core, emitted) = make_core()?;
        let project = core
            .db
            .project(None, &json!({"name": "Demo"}), &ApprovalMode::Smart)?;
        let session = core.db.session(
            &json!({"projectId": project["id"], "scope": "project"}),
            None,
        )?;
        assert_eq!(session["title"], "新会话");
        assert_eq!(session["titleSource"], "default");

        let sid = field(&session, "id")?;
        assert!(core.rename_session(sid, "   \n\t ").is_err());

        let renamed = core.rename_session(sid, "  修复  登录\nToken 刷新  ")?;
        assert_eq!(renamed.title, "修复 登录 Token 刷新");
        assert_eq!(renamed.title_source, Some(SessionTitleSource::User));

        let events = emitted.lock();
        assert!(events.iter().any(|(name, payload)| {
            name == "marisa://session-stream"
                && payload["sessionId"] == sid
                && payload["payload"]["kind"] == "title_updated"
                && payload["payload"]["title"] == "修复 登录 Token 刷新"
                && payload["payload"]["titleSource"] == "user"
        }));
        Ok(())
    }

    #[tokio::test]
    async fn first_prompt_auto_names_default_session_without_clobbering_explicit_titles(
    ) -> Result<()> {
        let (_dir, core, emitted) = make_core()?;
        let project = core
            .db
            .project(None, &json!({"name": "Marisa"}), &ApprovalMode::Smart)?;
        let default_session = core.db.session(
            &json!({"projectId": project["id"], "scope": "project"}),
            None,
        )?;
        let explicit_session = core.db.session(
            &json!({
                "projectId": project["id"],
                "scope": "project",
                "title": "TASK-1: 保留标题"
            }),
            None,
        )?;
        assert_eq!(explicit_session["titleSource"], "user");

        let (tx, mut rx) = mpsc::unbounded_channel();
        let _runtime = attach_title_node(
            &core,
            Arc::new(move |method, params| {
                let tx = tx.clone();
                async move {
                    let _ = tx.send((method.clone(), params.clone()));
                    match method.as_str() {
                        "session.open" => {
                            Ok(json!({"sessionId": params["session"]["id"], "model": null}))
                        }
                        "session.prompt" => Ok(json!({"accepted": true})),
                        "runtime.generateSessionTitle" => Ok(json!({"title": "实现自动会话命名"})),
                        other => bail!("unexpected RPC {other}"),
                    }
                }
                .boxed()
            }),
            true,
        );

        let default_id = field(&default_session, "id")?.to_owned();
        let explicit_id = field(&explicit_session, "id")?.to_owned();

        // First prompt on default session triggers background initial naming.
        assert!(
            core.prompt(
                &default_id,
                "帮我把会话命名改成模型自动起名",
                None,
                ExpectedRole::default()
            )
            .await?
        );

        let mut got_title_rpc = false;
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if let Ok(Some((method, params))) =
                tokio::time::timeout(Duration::from_millis(50), rx.recv()).await
            {
                if method == "runtime.generateSessionTitle" {
                    assert_eq!(params["mode"], "initial");
                    assert_eq!(params["projectName"], "Marisa");
                    got_title_rpc = true;
                }
            }
            if core.db.get(Sessions, &default_id)?["title"] == "实现自动会话命名" {
                break;
            }
        }
        assert!(got_title_rpc);
        let updated = core.db.get(Sessions, &default_id)?;
        assert_eq!(updated["title"], "实现自动会话命名");
        assert_eq!(updated["titleSource"], "auto");
        assert!(emitted.lock().iter().any(|(name, payload)| {
            name == "marisa://session-stream"
                && payload["sessionId"] == default_id
                && payload["payload"]["kind"] == "title_updated"
                && payload["payload"]["title"] == "实现自动会话命名"
                && payload["payload"]["titleSource"] == "auto"
        }));

        // Explicit-title session does NOT trigger auto-naming on first prompt.
        assert!(
            core.prompt(
                &explicit_id,
                "hello explicit",
                None,
                ExpectedRole::default()
            )
            .await?
        );
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            core.db.get(Sessions, &explicit_id)?["title"],
            "TASK-1: 保留标题"
        );
        Ok(())
    }

    #[tokio::test]
    async fn manual_rename_wins_over_in_flight_auto_title() -> Result<()> {
        let (_dir, core, _emitted) = make_core()?;
        let project = core
            .db
            .project(None, &json!({"name": "Marisa"}), &ApprovalMode::Smart)?;
        let session = core.db.session(
            &json!({"projectId": project["id"], "scope": "project"}),
            None,
        )?;
        let sid = field(&session, "id")?.to_owned();

        let (started_tx, started_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let started = Arc::new(Mutex::new(Some(started_tx)));
        let release = Arc::new(AsyncMutex::new(Some(release_rx)));

        let _runtime = attach_title_node(
            &core,
            Arc::new(move |method, params| {
                let started = Arc::clone(&started);
                let release = Arc::clone(&release);
                async move {
                    match method.as_str() {
                        "session.open" => {
                            Ok(json!({"sessionId": params["session"]["id"], "model": null}))
                        }
                        "session.prompt" => Ok(json!({"accepted": true})),
                        "runtime.generateSessionTitle" => {
                            if let Some(tx) = started.lock().take() {
                                let _ = tx.send(());
                            }
                            if let Some(rx) = release.lock().await.take() {
                                let _ = rx.await;
                            }
                            Ok(json!({"title": "迟到的自动标题"}))
                        }
                        other => bail!("unexpected RPC {other}"),
                    }
                }
                .boxed()
            }),
            true,
        );

        core.prompt(&sid, "帮我重构代码", None, ExpectedRole::default())
            .await?;
        tokio::time::timeout(Duration::from_secs(2), started_rx).await??;

        // User manually renames while auto-title is still in flight.
        let renamed = core.rename_session(&sid, "用户自定义标题")?;
        assert_eq!(renamed.title, "用户自定义标题");

        let _ = release_tx.send(());
        tokio::time::sleep(Duration::from_millis(80)).await;

        let after = core.db.get(Sessions, &sid)?;
        assert_eq!(after["title"], "用户自定义标题");
        assert_eq!(after["titleSource"], "user");
        Ok(())
    }

    #[tokio::test]
    async fn recap_session_title_summarizes_history_and_rejects_empty_session() -> Result<()> {
        let (_dir, core, emitted) = make_core()?;
        let project = core
            .db
            .project(None, &json!({"name": "Marisa"}), &ApprovalMode::Smart)?;
        let session = core.db.session(
            &json!({"projectId": project["id"], "scope": "project"}),
            None,
        )?;
        let sid = field(&session, "id")?.to_owned();

        let captured = Arc::new(Mutex::new(None::<Value>));
        let sink = Arc::clone(&captured);
        let _runtime = attach_title_node(
            &core,
            Arc::new(move |method, params| {
                let sink = Arc::clone(&sink);
                async move {
                    match method.as_str() {
                        "runtime.generateSessionTitle" => {
                            *sink.lock() = Some(params);
                            Ok(json!({"title": "重构侧边栏并支持 /recap 命名"}))
                        }
                        other => bail!("unexpected RPC {other}"),
                    }
                }
                .boxed()
            }),
            true,
        );

        // Empty session cannot be recapped.
        assert!(core.recap_session_title(&sid, None).await.is_err());

        // Populate session history JSONL.
        core.history.append(
            &sid,
            &[
                json!({"type":"session","id":sid,"version":3,"timestamp":"2026-01-01T00:00:00Z","cwd":"/tmp"}).to_string(),
                json!({"type":"message","id":"m1","parentId":null,"timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"帮我给 session 添加自动命名和 /recap"}}).to_string(),
                json!({"type":"message","id":"m2","parentId":"m1","timestamp":"2026-01-01T00:00:02Z","message":{"role":"assistant","content":[{"type":"text","text":"好的，我已经实现了模型自动起名、手动改名和 /recap 重新命名。"}]}}).to_string(),
            ],
        )?;

        let recapped = core.recap_session_title(&sid, Some("简短一点")).await?;
        assert_eq!(recapped.title, "重构侧边栏并支持 /recap 命名");
        assert_eq!(recapped.title_source, Some(SessionTitleSource::Auto));

        let req = captured.lock().clone().expect("expected RPC params");
        assert_eq!(req["mode"], "recap");
        assert_eq!(req["hint"], "简短一点");
        assert_eq!(req["messages"].as_array().map(Vec::len), Some(2));

        assert!(emitted.lock().iter().any(|(name, payload)| {
            name == "marisa://session-stream"
                && payload["sessionId"] == sid
                && payload["payload"]["kind"] == "title_updated"
                && payload["payload"]["title"] == "重构侧边栏并支持 /recap 命名"
        }));
        Ok(())
    }
}
