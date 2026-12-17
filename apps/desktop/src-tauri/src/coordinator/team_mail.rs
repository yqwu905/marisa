use super::*;
use rusqlite::{params, OptionalExtension};

impl Core {
    pub(super) fn team_members(&self, sender: &str) -> Result<Value> {
        let root = self.db.root_session_id(sender)?;
        let members = self.db.subtree(&root)?.into_iter().map(|id| {
            let row = self.get_session(&id)?;
            let parent = (id != root).then_some(&row["parentSessionId"]);
            Ok(json!({"id":id,"parentSessionId":parent,"title":row["title"],"status":row["status"]}))
        }).collect::<Result<Vec<_>>>()?;
        Ok(json!({"members":members}))
    }

    pub(super) fn check_team_recipient(&self, recipient: &Value) -> Result<()> {
        let id = field(recipient, "id")?;
        let root = self.db.owner_session_id(id)?;
        ensure!(
            recipient["status"] != "closed"
                && self.db.get(Sessions, &root)?["archivedAt"].is_null(),
            "Team recipient unavailable"
        );
        Ok(())
    }

    pub(super) fn message_teammate(
        self: &Arc<Self>,
        sender: &Value,
        to: &str,
        text: &str,
    ) -> Result<Value> {
        ensure!(!text.trim().is_empty(), "message is empty");
        let from = field(sender, "id")?;
        let root = self.db.root_session_id(from)?;
        let recipient = match to {
            "parent" => field(sender, "parentSessionId").context("No parent agent")?,
            "root" => &root,
            id => id,
        };
        ensure!(
            recipient != from && self.db.root_session_id(recipient)? == root,
            "Expected another member of the same team"
        );
        let target = self.db.get(Sessions, recipient)?;
        self.check_team_recipient(&target)?;
        let id = self.enqueue_team_mail(sender, recipient, "message", text)?;
        Ok(json!({"messageId":id, "recipientId":recipient, "queued":true}))
    }

    pub(super) fn enqueue_team_mail(
        self: &Arc<Self>,
        sender: &Value,
        recipient: &str,
        kind: &str,
        text: &str,
    ) -> Result<String> {
        let aborting = self.aborting.lock();
        ensure!(!aborting.contains_key(recipient), "Recipient stopping");
        let id = Self::insert_team_mail(
            &self.db.0.lock(),
            sender,
            recipient,
            json!({"kind":kind,"text":text}),
        )?;
        drop(aborting);
        self.schedule_team_mail(recipient);
        Ok(id)
    }

    // A caller consuming a one-shot hook can use its own transaction.
    pub(super) fn insert_team_mail(
        conn: &rusqlite::Connection,
        sender: &Value,
        recipient: &str,
        mut message: Value,
    ) -> Result<String> {
        let id = db::id();
        message["id"] = json!(id);
        message["senderId"] = json!(field(sender, "id")?);
        message["senderTitle"] = sender["title"].clone();
        conn.execute(
            "INSERT INTO agent_mailbox(id,recipient,message) VALUES(?1,?2,?3)",
            params![id, recipient, message.to_string()],
        )?;
        Ok(id)
    }

    pub(super) fn team_mail_pending(&self, recipient: &str, id: &str) -> Result<bool> {
        Ok(self.db.0.lock().query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_mailbox WHERE recipient=?1 AND id=?2)",
            params![recipient, id],
            |r| r.get(0),
        )?)
    }

    pub(super) fn ack_team_mail(&self, recipient: &str, id: &str) -> Result<()> {
        self.db.0.lock().execute(
            "DELETE FROM agent_mailbox WHERE recipient=?1 AND id=?2",
            params![recipient, id],
        )?;
        Ok(())
    }

    pub(super) fn ack_recorded_team_mail(&self, recipient: &str, id: &str) -> Result<()> {
        // Pi can observe a message before its JSONL append reaches the host.
        if self.team_mail_pending(recipient, id)?
            && self.history.recorded_team_mail(recipient)?.contains(id)
        {
            self.ack_team_mail(recipient, id)?;
        }
        Ok(())
    }

    pub(super) fn clear_team_mail(&self, recipient: &str) -> Result<()> {
        self.db
            .0
            .lock()
            .execute("DELETE FROM agent_mailbox WHERE recipient=?1", [recipient])?;
        Ok(())
    }

    pub fn recover_team_mail(self: &Arc<Self>) -> Result<()> {
        let recipients = self
            .db
            .0
            .lock()
            .prepare("SELECT DISTINCT recipient FROM agent_mailbox")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for id in recipients {
            for receipt in self.history.recorded_team_mail(&id)? {
                self.ack_team_mail(&id, &receipt)?;
            }
            self.schedule_team_mail(&id);
        }
        Ok(())
    }

    pub(super) fn wake_team_mail(self: &Arc<Self>, recipient: &str) {
        let pending = self
            .db
            .0
            .lock()
            .query_row(
                "SELECT 1 FROM agent_mailbox WHERE recipient=?1 LIMIT 1",
                [recipient],
                |_| Ok(()),
            )
            .optional();
        if matches!(pending, Ok(Some(()))) {
            self.schedule_team_mail(recipient);
        }
    }

    pub(super) fn schedule_team_mail(self: &Arc<Self>, recipient: &str) {
        let core = self.clone();
        let recipient = recipient.to_owned();
        tokio::spawn(async move {
            let _drain = core.lock(format!("mail/{recipient}")).lock_owned().await;
            if let Err(error) = core.deliver_team_mail(&recipient).await {
                log::warn!("Could not deliver team mail to {recipient}: {error:#}");
            }
        });
    }

    async fn deliver_team_mail(self: &Arc<Self>, recipient: &str) -> Result<()> {
        let messages = self
            .db
            .0
            .lock()
            .prepare("SELECT message FROM agent_mailbox WHERE recipient=?1 ORDER BY rowid")?
            .query_map([recipient], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for encoded in messages {
            let mail: Value = serde_json::from_str(&encoded)?;
            let id = field(&mail, "id")?;
            let target = self.get_session(recipient)?;
            if target["status"] == "paused" || self.aborting.lock().contains_key(recipient) {
                break;
            }
            self.check_team_recipient(&target)?;
            if !self.team_mail_pending(recipient, id)? {
                continue;
            }
            if db::session_is_active(&target) {
                let _permit = self.admit_work().await?;
                let _admission = self.lock(format!("prompt/{recipient}")).lock_owned().await;
                if !self.team_mail_pending(recipient, id)? {
                    continue;
                }
                let Some((generation, turn)) = self.active_subagent_turn(recipient) else {
                    break;
                };
                let Some(node) = self
                    .live_node(recipient)
                    .filter(|n| n.generation == generation)
                else {
                    break;
                };
                let response = node
                    .peer
                    .request(
                        "session.teamMessage",
                        json!({"sessionId":recipient,
                    "message":mail, "queueOnly":true, "turnId":turn}),
                    )
                    .await?;
                if response["recorded"] == true {
                    self.ack_recorded_team_mail(recipient, id)?;
                }
                if response["accepted"] != true {
                    break;
                }
            } else if target["scope"] == "subagent" {
                // The completion monitor may still own the turn after the idle event.
                // Its release wakes this inbox again.
                if self
                    .lock(format!("turn/{recipient}"))
                    .try_lock_owned()
                    .is_err()
                {
                    break;
                }
                let parent = self.get_session(field(&target, "parentSessionId")?)?;
                self.start_child(&parent, Some(recipient), &json!({}), Some(mail))
                    .await?;
                break;
            } else {
                let permit = self.admit_work().await?;
                if !self
                    .prompt_admitted(
                        recipient,
                        "",
                        vec![],
                        Some(&mail),
                        &CancellationToken::new(),
                        permit,
                    )
                    .await?
                {
                    break;
                }
            }
        }
        Ok(())
    }
}
