use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TargetArgs {
    server_id_or_name: Option<String>,
    folder_id_or_alias: Option<String>,
    cwd: Option<String>,
}

struct Resolved {
    info: ServerBashTargetInfo,
    folder_id: Option<String>,
}

#[derive(Debug, PartialEq)]
struct Receipt {
    host: String,
    cwd: String,
    command: String,
}
type ReceiptKey = (String, u64, String);

struct Active {
    session: String,
    folder: Option<String>,
    stop: CancellationToken,
}

#[derive(Default)]
pub(super) struct BashState {
    receipts: HashMap<ReceiptKey, Receipt>,
    active: HashMap<String, Active>,
}

impl BashState {
    pub fn cancel_session(&mut self, id: &str) {
        self.receipts.retain(|(session, _, _), _| session != id);
        for active in self.active.values().filter(|a| a.session == id) {
            active.stop.cancel();
        }
    }

    pub fn cancel_folder(&self, id: &str) {
        for active in self
            .active
            .values()
            .filter(|a| a.folder.as_deref() == Some(id))
        {
            active.stop.cancel();
        }
    }

    pub fn approved(&mut self, request: &ApprovalRequest, turn: u64) {
        if request.tool_name == "server_bash" {
            if let Some(command) = request.args["command"].as_str() {
                self.receipts.insert(
                    (
                        request.session_id.clone(),
                        turn,
                        request.tool_call_id.clone(),
                    ),
                    Receipt {
                        host: request.node_host.clone(),
                        cwd: request.cwd.clone(),
                        command: command.into(),
                    },
                );
            }
        }
    }
}

fn lookup<'a>(rows: &'a [Value], value: &str, alias: &str, kind: &str) -> Result<&'a Value> {
    if let Some(row) = rows.iter().find(|row| row["id"] == value) {
        return Ok(row);
    }
    let mut matches = rows.iter().filter(|row| row[alias] == value);
    let row = matches
        .next()
        .with_context(|| format!("Unknown project {kind}: {value}"))?;
    ensure!(
        matches.next().is_none(),
        "Ambiguous {kind} {alias}: {value}"
    );
    Ok(row)
}

impl Core {
    fn resolve_server_bash_target(&self, session: &Value, params: &Value) -> Result<Resolved> {
        let args: TargetArgs = serde_json::from_value(params.clone())?;
        let project = field(session, "projectId")?;
        let folders = self.db.list(Folders, Some(project))?;
        let folder = args
            .folder_id_or_alias
            .as_deref()
            .map(|name| lookup(&folders, name, "alias", "folder"))
            .transpose()?;
        let folder_host = folder.map(|f| f["sshServerId"].as_str().unwrap_or("local"));
        let key = args
            .server_id_or_name
            .as_deref()
            .or(folder_host)
            .context("Specify serverIdOrName or folderIdOrAlias")?;
        let mut locals = folders.iter().filter(|f| f["locationType"] == "local");
        let (host, server_name) = if key == "local" {
            ensure!(
                locals.clone().next().is_some(),
                "Project has no local folder"
            );
            ("local".to_owned(), None)
        } else {
            let servers = self.db.public_servers(project)?;
            let server = lookup(&servers, key, "name", "server")?;
            (
                field(server, "id")?.to_owned(),
                Some(field(server, "name")?.to_owned()),
            )
        };
        ensure!(
            folder_host.is_none_or(|h| h == host),
            "Server and folder refer to different hosts"
        );
        let base = folder.map(|f| field(f, "path")).transpose()?;
        let cwd = match args.cwd.as_deref().filter(|s| !s.is_empty()) {
            Some(path) if host == "local" => {
                let mut dir = if path == "~" || path.starts_with("~/") {
                    ssh_config::expand_home(
                        path,
                        &dirs::home_dir().context("Missing home directory")?,
                    )
                } else {
                    PathBuf::from(path)
                };
                if !dir.is_absolute() {
                    dir = PathBuf::from(base.context("Relative cwd requires a folder")?).join(dir);
                }
                ensure!(dir.is_absolute(), "Expected an absolute working directory");
                dir.to_str()
                    .context("Working directory is not UTF-8")?
                    .to_owned()
            }
            Some(path) if path == "~" || path.starts_with("~/") || path.starts_with('/') => {
                path.into()
            }
            Some(path) => format!(
                "{}/{path}",
                base.context("Relative cwd requires a folder")?
                    .trim_end_matches('/')
            ),
            None => match base {
                Some(dir) => dir.into(),
                None if host == "local" => {
                    let first = locals.next().context("Project has no local folder")?;
                    if locals.next().is_none() {
                        field(first, "path")?.into()
                    } else {
                        dirs::home_dir()
                            .and_then(|p| p.into_os_string().into_string().ok())
                            .context("Missing home directory")?
                    }
                }
                None => "~".into(),
            },
        };
        ensure!(
            !cwd.contains(['\0', '\r', '\n']),
            "Invalid character in cwd"
        );
        Ok(Resolved {
            folder_id: folder
                .map(|f| field(f, "id").map(str::to_owned))
                .transpose()?,
            info: ServerBashTargetInfo {
                effective_approval_mode: self.db.effective_mode(&host, &session["approvalMode"])?,
                node_host: host,
                cwd,
                server_name,
                folder_alias: folder
                    .map(|f| field(f, "alias").map(str::to_owned))
                    .transpose()?,
            },
        })
    }

    pub(super) fn approval_bash_target(
        &self,
        session: &Value,
        request: &mut ApprovalRequest,
    ) -> Result<()> {
        let args = Value::Object(request.args.clone());
        ensure!(
            !field(&args, "command")?.trim().is_empty(),
            "Command must not be blank"
        );
        ensure!(!request.tool_call_id.is_empty(), "Missing toolCallId");
        let target = self.resolve_server_bash_target(session, &args)?.info;
        request.node_host = target.node_host;
        request.cwd = target.cwd;
        Ok(())
    }

    fn bash_session(&self, gen: &str, params: &Value) -> Result<Value> {
        let session = self.owned(gen, field(params, "sessionId")?)?;
        ensure!(
            session["projectId"] == field(params, "projectId")?,
            "Foreign session"
        );
        Ok(session)
    }

    pub(super) fn bash_target(&self, gen: &str, params: &Value) -> Result<Value> {
        let session = self.bash_session(gen, params)?;
        Ok(json!(
            self.resolve_server_bash_target(&session, params)?.info
        ))
    }

    pub(super) async fn server_bash(
        self: &Arc<Self>,
        gen: &str,
        p: &Value,
    ) -> Result<ServerBashResult> {
        self.ensure_accepting_work()?;
        let permit = self.admit_work().await?;
        let session_id = field(p, "sessionId")?;
        let command = field(p, "command")?;
        ensure!(
            !command.trim().is_empty() && !command.contains('\0'),
            "Invalid command"
        );
        let seconds = match p.get("timeoutSec") {
            None => 60,
            Some(v) => v
                .as_u64()
                .filter(|s| (1..=300).contains(s))
                .context("timeoutSec must be an integer between 1 and 300")?,
        };
        let timeout = Duration::from_secs(seconds);
        let stop = CancellationToken::new();
        let call = db::id();
        let target = {
            let aborting = self.aborting.lock();
            let deleting = self.deleting_container.lock();
            let _gate = self.input_gate.lock();
            let session = self.bash_session(gen, p)?;
            ensure!(!aborting.contains_key(session_id), "Session aborting");
            ensure!(session["status"] != "paused", "Session paused");
            let resolved = self.resolve_server_bash_target(&session, p)?;
            Self::check_container(
                &deleting,
                field(&session, "projectId")?,
                resolved.folder_id.as_deref(),
            )?;
            let target = resolved.info;
            let ask = target.effective_approval_mode == ApprovalMode::Ask;
            let turn = p["turnId"].as_u64();
            let mut state = self.bash.lock();
            if ask || p.get("turnId").is_some() {
                self.input_turn(gen, session_id, turn)?;
            } else {
                ensure!(
                    self.bindings
                        .lock()
                        .get(session_id)
                        .is_some_and(|b| b.busy && !b.closing),
                    "Session turn has settled"
                );
            }
            let receipt = turn.zip(p["toolCallId"].as_str()).and_then(|(turn, tool)| {
                state
                    .receipts
                    .remove(&(session_id.into(), turn, tool.into()))
            });
            if ask || receipt.is_some() {
                ensure!(
                    p["toolCallId"].as_str().is_some_and(|id| !id.is_empty()),
                    "Missing toolCallId"
                );
                ensure!(
                    receipt.is_some_and(|r| r.host == target.node_host
                        && r.cwd == target.cwd
                        && r.command == command),
                    "Command requires matching approval"
                );
            }
            state.active.insert(
                call.clone(),
                Active {
                    session: session_id.into(),
                    folder: resolved.folder_id,
                    stop: stop.clone(),
                },
            );
            target
        };
        drop(permit);
        // Peer disconnect drops the RPC future. Let the worker finish terminating its
        // local process group or SSH channel before removing the active command.
        let _cancel_on_drop = stop.clone().drop_guard();
        let core = self.clone();
        let command = command.to_owned();
        tokio::spawn(async move {
            let started = Instant::now();
            let result = async {
                if target.node_host == "local" {
                    return crate::bash::exec_local(&command, &target.cwd, timeout, &stop).await;
                }
                let node = core
                    .node_unless_cancelled(&target.node_host, false, &stop)
                    .await?;
                node.remote
                    .as_ref()
                    .context("Missing SSH connection")?
                    .exec_bash(&command, Some(&target.cwd), timeout, &stop)
                    .await
            }
            .await;
            core.bash.lock().active.remove(&call);
            ensure!(!stop.is_cancelled(), "Command aborted");
            let output = result?;
            Ok(ServerBashResult {
                node_host: target.node_host,
                server_name: target.server_name,
                folder_alias: target.folder_alias,
                cwd: target.cwd,
                exit_code: output.exit_code,
                output: output.output,
                truncated: output.truncated,
                timed_out: output.timed_out,
                duration_ms: started.elapsed().as_millis() as u64,
            })
        })
        .await?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_resolution_respects_project_hosts_ids_and_folders() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"project"}), &ApprovalMode::Auto)?;
        let other = core
            .db
            .project(None, &json!({"name":"other"}), &ApprovalMode::Auto)?;
        let session = core
            .db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let id = field(&session, "id")?;
        core.bindings.lock().insert(
            id.into(),
            Binding {
                generation: "peer".into(),
                project: field(&project, "id")?.into(),
                busy: true,
                active_turn: Some(1),
                latest_turn: 1,
                closing: false,
            },
        );
        let resolve = |mut args: Value| {
            args["projectId"] = project["id"].clone();
            args["sessionId"] = json!(id);
            core.bash_target("peer", &args)
        };
        let folder = |project: &Value, alias: &str, host: &str, path: &str| {
            core.db.folder(None, &json!({"projectId":project["id"], "alias":alias,"path":path,
                "locationType":if host=="local" {"local"} else {"ssh"}, "sshServerId":(host!="local").then_some(host)}))
        };
        for (host, name, proj) in [
            ("host-1", "build", &project),
            ("host-2", "duplicate", &project),
            ("host-3", "duplicate", &project),
            ("host-4", "host-1", &project),
            ("host-5", "private", &other),
        ] {
            core.db.server(
                host,
                false,
                &json!({"name":name,"host":"example.test","username":"ci",
                "authMethod":"key","defaultApprovalMode":"ask"}),
                false,
                &core.settings.lock(),
            )?;
            folder(proj, host, host, "/srv/app")?;
        }
        for key in ["host-1", "build"] {
            let target = resolve(json!({"serverIdOrName":key}))?;
            assert_eq!(
                target,
                json!({"nodeHost":"host-1","cwd":"~","serverName":"build","folderAlias":null,"effectiveApprovalMode":"ask"})
            );
        }
        let f = folder(&project, "source", "host-1", "/srv/source")?;
        for key in [field(&f, "id")?, "source"] {
            let target = resolve(json!({"folderIdOrAlias":key}))?;
            assert_eq!(target["cwd"], "/srv/source");
            assert_eq!(target["folderAlias"], "source");
        }
        for (path, want) in [
            ("sub", "/srv/source/sub"),
            ("/tmp", "/tmp"),
            ("~", "~"),
            ("~/sub", "~/sub"),
        ] {
            assert_eq!(
                resolve(json!({"folderIdOrAlias":"source","serverIdOrName":"build","cwd":path}))?
                    ["cwd"],
                want
            );
        }
        for args in [
            json!({}),
            json!({"serverIdOrName":"local"}),
            json!({"serverIdOrName":"host-5"}),
            json!({"serverIdOrName":"duplicate"}),
            json!({"serverIdOrName":"build","cwd":"sub"}),
            json!({"serverIdOrName":"host-2","folderIdOrAlias":"source"}),
            json!({"folderIdOrAlias":"absent"}),
        ] {
            assert!(resolve(args.clone()).is_err(), "{args}");
        }
        for path in ["bad\0path", "bad\npath", "bad\rpath"] {
            assert!(resolve(json!({"folderIdOrAlias":"source","cwd":path})).is_err());
        }
        let foreign = json!({"sessionId":id,"projectId":other["id"],"serverIdOrName":"host-5"});
        assert!(core.bash_target("peer", &foreign).is_err());
        assert!(core.bash_target("foreign peer", &foreign).is_err());
        folder(&project, "here", "local", tmp.path().to_str().unwrap())?;
        assert_eq!(
            resolve(json!({"serverIdOrName":"local"}))?["cwd"],
            json!(tmp.path())
        );
        assert_eq!(
            resolve(json!({"folderIdOrAlias":"here","cwd":"sub"}))?["cwd"],
            json!(tmp.path().join("sub"))
        );
        assert!(resolve(json!({"serverIdOrName":"local","cwd":"sub"})).is_err());
        folder(
            &project,
            "also-here",
            "local",
            tmp.path().join("two").to_str().unwrap(),
        )?;
        assert_eq!(
            resolve(json!({"serverIdOrName":"local"}))?["cwd"],
            json!(dirs::home_dir())
        );
        assert_eq!(
            resolve(json!({"serverIdOrName":"local","cwd":"~/sub"}))?["cwd"],
            json!(dirs::home_dir().unwrap().join("sub"))
        );
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn aborting_coordinator_cancels_its_command_and_invalidates_outstanding_approval(
    ) -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"work"}), &ApprovalMode::Auto)?;
        core.db.folder(None, &json!({"projectId":project["id"],"locationType":"local","alias":"work","path":tmp.path()}))?;
        let session = core
            .db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let id = field(&session, "id")?;
        let (agent, _rx) = crate::coordinator::tests::attach(&core, "local");
        core.open(id).await?;
        agent.notify("event.session",json!({"sessionId":id,"rootSessionId":id,"timestamp":"now","payload":{"kind":"status_changed","status":"running","turnId":1}})).await?;
        let params = json!({"sessionId":id,"projectId":project["id"],"folderIdOrAlias":"work","turnId":1,"toolCallId":"running",
            "command":"touch started; sleep 30"});
        for value in [json!(0), json!(301), json!(1.5), json!("10")] {
            let mut invalid = params.clone();
            invalid["timeoutSec"] = value;
            assert!(agent
                .request("host.server.bash", invalid)
                .await
                .unwrap_err()
                .to_string()
                .contains("timeoutSec"));
        }
        let request = agent.request("host.approval.request",json!({"turnId":1, "request":{"id":"pending","sessionId":id,
            "rootSessionId":id,"toolCallId":"unused","toolName":"server_bash","args":{"command":"pwd","folderIdOrAlias":"work"},
            "cwd":"/ignored", "nodeHost":"ignored","createdAt":"now","source":"ask_mode"}}));
        let approved = async {
            while core.approval_list().is_empty() {
                tokio::task::yield_now().await;
            }
            assert!(core.approve(ApprovalDecision {
                request_id: "pending".into(),
                approved: true,
                reason: None
            })?);
            Ok::<_, anyhow::Error>(())
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::try_join!(request, approved)
        })
        .await??;
        assert_eq!(core.bash.lock().receipts.len(), 1);
        let cancel = async {
            while !tmp.path().join("started").exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            core.abort(id).await
        };
        let (result, aborted) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(agent.request("host.server.bash", params), cancel)
        })
        .await?;
        assert!(aborted?);
        assert!(result.unwrap_err().to_string().contains("Command aborted"));
        assert!(core.bash.lock().receipts.is_empty());
        assert!(core.bash.lock().active.is_empty());
        Ok(())
    }
}
