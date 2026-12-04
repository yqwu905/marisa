use super::*;

fn active(s: &Value) -> bool {
    matches!(
        s["status"].as_str(),
        Some("starting" | "running" | "waiting_approval" | "waiting_input")
    )
}

impl Core {
    fn child_context(&self, id: &str) -> Result<(Value, Value, String)> {
        let child = self.db.get(Sessions, id)?;
        ensure!(child["scope"] == "subagent", "expected subagent session");
        let parent = self.db.get(Sessions, field(&child, "parentSessionId")?)?;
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
            "create" => return self.start_child(parent, None, p).await,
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
            "resume" => self.start_child(&direct_parent, Some(id), p).await,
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
        Ok(self.start_child(&parent, Some(id), options).await?["subSession"].clone())
    }

    async fn start_child(
        self: &Arc<Self>,
        parent: &Value,
        existing: Option<&str>,
        p: &Value,
    ) -> Result<Value> {
        let pid = field(parent, "id")?;
        let prompt = match existing {
            Some(_) => p["prompt"]
                .as_str()
                .unwrap_or("Continue from where you paused."),
            None => field(p, "prompt")?,
        };
        ensure!(!prompt.trim().is_empty(), "prompt is empty");
        let mut config = json!({});
        if let Some(id) = existing {
            let child = self.db.get(Sessions, id)?;
            for key in ["model", "thinkingLevel"] {
                if let Some(value) = p[key].as_str() {
                    config[key] = json!(value);
                }
            }
            let floor = self
                .db
                .effective_mode(field(&child, "nodeHost")?, &parent["approvalMode"])?;
            if serde_json::from_value::<ApprovalMode>(child["approvalMode"].clone())? < floor {
                config["approvalMode"] = json!(floor);
            }
        }
        let (child, alias, turn_lock, stop, ready, rx, cleanup) = {
            let _permit = self.admit_work().await?;
            let aborting = self.aborting.lock();
            let chain = self.db.lineage(existing.unwrap_or(pid))?;
            ensure!(
                chain.iter().all(|id| !aborting.contains_key(id)),
                "Session aborting"
            );
            let (child, alias) = if let Some(id) = existing {
                let (child, _, alias) = self.child_context(id)?;
                ensure!(
                    matches!(child["status"].as_str(), Some("paused" | "idle" | "error")),
                    "subagent already working or closed"
                );
                (child, alias)
            } else {
                let key = p["folderIdOrAlias"]
                    .as_str()
                    .or(parent["folderId"].as_str())
                    .context("project subagent requires folderIdOrAlias")?;
                let project = field(parent, "projectId")?;
                let folder = self
                    .db
                    .list(Folders, Some(project))?
                    .into_iter()
                    .find(|f| f["id"] == key || f["alias"] == key)
                    .context("folder not found")?;
                let child = self.db.session(&json!({"projectId":project,"scope":"subagent","folderId":folder["id"],
                    "model":p["model"].as_str().or(parent["model"].as_str()),
                    "thinkingLevel":p["thinkingLevel"].as_str().or(parent["thinkingLevel"].as_str()),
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
            let (tx, rx) = oneshot::channel();
            let stop = CancellationToken::new();
            let (ready, receiver) = watch::channel(false);
            self.turns.lock().insert(
                id.into(),
                Turn {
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
            (child, alias, lock, stop, ready, rx, cleanup)
        };
        let id = field(&child, "id")?.to_owned();
        let (accepted_tx, accepted_rx) = oneshot::channel();
        let prompt = prompt.to_owned();
        let parent = parent.clone();
        let core = self.clone();
        let handle = tokio::spawn(async move {
            let _turn = turn_lock;
            let _cleanup = cleanup;
            let run = async {
                if config != json!({}) {
                    let _permit = core.admit_work().await?;
                    ensure!(!stop.is_cancelled(), "Subagent aborted");
                    core.config(&id, config).await?;
                }
                ensure!(
                    core.prompt_unless_cancelled(&id, &prompt, None, &stop)
                        .await?,
                    "Prompt rejected"
                );
                ready.send_replace(true);
                let accepted = core.db.get(Sessions, &id)?;
                if let Err(e) = core.stream(
                    &parent,
                    json!({"kind":"subagent_updated","subSession":accepted,"folderAlias":alias}),
                ) {
                    log::warn!("Could not emit accepted subagent turn {id}: {e}");
                }
                let _ = accepted_tx.send(json!({"subSession":accepted,"subSessionId":id,"folderAlias":alias,"status":accepted["status"]}));
                tokio::select! { biased;
                    _ = stop.cancelled() => bail!("Subagent aborted"),
                    reply = rx => Ok(reply.context("Subagent disconnected")?),
                }
            };
            let (mut summary, mut is_error) = run
                .await
                .unwrap_or_else(|e: anyhow::Error| (e.to_string(), true));
            let pausing = core.pausing.lock();
            let child = core.db.get(Sessions, &id)?;
            let paused = pausing.contains(&id) || child["status"] == "paused";
            let status = if paused {
                summary = "Subagent paused".into();
                is_error = false;
                "paused"
            } else if is_error {
                "error"
            } else {
                "idle"
            };
            if child["status"] != status {
                core.set_status(&id, status)?;
            }
            let child = core.db.get(Sessions, &id)?;
            core.stream(&parent,json!({"kind":"subagent_completed","subSessionId":id,"folderAlias":alias,"summary":summary,"isError":is_error,"paused":paused}))?;
            core.stream(&parent,json!({"kind":"subagent_updated","subSession":child,"folderAlias":alias,"summary":summary,"isError":is_error}))?;
            Ok(
                json!({"subSession":child,"subSessionId":id,"folderAlias":alias,"summary":summary,"isError":is_error,"paused":paused,"status":status}),
            )
        });
        if p["wait"] != true {
            if let Ok(accepted) = accepted_rx.await {
                return Ok(accepted);
            }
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
        {
            let mut pausing = self.pausing.lock();
            ensure!(
                active(&self.db.get(Sessions, id)?),
                "subagent is not active"
            );
            pausing.insert(id.into());
        }
        let result = async {
            self.cancel_pending(id, "Subagent paused");
            let prompt_lock = self.lock(format!("prompt/{id}"));
            let _admission = prompt_lock.lock().await;
            if let Some(node) = self.live_node(id) {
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
        self.pausing.lock().remove(id);
        result
    }

    pub async fn steer_subagent(self: &Arc<Self>, id: &str, text: &str) -> Result<bool> {
        ensure!(!text.trim().is_empty(), "steer requires prompt");
        let (child, parent, alias) = self.child_context(id)?;
        ensure!(active(&child), "subagent is not active; use resume");
        let waiting = self
            .turns
            .lock()
            .get(id)
            .map(|t| (t.ready.clone(), t.stop.clone()));
        if let Some((mut ready, stop)) = waiting {
            tokio::select! { biased;
                _ = stop.cancelled() => bail!("subagent stopped; use resume"),
                r = ready.wait_for(|v| *v) => { r.context("subagent stopped; use resume")?; }
            }
        }
        let lock = self.lock(format!("prompt/{id}"));
        let _serial = lock.lock().await;
        let _permit = self.admit_work().await?;
        ensure!(
            active(&self.db.get(Sessions, id)?) && !self.aborting.lock().contains_key(id),
            "subagent stopped; use resume"
        );
        let node = self
            .live_node(id)
            .context("subagent disconnected; use resume")?;
        let accepted = node
            .peer
            .request(
                "session.prompt",
                json!({"sessionId":id,"text":text,"streamingBehavior":"steer"}),
            )
            .await?["accepted"]
            == true;
        if accepted {
            self.stream(&parent,json!({"kind":"subagent_updated","subSession":self.db.get(Sessions,id)?,"folderAlias":alias,"steerText":text}))?;
        }
        Ok(accepted)
    }
}
