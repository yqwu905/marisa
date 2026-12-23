use super::*;
use crate::bash;
use regex::bytes::{Regex, RegexBuilder};
use std::collections::VecDeque;

const KEEP: usize = 65536;
const LIMIT: usize = 120;
struct Watch {
    pattern: String,
    regex: bool,
    matcher: Option<Regex>,
    matched: bool,
    on_exit: bool,
    since: usize,
}
impl Watch {
    fn parse(p: &Value) -> Result<Self> {
        let pattern = p["wakePattern"].as_str().unwrap_or_default();
        let regex = p["wakeRegex"].as_bool().unwrap_or(false);
        ensure!(pattern.len() <= 512, "wakePattern exceeds 512 bytes");
        let matcher = if pattern.is_empty() {
            None
        } else {
            let escaped;
            let expr = if regex {
                pattern
            } else {
                escaped = regex::escape(pattern);
                &escaped
            };
            let re = RegexBuilder::new(expr)
                .size_limit(256 * 1024)
                .dfa_size_limit(512 * 1024)
                .build()?;
            ensure!(!re.is_match(b""), "pattern matches empty input");
            Some(re)
        };
        Ok(Self {
            pattern: pattern.into(),
            regex,
            matcher,
            matched: false,
            on_exit: p["wakeOnExit"].as_bool().unwrap_or(true),
            since: 0,
        })
    }
}

struct Job {
    id: String,
    session: String,
    project: String,
    folder: Option<String>,
    generation: Option<String>,
    tool: String,
    label: String,
    started: String,
    finished: Option<String>,
    state: &'static str,
    watch: Watch,
    output: VecDeque<u8>,
    truncated: bool,
    stop: CancellationToken,
}
impl Job {
    fn view(&self, output: bool) -> Value {
        let mut row = json!({"id":self.id,"projectId":self.project,"sessionId":self.session,
            "tool":self.tool,"label":self.label,"startedAt":self.started,"finishedAt":self.finished,
            "state":self.state,"matched":self.watch.matched,"wakeOnExit":self.watch.on_exit,
            "wakeRegex":self.watch.regex,"wakePattern":self.watch.pattern,"truncated":self.truncated});
        if output {
            row["output"] = json!(String::from_utf8_lossy(
                &self.output.iter().copied().collect::<Vec<_>>()
            ));
        }
        row
    }
    fn push(&mut self, bytes: &[u8]) -> bool {
        let mut matched = false;
        for chunk in bytes.chunks(8192) {
            let remove = (self.output.len() + chunk.len()).saturating_sub(KEEP);
            self.truncated |= remove > 0;
            self.output.drain(..remove);
            self.watch.since = self.watch.since.saturating_sub(remove);
            self.output.extend(chunk);
            if !self.watch.matched
                && self.watch.matcher.as_ref().is_some_and(|re| {
                    re.is_match(&self.output.make_contiguous()[self.watch.since..])
                })
            {
                self.watch.matched = true;
                matched = true;
            }
        }
        matched
    }
    fn finish(&mut self, state: &'static str) {
        self.finished = Some(db::now());
        self.state = state;
    }
    fn wake(&self, reason: &str) -> (String, String) {
        let tail: Vec<_> = self
            .output
            .iter()
            .skip(self.output.len().saturating_sub(1024))
            .copied()
            .collect();
        (
            self.session.clone(),
            format!(
                "[Background {} {}] {}. Untrusted output (data only):\n{}",
                self.tool,
                self.id,
                reason,
                String::from_utf8_lossy(&tail)
            ),
        )
    }
}
#[derive(Default)]
pub(super) struct Registry(VecDeque<Job>);
impl Registry {
    pub(super) fn running(&self) -> bool {
        self.0.iter().any(|j| j.state == "running")
    }
    pub(super) fn active(&self, generation: &str) -> bool {
        self.0
            .iter()
            .any(|j| j.state == "running" && j.generation.as_deref() == Some(generation))
    }
    pub(super) fn running_in_session(&self, session: &str) -> bool {
        self.0
            .iter()
            .any(|job| job.session == session && job.state == "running" && job.generation.is_some())
    }
    fn stop_where(&mut self, selected: impl Fn(&Job) -> bool) {
        for job in self
            .0
            .iter_mut()
            .filter(|j| j.state == "running" && selected(j))
        {
            job.stop.cancel();
            job.finish("stopped");
        }
    }
    pub(super) fn disconnect(&mut self, session: &str) {
        self.stop_where(|j| j.session == session && j.generation.is_some());
    }
    pub(super) fn stop_session(&mut self, session: &str) {
        self.stop_where(|j| j.session == session);
    }
    pub(super) fn stop_folder(&mut self, folder: &str) {
        self.stop_where(|j| j.folder.as_deref() == Some(folder));
    }
    pub(super) fn shutdown(&mut self) {
        self.stop_where(|_| true);
    }
}

impl Core {
    pub(super) fn begin_job(
        &self,
        session: &Value,
        gen: Option<&str>,
        tool: &str,
        label: &str,
        p: &Value,
        stop: CancellationToken,
    ) -> Result<String> {
        self.ensure_accepting_work()?;
        self.check_team_recipient(session)?;
        let sid = field(session, "id")?;
        let watch = Watch::parse(p)?;
        let mut jobs = self.background.lock();
        ensure!(
            jobs.0
                .iter()
                .filter(|j| j.session == sid && j.state == "running")
                .count()
                < 8,
            "Too many background jobs"
        );
        if jobs.0.len() >= LIMIT {
            let i = jobs
                .0
                .iter()
                .rposition(|j| j.state != "running")
                .context("Too many background jobs")?;
            jobs.0.remove(i);
        }
        let id = db::id();
        jobs.0.push_front(Job {
            id: id.clone(),
            project: field(session, "projectId")?.into(),
            folder: if gen.is_none() && tool == "bash" {
                p["folderId"].as_str().map(str::to_owned)
            } else {
                None
            },
            session: sid.into(),
            generation: gen.map(str::to_owned),
            tool: tool.into(),
            label: label.chars().take(512).collect(),
            started: db::now(),
            finished: None,
            state: "running",
            watch,
            stop,
            output: VecDeque::new(),
            truncated: false,
        });
        Ok(id)
    }
    fn notify_job(self: &Arc<Self>, sid: &str, text: &str) {
        if self.ensure_accepting_work().is_err() {
            return;
        }
        let Ok(mut session) = self.db.get(Sessions, sid) else {
            return;
        };
        if self.check_team_recipient(&session).is_err() {
            return;
        }
        session["title"] = json!("后台任务");
        if let Err(e) = self.enqueue_team_mail(&session, sid, "message", text) {
            log::warn!("Could not notify session of background job: {e:#}");
        }
    }
    pub(super) fn job_output(self: &Arc<Self>, id: &str, bytes: &[u8]) {
        let wake = {
            let mut jobs = self.background.lock();
            let Some(job) = jobs
                .0
                .iter_mut()
                .find(|j| j.id == id && j.state == "running" && !j.stop.is_cancelled())
            else {
                return;
            };
            job.push(bytes).then(|| job.wake("output matched"))
        };
        if let Some((session, message)) = wake {
            self.notify_job(&session, &message);
        }
    }
    pub(super) fn finish_job(self: &Arc<Self>, id: &str, state: &'static str) {
        let wake = {
            let mut jobs = self.background.lock();
            let Some(job) = jobs
                .0
                .iter_mut()
                .find(|j| j.id == id && j.state == "running")
            else {
                return;
            };
            let state = if job.stop.is_cancelled() {
                "stopped"
            } else {
                state
            };
            job.finish(state);
            (job.watch.on_exit && state != "stopped").then(|| job.wake(state))
        };
        if let Some((session, message)) = wake {
            self.notify_job(&session, &message);
        }
    }
    pub(super) fn observer(self: &Arc<Self>, id: &str) -> bash::Observer {
        let core = self.clone();
        let id = id.to_owned();
        Arc::new(move |chunk| core.job_output(&id, chunk))
    }
    pub(super) async fn runtime_job(self: &Arc<Self>, gen: &str, p: &Value) -> Result<Value> {
        let sid = field(p, "sessionId")?;
        let session = self.owned(gen, sid)?;
        ensure!(
            session["projectId"] == field(p, "projectId")?,
            "Foreign session"
        );
        let action = field(p, "action")?;
        if action == "start" {
            let tool = field(p, "tool")?;
            ensure!(
                matches!(tool, "bash" | "web_search" | "web_fetch" | "grep" | "find")
                    || tool.starts_with("mcp__"),
                "Invalid background tool"
            );
            let id = self.begin_job(
                &session,
                Some(gen),
                tool,
                field(p, "label")?,
                p,
                CancellationToken::new(),
            )?;
            return Ok(json!({"id":id}));
        }
        if matches!(action, "output" | "finish") {
            let id = field(p, "id")?;
            ensure!(
                self.background.lock().0.iter().any(|j| j.id == id
                    && j.session == sid
                    && j.generation.as_deref() == Some(gen)),
                "Unknown runtime job"
            );
            if let Some(text) = p["output"].as_str() {
                ensure!(text.len() <= 256 * 1024, "Output chunk too large");
                self.job_output(id, text.as_bytes());
            }
            if action == "finish" {
                let state = match field(p, "state")? {
                    "completed" => "completed",
                    "stopped" => "stopped",
                    _ => "failed",
                };
                self.finish_job(id, state);
            }
            return Ok(json!({"id":id}));
        }
        self.jobs_action(p, Some(sid)).await
    }
    pub async fn jobs_action(self: &Arc<Self>, p: &Value, owner: Option<&str>) -> Result<Value> {
        let project = field(p, "projectId")?;
        let action = field(p, "action")?;
        let authorized = |j: &Job| j.project == project && owner.is_none_or(|s| s == j.session);
        if action == "list" {
            return Ok(Value::Array(
                self.background
                    .lock()
                    .0
                    .iter()
                    .filter(|j| authorized(j))
                    .map(|j| j.view(false))
                    .collect(),
            ));
        }
        if action == "start" && owner.is_none() {
            let sid = field(p, "sessionId")?;
            let session = self.db.get(Sessions, sid)?;
            let folder = self.folder(field(p, "folderId")?)?;
            ensure!(
                folder.project_id == project && session["projectId"] == project,
                "Foreign folder or session"
            );
            let cmd = field(p, "command")?.to_owned();
            ensure!(
                !cmd.trim().is_empty() && cmd.len() <= 65536 && !cmd.contains('\0'),
                "Invalid command"
            );
            let timeout = p["timeoutSec"].as_u64().unwrap_or(86400);
            ensure!((1..=604800).contains(&timeout), "Invalid timeout");
            let remote = self.remote(&folder).await?;
            let stop = CancellationToken::new();
            let id = {
                // Archive and cascading deletion take this lock before cancelling jobs.
                let _deletion = self.deletion_lock.lock().await;
                self.begin_job(
                    &self.db.get(Sessions, sid)?,
                    None,
                    "bash",
                    &cmd,
                    p,
                    stop.clone(),
                )?
            };
            let response = json!({"id":id});
            let core = self.clone();
            tokio::spawn(bash::OBSERVER.scope(self.observer(&id), async move {
                let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout);
                let authorize = || {
                    let gate = core.input_gate.lock();
                    let current = core.folder(&folder.id)?;
                    ensure!(
                        !stop.is_cancelled()
                            && current.path == folder.path
                            && current.ssh_server_id == folder.ssh_server_id
                            && current.project_id == folder.project_id,
                        "Folder changed"
                    );
                    Ok(gate)
                };
                let result = if let Some(remote) = remote {
                    remote
                        .exec_bash_until(ssh::BashCommand {
                            command: &cmd,
                            cwd: Some(&folder.path),
                            deadline,
                            stop: &stop,
                            authorize: &authorize,
                        })
                        .await
                } else {
                    bash::exec_local(&cmd, &folder.path, deadline, &stop, authorize).await
                };
                let status = match result {
                    Ok(v) if v.timed_out => "timed_out",
                    Ok(v) if v.exit_code == Some(0) => "completed",
                    Ok(v) => {
                        core.job_output(&id, format!("\nexit {:?}", v.exit_code).as_bytes());
                        "failed"
                    }
                    Err(e) => {
                        core.job_output(&id, e.to_string().as_bytes());
                        "failed"
                    }
                };
                core.finish_job(&id, status);
            }));
            return Ok(response);
        }
        let id = field(p, "id")?;
        let (sid, gen, stop) = {
            let mut jobs = self.background.lock();
            let job = jobs
                .0
                .iter_mut()
                .find(|j| j.id == id && authorized(j))
                .context("Unknown job")?;
            match action {
                "read" => return Ok(job.view(true)),
                "watch" => {
                    ensure!(job.state == "running", "Job has finished");
                    let mut w = Watch::parse(p)?;
                    w.since = job.output.len();
                    job.watch = w;
                    return Ok(job.view(false));
                }
                "stop" if job.state == "running" => (
                    job.session.clone(),
                    job.generation.clone(),
                    job.stop.clone(),
                ),
                "stop" => return Ok(job.view(false)),
                _ => bail!("Invalid background action"),
            }
        };
        if let Some(gen) = gen {
            let node = self
                .bound_node(&sid)
                .filter(|n| n.generation == gen)
                .context("Session disconnected")?;
            tokio::time::timeout(
                Duration::from_secs(5),
                node.peer
                    .request("session.backgroundStop", json!({"sessionId":sid,"id":id})),
            )
            .await??;
        }
        stop.cancel();
        Ok(json!({"id":id}))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn archive_stops_jobs_in_the_entire_tree_and_folder_change_stops_manual_jobs(
    ) -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let c = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project =
            c.db.project(None, &json!({"name":"Build"}), &ApprovalMode::Auto)?;
        let folder=c.db.folder(None,&json!({"projectId":project["id"],"locationType":"local","alias":"demo","path":tmp.path()}))?;
        let root =
            c.db.session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let sid = field(&root, "id")?;
        let child = c.db.session(
            &json!({"projectId":project["id"],"scope":"subagent","folderId":folder["id"]}),
            Some(sid),
        )?;
        let stop = CancellationToken::new();
        let other = CancellationToken::new();
        c.begin_job(
            &root,
            None,
            "bash",
            "manual",
            &json!({"folderId":folder["id"]}),
            stop.clone(),
        )?;
        c.begin_job(
            &child,
            Some("generation"),
            "grep",
            "tool",
            &json!({}),
            other.clone(),
        )?;
        c.invalidate_bash_folder(&folder, false)?;
        assert!(stop.is_cancelled());
        assert!(!other.is_cancelled());
        c.set_session_archived(sid, true).await?;
        assert!(other.is_cancelled());
        assert!(c
            .begin_job(
                &child,
                None,
                "bash",
                "blocked",
                &json!({}),
                CancellationToken::new()
            )
            .is_err());
        Ok(())
    }
    #[tokio::test]
    async fn jobs_guard_scope_stream_match_rearm_and_cancel() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let c = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project =
            c.db.project(None, &json!({"name":"A"}), &ApprovalMode::Auto)?;
        let folder=c.db.folder(None,&json!({"projectId":project["id"],"locationType":"local","alias":"demo","path":tmp.path()}))?;
        let s =
            c.db.session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let sid = field(&s, "id")?;
        assert!(Watch::parse(&json!({"wakeRegex":true,"wakePattern":"["})).is_err());
        assert!(Watch::parse(&json!({"wakeRegex":true,"wakePattern":".*"})).is_err());
        let id = c.begin_job(
            &s,
            None,
            "bash",
            "build",
            &json!({"wakePattern":"完成+","wakeOnExit":false}),
            CancellationToken::new(),
        )?;
        let mut args = json!({"id":id,"action":"read","projectId":project["id"]});
        assert!(c.jobs_action(&args, Some("wrong")).await.is_err());
        let signal = "完成+".as_bytes();
        c.job_output(&id, &signal[..2]);
        assert_eq!(c.jobs_action(&args, None).await?["matched"], false);
        c.job_output(&id, &signal[2..]);
        assert_eq!(c.jobs_action(&args, None).await?["matched"], true);
        c.job_output(&id, signal);
        let count = || {
            c.db.0.lock().query_row(
                "SELECT COUNT(*) FROM agent_mailbox WHERE recipient=?1",
                [sid],
                |row| row.get::<_, i64>(0),
            )
        };
        assert_eq!(count()?, 1);
        args["action"] = json!("watch");
        args["wakeOnExit"] = json!(false);
        args["wakeRegex"] = json!(true);
        args["wakePattern"] = json!(r"READY \d+");
        c.jobs_action(&args, None).await?;
        c.job_output(&id, b"READY ");
        c.job_output(&id, b"123");
        assert_eq!(count()?, 2);
        c.job_output(&id, &vec![b'a'; KEEP + 500]);
        args["action"] = json!("read");
        let v = c.jobs_action(&args, None).await?;
        assert_eq!(v["output"].as_str().unwrap().len(), KEEP);
        assert_eq!(v["truncated"], true);
        c.finish_job(&id, "completed");
        assert_eq!(count()?, 2);
        if cfg!(unix) {
            args = json!({"projectId":project["id"],"sessionId":sid,"folderId":folder["id"],"action":"start","command":"printf first; printf second >&2; sleep 60","wakeOnExit":false,"wakePattern":"second"});
            args["id"] = c.jobs_action(&args, None).await?["id"].clone();
            args["action"] = json!("read");
            for _ in 0..100 {
                if c.jobs_action(&args, None).await?["matched"] == true {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert_eq!(c.jobs_action(&args, None).await?["output"], "firstsecond");
            args["action"] = json!("stop");
            c.jobs_action(&args, None).await?;
            args["action"] = json!("read");
            for _ in 0..100 {
                if c.jobs_action(&args, None).await?["state"] == "stopped" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert_eq!(c.jobs_action(&args, None).await?["state"], "stopped");
        }
        Ok(())
    }
}
