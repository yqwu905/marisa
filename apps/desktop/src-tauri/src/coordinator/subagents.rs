use super::*;

impl Core {
    fn child_context(&self, id: &str) -> Result<(Value, Value, String)> {
        let child = self.get_session(id)?;
        ensure!(child["scope"] == "subagent", "expected subagent session");
        let parent = self.get_session(field(&child, "parentSessionId")?)?;
        let alias = self.folder(field(&child, "folderId")?)?.alias;
        Ok((child, parent, alias))
    }

    pub(super) async fn subagent(
        self: &Arc<Self>,
        parent: &Value,
        action: &str,
        p: &Value,
    ) -> Result<Value> {
        let pid = field(parent, "id")?;
        match action {
            "create" => return self.start_child(parent, None, p, None).await,
            "subscribe" | "subscriptions" | "unsubscribe" | "emit" => {
                return self.agent_hook(parent, action, p)
            }
            "members" => return self.team_members(pid),
            "message" => {
                return self.message_teammate(parent, field(p, "to")?, field(p, "prompt")?)
            }
            "list" => {
                let mut subagents = Vec::new();
                for id in self
                    .db
                    .subtree(pid)?
                    .into_iter()
                    .rev()
                    .filter(|id| id != pid)
                {
                    let (child, _, alias) = self.child_context(&id)?;
                    let summary = self.history.messages(&id)?.into_iter().rev().find(|m| {
                        m.role == ChatMessageViewRole::Assistant && !m.content.is_empty()
                    });
                    subagents.push(SubagentSummaryRecord {
                        sub_session: serde_json::from_value(child)?,
                        folder_alias: alias,
                        depth: self.db.lineage(&id)?.len() - 1,
                        latest_summary: summary.map(|m| m.content),
                    });
                }
                return Ok(json!({"subagents":subagents}));
            }
            "read" | "resume" | "pause" | "steer" => (),
            _ => bail!("unknown subagent action {action}"),
        }
        let id = field(p, "subSessionId")?;
        let (child, direct_parent, alias) = self.child_context(id)?;
        ensure!(
            child["projectId"] == parent["projectId"]
                && self.db.lineage(id)?.iter().skip(1).any(|s| s == pid),
            "foreign subsession"
        );
        match action {
            "read" => {
                let messages = self.history.messages(id)?;
                let limit = p
                    .get("maxMessages")
                    .map(|n| {
                        n.as_u64()
                            .filter(|n| *n > 0)
                            .context("maxMessages must be a positive integer")
                    })
                    .transpose()?
                    .unwrap_or(20)
                    .min(1000);
                let start = messages.len().saturating_sub(limit as usize);
                Ok(
                    json!({"subSession":child,"folderAlias":alias,"todos":self.history.todos(id)?,
                    "messages":messages[start..].iter().map(|m|json!({"role":m.role,"text":m.content,"timestamp":m.timestamp})).collect::<Vec<_>>() }),
                )
            }
            "resume" => self.start_child(&direct_parent, Some(id), p, None).await,
            "pause" => {
                let child = self.pause_subagent(id).await?;
                Ok(json!({"subSession":child,"subSessionId":id,"folderAlias":alias,"paused":true}))
            }
            "steer" => {
                let accepted = self.steer_subagent(id, field(p, "prompt")?).await?;
                Ok(
                    json!({"subSession":self.db.get(Sessions,id)?,"subSessionId":id,"accepted":accepted}),
                )
            }
            _ => unreachable!(),
        }
    }

    pub async fn resume_subagent(self: &Arc<Self>, id: &str, options: &Value) -> Result<Value> {
        let (_, parent, _) = self.child_context(id)?;
        Ok(self.start_child(&parent, Some(id), options, None).await?["subSession"].clone())
    }

    async fn lock_resuming_child(&self, id: &str) -> Result<tokio::sync::OwnedMutexGuard<()>> {
        // Keep archive and open from replacing the binding before turn reservation.
        let session_lock = self.lock(format!("session/{id}")).lock_owned().await;
        self.close_archived_binding(id).await?;
        Ok(session_lock)
    }

    pub(super) async fn start_child(
        self: &Arc<Self>,
        parent: &Value,
        existing: Option<&str>,
        p: &Value,
        mail: Option<Value>,
    ) -> Result<Value> {
        let pid = field(parent, "id")?;
        let prompt = match existing {
            Some(_) => p["prompt"]
                .as_str()
                .unwrap_or("Continue from where you paused."),
            None => field(p, "prompt")?,
        };
        ensure!(!prompt.trim().is_empty(), "prompt is empty");
        let images: Vec<PromptImage> =
            serde_json::from_value(p.get("images").cloned().unwrap_or_else(|| json!([])))?;
        validate_images(&images)?;
        let mut config = json!({});
        if existing.is_some() {
            for key in ["model", "thinkingLevel"] {
                if let Some(value) = p[key].as_str() {
                    config[key] = json!(value);
                }
            }
        }
        let permit = self.admit_work().await?;
        if existing.is_none() {
            if let Some(name) = p["roleName"].as_str() {
                crate::roles::load(&self.root, name)?;
            }
        }
        let isolated = if existing.is_none() && p["isolation"] == "worktree" {
            // Check all cheap preconditions before allocating a new checkout.
            self.check_team_recipient(parent)?;
            let chain = self.db.lineage(pid)?;
            ensure!(
                chain.len() <= db::MAX_SUBAGENT_DEPTH,
                "Maximum subagent depth reached"
            );
            {
                let aborting = self.aborting.lock();
                ensure!(
                    chain.iter().all(|sid| !aborting.contains_key(sid)),
                    "Session aborting"
                );
                Self::check_container(
                    &self.deleting_container.lock(),
                    field(parent, "projectId")?,
                    parent["folderId"].as_str(),
                )?;
            }
            Some(self.isolated_folder(parent, p).await?)
        } else {
            None
        };
        let (child, alias, turn_lock, stop, ready, rx, cleanup) = {
            let _session = match existing {
                Some(id) => Some(self.lock_resuming_child(id).await?),
                None => None,
            };
            let aborting = self.aborting.lock();
            Self::check_container(
                &self.deleting_container.lock(),
                field(parent, "projectId")?,
                parent["folderId"].as_str(),
            )?;
            let chain = self.db.lineage(existing.unwrap_or(pid))?;
            ensure!(
                chain.iter().all(|id| !aborting.contains_key(id)),
                "Session aborting"
            );
            let (child, alias) = if let Some(id) = existing {
                let (child, _, alias) = self.child_context(id)?;
                Self::check_container(
                    &self.deleting_container.lock(),
                    field(&child, "projectId")?,
                    child["folderId"].as_str(),
                )?;
                ensure!(
                    matches!(child["status"].as_str(), Some("paused" | "idle" | "error")),
                    "subagent already working or closed"
                );
                (child, alias)
            } else {
                let key = isolated
                    .as_ref()
                    .and_then(|f| f["id"].as_str())
                    .or_else(|| p["folderIdOrAlias"].as_str())
                    .or(parent["folderId"].as_str())
                    .context("project subagent requires folderIdOrAlias")?;
                let project = field(parent, "projectId")?;
                let folder = self
                    .db
                    .list(Folders, Some(project))?
                    .into_iter()
                    .find(|f| f["id"] == key || f["alias"] == key)
                    .context("folder not found")?;
                // Inherit explicit settings from the Side Chat or its main session.
                // Keep project defaults dynamic when neither has an override.
                let (model, thinking) = self.effective_settings(parent, &Value::Null)?;
                let child = self.reserve_session(&json!({"projectId":project,"scope":"subagent","folderId":folder["id"],"roleName":p["roleName"],
                    "model":p["model"].as_str().or(model.as_str()),
                    "thinkingLevel":p["thinkingLevel"].as_str().or(thinking.as_str()),
                    "title":p["title"].as_str().or(folder["alias"].as_str()),"linkedTaskId":parent["linkedTaskId"]}), Some(pid))?;
                (child, field(&folder, "alias")?.to_owned())
            };
            let id = field(&child, "id")?;
            let lock = self
                .lock(format!("turn/{id}"))
                .try_lock_owned()
                .context("subagent already working")?;
            ensure!(
                !self.turns.lock().contains_key(id),
                "subagent already working"
            );
            let turn_lock = Arc::new(
                self.db
                    .try_turn_lock(id)?
                    .context("subagent already working")?,
            );
            if let Some(mail) = &mail {
                if child["status"] == "paused" || !self.team_mail_pending(id, field(mail, "id")?)? {
                    return Ok(
                        json!({"subSession":child,"subSessionId":id,"status":child["status"]}),
                    );
                }
                self.check_team_recipient(&child)?;
            }
            let (tx, rx) = oneshot::channel();
            let stop = CancellationToken::new();
            let (ready, receiver) = watch::channel(false);
            self.turns.lock().insert(
                id.into(),
                Turn {
                    turn_lock: turn_lock.clone(),
                    stop: stop.clone(),
                    ready: receiver,
                    ended: false,
                    last: String::new(),
                    assistant: None,
                    error: None,
                    reply: tx,
                },
            );
            let cleanup = TurnGuard {
                core: self.clone(),
                id: id.into(),
            };
            self.set_status(id, "starting")?;
            let child = self.db.get(Sessions, id)?;
            if existing.is_some() {
                self.stream(
                    parent,
                    json!({"kind":"subagent_updated","subSession":child,"folderAlias":alias}),
                )?;
            } else {
                self.stream(parent,json!({"kind":"subagent_spawned","subSession":child,"folderAlias":alias,"prompt":prompt}))?;
            }
            (child, alias, (lock, turn_lock), stop, ready, rx, cleanup)
        };
        let id = field(&child, "id")?.to_owned();
        let scheduled =
            json!({"subSession":child,"subSessionId":id,"folderAlias":alias,"status":"starting"});
        let prompt = prompt.to_owned();
        let background = p["wait"] != true;
        let parent = parent.clone();
        let core = self.clone();
        let handle = tokio::spawn(async move {
            let turn = turn_lock;
            let _cleanup = cleanup;
            let run = async {
                if config != json!({}) {
                    ensure!(!stop.is_cancelled(), "Subagent aborted");
                    core.config_unless_cancelled(&id, config, &stop).await?;
                }
                let accepted = core
                    .prompt_admitted(&id, &prompt, images, mail.as_ref(), &stop, permit)
                    .await?;
                if !accepted && mail.is_some() {
                    return Ok(None);
                }
                ensure!(accepted, "Prompt rejected");
                ready.send_replace(true);
                let accepted = core.db.get(Sessions, &id)?;
                if let Err(e) = core.stream(
                    &parent,
                    json!({"kind":"subagent_updated","subSession":accepted,"folderAlias":alias}),
                ) {
                    log::warn!("Could not emit accepted subagent turn {id}: {e}");
                }
                tokio::select! { biased;
                    _ = stop.cancelled() => bail!("Subagent aborted"),
                    reply = rx => Ok(Some(reply.context("Subagent disconnected")?)),
                }
            };
            let outcome = run.await;
            let skipped = matches!(outcome, Ok(None));
            let (mut summary, mut is_error) = match outcome {
                Ok(Some(result)) => result,
                Ok(None) => (String::new(), false),
                Err(error) => (error.to_string(), true),
            };
            let pausing = core.pausing.lock();
            let child = core.db.get(Sessions, &id)?;
            let paused =
                (pausing.contains_key(&id) && stop.is_cancelled()) || child["status"] == "paused";
            let status = if paused {
                summary = "Subagent paused".into();
                is_error = false;
                "paused"
            } else if child["status"] == "closed" {
                "closed"
            } else if is_error {
                "error"
            } else {
                "idle"
            };
            if child["status"] != status {
                core.set_status(&id, status)?;
            }
            let child = core.db.get(Sessions, &id)?;
            drop(pausing);
            if background && !skipped && !paused && !stop.is_cancelled() {
                if let Err(error) = core.enqueue_team_mail(
                    &child,
                    field(&parent, "id")?,
                    if is_error { "failed" } else { "completed" },
                    &summary,
                ) {
                    log::warn!("Could not queue completion for child {id}: {error:#}");
                }
            }
            if !skipped {
                core.stream(&parent,json!({"kind":"subagent_completed","subSessionId":id,"folderAlias":alias,"summary":summary,"isError":is_error,"paused":paused}))?;
            }
            core.stream(&parent,json!({"kind":"subagent_updated","subSession":child,"folderAlias":alias,"summary":summary,"isError":is_error}))?;
            drop(_cleanup);
            drop(turn);
            if !paused && !is_error && !stop.is_cancelled() {
                core.wake_team_mail(&id);
            }
            Ok(
                json!({"subSession":child,"subSessionId":id,"folderAlias":alias,"summary":summary,"isError":is_error,"paused":paused,"status":status}),
            )
        });
        if background {
            return Ok(scheduled);
        }
        handle.await?
    }

    pub async fn pause_subagent(self: &Arc<Self>, id: &str) -> Result<Value> {
        // Finish cancelling the child even if the requesting ancestor disconnects.
        let core = self.clone();
        let id = id.to_owned();
        tokio::spawn(async move { core.pause_child(&id).await }).await?
    }

    async fn pause_child(&self, id: &str) -> Result<Value> {
        let lock = self.lock(format!("pause/{id}"));
        let _serial = lock.lock().await;
        let _gate = AbortGuard::enter(self, id);
        let (child, parent, alias) = self.child_context(id)?;
        if child["status"] == "paused" {
            return Ok(child);
        }
        let starting = {
            let mut pausing = self.pausing.lock();
            let child = self.db.get(Sessions, id)?;
            ensure!(db::session_is_active(&child), "subagent is not active");
            pausing.insert(id.into(), None);
            let starting = child["status"] == "starting";
            if starting {
                if let Some(turn) = self.turns.lock().get(id) {
                    turn.stop.cancel();
                }
            }
            starting
        };
        let result = async {
            self.cancel_pending(id, "Subagent paused");
            let prompt_lock = self.lock(format!("prompt/{id}"));
            let _admission = prompt_lock.lock().await;
            if let Some(node) = self.live_node(id).filter(|_| !starting) {
                ensure!(
                    node.peer
                        .request("session.abort", json!({"sessionId":id}))
                        .await?["aborted"]
                        == true,
                    "pause rejected"
                );
            }
            // The runtime acknowledged abort. Wake a monitor waiting for settle,
            // or cancel a reserved prompt before it takes the admission lock.
            if let Some(turn) = self.turns.lock().get(id) {
                turn.stop.cancel();
            }
            drop(_admission);
            let turn = self.lock(format!("turn/{id}"));
            let _settled = turn.lock().await;
            let child = self.db.get(Sessions, id)?;
            if child["status"] == "paused" {
                return Ok(child);
            }
            self.set_status(id, "paused")?;
            let child = self.db.get(Sessions, id)?;
            self.stream(
                &parent,
                json!({"kind":"subagent_updated","subSession":child,"folderAlias":alias}),
            )?;
            Ok(child)
        }
        .await;
        let mut pausing = self.pausing.lock();
        if let Some(Some(event)) = pausing.remove(id) {
            if result.is_err() {
                let _ = self.apply_runtime_status(&event)?;
            }
        }
        result
    }

    pub async fn steer_subagent(self: &Arc<Self>, id: &str, text: &str) -> Result<bool> {
        self.queue_subagent(id, text, "steer", None, &[]).await
    }

    pub(super) fn active_subagent_turn(&self, id: &str) -> Option<(String, u64)> {
        let bindings = self.bindings.lock();
        let binding = bindings
            .get(id)
            .filter(|b| b.busy && !b.closing && !b.retiring)?;
        Some((binding.generation.clone(), binding.active_turn?))
    }

    pub(super) async fn queue_subagent(
        self: &Arc<Self>,
        id: &str,
        text: &str,
        mode: &str,
        expected_turn: Option<(String, u64)>,
        images: &[PromptImage],
    ) -> Result<bool> {
        ensure!(!text.trim().is_empty(), "expected prompt text");
        let matches_expected_turn = || {
            expected_turn
                .as_ref()
                .is_none_or(|expected| self.active_subagent_turn(id).as_ref() == Some(expected))
        };
        if !matches_expected_turn() {
            return Ok(false);
        }
        let (child, parent, alias) = self.child_context(id)?;
        let current = self
            .turns
            .lock()
            .get(id)
            .map(|t| (t.ready.clone(), t.stop.clone()));
        let Some((mut ready, stop)) = current.filter(|_| db::session_is_active(&child)) else {
            return if expected_turn.is_some() {
                Ok(false)
            } else {
                bail!("subagent is not active; use resume")
            };
        };
        let ready_result = tokio::select! { biased;
            _ = stop.cancelled() => false,
            result = ready.wait_for(|v| *v) => result.is_ok(),
        };
        let _permit = self.admit_work().await?;
        let lock = self.lock(format!("prompt/{id}"));
        let _serial = lock.lock().await;
        let same_turn = ready_result
            && !stop.is_cancelled()
            && self
                .turns
                .lock()
                .get(id)
                .is_some_and(|t| t.ready.same_channel(&ready));
        if !same_turn || self.aborting.lock().contains_key(id) || !matches_expected_turn() {
            return if expected_turn.is_some() {
                Ok(false)
            } else {
                bail!("subagent stopped; use resume")
            };
        }
        let node = self.live_node(id);
        let mut params = json!({"sessionId":id,"text":text});
        if !images.is_empty() {
            ensure!(
                node.as_ref()
                    .context("subagent disconnected")?
                    .peer
                    .request("runtime.ping", json!({}))
                    .await?["images"]
                    == true,
                "Update marisa-agent to send images"
            );
            params["images"] = json!(images);
        }
        if let Some((generation, turn_id)) = expected_turn.as_ref() {
            if node
                .as_ref()
                .is_none_or(|node| node.generation != *generation)
                || !matches_expected_turn()
            {
                return Ok(false);
            }
            params["turnId"] = json!(turn_id);
        }
        let accepted = node
            .context("subagent disconnected; use resume")?
            .peer
            .request(
                if mode == "steer" {
                    "session.steer"
                } else {
                    "session.followUp"
                },
                params,
            )
            .await?["accepted"]
            == true;
        if !accepted && !matches_expected_turn() {
            return Ok(false);
        }
        ensure!(accepted, "subagent stopped; use resume");
        if mode == "steer" {
            self.stream(&parent,json!({"kind":"subagent_updated","subSession":self.db.get(Sessions,id)?,"folderAlias":alias,"steerText":text}))?;
        }
        Ok(accepted)
    }
}
