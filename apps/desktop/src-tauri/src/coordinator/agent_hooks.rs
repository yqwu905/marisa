use super::*;
use rusqlite::{params, Connection, TransactionBehavior};

fn custom_event(name: &str) -> bool {
    name.strip_prefix("custom.").is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 80
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    })
}

// Check the full ownership chain, including a side chat's main session, in the
// same transaction as registration or delivery.
fn available(c: &Connection, id: &str, project: &str) -> Result<bool> {
    Ok(c.query_row(
        "WITH RECURSIVE lineage(id,parent,doc) AS (
          SELECT id,parent,doc FROM sessions WHERE id=?1 AND project=?2
          UNION ALL SELECT s.id,s.parent,s.doc FROM sessions s JOIN lineage l ON s.id=l.parent
        ) SELECT count(*)>0 AND max(doc->>'archivedAt' IS NOT NULL OR
          (id=?1 AND doc->>'status'='closed'))=0 FROM lineage",
        params![id, project],
        |r| r.get(0),
    )?)
}

// A woken child can also report back to its parent without an explicit hook.
fn creates_cycle(c: &Connection, source: &str, subscriber: &str) -> Result<bool> {
    Ok(c.query_row(
        "WITH RECURSIVE reachable(id) AS (
            SELECT ?1
            UNION SELECT h.subscriber FROM agent_hooks h JOIN reachable r ON h.source=r.id
                WHERE h.once_only=0
            UNION SELECT s.parent FROM sessions s JOIN reachable r ON s.id=r.id
                WHERE s.doc->>'scope'='subagent'
        ) SELECT EXISTS(SELECT 1 FROM reachable WHERE id=?2)",
        params![subscriber, source],
        |r| r.get(0),
    )?)
}

impl Core {
    pub(super) fn agent_hook(
        self: &Arc<Self>,
        caller: &Value,
        action: &str,
        p: &Value,
    ) -> Result<Value> {
        let me = field(caller, "id")?;
        match action {
            "subscribe" => {
                let source = field(p, "source")?;
                ensure!(me != source, "Cannot subscribe to yourself");
                let mut events: Vec<String> = serde_json::from_value(p["events"].clone())?;
                ensure!((1..=16).contains(&events.len()), "Expected 1 to 16 events");
                for name in &events {
                    ensure!(
                        matches!(
                            name.as_str(),
                            "started" | "completed" | "failed" | "aborted"
                        ) || custom_event(name),
                        "Invalid hook event: {name}"
                    );
                }
                events.sort();
                events.dedup();
                let once = p
                    .get("once")
                    .map(|v| v.as_bool().context("Expected boolean once"))
                    .transpose()?
                    .unwrap_or(true);
                let prompt = p["prompt"].as_str().unwrap_or_default();
                ensure!(prompt.chars().count() <= 16000, "Hook prompt too long");
                let project = field(caller, "projectId")?;
                let mut conn = self.db.0.lock();
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                ensure!(
                    available(&tx, source, project)? && available(&tx, me, project)?,
                    "Expected available sessions in the same project"
                );
                if !once {
                    ensure!(
                        !creates_cycle(&tx, source, me)?,
                        "Recurring hook would create a wake cycle"
                    );
                }
                let id: String = tx.query_row(
                    "INSERT INTO agent_hooks(id,source,subscriber,events,once_only,prompt)
                     VALUES(?1,?2,?3,?4,?5,?6)
                     ON CONFLICT(source,subscriber,events,once_only,prompt) DO UPDATE SET prompt=excluded.prompt
                     RETURNING id",
                    params![db::id(), source, me, serde_json::to_string(&events)?, once, prompt],
                    |r| r.get(0),
                )?;
                tx.commit()?;
                Ok(
                    json!({"subscriptionId":id,"source":source,"events":events,"once":once,"prompt":prompt}),
                )
            }
            "subscriptions" => {
                let conn = self.db.0.lock();
                let mut stmt = conn.prepare("SELECT id,source,events,once_only,prompt FROM agent_hooks WHERE subscriber=?1 ORDER BY rowid")?;
                let mut rows = stmt.query([me])?;
                let mut subscriptions = Vec::new();
                while let Some(row) = rows.next()? {
                    subscriptions.push(json!({
                        "subscriptionId": row.get::<_, String>(0)?,
                        "source": row.get::<_, String>(1)?,
                        "events": serde_json::from_str::<Vec<String>>(&row.get::<_, String>(2)?)?,
                        "once": row.get::<_, bool>(3)?,
                        "prompt": row.get::<_, String>(4)?,
                    }));
                }
                Ok(json!({"subscriptions":subscriptions}))
            }
            "unsubscribe" => {
                let n = self.db.0.lock().execute(
                    "DELETE FROM agent_hooks WHERE id=?1 AND subscriber=?2",
                    params![field(p, "subscriptionId")?, me],
                )?;
                Ok(json!({"removed":n==1}))
            }
            "emit" => {
                let event = field(p, "event")?;
                let text = field(p, "prompt")?;
                ensure!(
                    custom_event(event) && !text.trim().is_empty() && text.chars().count() <= 16000,
                    "Expected custom.<name> and a message up to 16000 characters"
                );
                let queued =
                    self.publish_agent_event(caller, event, text, &self.aborting.lock())?;
                Ok(json!({"queued":queued}))
            }
            _ => bail!("Unknown hook action"),
        }
    }

    pub(super) fn publish_agent_event(
        self: &Arc<Self>,
        sender: &Value,
        event: &str,
        text: &str,
        aborting: &HashMap<String, usize>,
    ) -> Result<usize> {
        let source = field(sender, "id")?;
        let project = field(sender, "projectId")?;
        let mut conn = self.db.0.lock();
        if !conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_hooks WHERE source=?1)",
            [source],
            |r| r.get::<_, bool>(0),
        )? {
            return Ok(0);
        }
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !available(&tx, source, project)? {
            return Ok(0);
        }
        let hooks = tx
            .prepare(
                "SELECT id,subscriber,once_only,prompt FROM agent_hooks
             WHERE source=?1 AND EXISTS(SELECT 1 FROM json_each(events) WHERE value=?2)",
            )?
            .query_map(params![source, event], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut recipients = Vec::new();
        for (hook, recipient, once, reminder) in hooks {
            if aborting.contains_key(&recipient) || !available(&tx, &recipient, project)? {
                continue;
            }
            Self::insert_team_mail(
                &tx,
                sender,
                &recipient,
                json!({
                    "kind": "hook",
                    "event": event,
                    "subscriptionId": hook,
                    "reminder": reminder,
                    "text": text,
                }),
            )?;
            if once {
                tx.execute("DELETE FROM agent_hooks WHERE id=?1", [hook])?;
            }
            recipients.push(recipient);
        }
        tx.commit()?;
        drop(conn);
        let queued = recipients.len();
        recipients.sort();
        recipients.dedup();
        for recipient in recipients {
            self.schedule_team_mail(&recipient);
        }
        Ok(queued)
    }
}
