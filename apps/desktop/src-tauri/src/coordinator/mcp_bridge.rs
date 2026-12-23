use super::*;

struct ActiveMcpCall {
    session: String,
    stop: CancellationToken,
}

#[derive(Default)]
pub(super) struct McpBridgeState {
    active: HashMap<String, ActiveMcpCall>,
}

impl McpBridgeState {
    pub fn cancel_session(&mut self, id: &str) {
        for call in self.active.values().filter(|c| c.session == id) {
            call.stop.cancel();
        }
    }

    pub fn has_active(&self) -> bool {
        !self.active.is_empty()
    }

    fn insert(&mut self, request_id: String, session: String, stop: CancellationToken) {
        self.active
            .insert(request_id, ActiveMcpCall { session, stop });
    }

    fn remove(&mut self, request_id: &str) {
        self.active.remove(request_id);
    }
}

struct ActiveCallGuard<'a> {
    state: &'a Mutex<McpBridgeState>,
    request_id: String,
}

impl Drop for ActiveCallGuard<'_> {
    fn drop(&mut self) {
        self.state.lock().remove(&self.request_id);
    }
}

impl Core {
    pub(super) async fn handle_host_mcp(
        self: &Arc<Self>,
        gen: &str,
        method: &str,
        params: &Value,
    ) -> Result<Value> {
        let session_id = field(params, "sessionId")?.to_owned();
        let s = self.owned(gen, &session_id)?;
        let host = field(&s, "nodeHost")?.to_owned();
        ensure!(
            host != "local",
            "host.mcp.* callbacks are only valid for remote SSH sessions"
        );
        let request_id = db::id();
        let stop = CancellationToken::new();
        let peer_closed = {
            let aborting = self.aborting.lock();
            let _gate = self.input_gate.lock();
            ensure!(!aborting.contains_key(&session_id), "Session aborting");
            let _turn_id = self.input_turn(gen, &session_id, params["turnId"].as_u64())?;
            let side_chat = {
                let bindings = self.bindings.lock();
                let binding = bindings
                    .get(&session_id)
                    .filter(|b| b.generation == gen)
                    .context("session is not bound to this peer")?;
                ensure!(
                    binding.uses_mcp_bridge,
                    "MCP bridge is not enabled for this session"
                );
                binding.side_chat
            };
            self.mcp_bridge
                .lock()
                .insert(request_id.clone(), session_id.clone(), stop.clone());
            self.nodes
                .lock()
                .find(gen)
                .filter(|n| n.side_chat == side_chat)
                .map(|n| n.peer.closed())
        };
        let _guard = ActiveCallGuard {
            state: &self.mcp_bridge,
            request_id: request_id.clone(),
        };

        let local_node = tokio::select! { biased;
            _ = stop.cancelled() => bail!("MCP request cancelled"),
            _ = async {
                match &peer_closed {
                    Some(token) => token.cancelled().await,
                    None => std::future::pending::<()>().await,
                }
            } => bail!("Remote session disconnected"),
            node = self.node("local", false) => node?,
        };
        ensure!(
            local_node.supports_remote_mcp_bridge,
            "Update local marisa-agent to use remote MCP bridge"
        );
        *local_node.last_used.lock() = Instant::now();
        let fetch_proxy_url = self.local_fetch_proxy(&local_node).await?;
        let config_revision = self.runtime_mcp_gen.load(Ordering::Acquire);
        let config_path = self.mcp_settings.path.to_string_lossy().into_owned();
        let plugins = crate::plugins::contributions(&self.root, true);

        let (runtime_method, mut payload) = match method {
            "host.mcp.listTools" => ("runtime.mcp.listTools", json!({})),
            "host.mcp.callTool" => (
                "runtime.mcp.callTool",
                json!({
                    "server": field(params, "server")?,
                    "tool": field(params, "tool")?,
                    "args": params.get("args").cloned().unwrap_or_else(|| json!({})),
                }),
            ),
            "host.mcp.listResources" => (
                "runtime.mcp.listResources",
                json!({
                    "server": params.get("server").and_then(|v| v.as_str()),
                    "cursor": params.get("cursor").and_then(|v| v.as_str()),
                }),
            ),
            "host.mcp.listResourceTemplates" => (
                "runtime.mcp.listResourceTemplates",
                json!({
                    "server": params.get("server").and_then(|v| v.as_str()),
                    "cursor": params.get("cursor").and_then(|v| v.as_str()),
                }),
            ),
            "host.mcp.readResource" => (
                "runtime.mcp.readResource",
                json!({
                    "server": field(params, "server")?,
                    "uri": field(params, "uri")?,
                }),
            ),
            _ => bail!("Unknown MCP bridge method: {method}"),
        };
        payload["requestId"] = json!(request_id);
        payload["configPath"] = json!(config_path);
        if !plugins.mcp_sources.is_empty() {
            payload["pluginSources"] = json!(plugins.mcp_sources);
        }
        payload["fetchProxyUrl"] = json!(fetch_proxy_url);
        payload["configRevision"] = json!(config_revision);

        let cancel_on_sidecar = |peer: Peer, req_id: String| {
            tokio::spawn(async move {
                let _ = tokio::time::timeout(
                    Duration::from_secs(2),
                    peer.request("runtime.mcp.cancel", json!({ "requestId": req_id })),
                )
                .await;
            });
        };

        let result = tokio::select! { biased;
            _ = stop.cancelled() => {
                cancel_on_sidecar(local_node.peer.clone(), request_id.clone());
                bail!("MCP request cancelled");
            }
            _ = async {
                match &peer_closed {
                    Some(token) => token.cancelled().await,
                    None => std::future::pending::<()>().await,
                }
            } => {
                cancel_on_sidecar(local_node.peer.clone(), request_id.clone());
                bail!("Remote session disconnected");
            }
            response = local_node.peer.request(runtime_method, payload) => response?,
        };
        *local_node.last_used.lock() = Instant::now();
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coordinator::tests::attach_role_with_timeout;

    fn attach_node_with_caps(
        core: &Arc<Core>,
        host: &str,
        side_chat: bool,
        remote_mcp_bridge: bool,
        inline_skills: bool,
        handler: Handler,
    ) -> Peer {
        let peer =
            attach_role_with_timeout(core, host, side_chat, handler, Duration::from_secs(30));
        let mut nodes = core.nodes.lock();
        let node = nodes
            .current
            .get(&(host.into(), side_chat))
            .unwrap()
            .clone();
        nodes.current.insert(
            (host.into(), side_chat),
            Arc::new(Node {
                side_chat: node.side_chat,
                supports_session_title: node.supports_session_title,
                supports_context_usage: node.supports_context_usage,
                supports_remote_mcp_bridge: remote_mcp_bridge,
                supports_inline_skills: inline_skills,
                remote_channel: None,
                last_used: Mutex::new(Instant::now()),
                exited: None,
                remote: None,
                generation: node.generation.clone(),
                peer: node.peer.clone(),
                local_model_gateway: OnceCell::new(),
                local_fetch_proxy: OnceCell::new(),
                supports_network_settings: node.supports_network_settings,
            }),
        );
        peer
    }

    #[tokio::test]
    async fn ssh_session_open_attaches_inline_skills_prompt_templates_and_mcp_bridge_without_secrets(
    ) -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = Arc::new(Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?);
        // Seed a desktop user skill, a prompt template, and a secret in mcp.json.
        std::fs::create_dir_all(root.path().join("skills/my-skill"))?;
        std::fs::write(
            root.path().join("skills/my-skill/SKILL.md"),
            "---\ndescription: Desktop skill\n---\nINLINE_BODY_TEXT\n",
        )?;
        let prompts_dir = core.skills_settings.agent_dir.join("prompts");
        std::fs::create_dir_all(&prompts_dir)?;
        std::fs::write(
            prompts_dir.join("deploy.md"),
            "---\ndescription: Deploy app\nargument-hint: <env>\n---\nDeploy to $1\n",
        )?;
        std::fs::write(
            &core.mcp_settings.path,
            r#"{"mcpServers":{"secret":{"url":"https://example.com/mcp","headers":{"Authorization":"Bearer TOP_SECRET_TOKEN"}}}}"#,
        )?;

        let server = core
            .save_server(
                None,
                json!({"name":"Remote","host":"127.0.0.1","port":22,"username":"u","authMethod":"password","secret":"pw"}),
            )
            .await?;
        let host = server["id"].as_str().unwrap().to_owned();
        let project = core
            .db
            .project(None, &json!({"name":"P"}), &ApprovalMode::Smart)?;
        let folder = core.db.folder(
            None,
            &json!({"projectId":project["id"],"alias":"src","locationType":"ssh","sshServerId":host,"path":"/work"}),
        )?;
        let session = core.db.session(
            &json!({"projectId":project["id"],"scope":"folder","folderId":folder["id"]}),
            None,
        )?;
        let sid = session["id"].as_str().unwrap().to_owned();

        // 1. Capable SSH peer receives inline skills, promptTemplates, mcpBridge=true, and zero secrets.
        let opens = Arc::new(Mutex::new(Vec::<Value>::new()));
        let opens_cap = opens.clone();
        let _remote_peer = attach_node_with_caps(
            &core,
            &host,
            false,
            true,
            true,
            Arc::new(move |m, p| {
                let opens_cap = opens_cap.clone();
                async move {
                    if m == "session.open" {
                        opens_cap.lock().push(p.clone());
                        return Ok(json!({"sessionId": p["session"]["id"]}));
                    }
                    Ok(json!({"ok": true}))
                }
                .boxed()
            }),
        );
        core.open(&sid).await?;
        {
            let recorded = opens.lock();
            assert_eq!(recorded.len(), 1);
            let open = &recorded[0];
            assert_eq!(open["mcpBridge"], json!(true));
            assert!(open.get("mcpConfig").is_none());
            assert_eq!(open["skillsConfig"]["inline"], json!(true));
            assert!(open["skillsConfig"]["skills"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["name"] == "my-skill"
                    && s["body"]
                        .as_str()
                        .is_some_and(|b| b.contains("INLINE_BODY_TEXT"))));
            assert!(open["promptTemplates"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["name"] == "deploy"
                    && t["content"]
                        .as_str()
                        .is_some_and(|c| c.contains("Deploy to $1"))));
            let serialized = serde_json::to_string(open)?;
            assert!(!serialized.contains("TOP_SECRET_TOKEN"));
        }

        // Verify generation tracking and staleness on MCP / skills edits.
        {
            let binding = core.bindings.lock();
            let b = binding.get(&sid).unwrap();
            assert!(b.uses_mcp_bridge);
            assert!(b.runtime_skills_gen.is_some());
            assert!(b.runtime_mcp_gen.is_some());
            assert!(!core.extensions_stale(b));
        }
        core.runtime_mcp_gen.fetch_add(1, Ordering::AcqRel);
        assert!(core.extensions_stale(core.bindings.lock().get(&sid).unwrap()));
        core.runtime_mcp_gen.fetch_sub(1, Ordering::AcqRel);
        core.runtime_skills_gen.fetch_add(1, Ordering::AcqRel);
        assert!(core.extensions_stale(core.bindings.lock().get(&sid).unwrap()));

        // 2. Legacy SSH peer (capabilities=false) omits inline skills, promptTemplates, and mcpBridge.
        core.bindings.lock().remove(&sid);
        let legacy_opens = Arc::new(Mutex::new(Vec::<Value>::new()));
        let legacy_cap = legacy_opens.clone();
        let _legacy_peer = attach_node_with_caps(
            &core,
            &host,
            false,
            false,
            false,
            Arc::new(move |m, p| {
                let legacy_cap = legacy_cap.clone();
                async move {
                    if m == "session.open" {
                        legacy_cap.lock().push(p.clone());
                        return Ok(json!({"sessionId": p["session"]["id"]}));
                    }
                    Ok(json!({"ok": true}))
                }
                .boxed()
            }),
        );
        core.open(&sid).await?;
        {
            let recorded = legacy_opens.lock();
            assert_eq!(recorded.len(), 1);
            let open = &recorded[0];
            assert!(open.get("mcpBridge").is_none());
            assert!(open.get("skillsConfig").is_none());
            assert!(open.get("promptTemplates").is_none());
            let b = core.bindings.lock();
            let b = b.get(&sid).unwrap();
            assert!(!b.uses_mcp_bridge);
            assert!(b.runtime_mcp_gen.is_none());
            assert!(b.runtime_skills_gen.is_none());
        }

        // 3. Capable SSH Side Chat enables inline skills, promptTemplates, and mcpBridge.
        let side_opens = Arc::new(Mutex::new(Vec::<Value>::new()));
        let side_cap = side_opens.clone();
        let _side_peer = attach_node_with_caps(
            &core,
            &host,
            true,
            true,
            true,
            Arc::new(move |m, p| {
                let side_cap = side_cap.clone();
                async move {
                    if m == "runtime.ping" {
                        return Ok(
                            json!({"sideChat": true, "sideChatTools": true, "sideChatHistory": true}),
                        );
                    }
                    if m == "session.open" {
                        side_cap.lock().push(p.clone());
                        return Ok(json!({"sessionId": p["session"]["id"]}));
                    }
                    Ok(json!({"ok": true}))
                }
                .boxed()
            }),
        );
        let side = core.db.session(
            &json!({"projectId":project["id"],"scope":"folder","folderId":folder["id"],"sessionKind":"side_chat"}),
            Some(&sid),
        )?;
        let side_id = side["id"].as_str().unwrap().to_owned();
        core.open(&side_id).await?;
        {
            let recorded = side_opens.lock();
            assert_eq!(recorded.len(), 1);
            let open = &recorded[0];
            assert_eq!(open["mcpBridge"], json!(true));
            assert_eq!(open["skillsConfig"]["inline"], json!(true));
            let b = core.bindings.lock();
            assert!(b.get(&side_id).unwrap().uses_mcp_bridge);
        }
        Ok(())
    }

    #[tokio::test]
    async fn host_mcp_routes_to_local_sidecar_enforces_turn_and_read_only_and_cancels_on_abort(
    ) -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = Arc::new(Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?);
        let server = core
            .save_server(
                None,
                json!({"name":"Remote","host":"127.0.0.1","port":22,"username":"u","authMethod":"password","secret":"pw"}),
            )
            .await?;
        let host = server["id"].as_str().unwrap().to_owned();
        let project = core
            .db
            .project(None, &json!({"name":"P"}), &ApprovalMode::Auto)?;
        let folder = core.db.folder(
            None,
            &json!({"projectId":project["id"],"alias":"src","locationType":"ssh","sshServerId":host,"path":"/work"}),
        )?;
        let session = core.db.session(
            &json!({"projectId":project["id"],"scope":"folder","folderId":folder["id"]}),
            None,
        )?;
        let sid = session["id"].as_str().unwrap().to_owned();

        let sidecar_calls = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let cancelled_ids = Arc::new(Mutex::new(Vec::<String>::new()));
        let slow_entered = CancellationToken::new();
        let slow_release = CancellationToken::new();

        let sc_calls = sidecar_calls.clone();
        let sc_cancels = cancelled_ids.clone();
        let sc_entered = slow_entered.clone();
        let sc_release = slow_release.clone();
        let _local_peer = attach_node_with_caps(
            &core,
            "local",
            false,
            true,
            false,
            Arc::new(move |m, p| {
                let sc_calls = sc_calls.clone();
                let sc_cancels = sc_cancels.clone();
                let sc_entered = sc_entered.clone();
                let sc_release = sc_release.clone();
                async move {
                    sc_calls.lock().push((m.clone(), p.clone()));
                    match m.as_str() {
                        "runtime.mcp.listTools" => Ok(json!({
                            "servers": [{"name":"demo","exposure":"direct","hasResources":false}],
                            "tools": [{"server":"demo","name":"ping","registeredName":"mcp__demo__ping","exposure":"direct"}]
                        })),
                        "runtime.mcp.callTool" => {
                            if p["tool"] == "slow" {
                                sc_entered.cancel();
                                sc_release.cancelled().await;
                                bail!("cancelled");
                            }
                            Ok(json!({"content": [{"type": "text", "text": "pong"}]}))
                        }
                        "runtime.mcp.cancel" => {
                            if let Some(req_id) = p["requestId"].as_str() {
                                sc_cancels.lock().push(req_id.to_owned());
                            }
                            sc_release.cancel();
                            Ok(json!({"cancelled": true}))
                        }
                        _ => Ok(json!({"ok": true})),
                    }
                }
                .boxed()
            }),
        );

        let remote_peer = attach_node_with_caps(
            &core,
            &host,
            false,
            true,
            true,
            Arc::new(|m, p| {
                async move {
                    if m == "session.open" {
                        return Ok(json!({"sessionId": p["session"]["id"]}));
                    }
                    Ok(json!({"ok": true}))
                }
                .boxed()
            }),
        );
        core.open(&sid).await?;

        // Before an active turn starts, host.mcp.listTools must be rejected.
        assert!(remote_peer
            .request("host.mcp.listTools", json!({"sessionId": sid, "turnId": 1}),)
            .await
            .is_err());

        // Start turn 1 on the remote session.
        remote_peer
            .notify(
                "event.session",
                json!({
                    "sessionId": sid,
                    "rootSessionId": sid,
                    "timestamp": "now",
                    "payload": {"kind": "status_changed", "status": "running", "turnId": 1}
                }),
            )
            .await?;

        // Wrong turnId is rejected.
        assert!(remote_peer
            .request(
                "host.mcp.listTools",
                json!({"sessionId": sid, "turnId": 99}),
            )
            .await
            .is_err());

        // Active turn succeeds and routes to local sidecar.
        let catalog = remote_peer
            .request("host.mcp.listTools", json!({"sessionId": sid, "turnId": 1}))
            .await?;
        assert_eq!(catalog["tools"][0]["registeredName"], "mcp__demo__ping");

        let call_res = remote_peer
            .request(
                "host.mcp.callTool",
                json!({"sessionId": sid, "turnId": 1, "server": "demo", "tool": "ping", "args": {}}),
            )
            .await?;
        assert_eq!(call_res["content"][0]["text"], "pong");

        // Capable SSH Side Chat peer can route host.mcp.listTools during an active turn,
        // while a session without uses_mcp_bridge is rejected.
        let side_peer = attach_node_with_caps(
            &core,
            &host,
            true,
            true,
            true,
            Arc::new(|m, p| {
                async move {
                    if m == "runtime.ping" {
                        return Ok(
                            json!({"sideChat": true, "sideChatTools": true, "sideChatHistory": true}),
                        );
                    }
                    if m == "session.open" {
                        return Ok(json!({"sessionId": p["session"]["id"]}));
                    }
                    Ok(json!({"ok": true}))
                }
                .boxed()
            }),
        );
        let side = core.db.session(
            &json!({"projectId":project["id"],"scope":"folder","folderId":folder["id"],"sessionKind":"side_chat"}),
            Some(&sid),
        )?;
        let side_id = side["id"].as_str().unwrap().to_owned();
        core.open(&side_id).await?;
        side_peer
            .notify(
                "event.session",
                json!({
                    "sessionId": side_id,
                    "rootSessionId": sid,
                    "timestamp": "now",
                    "payload": {"kind": "status_changed", "status": "running", "turnId": 1}
                }),
            )
            .await?;
        let side_catalog = side_peer
            .request(
                "host.mcp.listTools",
                json!({"sessionId": side_id, "turnId": 1}),
            )
            .await?;
        assert_eq!(
            side_catalog["tools"][0]["registeredName"],
            "mcp__demo__ping"
        );
        core.bindings
            .lock()
            .get_mut(&side_id)
            .unwrap()
            .uses_mcp_bridge = false;
        let disabled_err = side_peer
            .request(
                "host.mcp.listTools",
                json!({"sessionId": side_id, "turnId": 1}),
            )
            .await
            .unwrap_err();
        assert!(
            disabled_err.to_string().contains("not enabled"),
            "{disabled_err}"
        );

        // In-flight slow host.mcp.callTool is cancelled when the remote session aborts.
        let slow_peer = remote_peer.clone();
        let slow_sid = sid.clone();
        let slow_task = tokio::spawn(async move {
            slow_peer
                .request(
                    "host.mcp.callTool",
                    json!({"sessionId": slow_sid, "turnId": 1, "server": "demo", "tool": "slow", "args": {}}),
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(3), slow_entered.cancelled()).await?;
        assert!(core.mcp_bridge.lock().has_active());
        core.cancel_pending_locked(&sid, "Session aborted");
        let slow_err = tokio::time::timeout(Duration::from_secs(3), slow_task)
            .await??
            .unwrap_err();
        assert!(slow_err.to_string().contains("cancelled"), "{slow_err}");
        // Sidecar received runtime.mcp.cancel for the in-flight request.
        tokio::time::timeout(Duration::from_secs(3), async {
            while cancelled_ids.lock().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await?;
        assert_eq!(cancelled_ids.lock().len(), 1);
        assert!(!core.mcp_bridge.lock().has_active());
        Ok(())
    }
}
