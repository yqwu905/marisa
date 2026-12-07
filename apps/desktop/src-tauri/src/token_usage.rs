//! JSONL is the source of usage counts. Stream events only enrich its timings.
use crate::{
    db::{field, Db, Table::Sessions},
    models::{ChatMessageView, MessageTokenUsage, TokenUsageCounts, TokenUsageUpdatedEvent},
    session_store::SessionStore,
};
use anyhow::Result;
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};

pub const MAX_SAFE_INT: i64 = (1 << 53) - 1;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS token_usage_events (
 id TEXT PRIMARY KEY, session_id TEXT NOT NULL, root_session_id TEXT NOT NULL,
 session_scope TEXT NOT NULL, project_id TEXT NOT NULL, project_name TEXT NOT NULL,
 folder_id TEXT, folder_alias TEXT, folder_path TEXT, node_host TEXT NOT NULL,
 provider TEXT, model TEXT NOT NULL, source TEXT NOT NULL, entry_id TEXT,
 input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
 cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
 reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
 cost_usd REAL NOT NULL DEFAULT 0.0, duration_ms INTEGER, ttft_ms INTEGER,
 generation_duration_ms INTEGER, created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
 assistant_timestamp_ms INTEGER, timing_message_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_token_usage_session ON token_usage_events(session_id);
CREATE INDEX IF NOT EXISTS idx_token_usage_root_session ON token_usage_events(root_session_id);
CREATE INDEX IF NOT EXISTS idx_token_usage_created ON token_usage_events(created_at_ms);
CREATE INDEX IF NOT EXISTS idx_token_usage_project ON token_usage_events(project_id,created_at_ms);
CREATE INDEX IF NOT EXISTS idx_token_usage_model ON token_usage_events(model,created_at_ms);
CREATE INDEX IF NOT EXISTS idx_token_usage_folder ON token_usage_events(folder_id,created_at_ms);
CREATE TABLE IF NOT EXISTS token_usage_lines (
 session_id TEXT NOT NULL, line_index INTEGER NOT NULL, event_id TEXT NOT NULL,
 PRIMARY KEY(session_id,line_index)
);";

pub fn init(c: &Connection) -> Result<()> {
    let tx = c.unchecked_transaction()?;
    tx.execute_batch(SCHEMA)?;
    let has_timestamp: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('token_usage_events') WHERE name='assistant_timestamp_ms')",
        [], |r| r.get(0))?;
    if !has_timestamp {
        tx.execute_batch(
            "ALTER TABLE token_usage_events ADD COLUMN assistant_timestamp_ms INTEGER",
        )?;
        // Upgrade stored snapshots, including sessions whose JSONL has since been deleted.
        tx.execute("UPDATE token_usage_events SET model=provider||'/'||model
        WHERE provider!='' AND model!='unknown' AND model!='' AND substr(model,1,length(provider)+1)!=(provider||'/')", [])?;
    }
    tx.commit()?;
    Ok(())
}

pub fn timestamp(v: &Value) -> Option<DateTime<Utc>> {
    if let Some(s) = v.as_str() {
        return DateTime::parse_from_rfc3339(s).ok().map(|t| t.to_utc());
    }
    DateTime::from_timestamp_millis(v.as_i64()?)
}

fn safe_count(n: &serde_json::Number) -> i64 {
    n.as_i64()
        .unwrap_or_else(|| n.as_f64().unwrap_or_default() as i64)
        .clamp(0, MAX_SAFE_INT)
}

pub(crate) fn deserialize_count<'de, D: serde::Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    Ok(safe_count(&serde_json::Number::deserialize(d)?))
}
impl MessageTokenUsage {
    pub fn from_pi(m: &Value) -> Option<Self> {
        let u = m.get("usage")?.as_object()?;
        let n = |key: &str| {
            u.get(key)
                .and_then(Value::as_number)
                .map(safe_count)
                .unwrap_or_default()
        };
        let mut counts = TokenUsageCounts {
            input_tokens: n("input"),
            output_tokens: n("output"),
            cache_read_tokens: n("cacheRead"),
            cache_write_tokens: n("cacheWrite"),
            reasoning_tokens: n("reasoning"),
            total_tokens: n("totalTokens"),
            cost_usd: m["usage"]["cost"]["total"]
                .as_f64()
                .unwrap_or_default()
                .max(0.),
        };
        if counts.total_tokens == 0 {
            counts.total_tokens = [
                counts.input_tokens,
                counts.output_tokens,
                counts.cache_read_tokens,
                counts.cache_write_tokens,
            ]
            .into_iter()
            .sum::<i64>()
            .min(MAX_SAFE_INT);
        }
        let provider = m["provider"].as_str();
        let model = m["responseModel"]
            .as_str()
            .or_else(|| m["model"].as_str())
            .map(|name| {
                match provider.filter(|p| {
                    !p.is_empty() && !name.is_empty() && !name.starts_with(&format!("{p}/"))
                }) {
                    Some(p) => format!("{p}/{name}"),
                    None => name.to_owned(),
                }
            });
        let mut usage = Self {
            counts,
            provider: provider.map(str::to_owned),
            model,
            duration_ms: m["durationMs"].as_i64().filter(|v| *v > 0),
            ..Self::default()
        };
        usage.refresh_speed();
        Some(usage)
    }
    fn refresh_speed(&mut self) {
        self.generation_duration_ms = self.generation_duration_ms.filter(|v| *v >= 50);
        let ms = self
            .generation_duration_ms
            .or(self.duration_ms)
            .filter(|v| *v > 0);
        self.output_tokens_per_sec = ms
            .filter(|_| self.counts.output_tokens > 0)
            .map(|ms| (self.counts.output_tokens as f64 * 10000. / ms as f64).round() / 10.);
    }
}

pub struct UsageEntry {
    pub id: Option<String>,
    pub line_index: usize,
    batch_index: usize,
    digest: Option<String>,
    assistant_timestamp_ms: Option<i64>,
    source: &'static str,
    at: Option<DateTime<Utc>>,
    usage: MessageTokenUsage,
}

impl UsageEntry {
    pub fn parse(e: &Value, index: usize) -> Option<Self> {
        let (source, m) = match e["type"].as_str()? {
            "message" => match e["message"]["role"].as_str()? {
                "assistant" => ("assistant_message", &e["message"]),
                "toolResult" => ("tool_result", &e["message"]),
                _ => return None,
            },
            "usage" => ("usage_entry", e),
            "compaction" => ("compaction", e),
            "branch_summary" => ("branch_summary", e),
            _ => return None,
        };
        let usage = MessageTokenUsage::from_pi(m)?;
        let id = e["id"].as_str().filter(|id| !id.is_empty());
        let digest = id.is_none().then(|| {
            hex::encode(ring::digest::digest(
                &ring::digest::SHA256,
                e.to_string().as_bytes(),
            ))
        });
        Some(Self {
            id: id.map(str::to_owned),
            digest,
            assistant_timestamp_ms: m["timestamp"]
                .as_i64()
                .filter(|t| *t > 0 && source == "assistant_message"),
            line_index: index,
            batch_index: index,
            source,
            at: timestamp(&e["timestamp"]).or_else(|| timestamp(&m["timestamp"])),
            usage,
        })
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppendMetadata {
    batch_id: Option<String>,
    #[serde(default)]
    entry_timings: Vec<EntryTiming>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EntryTiming {
    entry_id: String,
    message_id: String,
    usage: MessageTokenUsage,
}

#[derive(Clone)]
pub struct Timing {
    pub message_id: String,
    pub entry_id: Option<String>,
    pub assistant_timestamp_ms: Option<i64>,
    pub usage: MessageTokenUsage,
}
pub type PendingTimings = HashMap<String, VecDeque<Timing>>;

pub fn updated_event(db: &Db, s: &Value) -> Result<TokenUsageUpdatedEvent> {
    let id = field(s, "id")?;
    Ok(TokenUsageUpdatedEvent {
        session_id: id.into(),
        root_session_id: db.root_session_id(id)?,
        project_id: field(s, "projectId")?.into(),
        folder_id: s["folderId"].as_str().map(str::to_owned),
    })
}

impl Db {
    pub fn backfill_usage(&self, history: &SessionStore) -> Result<()> {
        for s in self.list(Sessions, None)? {
            let result = field(&s, "id")
                .and_then(|id| {
                    let inherited = self.inherited_history_lines(id)?;
                    let mut entries = history.usage_entries(id)?;
                    entries.retain(|entry| entry.line_index >= inherited);
                    Ok(entries)
                })
                .and_then(|entries| {
                    self.insert_usage(
                        &s,
                        &entries,
                        &AppendMetadata::default(),
                        &mut PendingTimings::new(),
                        timestamp(&s["createdAt"]).unwrap_or_else(Utc::now),
                    )
                });
            if let Err(e) = result {
                log::warn!(
                    "Could not backfill token usage for session {}: {e:#}",
                    s["id"]
                );
            }
        }
        Ok(())
    }

    pub fn insert_usage(
        &self,
        s: &Value,
        entries: &[UsageEntry],
        metadata: &AppendMetadata,
        pending: &mut PendingTimings,
        fallback: DateTime<Utc>,
    ) -> Result<bool> {
        if entries.is_empty() {
            return Ok(false);
        }
        let ctx = updated_event(self, s)?;
        let mut conn = self.0.lock();
        let tx = conn.transaction()?;
        let mut changed = false;
        let mut queue = pending.get(&ctx.session_id).cloned().unwrap_or_default();
        let mut has_new_reply = false;
        let entry_timings: HashMap<_, _> = metadata
            .entry_timings
            .iter()
            .map(|timing| (timing.entry_id.as_str(), timing))
            .collect();
        let legacy_batch = metadata.batch_id.is_none() && entry_timings.is_empty();
        let mut occurrences = HashMap::<&str, usize>::new();
        for entry in entries {
            let id = if let Some(digest) = entry.digest.as_deref() {
                let canonical = if let Some(batch_id) = &metadata.batch_id {
                    format!("{}:batch:{batch_id}:{}", ctx.session_id, entry.batch_index)
                } else {
                    let ordinal = occurrences.entry(digest).or_default();
                    let id = format!("anon:{}:{digest}:{ordinal}", ctx.session_id);
                    *ordinal += 1;
                    id
                };
                // A physical line maps history views and startup re-reads to the original
                // batch-local occurrence, even when an entire batch has been replayed.
                tx.prepare_cached("INSERT OR IGNORE INTO token_usage_lines VALUES (?1,?2,?3)")?
                    .execute(params![ctx.session_id, entry.line_index, canonical])?;
                let stored: String = tx.prepare_cached("SELECT event_id FROM token_usage_lines WHERE session_id=?1 AND line_index=?2")?
                    .query_row(params![ctx.session_id,entry.line_index], |r| r.get(0))?;
                // Preserve any timing already attached by an older, line-keyed index.
                tx.prepare_cached(
                    "UPDATE token_usage_events SET id=?1 WHERE id=?2 AND entry_id IS NULL",
                )?
                .execute(params![
                    stored,
                    format!("{}:line-{}", ctx.session_id, entry.line_index)
                ])?;
                stored
            } else {
                format!("{}:{}", ctx.session_id, entry.id.as_deref().unwrap())
            };
            let at = entry.at.unwrap_or(fallback);
            let u = &entry.usage;
            let c = &u.counts;
            let model = u
                .model
                .as_deref()
                .filter(|m| !m.is_empty())
                .unwrap_or("unknown");
            let inserted = tx.prepare_cached("INSERT OR IGNORE INTO token_usage_events
                (id,session_id,root_session_id,session_scope,project_id,project_name,folder_id,folder_alias,folder_path,node_host,
                 provider,model,source,entry_id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,
                 reasoning_tokens,total_tokens,cost_usd,duration_ms,created_at,created_at_ms,assistant_timestamp_ms)
                SELECT ?1,?2,?3,?4,p.id,p.doc->>'name',?6,f.alias,f.doc->>'path',?7,?8,?9,?10,?11,
                       ?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22 FROM projects p LEFT JOIN folders f ON f.id=?6 WHERE p.id=?5")?
                .execute(params![
                    id, ctx.session_id, ctx.root_session_id, field(s, "scope")?,
                    ctx.project_id, ctx.folder_id, field(s, "nodeHost")?, u.provider,
                    model, entry.source, entry.id, c.input_tokens, c.output_tokens,
                    c.cache_read_tokens, c.cache_write_tokens, c.reasoning_tokens, c.total_tokens,
                    c.cost_usd, u.duration_ms, at.to_rfc3339_opts(SecondsFormat::Millis, true),
                    at.timestamp_millis(),entry.assistant_timestamp_ms,
                ])?;
            if inserted == 0 {
                if let Some(ts) = entry.assistant_timestamp_ms {
                    tx.prepare_cached("UPDATE token_usage_events SET assistant_timestamp_ms=?2 WHERE id=?1 AND assistant_timestamp_ms IS NULL")?.execute(params![id,ts])?;
                }
            }
            changed |= inserted > 0;
            if entry.source != "assistant_message" {
                continue;
            }
            if let Some(timing) = entry.id.as_deref().and_then(|id| entry_timings.get(id)) {
                // Pi associates the live message object with its durable ID at append time.
                changed |= apply_timing(&tx, &id, &timing.message_id, &timing.usage)?;
                queue.retain(|t| t.message_id != timing.message_id);
            } else if inserted > 0 {
                has_new_reply = true;
                // The runtime delivered these completions before their JSONL records.
                // Consume matching replies in order even when persistence was delayed.
                let exact_id = queue
                    .iter()
                    .position(|t| t.entry_id.is_some() && t.entry_id == entry.id);
                let pos = exact_id.or_else(|| {
                    if !legacy_batch {
                        return None;
                    }
                    queue.iter().position(|t| {
                        if t.entry_id.is_some() {
                            return false;
                        }
                        if let Some(ts) = t.assistant_timestamp_ms {
                            return Some(ts) == entry.assistant_timestamp_ms;
                        }
                        entry.id.is_none()
                            && entry.assistant_timestamp_ms.is_none()
                            && t.usage.counts.output_tokens == c.output_tokens
                            && (t.usage.model.is_none()
                                || u.model.is_none()
                                || t.usage.model == u.model)
                    })
                });
                if let Some(pos) = pos {
                    let timing = queue.remove(pos).unwrap();
                    apply_timing(&tx, &id, &timing.message_id, &timing.usage)?;
                }
            }
        }
        tx.commit()?;
        if has_new_reply {
            // Keyless FIFO is only meaningful for this batch of newly appended replies.
            queue.retain(|t| t.entry_id.is_some() || t.assistant_timestamp_ms.is_some());
        }
        if queue.is_empty() {
            pending.remove(&ctx.session_id);
        } else {
            pending.insert(ctx.session_id, queue);
        }
        Ok(changed)
    }

    pub fn record_timing(
        &self,
        session: &str,
        timing: Timing,
        pending: &mut PendingTimings,
    ) -> Result<bool> {
        let mut conn = self.0.lock();
        let tx = conn.transaction()?;
        let seen: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM token_usage_events WHERE session_id=?1 AND timing_message_id=?2)",
            params![session,timing.message_id], |r| r.get(0))?;
        if seen {
            return Ok(false);
        }
        if let Some(entry_id) = &timing.entry_id {
            let id = format!("{session}:{entry_id}");
            if apply_timing(&tx, &id, &timing.message_id, &timing.usage)? {
                tx.commit()?;
                if let Some(queue) = pending.get_mut(session) {
                    queue.retain(|t| t.message_id != timing.message_id);
                    if queue.is_empty() {
                        pending.remove(session);
                    }
                }
                return Ok(true);
            }
        }
        let queue = pending.entry(session.into()).or_default();
        if !queue.iter().any(|t| t.message_id == timing.message_id) {
            if queue.len() >= 64 {
                queue.pop_front();
            }
            queue.push_back(timing);
        }
        Ok(false)
    }

    pub fn enrich_messages(&self, session: &str, messages: &mut [ChatMessageView]) -> Result<()> {
        let conn = self.0.lock();
        let mut stmt = conn.prepare("SELECT entry_id,duration_ms,ttft_ms,generation_duration_ms
            FROM token_usage_events WHERE session_id=?1 AND source='assistant_message' AND timing_message_id IS NOT NULL AND entry_id IS NOT NULL
            UNION ALL SELECT 'line-'||l.line_index,e.duration_ms,e.ttft_ms,e.generation_duration_ms FROM token_usage_lines l
            JOIN token_usage_events e ON e.id=l.event_id WHERE l.session_id=?1 AND e.timing_message_id IS NOT NULL")?;
        let by_id = stmt
            .query_map([session], |r| {
                Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?, r.get(3)?)))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        for m in messages {
            if let (Some(u), Some(timing)) = (&mut m.usage, by_id.get(&m.id)) {
                (u.duration_ms, u.ttft_ms, u.generation_duration_ms) = *timing;
                u.refresh_speed();
            }
        }
        Ok(())
    }
}

fn apply_timing(
    c: &Connection,
    id: &str,
    message_id: &str,
    usage: &MessageTokenUsage,
) -> Result<bool> {
    let changed = c.execute("UPDATE token_usage_events SET duration_ms=coalesce(duration_ms,?2),ttft_ms=coalesce(ttft_ms,?3),
        generation_duration_ms=coalesce(generation_duration_ms,?4), timing_message_id=?5
        WHERE id=?1 AND source='assistant_message' AND timing_message_id IS NULL",
        params![id,usage.duration_ms,usage.ttft_ms,usage.generation_duration_ms.filter(|v| *v >= 50),message_id])?;
    Ok(changed > 0)
}
