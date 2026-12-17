use super::*;
use chrono::{DateTime, Local, SecondsFormat, Utc};
use jiff::tz::TimeZone;
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};

const MAX_SCHEDULE_MESSAGE_CHARS: usize = 16_000;
const MAX_DELAY_SECONDS: i64 = 365 * 24 * 60 * 60;
const MAX_PENDING_PER_SESSION: i64 = 50;
const MAX_LIST_TASKS: i64 = 200;
const MAX_SCHEDULER_SLEEP: Duration = Duration::from_secs(15);
const ABORT_RETRY_DELAY: Duration = Duration::from_millis(200);

#[derive(Debug)]
struct ScheduledTaskRow {
    id: String,
    session_id: String,
    project_id: String,
    message: String,
    run_at_ms: i64,
    run_at: String,
    status: String,
    created_at: String,
    updated_at: String,
    delivered_at: Option<String>,
    cancelled_at: Option<String>,
    interval_seconds: Option<i64>,
    cron: Option<String>,
}

impl ScheduledTaskRow {
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            session_id: row.get(1)?,
            project_id: row.get(2)?,
            message: row.get(3)?,
            run_at_ms: row.get(4)?,
            run_at: row.get(5)?,
            status: row.get(6)?,
            created_at: row.get(7)?,
            updated_at: row.get(8)?,
            delivered_at: row.get(9)?,
            cancelled_at: row.get(10)?,
            interval_seconds: row.get(11)?,
            cron: row.get(12)?,
        })
    }

    fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "sessionId": self.session_id,
            "projectId": self.project_id,
            "message": self.message,
            "runAt": self.run_at,
            "runAtLocal": format_local_rfc3339(self.run_at_ms),
            "status": self.status,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
            "deliveredAt": self.delivered_at,
            "cancelledAt": self.cancelled_at,
            "intervalSeconds": self.interval_seconds,
            "cron": self.cron,
        })
    }
}

pub(super) struct ProcessOutcome {
    pub(super) next_run_at_ms: Option<i64>,
    pub(super) deferred_for_abort: bool,
}

fn format_utc_rfc3339(ts_ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ts_ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn format_local_rfc3339(ts_ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ts_ms)
        .unwrap_or_else(Utc::now)
        .with_timezone(&Local)
        .to_rfc3339_opts(SecondsFormat::Millis, false)
}

fn host_time_zone() -> Option<String> {
    TimeZone::system().iana_name().map(str::to_owned)
}

fn parse_run_at_ms(raw: &str, tz: &TimeZone) -> Result<i64> {
    let trimmed = raw.trim();
    ensure!(!trimmed.is_empty(), "runAt cannot be blank");
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Ok(dt.timestamp_millis());
    }
    if let Ok(zoned) = trimmed.parse::<jiff::ZonedDateTime>() {
        return Ok(zoned.timestamp().as_millisecond());
    }
    if let Ok(ts) = trimmed.parse::<jiff::Timestamp>() {
        return Ok(ts.as_millisecond());
    }
    if let Ok(civil) = trimmed.parse::<jiff::civil::DateTime>() {
        let zoned = civil
            .to_zoned_datetime(tz.clone())
            .context("Could not resolve local runAt timestamp in host timezone")?;
        return Ok(zoned.timestamp().as_millisecond());
    }
    bail!(
        "Invalid runAt timestamp. Use ISO-8601 / RFC 3339 format (e.g. '2026-12-08T21:00:00+08:00' or '2026-12-08T21:00:00')."
    )
}

fn session_eligible_for_schedule(tx: &Transaction<'_>, session_id: &str) -> Result<Option<Value>> {
    let Some(doc): Option<String> = tx
        .query_row("SELECT doc FROM sessions WHERE id=?1", [session_id], |r| {
            r.get(0)
        })
        .optional()?
    else {
        return Ok(None);
    };
    let session: Value = serde_json::from_str(&doc)?;
    if session["status"] == "closed" {
        return Ok(None);
    }
    let mut current = session.clone();
    let mut visited = HashSet::from([session_id.to_owned()]);
    while let Some(parent_id) = current["parentSessionId"].as_str() {
        if !visited.insert(parent_id.to_owned()) {
            return Ok(None);
        }
        let Some(parent_doc): Option<String> = tx
            .query_row("SELECT doc FROM sessions WHERE id=?1", [parent_id], |r| {
                r.get(0)
            })
            .optional()?
        else {
            return Ok(None);
        };
        current = serde_json::from_str(&parent_doc)?;
    }
    if !current["archivedAt"].is_null() {
        return Ok(None);
    }
    Ok(Some(session))
}

// crontab weekdays start at 0, the cron crate starts at 1. Expand numeric
// ranges here so that Sunday aliases 0 and 7 and stepped ranges are unambiguous.
fn cron_next(expr: &str, now: i64) -> Result<i64> {
    ensure!(expr.len() <= 128, "cron too long");
    let fields: Vec<_> = expr.split_whitespace().collect();
    ensure!(fields.len() == 5, "expected five cron fields");
    let mut days = std::collections::BTreeSet::new();
    for item in fields[4].split(',') {
        let (range, step) = item.split_once('/').unwrap_or((item, "1"));
        let step: usize = step.parse()?;
        ensure!((1..=7).contains(&step), "invalid weekday step");
        let (lo, hi) = if range == "*" {
            (0, 6)
        } else if let Some((l, h)) = range.split_once('-') {
            (l.parse::<u8>()?, h.parse::<u8>()?)
        } else {
            let d = range.parse::<u8>()?;
            (d, d)
        };
        ensure!(lo <= hi && hi <= 7, "invalid weekday");
        for n in (lo..=hi).step_by(step) {
            days.insert((n % 7 + 1).to_string());
        }
    }
    // Reject zero steps before handing any expression to the iterator.
    for f in &fields[..4] {
        for part in f.split(',') {
            if let Some((_, step)) = part.split_once('/') {
                ensure!(step.parse::<u16>()? > 0, "invalid cron step");
            }
        }
    }
    let weekdays = days.into_iter().collect::<Vec<_>>().join(",");
    let after = DateTime::<Utc>::from_timestamp_millis(now)
        .context("invalid date")?
        .with_timezone(&Local);
    let next = |day: &str, week: &str| -> Result<Option<i64>> {
        let spec = format!("0 {} {} {day} {} {week}", fields[0], fields[1], fields[3]);
        let schedule = spec.parse::<cron::Schedule>()?;
        Ok(schedule.after(&after).next().map(|d| d.timestamp_millis()))
    };
    // Vixie cron uses OR when both date fields are restricted. A wildcard
    // (including */n) instead requires both fields to match.
    let occurrence = if !fields[2].starts_with('*') && !fields[4].starts_with('*') {
        next(fields[2], "*")?
            .into_iter()
            .chain(next("*", &weekdays)?)
            .min()
    } else {
        next(fields[2], &weekdays)?
    };
    occurrence.context("cron has no future occurrence")
}

impl Core {
    pub fn manage_schedules(self: &Arc<Self>, p: &Value) -> Result<Value> {
        let action = field(p, "action")?;
        if action == "list" {
            let project = field(p, "projectId")?;
            let conn = self.db.0.lock();
            let mut stmt = conn.prepare("SELECT id,session_id,project_id,message,run_at_ms,run_at,status,created_at,updated_at,delivered_at,cancelled_at,interval_seconds,cron
             FROM scheduled_tasks WHERE project_id=?1
             ORDER BY status IN ('pending','paused') DESC, CASE WHEN status IN ('pending','paused') THEN run_at_ms ELSE -run_at_ms END")?;
            let rows = stmt.query_map([project], ScheduledTaskRow::from_row)?;
            let mut tasks = Vec::new();
            let mut past = 0;
            for row in rows {
                let task = row?;
                if !matches!(task.status.as_str(), "pending" | "paused") {
                    past += 1;
                    if past > MAX_LIST_TASKS {
                        break;
                    }
                }
                tasks.push(task.to_json());
            }
            return Ok(Value::Array(tasks));
        }
        let session = self.db.get(Sessions, field(p, "sessionId")?)?;
        let result = self.schedule_tool(&session, action, p)?;
        Ok(json!([result["task"]]))
    }

    pub(super) fn schedule_tool(
        self: &Arc<Self>,
        session: &Value,
        action: &str,
        p: &Value,
    ) -> Result<Value> {
        let session_id = field(session, "id")?;
        let project_id = field(session, "projectId")?;
        let now_ms = Utc::now().timestamp_millis();
        let current_time = format_local_rfc3339(now_ms);
        let time_zone = host_time_zone();

        match action {
            "create" => {
                self.check_team_recipient(session)?;
                let message = field(p, "message")?.trim();
                ensure!(!message.is_empty(), "create requires a non-empty message");
                ensure!(
                    message.chars().count() <= MAX_SCHEDULE_MESSAGE_CHARS,
                    "message exceeds {MAX_SCHEDULE_MESSAGE_CHARS} characters"
                );
                let run_at_val = p.get("runAt").filter(|v| !v.is_null());
                let delay_val = p.get("delaySeconds").filter(|v| !v.is_null());
                let interval = p
                    .get("intervalSeconds")
                    .map(|v| {
                        v.as_i64()
                            .filter(|s| (60..=MAX_DELAY_SECONDS).contains(s))
                            .context("intervalSeconds must be 60..31536000")
                    })
                    .transpose()?;
                let cron = p
                    .get("cron")
                    .map(|v| v.as_str().context("cron must be a string"))
                    .transpose()?;
                ensure!(
                    if cron.is_some() {
                        run_at_val.is_none() && delay_val.is_none() && interval.is_none()
                    } else {
                        run_at_val.is_some() != delay_val.is_some()
                    },
                    "create requires exactly one of runAt or delaySeconds"
                );
                let target_ms = if let Some(expr) = cron {
                    cron_next(expr, now_ms)?
                } else if let Some(delay) = delay_val {
                    let seconds = delay
                        .as_i64()
                        .filter(|s| (1..=MAX_DELAY_SECONDS).contains(s))
                        .context("delaySeconds must be an integer between 1 and 31536000")?;
                    now_ms
                        .checked_add(seconds * 1000)
                        .context("scheduled time overflow")?
                } else {
                    let raw = run_at_val
                        .and_then(Value::as_str)
                        .context("runAt must be a string")?;
                    let parsed = parse_run_at_ms(raw, &TimeZone::system())?;
                    ensure!(
                        parsed > now_ms,
                        "runAt must be in the future (current host time: {current_time})"
                    );
                    ensure!(
                        parsed - now_ms <= MAX_DELAY_SECONDS * 1000,
                        "runAt cannot be more than 365 days in the future"
                    );
                    parsed
                };
                let task_id = db::id();
                let now_utc = format_utc_rfc3339(now_ms);
                let run_at_utc = format_utc_rfc3339(target_ms);
                let row = {
                    let mut conn = self.db.0.lock();
                    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    let pending_count: i64 = tx.query_row(
                        "SELECT COUNT(*) FROM scheduled_tasks WHERE session_id=?1 AND status IN ('pending','paused')",
                        [session_id],
                        |r| r.get(0),
                    )?;
                    ensure!(
                        pending_count < MAX_PENDING_PER_SESSION,
                        "Session reached the maximum of {MAX_PENDING_PER_SESSION} pending scheduled tasks"
                    );
                    tx.execute(
                        "INSERT INTO scheduled_tasks(id,session_id,project_id,message,run_at_ms,run_at,status,created_at,updated_at,interval_seconds,cron)
                         VALUES(?1,?2,?3,?4,?5,?6,'pending',?7,?7,?8,?9)",
                        params![
                            task_id,
                            session_id,
                            project_id,
                            message,
                            target_ms,
                            run_at_utc,
                            now_utc,interval,cron
                        ],
                    )?;
                    let row = tx.query_row(
                        "SELECT id,session_id,project_id,message,run_at_ms,run_at,status,created_at,updated_at,delivered_at,cancelled_at,interval_seconds,cron
                         FROM scheduled_tasks WHERE id=?1",
                        [&task_id],
                        ScheduledTaskRow::from_row,
                    )?;
                    tx.commit()?;
                    row
                };
                self.schedule_wake.notify_one();
                Ok(json!({
                    "task": row.to_json(),
                    "currentTime": current_time,
                    "timeZone": time_zone,
                }))
            }
            "list" => {
                let include_completed = match p.get("includeCompleted") {
                    None | Some(Value::Null) => false,
                    Some(v) => v.as_bool().context("includeCompleted must be a boolean")?,
                };
                let sql = if include_completed {
                    "SELECT id,session_id,project_id,message,run_at_ms,run_at,status,created_at,updated_at,delivered_at,cancelled_at,interval_seconds,cron
                     FROM scheduled_tasks WHERE session_id=?1
                     ORDER BY CASE WHEN status IN ('pending','paused') THEN 0 ELSE 1 END, run_at_ms ASC, rowid ASC
                     LIMIT ?2"
                } else {
                    "SELECT id,session_id,project_id,message,run_at_ms,run_at,status,created_at,updated_at,delivered_at,cancelled_at,interval_seconds,cron
                     FROM scheduled_tasks WHERE session_id=?1 AND status IN ('pending','paused')
                     ORDER BY run_at_ms ASC, rowid ASC
                     LIMIT ?2"
                };
                let conn = self.db.0.lock();
                let mut stmt = conn.prepare(sql)?;
                let rows = stmt
                    .query_map(
                        params![session_id, MAX_LIST_TASKS],
                        ScheduledTaskRow::from_row,
                    )?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(json!({
                    "tasks": rows.iter().map(ScheduledTaskRow::to_json).collect::<Vec<_>>(),
                    "currentTime": current_time,
                    "timeZone": time_zone,
                }))
            }
            "pause" | "resume" => {
                let task_id = field(p, "taskId")?.trim();
                let mut conn = self.db.0.lock();
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let read = || {
                    tx.query_row(
                    "SELECT id,session_id,project_id,message,run_at_ms,run_at,status,created_at,updated_at,delivered_at,cancelled_at,interval_seconds,cron
                     FROM scheduled_tasks WHERE id=?1 AND session_id=?2",
                    params![task_id,session_id],
                    ScheduledTaskRow::from_row
                ).optional()?.context("Scheduled task not found")
                };
                let row = read()?;
                ensure!(
                    row.interval_seconds.is_some() || row.cron.is_some(),
                    "Only recurring schedules can pause"
                );
                let mut at = row.run_at_ms;
                let status = if action == "pause" {
                    ensure!(row.status == "pending", "Schedule is not pending");
                    "paused"
                } else {
                    ensure!(row.status == "paused", "Schedule is not paused");
                    ensure!(
                        session_eligible_for_schedule(&tx, session_id)?.is_some(),
                        "Session unavailable"
                    );
                    // Skip ticks missed while paused. No catch-up wake on resume.
                    if at <= now_ms {
                        if let Some(seconds) = row.interval_seconds {
                            let step = seconds * 1000;
                            at += ((now_ms - at) / step + 1) * step;
                        } else {
                            at = cron_next(row.cron.as_deref().context("Missing cron")?, now_ms)?;
                        }
                    }
                    "pending"
                };
                tx.execute("UPDATE scheduled_tasks SET status=?1,run_at=?2,run_at_ms=?3,updated_at=?4 WHERE id=?5 AND session_id=?6",
                    params![status,format_utc_rfc3339(at),at,format_utc_rfc3339(now_ms),task_id,session_id])?;
                let updated = read()?;
                tx.commit()?;
                self.schedule_wake.notify_one();
                Ok(
                    json!({"task": updated.to_json(),"currentTime":current_time,"timeZone":time_zone}),
                )
            }
            "cancel" => {
                let task_id = field(p, "taskId")?.trim();
                ensure!(!task_id.is_empty(), "cancel requires taskId");
                let now_utc = format_utc_rfc3339(now_ms);
                let (row, cancelled) = {
                    let mut conn = self.db.0.lock();
                    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    let existing = tx
                        .query_row(
                            "SELECT id,session_id,project_id,message,run_at_ms,run_at,status,created_at,updated_at,delivered_at,cancelled_at,interval_seconds,cron
                             FROM scheduled_tasks WHERE id=?1 AND session_id=?2",
                            params![task_id, session_id],
                            ScheduledTaskRow::from_row,
                        )
                        .optional()?
                        .context("Scheduled task not found")?;
                    let cancelled = if matches!(existing.status.as_str(), "pending" | "paused") {
                        tx.execute(
                            "UPDATE scheduled_tasks SET status='cancelled', cancelled_at=?1, updated_at=?1
                             WHERE id=?2 AND session_id=?3 AND status IN ('pending','paused')",
                            params![now_utc, task_id, session_id],
                        )? > 0
                    } else {
                        false
                    };
                    let updated = tx.query_row(
                        "SELECT id,session_id,project_id,message,run_at_ms,run_at,status,created_at,updated_at,delivered_at,cancelled_at,interval_seconds,cron
                         FROM scheduled_tasks WHERE id=?1 AND session_id=?2",
                        params![task_id, session_id],
                        ScheduledTaskRow::from_row,
                    )?;
                    tx.commit()?;
                    (updated, cancelled)
                };
                if cancelled {
                    self.schedule_wake.notify_one();
                }
                Ok(json!({
                    "task": row.to_json(),
                    "cancelled": cancelled,
                    "currentTime": current_time,
                    "timeZone": time_zone,
                }))
            }
            _ => bail!("unknown schedule action {action}"),
        }
    }

    pub(super) fn process_due_scheduled_tasks(self: &Arc<Self>) -> Result<ProcessOutcome> {
        self.process_due_scheduled_tasks_at(Utc::now().timestamp_millis())
    }

    pub(super) fn process_due_scheduled_tasks_at(
        self: &Arc<Self>,
        now_ms: i64,
    ) -> Result<ProcessOutcome> {
        if self.exiting.load(Ordering::SeqCst)
            || self.shutting_down_for_update.load(Ordering::SeqCst)
        {
            return Ok(ProcessOutcome {
                next_run_at_ms: None,
                deferred_for_abort: false,
            });
        }
        let now_utc = format_utc_rfc3339(now_ms);
        let mut to_deliver = Vec::new();
        let mut seen_recipients = HashSet::new();
        let mut deferred_for_abort = false;

        let next_run_at_ms = {
            // Preserve lock order: aborting -> db.0 (matching Core::abort and enqueue_team_mail).
            let aborting = self.aborting.lock();
            let mut conn = self.db.0.lock();
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let due = {
                let mut stmt = tx.prepare(
                    "SELECT id,session_id,message,run_at,run_at_ms,interval_seconds,cron FROM scheduled_tasks
                     WHERE status='pending' AND run_at_ms<=?1
                     ORDER BY run_at_ms ASC, rowid ASC",
                )?;
                let rows = stmt
                    .query_map([now_ms], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, i64>(4)?,
                            r.get::<_, Option<i64>>(5)?,
                            r.get::<_, Option<String>>(6)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                rows
            };

            for (task_id, session_id, message, run_at, at, interval, cron) in due {
                if aborting.contains_key(&session_id) {
                    deferred_for_abort = true;
                    continue;
                }
                let Some(session) = session_eligible_for_schedule(&tx, &session_id)? else {
                    tx.execute(
                        "UPDATE scheduled_tasks SET status='cancelled', cancelled_at=?1, updated_at=?1
                         WHERE id=?2 AND status='pending'",
                        params![now_utc, task_id],
                    )?;
                    continue;
                };
                let mail_id = db::id();
                let mail = json!({
                    "id": mail_id,
                    "kind": "scheduled",
                    "senderId": session_id,
                    "senderTitle": session["title"],
                    "text": message,
                    "scheduledTaskId": task_id,
                    "scheduledFor": run_at,
                    "deliveredAt": now_utc,
                });
                // Coalesce missed ticks after sleep. Advance on the original clock
                // and enqueue the wake in the same transaction as the next deadline.
                let next = if let Some(seconds) = interval {
                    let step = seconds * 1000;
                    Some(at + ((now_ms - at) / step + 1) * step)
                } else {
                    cron.as_deref()
                        .and_then(|expr| cron_next(expr, now_ms).ok())
                };
                let updated = if let Some(next) = next {
                    tx.execute("UPDATE scheduled_tasks SET run_at_ms=?1,run_at=?2,delivered_at=?3,updated_at=?3,mail_id=?4 WHERE id=?5 AND status='pending'",
                        params![next,format_utc_rfc3339(next),now_utc,mail_id,task_id])?
                } else {
                    tx.execute(
                    "UPDATE scheduled_tasks SET status='delivered', delivered_at=?1, updated_at=?1, mail_id=?2
                     WHERE id=?3 AND status='pending'",
                    params![now_utc, mail_id, task_id],
                )?
                };
                if updated > 0 {
                    tx.execute(
                        "INSERT INTO agent_mailbox(id,recipient,message) VALUES(?1,?2,?3)",
                        params![mail_id, session_id, mail.to_string()],
                    )?;
                    if seen_recipients.insert(session_id.clone()) {
                        to_deliver.push(session_id);
                    }
                }
            }

            let next: Option<i64> = tx
                .query_row(
                    "SELECT MIN(run_at_ms) FROM scheduled_tasks WHERE status='pending'",
                    [],
                    |r| r.get(0),
                )
                .optional()?
                .flatten();
            tx.commit()?;
            next
        };

        for recipient in to_deliver {
            self.schedule_team_mail(&recipient);
        }

        Ok(ProcessOutcome {
            next_run_at_ms,
            deferred_for_abort,
        })
    }

    pub fn start_scheduler(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                let Some(core) = weak.upgrade() else { break };
                if core.exiting.load(Ordering::SeqCst) {
                    break;
                }
                let wake = core.schedule_wake.clone();
                let notified = wake.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();

                let sleep_for = if core.shutting_down_for_update.load(Ordering::SeqCst) {
                    Some(Duration::from_secs(1))
                } else {
                    match core.process_due_scheduled_tasks() {
                        Ok(outcome) => {
                            if outcome.deferred_for_abort {
                                Some(ABORT_RETRY_DELAY)
                            } else {
                                outcome.next_run_at_ms.map(|next_ms| {
                                    let now_ms = Utc::now().timestamp_millis();
                                    let diff_ms = (next_ms - now_ms).max(0) as u64;
                                    Duration::from_millis(diff_ms).min(MAX_SCHEDULER_SLEEP)
                                })
                            }
                        }
                        Err(error) => {
                            log::warn!("Could not process scheduled tasks: {error:#}");
                            Some(Duration::from_secs(2))
                        }
                    }
                };

                drop(core);
                match sleep_for {
                    Some(duration) if duration.is_zero() => tokio::task::yield_now().await,
                    Some(duration) => {
                        tokio::select! {
                            _ = tokio::time::sleep(duration) => {}
                            _ = &mut notified => {}
                        }
                    }
                    None => {
                        notified.await;
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use tokio::sync::mpsc;

    #[test]
    fn cron_matches_either_restricted_day_and_accepts_both_sundays() -> Result<()> {
        use chrono::TimeZone;
        let local = |day: u32| {
            Local
                .with_ymd_and_hms(2026, 1, day, 9, 0, 0)
                .single()
                .unwrap()
                .timestamp_millis()
        };
        // Thursday, January 1. Monday comes before the 15th.
        assert_eq!(cron_next("0 9 15 * 1", local(1))?, local(5));
        assert_eq!(cron_next("0 9 2 * 1", local(1))?, local(2));
        assert_eq!(cron_next("0 9 * * 0", local(1))?, local(4));
        assert_eq!(cron_next("0 9 * * 7", local(1))?, local(4));
        assert_eq!(cron_next("0 9 * * 1-5", local(2))?, local(5));
        assert!(cron_next("0 9 * * 8", local(1)).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn recurring_schedules_coalesce_and_cancel() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"Recurring"}), &ApprovalMode::Ask)?;
        let session = core.db.session(
            &json!({"projectId":project["id"],"scope":"project","title":"Test"}),
            None,
        )?;
        let mut p = json!({"sessionId":session["id"],"action":"create","message":"repeat","delaySeconds":1,"intervalSeconds":60});
        let created = core.manage_schedules(&p)?;
        let pause = json!({"sessionId":session["id"],"action":"pause","taskId":created[0]["id"]});
        assert_eq!(core.manage_schedules(&pause)?[0]["status"], "paused");
        assert!(core.manage_schedules(&pause).is_err());
        assert!(core
            .process_due_scheduled_tasks_at(Utc::now().timestamp_millis() + 120_000)?
            .next_run_at_ms
            .is_none());
        let mut resume = pause.clone();
        resume["action"] = json!("resume");
        let created = core.manage_schedules(&resume)?;
        assert_eq!(created[0]["status"], "pending");
        let at = DateTime::parse_from_rfc3339(field(&created[0], "runAt")?)?.timestamp_millis();
        assert_eq!(
            core.process_due_scheduled_tasks_at(at + 121_000)?
                .next_run_at_ms,
            Some(at + 180_000)
        );
        let list = core.manage_schedules(&json!({"action":"list","projectId":project["id"]}))?;
        assert_eq!(list[0]["intervalSeconds"], 60);
        assert!(list[0]["deliveredAt"].is_string());
        core.manage_schedules(&pause)?;
        core.manage_schedules(
            &json!({"action":"cancel","sessionId":session["id"],"taskId":list[0]["id"]}),
        )?;
        assert!(core
            .process_due_scheduled_tasks_at(at + 240_000)?
            .next_run_at_ms
            .is_none());
        p["cron"] = json!("* * * * *");
        assert!(core.manage_schedules(&p).is_err());
        assert!(cron_next("0 9 * * 1-5", at)? > at);
        assert!(cron_next("*/0 * * * *", at).is_err());
        assert!(cron_next("0 25 * * *", at).is_err());
        Ok(())
    }

    #[test]
    fn parses_rfc3339_zoned_and_local_timestamps() -> Result<()> {
        let shanghai = TimeZone::get("Asia/Shanghai")?;
        let utc = TimeZone::UTC;

        assert_eq!(
            parse_run_at_ms("2026-12-08T13:00:00Z", &shanghai)?,
            parse_run_at_ms("2026-12-08T21:00:00+08:00", &utc)?
        );
        assert_eq!(
            parse_run_at_ms("2026-12-08T21:00:00+08:00[Asia/Shanghai]", &utc)?,
            parse_run_at_ms("2026-12-08T13:00:00Z", &utc)?
        );
        assert_eq!(
            parse_run_at_ms("2026-12-08T21:00:00", &shanghai)?,
            parse_run_at_ms("2026-12-08T13:00:00Z", &utc)?
        );
        assert_eq!(
            parse_run_at_ms("2026-12-08 21:00", &shanghai)?,
            parse_run_at_ms("2026-12-08T13:00:00Z", &utc)?
        );
        assert!(parse_run_at_ms("", &shanghai).is_err());
        assert!(parse_run_at_ms("not-a-time", &shanghai).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn schedule_task_create_list_cancel_and_session_isolation() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"Sched"}), &ApprovalMode::Ask)?;
        let project_id = field(&project, "id")?;
        let session_a = core.db.session(
            &json!({"projectId":project_id,"scope":"project","title":"A"}),
            None,
        )?;
        let session_b = core.db.session(
            &json!({"projectId":project_id,"scope":"project","title":"B"}),
            None,
        )?;

        // Validation errors
        assert!(core
            .schedule_tool(
                &session_a,
                "create",
                &json!({"message":"   ","delaySeconds":10})
            )
            .is_err());
        assert!(core
            .schedule_tool(&session_a, "create", &json!({"message":"hi"}))
            .is_err());
        assert!(core
            .schedule_tool(
                &session_a,
                "create",
                &json!({"message":"hi","delaySeconds":10,"runAt":"2030-01-01T00:00:00Z"})
            )
            .is_err());
        assert!(core
            .schedule_tool(
                &session_a,
                "create",
                &json!({"message":"hi","delaySeconds":0})
            )
            .is_err());
        assert!(core
            .schedule_tool(
                &session_a,
                "create",
                &json!({"message":"hi","runAt":"2020-01-01T00:00:00Z"})
            )
            .is_err());

        // Create by delaySeconds and by runAt
        let created_delay = core.schedule_tool(
            &session_a,
            "create",
            &json!({"message":"  ping later  ","delaySeconds":60}),
        )?;
        let id1 = field(&created_delay["task"], "id")?.to_owned();
        assert_eq!(created_delay["task"]["message"], "ping later");
        assert_eq!(created_delay["task"]["status"], "pending");
        assert!(created_delay["currentTime"].as_str().is_some());

        let future = format_utc_rfc3339(Utc::now().timestamp_millis() + 300_000);
        let created_at = core.schedule_tool(
            &session_a,
            "create",
            &json!({"message":"check release","runAt":future}),
        )?;
        let id2 = field(&created_at["task"], "id")?.to_owned();
        assert_eq!(created_at["task"]["runAt"], future);

        // Session A lists both; session B sees none and cannot cancel A's task
        let list_a = core.schedule_tool(&session_a, "list", &json!({}))?;
        assert_eq!(list_a["tasks"].as_array().unwrap().len(), 2);
        assert_eq!(list_a["tasks"][0]["id"], id1);
        assert_eq!(list_a["tasks"][1]["id"], id2);

        let list_b = core.schedule_tool(&session_b, "list", &json!({}))?;
        assert_eq!(list_b["tasks"].as_array().unwrap().len(), 0);
        assert!(core
            .schedule_tool(&session_b, "cancel", &json!({"taskId":id1}))
            .is_err());

        // Cancel id1 and verify idempotency + includeCompleted filtering
        let cancelled = core.schedule_tool(&session_a, "cancel", &json!({"taskId":id1}))?;
        assert_eq!(cancelled["cancelled"], true);
        assert_eq!(cancelled["task"]["status"], "cancelled");
        assert!(cancelled["task"]["cancelledAt"].as_str().is_some());

        let cancelled_again = core.schedule_tool(&session_a, "cancel", &json!({"taskId":id1}))?;
        assert_eq!(cancelled_again["cancelled"], false);
        assert_eq!(cancelled_again["task"]["status"], "cancelled");

        let pending_only = core.schedule_tool(&session_a, "list", &json!({}))?;
        assert_eq!(pending_only["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(pending_only["tasks"][0]["id"], id2);

        let all_tasks =
            core.schedule_tool(&session_a, "list", &json!({"includeCompleted":true}))?;
        assert_eq!(all_tasks["tasks"].as_array().unwrap().len(), 2);
        Ok(())
    }

    #[tokio::test]
    async fn due_scheduled_task_delivers_to_session_and_survives_until_recorded() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"Sched"}), &ApprovalMode::Ask)?;
        let project_id = field(&project, "id")?;
        let session = core.db.session(
            &json!({"projectId":project_id,"scope":"project","title":"Coord"}),
            None,
        )?;
        let sid = field(&session, "id")?.to_owned();

        let created = core.schedule_tool(
            &session,
            "create",
            &json!({"message":"time to verify build","delaySeconds":1}),
        )?;
        let task_id = field(&created["task"], "id")?.to_owned();

        // Set up a mock local peer capturing RPC calls from Core
        let (tx, mut rx) = mpsc::unbounded_channel::<(String, Value)>();
        let (a, b) = tokio::io::duplex(65536);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let core_peer = Peer::spawn(ar, aw, core.handler("gen-local".into()));
        let _runtime_peer = Peer::spawn(
            br,
            bw,
            Arc::new(move |method, params| {
                let tx = tx.clone();
                async move {
                    let _ = tx.send((method.clone(), params.clone()));
                    match method.as_str() {
                        "session.open" => {
                            Ok(json!({"sessionId": params["session"]["id"], "model": "test/model"}))
                        }
                        "session.teamMessage" => Ok(json!({"accepted": true})),
                        "session.close" => Ok(json!({"closed": true})),
                        _ => Ok(json!({})),
                    }
                }
                .boxed()
            }),
        );
        core.nodes.lock().insert(
            ("local".into(), false),
            Arc::new(Node {
                peer: core_peer,
                remote: None,
                remote_channel: None,
                side_chat: false,
                supports_session_title: false,
                supports_context_usage: false,
                supports_remote_mcp_bridge: false,
                supports_inline_skills: false,
                last_used: Mutex::new(Instant::now()),
                exited: None,
                generation: "gen-local".into(),
                local_model_gateway: OnceCell::new(),
                local_fetch_proxy: tokio::sync::OnceCell::new(),
                supports_network_settings: false,
            }),
        );

        // Fire at a future instant when the task is due
        let future_ms = Utc::now().timestamp_millis() + 5_000;
        let outcome = core.process_due_scheduled_tasks_at(future_ms)?;
        assert!(outcome.next_run_at_ms.is_none());
        assert!(!outcome.deferred_for_abort);

        // Task transitioned to delivered and will not fire a second time
        let listed = core.schedule_tool(&session, "list", &json!({"includeCompleted":true}))?;
        assert_eq!(listed["tasks"][0]["id"], task_id);
        assert_eq!(listed["tasks"][0]["status"], "delivered");
        assert!(listed["tasks"][0]["deliveredAt"].as_str().is_some());

        // Delivered via session.teamMessage with kind="scheduled" and self senderId
        let delivered = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some((method, params)) = rx.recv().await {
                if method == "session.teamMessage" {
                    return Ok::<_, anyhow::Error>(params);
                }
            }
            anyhow::bail!("runtime disconnected")
        })
        .await??;

        let msg = &delivered["message"];
        assert_eq!(msg["kind"], "scheduled");
        assert_eq!(msg["senderId"], sid);
        assert_eq!(msg["senderTitle"], "Coord");
        assert_eq!(msg["text"], "time to verify build");
        assert_eq!(msg["scheduledTaskId"], task_id);
        let mail_id = field(msg, "id")?;
        assert!(core.team_mail_pending(&sid, mail_id)?);

        // Recording the custom_message in JSONL acknowledges the mailbox row
        let entry = json!({"type":"custom_message","customType":"marisa-team-message","id":"e1","details":{"id":mail_id}});
        core.incoming(
            "gen-local",
            "event.jsonlAppend",
            json!({"sessionId": sid, "lines": [entry.to_string()]}),
        )?;
        assert!(!core.team_mail_pending(&sid, mail_id)?);

        // Re-running scheduler does not double-deliver
        let outcome2 = core.process_due_scheduled_tasks_at(future_ms + 10_000)?;
        assert!(outcome2.next_run_at_ms.is_none());
        assert!(!core.team_mail_pending(&sid, mail_id)?);
        Ok(())
    }

    #[tokio::test]
    async fn due_task_on_archived_session_is_cancelled_without_waking() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"Arch"}), &ApprovalMode::Ask)?;
        let project_id = field(&project, "id")?;
        let session = core
            .db
            .session(&json!({"projectId":project_id,"scope":"project"}), None)?;
        let sid = field(&session, "id")?.to_owned();

        let created = core.schedule_tool(
            &session,
            "create",
            &json!({"message":"should not fire","delaySeconds":10}),
        )?;
        let task_id = field(&created["task"], "id")?.to_owned();

        core.set_session_archived(&sid, true).await?;

        let future_ms = Utc::now().timestamp_millis() + 60_000;
        let outcome = core.process_due_scheduled_tasks_at(future_ms)?;
        assert!(outcome.next_run_at_ms.is_none());

        let status: String = core.db.0.lock().query_row(
            "SELECT status FROM scheduled_tasks WHERE id=?1",
            params![task_id],
            |r| r.get(0),
        )?;
        assert_eq!(status, "cancelled");
        let mail_count: i64 = core.db.0.lock().query_row(
            "SELECT COUNT(*) FROM agent_mailbox WHERE recipient=?1",
            [&sid],
            |r| r.get(0),
        )?;
        assert_eq!(mail_count, 0);
        Ok(())
    }

    #[tokio::test]
    async fn background_scheduler_fires_short_delay_task() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"Live"}), &ApprovalMode::Ask)?;
        let project_id = field(&project, "id")?;
        let session = core.db.session(
            &json!({"projectId":project_id,"scope":"project","title":"Live"}),
            None,
        )?;
        let sid = field(&session, "id")?.to_owned();

        // Pause the session so mail stays in agent_mailbox without needing a live peer
        core.set_status(&sid, "paused")?;
        core.start_scheduler();

        // Insert a task due in 150ms directly and notify scheduler
        let task_id = db::id();
        let target_ms = Utc::now().timestamp_millis() + 150;
        let now_utc = db::now();
        core.db.0.lock().execute(
            "INSERT INTO scheduled_tasks(id,session_id,project_id,message,run_at_ms,run_at,status,created_at,updated_at)
             VALUES(?1,?2,?3,'wake up',?4,?5,'pending',?6,?6)",
            params![task_id, sid, project_id, target_ms, format_utc_rfc3339(target_ms), now_utc],
        )?;
        core.schedule_wake.notify_one();

        let delivered = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let status: String = core.db.0.lock().query_row(
                    "SELECT status FROM scheduled_tasks WHERE id=?1",
                    [&task_id],
                    |r| r.get(0),
                )?;
                if status == "delivered" {
                    return Ok::<_, anyhow::Error>(());
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await;
        assert!(delivered.is_ok(), "scheduler should fire task on time");

        let mail_count: i64 = core.db.0.lock().query_row(
            "SELECT COUNT(*) FROM agent_mailbox WHERE recipient=?1",
            [&sid],
            |r| r.get(0),
        )?;
        assert_eq!(mail_count, 1);

        core.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn side_chat_schedules_its_own_turn_and_keeps_tasks_after_promotion() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"Side"}), &ApprovalMode::Ask)?;
        let project_id = field(&project, "id")?;
        let main = core
            .db
            .session(&json!({"projectId":project_id,"scope":"project"}), None)?;
        let main_id = field(&main, "id")?;
        let side = core.db.session(
            &json!({"projectId":project_id,"scope":"project","sessionKind":"side_chat"}),
            Some(main_id),
        )?;
        let sid = field(&side, "id")?;
        let (peer, mut calls) = super::super::tests::attach_role(&core, "local", true);
        core.open(sid).await?;
        let params = json!({"projectId":project_id,"sessionId":sid,"message":"check again","delaySeconds":10});
        let created = peer.request("host.schedule.create", params.clone()).await?;
        assert_eq!(created["task"]["sessionId"], sid);
        assert_eq!(
            peer.request("host.schedule.list", params).await?["tasks"],
            json!([created["task"]])
        );
        assert_eq!(
            core.schedule_tool(&main, "list", &json!({}))?["tasks"],
            json!([])
        );
        core.process_due_scheduled_tasks_at(Utc::now().timestamp_millis() + 11_000)?;
        let mail = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some((method, params)) = calls.recv().await {
                if method == "session.teamMessage" {
                    return Ok::<_, anyhow::Error>(params);
                }
            }
            bail!("runtime disconnected")
        })
        .await??;
        assert_eq!(mail["sessionId"], sid);
        assert_eq!(mail["message"]["text"], "check again");
        assert_eq!(core.db.get(Sessions, main_id)?["status"], "idle");
        core.abort(sid).await?;
        core.promote_side_chat(sid, None).await?;
        let promoted = core.db.get(Sessions, sid)?;
        let tasks = core.schedule_tool(&promoted, "list", &json!({"includeCompleted":true}))?;
        assert_eq!(tasks["tasks"][0]["id"], created["task"]["id"]);
        Ok(())
    }

    #[tokio::test]
    async fn due_task_steers_active_running_session_and_delete_cascades() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"Active"}), &ApprovalMode::Ask)?;
        let project_id = field(&project, "id")?;
        let session = core.db.session(
            &json!({"projectId":project_id,"scope":"project","title":"Busy"}),
            None,
        )?;
        let sid = field(&session, "id")?.to_owned();

        let (tx, mut rx) = mpsc::unbounded_channel::<(String, Value)>();
        let (a, b) = tokio::io::duplex(65536);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let core_peer = Peer::spawn(ar, aw, core.handler("gen-busy".into()));
        let _runtime_peer = Peer::spawn(
            br,
            bw,
            Arc::new(move |method, params| {
                let tx = tx.clone();
                async move {
                    let _ = tx.send((method.clone(), params.clone()));
                    match method.as_str() {
                        "session.teamMessage" => Ok(json!({"accepted": true})),
                        "session.close" => Ok(json!({"closed": true})),
                        _ => Ok(json!({})),
                    }
                }
                .boxed()
            }),
        );
        core.nodes.lock().insert(
            ("local".into(), false),
            Arc::new(Node {
                peer: core_peer,
                remote: None,
                remote_channel: None,
                side_chat: false,
                supports_session_title: false,
                supports_context_usage: false,
                supports_remote_mcp_bridge: false,
                supports_inline_skills: false,
                last_used: Mutex::new(Instant::now()),
                exited: None,
                generation: "gen-busy".into(),
                local_model_gateway: OnceCell::new(),
                local_fetch_proxy: tokio::sync::OnceCell::new(),
                supports_network_settings: false,
            }),
        );
        core.bindings.lock().insert(
            sid.clone(),
            Binding {
                owner: Arc::downgrade(&core),
                runtime_skills_gen: None,
                runtime_mcp_gen: None,
                runtime_web_search_gen: None,
                runtime_project_prompt_gen: 0,
                runtime_global_agents_gen: 1,
                live_messages: LiveMessages::default(),
                history_digest: HistoryDigest::new(""),
                opening_history: Weak::new(),
                retiring: false,
                retire_error: false,
                side_chat: false,
                uses_mcp_bridge: false,
                supports_context_usage: false,
                generation: "gen-busy".into(),
                project: project_id.to_owned(),
                busy: true,
                turn_lock: None,
                prompt_admission: Weak::new(),
                active_turn: Some(7),
                latest_turn: 7,
                policy_unconfirmed: false,
                smart_approval_model_gen: 1,
                live_context_seq: 0,
                live_context_frame_seq: 0,
                latest_live_context: None,
                closing: false,
                closing_for_archive: false,
                notification_turn: None,
                deferred_abort_notification: None,
                unambiguous_side_context: None,
                known_side_contexts: HashSet::new(),
            },
        );
        core.set_status(&sid, "running")?;

        // Create via host RPC callback (verifies peer ownership path end-to-end)
        let created = core
            .callback(
                "gen-busy",
                "host.schedule.create",
                json!({"projectId":project_id,"sessionId":sid,"message":"mid-turn reminder","delaySeconds":5}),
            )
            .await?;
        let task_id = field(&created["task"], "id")?.to_owned();

        // Foreign peer generation cannot read or cancel this session's tasks
        assert!(core
            .callback(
                "gen-other",
                "host.schedule.list",
                json!({"projectId":project_id,"sessionId":sid})
            )
            .await
            .is_err());

        // Fire while running -> steers with queueOnly: true, turnId: 7
        core.process_due_scheduled_tasks_at(Utc::now().timestamp_millis() + 10_000)?;
        let steered = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some((method, params)) = rx.recv().await {
                if method == "session.teamMessage" {
                    return Ok::<_, anyhow::Error>(params);
                }
            }
            anyhow::bail!("runtime disconnected")
        })
        .await??;
        assert_eq!(steered["queueOnly"], true);
        assert_eq!(steered["turnId"], 7);
        assert_eq!(steered["message"]["kind"], "scheduled");
        assert_eq!(steered["message"]["scheduledTaskId"], task_id);
        assert_eq!(steered["message"]["text"], "mid-turn reminder");

        // Create another future task and verify deleting the session cascades it away
        core.schedule_tool(
            &session,
            "create",
            &json!({"message":"future task","delaySeconds":120}),
        )?;
        core.delete_session(&sid).await?;
        let remaining: i64 = core.db.0.lock().query_row(
            "SELECT COUNT(*) FROM scheduled_tasks WHERE session_id=?1",
            [&sid],
            |r| r.get(0),
        )?;
        assert_eq!(remaining, 0);
        Ok(())
    }
}
