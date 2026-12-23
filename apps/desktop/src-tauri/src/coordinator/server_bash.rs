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

pub(super) struct BashScope {
    project: String,
    node_host: String,
    folder: Option<String>,
}

pub(super) enum ApprovalBashTarget {
    Matched(BashScope, ServerBashTargetInfo),
    Changed,
}

fn invocation_options(p: &Value) -> Value {
    let background = p["background"] == true;
    let mut opts = json!({"background":background,"timeoutSec":p["timeoutSec"]});
    if background {
        for key in ["wakePattern", "wakeRegex", "wakeOnExit"] {
            opts[key] = p[key].clone();
        }
    }
    opts
}

struct Receipt {
    options: Value,
    scope: BashScope,
    cwd: String,
    command: String,
    fingerprint: String,
}
type ReceiptKey = (String, u64, String);

struct Active {
    background: bool,
    session: String,
    scope: BashScope,
    stop: CancellationToken,
}

#[derive(Default)]
pub(super) struct BashState {
    server_config_revisions: HashMap<String, u64>,
    receipts: HashMap<ReceiptKey, Receipt>,
    active: HashMap<String, Active>,
}

impl BashState {
    pub(super) fn running(&self) -> bool {
        !self.active.is_empty()
    }
    pub fn cancel_session(&mut self, id: &str, settled: bool) {
        self.receipts.retain(|(session, _, _), _| session != id);
        for active in self
            .active
            .values()
            .filter(|a| a.session == id && !(a.background && settled))
        {
            active.stop.cancel();
        }
    }

    fn invalidate(&mut self, matches: impl Fn(&BashScope) -> bool) {
        self.receipts.retain(|_, r| !matches(&r.scope));
        for active in self.active.values().filter(|a| matches(&a.scope)) {
            active.stop.cancel();
        }
    }

    pub fn approved(&mut self, request: &ApprovalRequest, turn: u64, scope: BashScope) {
        if let (Some(command), Some(fingerprint)) = (
            request.args["command"].as_str(),
            &request.target_fingerprint,
        ) {
            self.receipts.insert(
                (
                    request.session_id.clone(),
                    turn,
                    request.tool_call_id.clone(),
                ),
                Receipt {
                    options: invocation_options(&Value::Object(request.args.clone())),
                    scope,
                    cwd: request.cwd.clone(),
                    command: command.into(),
                    fingerprint: fingerprint.clone(),
                },
            );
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
        // Server selection derives its authority from project membership. Include
        // the IDs and paths of all authorizing folders on this host.
        let mut members: Vec<_> = folders
            .iter()
            .filter(|f| f["sshServerId"].as_str().unwrap_or("local") == host)
            .map(|f| (&f["id"], &f["path"]))
            .collect();
        members.sort_by_key(|m| m.0.as_str());
        let server_config = if host == "local" {
            Value::Null
        } else {
            let server = self.db.get(Servers, &host)?;
            let revision = self
                .bash
                .lock()
                .server_config_revisions
                .get(&host)
                .copied()
                .unwrap_or_default();
            json!((
                revision,
                [
                    "host",
                    "port",
                    "username",
                    "authMethod",
                    "privateKeyPath",
                    "proxyEnabled",
                    "proxyBashEnabled",
                    "upstreamProxyMode",
                    "upstreamProxyUrl",
                    "hasStoredSecret",
                    "defaultApprovalMode",
                ]
                .map(|field| &server[field])
            ))
        };
        let identity = serde_json::to_vec(&(
            project,
            &host,
            &cwd,
            folder.map(|f| (&f["id"], &f["path"])),
            members,
            server_config,
        ))?;
        let fingerprint = hex::encode(ring::digest::digest(&ring::digest::SHA256, &identity));
        Ok(Resolved {
            folder_id: folder
                .map(|f| field(f, "id").map(str::to_owned))
                .transpose()?,
            info: ServerBashTargetInfo {
                target_fingerprint: fingerprint,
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

    fn require_local_bash_session(&self, gen: &str, session: &Value) -> Result<()> {
        ensure!(
            session["nodeHost"] == "local"
                && self
                    .nodes
                    .lock()
                    .find(gen)
                    .is_some_and(|node| node.remote.is_none()
                        && node.side_chat == (session["sessionKind"] == "side_chat")
                        && node.peer.alive()),
            "server_bash is only available from local sessions"
        );
        Ok(())
    }

    pub(super) fn approval_bash_target(
        &self,
        gen: &str,
        session: &Value,
        request: &ApprovalRequest,
        deleting: &Option<(db::Table, String)>,
    ) -> Result<ApprovalBashTarget> {
        self.require_local_bash_session(gen, session)?;
        let args = Value::Object(request.args.clone());
        ensure!(
            !field(&args, "command")?.trim().is_empty(),
            "Command must not be blank"
        );
        ensure!(
            !request.tool_call_id.trim().is_empty(),
            "Missing toolCallId"
        );
        let Some(expected) = request
            .target_fingerprint
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        else {
            bail!("Missing target fingerprint");
        };
        let resolved = self.resolve_server_bash_target(session, &args)?;
        self.check_bash_container(deleting, field(session, "projectId")?, &resolved)?;
        let target = resolved.info;
        if expected != target.target_fingerprint {
            return Ok(ApprovalBashTarget::Changed);
        }
        Ok(ApprovalBashTarget::Matched(
            BashScope {
                project: field(session, "projectId")?.into(),
                node_host: target.node_host.clone(),
                folder: resolved.folder_id,
            },
            target,
        ))
    }

    // Called under input_gate. A changed snapshot gets a fresh evaluation, even if
    // the edited configuration ultimately has the same effective mode.
    pub(super) fn reconcile_bash_targets(&self) -> Result<()> {
        let mut pending = self.approvals.lock();
        let stale: Vec<_> = pending
            .values()
            .filter(|p| p.bash_scope.is_some())
            .filter_map(|p| {
                let s = self.db.get(Sessions, &p.request.session_id).ok()?;
                let target =
                    self.resolve_server_bash_target(&s, &Value::Object(p.request.args.clone()));
                if target.is_ok_and(|r| {
                    Some(&r.info.target_fingerprint) == p.request.target_fingerprint.as_ref()
                }) {
                    return None;
                }
                Some((p.request.id.clone(), s))
            })
            .collect();
        for (id, s) in stale {
            let p = pending.remove(&id).expect("pending approval");
            let turn = p.turn_id;
            drop(pending);
            self.resolve_approval(
                p,
                ApprovalDecision {
                    request_id: id,
                    approved: false,
                    approved_by_user: None,
                    reason: None,
                    recheck: Some(true),
                },
                &s,
            )?;
            self.restore_input_status(field(&s, "id")?, turn)?;
            pending = self.approvals.lock();
        }
        Ok(())
    }

    pub(super) fn bash_server_saved(&self, host: &str) {
        let mut state = self.bash.lock();
        *state
            .server_config_revisions
            .entry(host.to_owned())
            .or_default() += 1;
        state.receipts.retain(|_, r| r.scope.node_host != host);
    }

    pub fn save_folder(&self, id: Option<&str>, input: &Value) -> Result<Value> {
        let _gate = self.input_gate.lock();
        let previous = id.map(|id| self.db.get(Folders, id)).transpose()?;
        let saved = self.db.folder(id, input)?;
        if previous.as_ref().is_none_or(|old| {
            old["sshServerId"] != saved["sshServerId"] || old["path"] != saved["path"]
        }) {
            if let Some(old) = previous {
                self.invalidate_bash_folder(&old, false)?;
            }
            self.forget_folder_receipts(&saved)?;
        }
        self.reconcile_bash_targets()?;
        Ok(saved)
    }

    fn forget_folder_receipts(&self, folder: &Value) -> Result<()> {
        let project = field(folder, "projectId")?;
        let host = folder["sshServerId"].as_str().unwrap_or("local");
        self.bash
            .lock()
            .receipts
            .retain(|_, r| r.scope.project != project || r.scope.node_host != host);
        Ok(())
    }

    pub(super) fn invalidate_bash_folder(&self, folder: &Value, deleting: bool) -> Result<()> {
        self.forget_folder_receipts(folder)?;
        let project = field(folder, "projectId")?;
        let host = folder["sshServerId"].as_str().unwrap_or("local");
        let id = field(folder, "id")?;
        self.background.lock().stop_folder(id);
        self.file_watches.lock().remove(id);
        let no_members = !self.db.list(Folders, Some(project))?.iter().any(|f| {
            f["sshServerId"].as_str().unwrap_or("local") == host && (!deleting || f["id"] != id)
        });
        self.bash.lock().invalidate(|s| {
            s.project == project
                && s.node_host == host
                && (s.folder.as_deref() == Some(id) || no_members || (!deleting && host == "local"))
        });
        Ok(())
    }

    pub(super) fn invalidate_bash_project(&self, id: &str) {
        self.file_watches.lock().retain(|_, w| w.project != id);
        self.bash.lock().invalidate(|s| s.project == id);
    }

    fn check_bash_container(
        &self,
        deleting: &Option<(db::Table, String)>,
        project: &str,
        resolved: &Resolved,
    ) -> Result<()> {
        Self::check_container(deleting, project, resolved.folder_id.as_deref())?;
        if let Some((Folders, id)) = deleting {
            ensure!(
                self.db
                    .list(Folders, Some(project))?
                    .iter()
                    .any(|f| f["id"] != id.as_str()
                        && f["sshServerId"].as_str().unwrap_or("local") == resolved.info.node_host),
                "Last authorizing folder is being deleted"
            );
        }
        Ok(())
    }

    fn bash_session(&self, gen: &str, params: &Value) -> Result<Value> {
        let session = self.owned(gen, field(params, "sessionId")?)?;
        self.require_local_bash_session(gen, &session)?;
        ensure!(
            session["projectId"] == field(params, "projectId")?,
            "Foreign session"
        );
        Ok(session)
    }

    pub(super) fn bash_target(&self, gen: &str, params: &Value) -> Result<Value> {
        let _gate = self.input_gate.lock();
        let session = self.bash_session(gen, params)?;
        Ok(json!(
            self.resolve_server_bash_target(&session, params)?.info
        ))
    }

    pub(super) async fn server_bash(self: &Arc<Self>, gen: &str, p: &Value) -> Result<Value> {
        self.ensure_accepting_work()?;
        let permit = self.admit_work().await?;
        let session_id = field(p, "sessionId")?;
        let command = field(p, "command")?;
        ensure!(
            !command.trim().is_empty() && !command.contains('\0'),
            "Invalid command"
        );
        let background = p["background"] == true;
        let limit = if background { 604800 } else { 300 };
        let seconds = match p.get("timeoutSec") {
            None => {
                if background {
                    86400
                } else {
                    60
                }
            }
            Some(v) => v
                .as_u64()
                .filter(|s| (1..=limit).contains(s))
                .with_context(|| format!("timeoutSec must be an integer between 1 and {limit}"))?,
        };
        let started = Instant::now();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(seconds);
        let turn = p["turnId"].as_u64();
        let tool = field(p, "toolCallId")?;
        ensure!(!tool.trim().is_empty(), "Missing toolCallId");
        let evaluated: ApprovalMode = serde_json::from_value(p["evaluatedApprovalMode"].clone())
            .context("Missing evaluatedApprovalMode")?;
        let fingerprint = field(p, "expectedTargetFingerprint")?;
        let human = p["approvedByUser"]
            .as_bool()
            .context("Missing approvedByUser")?;
        let stop = CancellationToken::new();
        let call = db::id();
        let (target, remote, connection, authorized, job_id) = {
            let aborting = self.aborting.lock();
            let deleting = self.deleting_container.lock();
            let _gate = self.input_gate.lock();
            let session = self.bash_session(gen, p)?;
            let turn = self.input_turn(gen, session_id, turn)?;
            ensure!(
                self.approval_turn(&aborting, session_id)? == Some(turn),
                "Session aborting"
            );
            ensure!(session["status"] != "paused", "Session paused");
            let resolved = self.resolve_server_bash_target(&session, p)?;
            let project = field(&session, "projectId")?;
            self.check_bash_container(&deleting, project, &resolved)?;
            let target = resolved.info;
            let mut state = self.bash.lock();
            let receipt = state
                .receipts
                .remove(&(session_id.into(), turn, tool.into()));
            ensure!(
                target.target_fingerprint == fingerprint,
                "Target changed; retry for matching approval"
            );
            let requires_receipt =
                human || receipt.is_some() || target.effective_approval_mode == ApprovalMode::Ask;
            let authorized = receipt.is_some_and(|r| {
                r.scope.node_host == target.node_host
                    && r.cwd == target.cwd
                    && r.command == command
                    && r.options == invocation_options(p)
                    && r.fingerprint == fingerprint
            });
            ensure!(
                !requires_receipt || authorized,
                "Command requires matching approval"
            );
            ensure!(
                authorized || target.effective_approval_mode <= evaluated,
                "Approval policy tightened; retry command"
            );
            // A node save/reconnect owns the lifecycle lock. In that case take an
            // immutable credential snapshot and use an independent SSH connection.
            let lifecycle = self.lock(format!("node/{}", target.node_host));
            let remote = lifecycle
                .try_lock()
                .ok()
                .and_then(|_guard| {
                    self.nodes
                        .lock()
                        .current
                        .get(&(target.node_host.clone(), false))
                        .filter(|n| n.peer.alive())
                        .and_then(|n| n.remote.clone())
                })
                .filter(|r| !r.closing.is_cancelled());
            let connection = if target.node_host != "local" && remote.is_none() {
                Some((
                    serde_json::from_value(self.db.get(Servers, &target.node_host)?)?,
                    self.vault.read(&target.node_host)?,
                ))
            } else {
                None
            };
            let job_id = background
                .then(|| self.begin_job(&session, None, "server_bash", command, p, stop.clone()))
                .transpose()?;
            state.active.insert(
                call.clone(),
                Active {
                    background,
                    session: session_id.into(),
                    scope: BashScope {
                        project: project.into(),
                        node_host: target.node_host.clone(),
                        folder: resolved.folder_id,
                    },
                    stop: stop.clone(),
                },
            );
            (target, remote, connection, authorized, job_id)
        };
        drop(permit);
        let cancel_on_drop = stop.clone().drop_guard();
        let core = self.clone();
        let command = command.to_owned();
        let params = p.clone();
        let gen = gen.to_owned();
        // Return only after the final target and policy recheck has succeeded.
        let (tx, rx) = oneshot::channel::<()>();
        let ready = Mutex::new(Some(tx));
        let run = async move {
            // SSH setup can span policy updates. Validate immediately before exec.
            let authorize = || {
                let aborting = core.aborting.lock();
                let deleting = core.deleting_container.lock();
                let gate = core.input_gate.lock();
                ensure!(!stop.is_cancelled(), "Command aborted");
                let session = core.bash_session(&gen, &params)?;
                let sid = field(&session, "id")?;
                core.input_turn(&gen, sid, turn)?;
                ensure!(
                    core.approval_turn(&aborting, sid)? == turn,
                    "Session aborting"
                );
                ensure!(
                    !core
                        .bindings
                        .lock()
                        .get(sid)
                        .is_some_and(|b| b.policy_unconfirmed),
                    "Approval policy is changing; retry command"
                );
                let current = core.resolve_server_bash_target(&session, &params)?;
                core.check_bash_container(&deleting, field(&session, "projectId")?, &current)?;
                ensure!(
                    current.info.target_fingerprint == target.target_fingerprint,
                    "Target changed; retry command"
                );
                ensure!(
                    authorized
                        || (current.info.effective_approval_mode <= evaluated
                            && current.info.effective_approval_mode != ApprovalMode::Ask),
                    "Approval policy tightened; retry command"
                );
                if let Some(tx) = ready.lock().take() {
                    let _ = tx.send(());
                }
                Ok((aborting, deleting, gate))
            };
            let result = async {
                if target.node_host == "local" {
                    return crate::bash::exec_local(
                        &command,
                        &target.cwd,
                        deadline,
                        &stop,
                        authorize,
                    )
                    .await;
                }
                let exec = ssh::BashCommand {
                    command: &command,
                    cwd: Some(&target.cwd),
                    deadline,
                    stop: &stop,
                    authorize: &authorize,
                };
                if let Some(remote) = remote {
                    remote.exec_bash_until(exec).await
                } else {
                    let (server, secret) = connection.context("Missing SSH configuration")?;
                    ssh::exec_bash_direct(&server, secret, &core.root, core.settings.clone(), exec)
                        .await
                }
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
        };
        if let Some(id) = job_id {
            let notify = self.clone();
            let job = id.clone();
            let handle =
                tokio::spawn(crate::bash::OBSERVER.scope(self.observer(&id), async move {
                    let result: Result<ServerBashResult> = run.await;
                    let status = match &result {
                        Ok(v) if v.timed_out => "timed_out",
                        Ok(v) if v.exit_code == Some(0) => "completed",
                        Ok(v) => {
                            notify.job_output(&job, format!("\nexit {:?}", v.exit_code).as_bytes());
                            "failed"
                        }
                        Err(e) => {
                            notify.job_output(&job, e.to_string().as_bytes());
                            "failed"
                        }
                    };
                    notify.finish_job(&job, status);
                    result
                }));
            if rx.await.is_err() {
                let result = handle.await??;
                ensure!(!result.timed_out, "Timed out before dispatch");
                bail!("Command was not started");
            }
            cancel_on_drop.disarm();
            return Ok(json!({"jobId":id,"tool":"server_bash","state":"running"}));
        }
        Ok(json!(tokio::spawn(run).await??))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn target_resolution_respects_project_hosts_ids_and_folders() -> Result<()> {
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
        let (_peer, _rx) = crate::coordinator::tests::attach(&core, "local");
        core.open(id).await?;
        let generation = core.nodes.lock().current[&("local".to_owned(), false)]
            .generation
            .clone();
        let resolve = |mut args: Value| {
            args["projectId"] = project["id"].clone();
            args["sessionId"] = json!(id);
            core.bash_target(&generation, &args)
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
                json!({"targetFingerprint":target["targetFingerprint"],"nodeHost":"host-1","cwd":"~","serverName":"build","folderAlias":null,"effectiveApprovalMode":"ask"})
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
        assert!(core.bash_target(&generation, &foreign).is_err());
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
        // A session binding alone cannot authorize a retired local generation.
        let (_replacement, _rx) = crate::coordinator::tests::attach(&core, "local");
        assert!(resolve(json!({"serverIdOrName":"local"}))
            .unwrap_err()
            .to_string()
            .contains("only available from local"));
        Ok(())
    }

    #[tokio::test]
    async fn ssh_peer_cannot_resolve_approve_or_run_server_bash_on_any_host() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"work"}), &ApprovalMode::Auto)?;
        let project = &project["id"];
        core.save_folder(
            None,
            &json!({"projectId":project,"alias":"local","locationType":"local","path":tmp.path()}),
        )?;
        let mut folders = Vec::new();
        for name in ["remote", "sibling"] {
            let server = core
                .save_server(
                    None,
                    json!({"name":name,"host":"test.invalid","username":"ci","authMethod":"key"}),
                )
                .await?;
            folders.push(core.save_folder(None, &json!({"projectId":project,"locationType":"ssh","sshServerId":server["id"],"alias":name,"path":"/work"}))?);
        }
        let session = core.db.session(
            &json!({"projectId":project,"scope":"folder","folderId":folders[0]["id"]}),
            None,
        )?;
        let sid = field(&session, "id")?;
        let (_local, _local_rx) = crate::coordinator::tests::attach(&core, "local");
        let (peer, _rx) =
            crate::coordinator::tests::attach(&core, field(&folders[0], "sshServerId")?);
        core.open(sid).await?;
        peer.notify(
            "event.session",
            json!({"sessionId":sid,"rootSessionId":sid,"timestamp":"now",
            "payload":{"kind":"status_changed","status":"running","turnId":1}}),
        )
        .await?;
        for host in ["local", "remote", "sibling"] {
            let args = json!({"command":"pwd","serverIdOrName":host});
            let params = json!({"sessionId":sid,"projectId":project,"turnId":1,"toolCallId":"call","command":"pwd",
                "serverIdOrName":host,"expectedTargetFingerprint":"test","evaluatedApprovalMode":"auto","approvedByUser":false});
            let card = json!({"turnId":1,"request":{"id":"card","sessionId":sid,"rootSessionId":sid,"toolCallId":"call",
                "toolName":"server_bash","args":args,"targetFingerprint":"test","cwd":"/work","nodeHost":host,"createdAt":"now","source":"ask_mode"}});
            for (method, payload) in [
                ("host.server.bashTarget", &params),
                ("host.server.bash", &params),
                ("host.approval.request", &card),
            ] {
                let error = tokio::time::timeout(
                    Duration::from_secs(3),
                    peer.request(method, payload.clone()),
                )
                .await?
                .unwrap_err();
                assert!(
                    error
                        .to_string()
                        .contains("server_bash is only available from local sessions"),
                    "{host} {method}: {error}"
                );
            }
        }
        assert!(core.approval_list().is_empty());
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn background_survives_settlement_and_enforces_its_own_timeout() -> Result<()> {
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
        let mut params = json!({"sessionId":id,"projectId":project["id"],"folderIdOrAlias":"work","turnId":1,"toolCallId":"running",
            "command":"printf started; sleep 30"});
        let target = agent
            .request("host.server.bashTarget", params.clone())
            .await?;
        params["expectedTargetFingerprint"] = target["targetFingerprint"].clone();
        params["evaluatedApprovalMode"] = json!("auto");
        params["approvedByUser"] = json!(false);
        params["background"] = json!(true);
        params["timeoutSec"] = json!(604801);
        params["wakeOnExit"] = json!(false);
        assert!(agent
            .request("host.server.bash", params.clone())
            .await
            .unwrap_err()
            .to_string()
            .contains("timeoutSec"));
        params["timeoutSec"] = json!(600);
        let job = agent.request("host.server.bash", params).await?;
        let mut query = json!({"projectId":project["id"],"id":job["jobId"],"action":"read"});
        agent.notify("event.session",json!({"sessionId":id,"rootSessionId":id,"timestamp":"now","payload":{"kind":"status_changed","status":"idle","turnId":1}})).await?;
        for _ in 0..100 {
            if core.jobs_action(&query, None).await?["output"] == "started" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let result = core.jobs_action(&query, None).await?;
        assert_eq!(result["state"], "running");
        assert_eq!(result["output"], "started");
        query["action"] = json!("stop");
        core.jobs_action(&query, None).await?;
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
        let mut params = json!({"sessionId":id,"projectId":project["id"],"folderIdOrAlias":"work","turnId":1,"toolCallId":"running",
            "command":"touch started; sleep 30"});
        let target = agent
            .request("host.server.bashTarget", params.clone())
            .await?;
        params["expectedTargetFingerprint"] = target["targetFingerprint"].clone();
        params["evaluatedApprovalMode"] = json!("auto");
        params["approvedByUser"] = json!(false);
        // Only explicitly reviewed cards produce receipts.
        core.config(id, json!({"approvalMode":"ask"})).await?;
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
        let request = agent.request("host.approval.request",json!({"turnId":1, "request":{"targetFingerprint":target["targetFingerprint"],"id":"pending","sessionId":id,
            "rootSessionId":id,"toolCallId":"unused","toolName":"server_bash","args":{"command":"pwd","folderIdOrAlias":"work"},
            "cwd":"/ignored", "nodeHost":"ignored","createdAt":"now","source":"ask_mode"}}));
        let approved = async {
            while core.approval_list().is_empty() {
                tokio::task::yield_now().await;
            }
            assert!(core.approve(ApprovalDecision {
                approved_by_user: None,
                recheck: None,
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
        core.config(id, json!({"approvalMode":"auto"})).await?;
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
    #[cfg(unix)]
    #[tokio::test]
    async fn server_selected_command_stops_when_last_local_membership_is_deleted() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"work"}), &ApprovalMode::Auto)?;
        let folder = core.save_folder(None,&json!({"projectId":project["id"],"locationType":"local","alias":"work","path":tmp.path()}))?;
        let session = core
            .db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let sid = field(&session, "id")?;
        let (peer, _rx) = crate::coordinator::tests::attach(&core, "local");
        core.open(sid).await?;
        peer.notify(
            "event.session",
            json!({"sessionId":sid,"rootSessionId":sid,"timestamp":"now",
            "payload":{"kind":"status_changed","status":"running","turnId":1}}),
        )
        .await?;
        let mut args = json!({"sessionId":sid,"projectId":project["id"],"serverIdOrName":"local",
            "command":"touch started; sleep 30","toolCallId":"run","turnId":1,"evaluatedApprovalMode":"auto","approvedByUser":false});
        args["expectedTargetFingerprint"] =
            peer.request("host.server.bashTarget", args.clone()).await?["targetFingerprint"]
                .clone();
        for (key, value) in [
            ("turnId", Value::Null),
            ("turnId", json!(2)),
            ("toolCallId", json!("  ")),
        ] {
            let mut invalid = args.clone();
            invalid[key] = value;
            assert!(peer.request("host.server.bash", invalid).await.is_err());
        }
        let remove = async {
            while !tmp.path().join("started").exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            core.remove_folder(field(&folder, "id")?).await?;
            Ok::<_, anyhow::Error>(())
        };
        let (run, deleted) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(peer.request("host.server.bash", args), remove)
        })
        .await?;
        deleted?;
        assert!(run.unwrap_err().to_string().contains("aborted"));
        assert!(core.bash.lock().active.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn server_and_folder_edits_invalidate_pending_cards_and_human_receipts() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"work"}), &ApprovalMode::Auto)?;
        let server = core.save_server(None,json!({"name":"Build","host":"one.invalid","username":"ci","authMethod":"key","defaultApprovalMode":"ask"})).await?;
        let host = field(&server, "id")?;
        let folder = core.save_folder(None,&json!({"projectId":project["id"],"locationType":"ssh","sshServerId":host,"alias":"work","path":"/one"}))?;
        let session = core
            .db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let sid = field(&session, "id")?;
        let (peer, _rx) = crate::coordinator::tests::attach(&core, "local");
        core.open(sid).await?;
        peer.notify(
            "event.session",
            json!({"sessionId":sid,"rootSessionId":sid,"timestamp":"now",
            "payload":{"kind":"status_changed","status":"running","turnId":1}}),
        )
        .await?;
        let action = json!({"folderIdOrAlias":"work","command":"pwd"});
        let mut params = action.clone();
        for (key, value) in [
            ("sessionId", json!(sid)),
            ("projectId", project["id"].clone()),
            ("toolCallId", json!("call")),
            ("turnId", json!(1)),
            ("approvedByUser", json!(true)),
        ] {
            params[key] = value;
        }
        for (edit, source) in [
            ("smart", "ask_mode"),
            ("endpoint", "smart_escalated"),
            ("secret", "smart_escalated"),
            ("proxy", "smart_escalated"),
            ("folder", "smart_escalated"),
            ("auto", "smart_escalated"),
        ] {
            let target = peer
                .request("host.server.bashTarget", params.clone())
                .await?;
            let request = json!({"turnId":1,"request":{"id":"card","sessionId":sid,"rootSessionId":sid,"toolName":"server_bash",
                "toolCallId":"call","createdAt":"now","source":source,"args":action,"cwd":"ignored","nodeHost":"ignored",
                "targetFingerprint":target["targetFingerprint"]}});
            params["expectedTargetFingerprint"] = target["targetFingerprint"].clone();
            params["evaluatedApprovalMode"] = target["effectiveApprovalMode"].clone();
            let change = async {
                while core.approval_list().is_empty() {
                    tokio::task::yield_now().await;
                }
                if edit == "endpoint" {
                    core.server_state(
                        host,
                        json!({"status":"connected","os":"linux","arch":"x64"}),
                    )?;
                    core.save_folder(
                        Some(field(&folder, "id")?),
                        &json!({"description":"display only"}),
                    )?;
                    assert_eq!(
                        peer.request("host.server.bashTarget", params.clone())
                            .await?["targetFingerprint"],
                        target["targetFingerprint"]
                    );
                }
                if matches!(edit, "endpoint" | "folder" | "secret") {
                    assert!(core.approve(serde_json::from_value(
                        json!({"requestId":"card","approved":true})
                    )?)?);
                    assert_eq!(core.bash.lock().receipts.len(), 1);
                }
                match edit {
                    "endpoint" => {
                        core.save_server(Some(host), json!({"port":2222,"secret":"test-key"}))
                            .await?;
                    }
                    "secret" => {
                        core.save_server(Some(host), json!({"secret":"rotated-test-key"}))
                            .await?;
                    }
                    "proxy" => {
                        core.save_server(Some(host), json!({"proxyBashEnabled":true}))
                            .await?;
                    }
                    "folder" => {
                        core.save_folder(Some(field(&folder, "id")?), &json!({"path":"/two"}))?;
                    }
                    mode => {
                        core.save_server(Some(host), json!({"defaultApprovalMode":mode}))
                            .await?;
                    }
                }
                Ok::<_, anyhow::Error>(())
            };
            let (decision, ()) = tokio::time::timeout(Duration::from_secs(3), async {
                tokio::try_join!(peer.request("host.approval.request", request), change)
            })
            .await??;
            if matches!(edit, "endpoint" | "folder" | "secret") {
                assert_eq!(decision["approvedByUser"], true);
            } else {
                assert_eq!(decision["recheck"], true);
            }
            assert!(core.approval_list().is_empty() && core.bash.lock().receipts.is_empty());
            for human in [true, false] {
                let mut stale = params.clone();
                stale["approvedByUser"] = json!(human);
                assert!(peer
                    .request("host.server.bash", stale)
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("Target changed"));
            }
        }
        // A new folder on the same SSH host cannot resurrect an old server-selected grant.
        let mut by_host = params.clone();
        by_host.as_object_mut().unwrap().remove("folderIdOrAlias");
        by_host["serverIdOrName"] = json!(host);
        let before = peer
            .request("host.server.bashTarget", by_host.clone())
            .await?;
        core.remove_folder(field(&folder, "id")?).await?;
        core.save_folder(None,&json!({"projectId":project["id"],"locationType":"ssh","sshServerId":host,"alias":"work","path":"/two"}))?;
        assert_ne!(
            before["targetFingerprint"],
            peer.request("host.server.bashTarget", by_host).await?["targetFingerprint"]
        );
        // A stale targetFingerprint arriving at card registration returns recheck:true
        // instead of failing the tool call, while a missing fingerprint stays an error.
        let stale_card = peer
            .request(
                "host.approval.request",
                json!({
                    "turnId": 1,
                    "request": {
                        "id": "stale-before-register",
                        "sessionId": sid,
                        "rootSessionId": sid,
                        "toolName": "server_bash",
                        "toolCallId": "tc",
                        "args": {"folderIdOrAlias": "work", "command": "pwd"},
                        "cwd": "/one",
                        "nodeHost": host,
                        "targetFingerprint": "outdated-fingerprint",
                        "source": "ask_mode",
                        "createdAt": "2026-01-01T00:00:00Z"
                    }
                }),
            )
            .await?;
        assert_eq!(
            stale_card,
            json!({"requestId": "stale-before-register", "approved": false, "recheck": true})
        );
        assert!(core.approval_list().is_empty());
        assert!(peer
            .request(
                "host.approval.request",
                json!({
                    "turnId": 1,
                    "request": {
                        "id": "missing-fingerprint",
                        "sessionId": sid,
                        "rootSessionId": sid,
                        "toolName": "server_bash",
                        "toolCallId": "tc",
                        "args": {"folderIdOrAlias": "work", "command": "pwd"},
                        "cwd": "/two",
                        "nodeHost": host,
                        "source": "ask_mode",
                        "createdAt": "2026-01-01T00:00:00Z"
                    }
                }),
            )
            .await
            .unwrap_err()
            .to_string()
            .contains("Missing target fingerprint"));
        // An auto dispatch prepared before a session policy edit cannot use a smart floor.
        let target = peer
            .request("host.server.bashTarget", params.clone())
            .await?;
        params["expectedTargetFingerprint"] = target["targetFingerprint"].clone();
        params["evaluatedApprovalMode"] = json!("auto");
        params["approvedByUser"] = json!(false);
        core.config(sid, json!({"approvalMode":"smart"})).await?;
        assert!(peer
            .request("host.server.bash", params)
            .await
            .unwrap_err()
            .to_string()
            .contains("tightened"));
        Ok(())
    }
}
