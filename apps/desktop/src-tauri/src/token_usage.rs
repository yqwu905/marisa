//! JSONL is the source of usage counts. Stream events only enrich its timings.
use crate::{
    db::{field, Db, Table::Sessions},
    models::{
        ChatMessageView, MessageTokenUsage, SessionContextUsage, TokenUsageCounts,
        TokenUsageUpdatedEvent,
    },
    session_store::{HistoryEntries, SessionStore},
};
use anyhow::Result;
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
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
);
CREATE TABLE IF NOT EXISTS tool_execution_durations (
 id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, root_session_id TEXT NOT NULL,
 entry_id TEXT, tool_call_id TEXT, tool_name TEXT, duration_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tool_duration_session ON tool_execution_durations(session_id);
CREATE INDEX IF NOT EXISTS idx_tool_duration_root ON tool_execution_durations(root_session_id);
CREATE TABLE IF NOT EXISTS session_context_snapshots (
 session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
 used_tokens INTEGER, context_window INTEGER, system_prompt_tokens INTEGER, tool_definitions_tokens INTEGER,
 conversation_tokens INTEGER, model TEXT, is_estimated INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
 jsonl_line_count INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, live_revision INTEGER NOT NULL DEFAULT 0,
 input_signature TEXT
);";

pub fn init(c: &Connection) -> Result<()> {
    let tx = c.unchecked_transaction()?;
    tx.execute_batch(SCHEMA)?;
    let has_revision: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_context_snapshots') WHERE name='revision')",
        [], |r| r.get(0))?;
    if !has_revision {
        tx.execute_batch(
            "ALTER TABLE session_context_snapshots ADD COLUMN revision INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    let has_live_revision: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_context_snapshots') WHERE name='live_revision')",
        [], |r| r.get(0))?;
    if !has_live_revision {
        tx.execute_batch(
            "ALTER TABLE session_context_snapshots ADD COLUMN live_revision INTEGER NOT NULL DEFAULT 0;
             UPDATE session_context_snapshots SET live_revision = revision;",
        )?;
    }
    let has_input_signature: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_context_snapshots') WHERE name='input_signature')",
        [], |r| r.get(0))?;
    if !has_input_signature {
        tx.execute_batch("ALTER TABLE session_context_snapshots ADD COLUMN input_signature TEXT")?;
    }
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

fn anonymous_event_id<'a>(
    tx: &Connection,
    session: &str,
    line_index: usize,
    batch_index: usize,
    batch_id: Option<&str>,
    digest: &'a str,
    occurrences: &mut HashMap<&'a str, usize>,
) -> Result<String> {
    let canonical = if let Some(batch_id) = batch_id {
        format!("{}:batch:{batch_id}:{}", session, batch_index)
    } else {
        let ordinal = occurrences.entry(digest).or_default();
        let id = format!("anon:{}:{digest}:{ordinal}", session);
        *ordinal += 1;
        id
    };
    // A physical line maps history views and startup re-reads to the original
    // batch-local occurrence, even when an entire batch has been replayed.
    tx.prepare_cached("INSERT OR IGNORE INTO token_usage_lines VALUES (?1,?2,?3)")?
        .execute(params![session, line_index, canonical])?;
    let stored: String = tx
        .prepare_cached(
            "SELECT event_id FROM token_usage_lines WHERE session_id=?1 AND line_index=?2",
        )?
        .query_row(params![session, line_index], |r| r.get(0))?;
    Ok(stored)
}

fn entry_digest(e: &Value) -> String {
    hex::encode(ring::digest::digest(
        &ring::digest::SHA256,
        e.to_string().as_bytes(),
    ))
}

pub struct ToolDurationEntry {
    entry_id: Option<String>,
    tool_call_id: Option<String>,
    tool_name: Option<String>,
    pub digest: Option<String>,
    pub line_index: usize,
    batch_index: usize,
    at: Option<DateTime<Utc>>,
    duration_ms: i64,
}

impl ToolDurationEntry {
    pub fn parse(e: &Value, index: usize) -> Option<Self> {
        let m = &e["message"];
        if e["type"] != "message" || m["role"] != "toolResult" {
            return None;
        }
        let duration = m["durationMs"]
            .as_f64()
            .filter(|v| v.is_finite() && *v >= 0.)?;
        let entry_id = e["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let tool_call_id = m["toolCallId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let digest = (entry_id.is_none() && tool_call_id.is_none()).then(|| entry_digest(e));
        Some(Self {
            entry_id,
            tool_call_id,
            digest,
            tool_name: m["toolName"].as_str().map(str::to_owned),
            line_index: index,
            batch_index: index,
            duration_ms: (duration.round() as i64).min(MAX_SAFE_INT),
            at: timestamp(&e["timestamp"]).or_else(|| timestamp(&m["timestamp"])),
        })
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
        let digest = id.is_none().then(|| entry_digest(e));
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DerivedContextWrite {
    Written(i64),
    ModelChanged,
    RevisionChanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveRestoreWrite {
    Skipped { revision: i64, live_revision: i64 },
    Written(i64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyOpenWrite {
    NoRow,
    Unchanged {
        revision: Option<i64>,
        live_revision: i64,
    },
    Superseded {
        revision: i64,
        live_revision: i64,
    },
    CursorAdvanced,
    ClearedSignature {
        revision: i64,
        previous_live_revision: i64,
    },
    Committed(i64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContextSnapshotMeta {
    pub line_count: usize,
    pub live_revision: i64,
}

impl Db {
    pub fn backfill_usage(&self, history: &SessionStore) -> Result<()> {
        for s in self.list(Sessions, None)? {
            let result = field(&s, "id")
                .and_then(|id| {
                    let inherited = self.inherited_history_lines(id)?;
                    let mut entries = history.usage_entries(id)?;
                    entries.usage.retain(|entry| entry.line_index >= inherited);
                    entries.tools.retain(|entry| entry.line_index >= inherited);
                    Ok(entries)
                })
                .map(|entries| {
                    self.index_history(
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

    pub fn index_history(
        &self,
        s: &Value,
        entries: &HistoryEntries,
        metadata: &AppendMetadata,
        pending: &mut PendingTimings,
        at: DateTime<Utc>,
    ) -> bool {
        // JSONL is already durable. Each index can recover on backfill, and a successful
        // change in either must notify observers even if its sibling fails.
        let usage = self.insert_usage(s, &entries.usage, metadata, pending, at);
        let tools = self.insert_tool_durations(s, &entries.tools, metadata, at);
        let mut changed = false;
        for result in [usage, tools] {
            match result {
                Ok(inserted) => changed |= inserted,
                Err(error) => log::warn!("Could not index history for {}: {error:#}", s["id"]),
            }
        }
        changed
    }

    pub fn insert_tool_durations(
        &self,
        s: &Value,
        entries: &[ToolDurationEntry],
        metadata: &AppendMetadata,
        fallback: DateTime<Utc>,
    ) -> Result<bool> {
        if entries.is_empty() {
            return Ok(false);
        }
        let session = field(s, "id")?;
        let mut conn = self.0.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1)",
            [session],
            |r| r.get::<_, bool>(0),
        )? {
            return Ok(false);
        }
        let root = Self::lineage_in(&tx, session)?
            .pop()
            .expect("lineage includes session");
        let mut changed = false;
        let mut occurrences = HashMap::new();
        for e in entries {
            let key = if let Some(id) = &e.entry_id {
                format!("{session}:{id}")
            } else if let Some(call) = &e.tool_call_id {
                format!("{session}:tc:{call}")
            } else {
                anonymous_event_id(
                    &tx,
                    session,
                    e.line_index,
                    e.batch_index,
                    metadata.batch_id.as_deref(),
                    e.digest.as_deref().expect("anonymous entry digest"),
                    &mut occurrences,
                )?
            };
            changed |= tx.prepare_cached("INSERT OR IGNORE INTO tool_execution_durations
                (id,session_id,root_session_id,entry_id,tool_call_id,tool_name,duration_ms,created_at_ms)
                VALUES (?1,?2,?3,?4,?5,?6,?7,?8)")?
                .execute(params![key,session,root,e.entry_id,e.tool_call_id,e.tool_name,e.duration_ms,e.at.unwrap_or(fallback).timestamp_millis()])? > 0;
        }
        tx.commit()?;
        Ok(changed)
    }

    #[cfg(test)]
    pub fn upsert_context_snapshot(
        &self,
        id: &str,
        s: &SessionContextUsage,
        line_count: usize,
    ) -> Result<i64> {
        let conn = self.0.lock();
        Ok(
            Self::write_context_snapshot_conn(&conn, id, s, line_count, None, true)?
                .expect("unconditional upsert returns a row"),
        )
    }

    /// Upserts a live context snapshot. On write failure, returns `(error, base_revision)`
    /// where `base_revision` is read inside the same immediate transaction before the write
    /// attempt, preventing a later cross-instance commit from advancing the fallback base.
    pub fn upsert_context_snapshot_with_base(
        &self,
        id: &str,
        s: &SessionContextUsage,
        line_count: usize,
    ) -> std::result::Result<i64, (anyhow::Error, i64)> {
        let mut conn = self.0.lock();
        let pre_base: i64 = conn
            .query_row(
                "SELECT revision FROM session_context_snapshots WHERE session_id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or(0);
        let tx = match conn.transaction_with_behavior(TransactionBehavior::Immediate) {
            Ok(tx) => tx,
            Err(error) => return Err((error.into(), pre_base)),
        };
        let base_rev: i64 = tx
            .query_row(
                "SELECT revision FROM session_context_snapshots WHERE session_id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or(0);
        match Self::write_context_snapshot_conn(&tx, id, s, line_count, None, true) {
            Ok(Some(rev)) => match tx.commit() {
                Ok(()) => Ok(rev),
                Err(error) => Err((error.into(), base_rev)),
            },
            Ok(None) => Err((
                anyhow::anyhow!("unconditional upsert returned no row"),
                base_rev,
            )),
            Err(error) => Err((error, base_rev)),
        }
    }

    /// Atomically checks whether the stored snapshot is still the intact live revision or a
    /// same-model snapshot covering strictly more JSONL lines or a strictly newer `live_revision`;
    /// only otherwise restores `s` at `line_count` inside the same immediate SQLite transaction.
    pub fn restore_live_context_snapshot_if_displaced(
        &self,
        id: &str,
        s: &SessionContextUsage,
        line_count: usize,
        persisted_rev: Option<i64>,
        covered_lines: Option<usize>,
    ) -> Result<LiveRestoreWrite> {
        self.restore_live_context_snapshot_if_displaced_with_hook(
            id,
            s,
            line_count,
            persisted_rev,
            covered_lines,
            || {},
        )
    }

    pub(crate) fn restore_live_context_snapshot_if_displaced_with_hook(
        &self,
        id: &str,
        s: &SessionContextUsage,
        line_count: usize,
        persisted_rev: Option<i64>,
        covered_lines: Option<usize>,
        after_read: impl FnOnce(),
    ) -> Result<LiveRestoreWrite> {
        let record_live_floor = persisted_rev.or(s.revision).unwrap_or(0);
        let skip_outcome =
            |existing: &Option<(Option<String>, usize, i64, i64)>| -> Option<LiveRestoreWrite> {
                existing.as_ref().and_then(
                    |(stored_model, stored_lines, stored_rev, stored_live_rev)| {
                        let keep = persisted_rev.is_some_and(|rev| *stored_rev == rev)
                            || (*stored_model == s.model
                                && (*stored_lines > covered_lines.unwrap_or(0)
                                    || *stored_live_rev > record_live_floor));
                        keep.then_some(LiveRestoreWrite::Skipped {
                            revision: *stored_rev,
                            live_revision: *stored_live_rev,
                        })
                    },
                )
            };
        let mut conn = self.0.lock();
        let begin_err = match conn.transaction_with_behavior(TransactionBehavior::Immediate) {
            Ok(tx) => {
                let existing: Option<(Option<String>, usize, i64, i64)> = tx
                    .query_row(
                        "SELECT model, jsonl_line_count, revision, live_revision
                         FROM session_context_snapshots WHERE session_id = ?1",
                        [id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )
                    .optional()?;
                after_read();
                if let Some(skipped) = skip_outcome(&existing) {
                    return Ok(skipped);
                }
                let rev = Self::write_context_snapshot_conn(&tx, id, s, line_count, None, true)?
                    .ok_or_else(|| anyhow::anyhow!("unconditional restore returned no row"))?;
                tx.commit()?;
                return Ok(LiveRestoreWrite::Written(rev));
            }
            Err(error) => error,
        };
        // If another desktop already committed an intact or newer same-model snapshot
        // before holding SQLite's writer lock, skip rather than failing.
        let pre_existing: Option<(Option<String>, usize, i64, i64)> = conn
            .query_row(
                "SELECT model, jsonl_line_count, revision, live_revision
                 FROM session_context_snapshots WHERE session_id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .ok()
            .flatten();
        if let Some(skipped) = skip_outcome(&pre_existing) {
            return Ok(skipped);
        }
        Err(begin_err.into())
    }

    // Derived JSONL estimates must not overwrite a live event received since the read.
    #[cfg(test)]
    pub fn write_context_snapshot(
        &self,
        id: &str,
        s: &SessionContextUsage,
        line_count: usize,
        expected_revision: Option<i64>,
    ) -> Result<Option<i64>> {
        let conn = self.0.lock();
        Self::write_context_snapshot_conn(&conn, id, s, line_count, expected_revision, false)
    }

    fn write_context_snapshot_conn(
        conn: &Connection,
        id: &str,
        s: &SessionContextUsage,
        line_count: usize,
        expected_revision: Option<i64>,
        from_live: bool,
    ) -> Result<Option<i64>> {
        conn.query_row(
            "INSERT INTO session_context_snapshots
            (session_id,used_tokens,context_window,system_prompt_tokens,tool_definitions_tokens,conversation_tokens,model,is_estimated,updated_at,jsonl_line_count,revision,live_revision,input_signature)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,1,CASE WHEN ?12 THEN 1 ELSE 0 END,?13)
            ON CONFLICT(session_id) DO UPDATE SET
            used_tokens=excluded.used_tokens, context_window=excluded.context_window, system_prompt_tokens=excluded.system_prompt_tokens,
            tool_definitions_tokens=excluded.tool_definitions_tokens, conversation_tokens=excluded.conversation_tokens,
            model=excluded.model, is_estimated=excluded.is_estimated, updated_at=excluded.updated_at, jsonl_line_count=excluded.jsonl_line_count,
            revision=session_context_snapshots.revision+1,
            live_revision=CASE WHEN ?12 THEN session_context_snapshots.revision+1 ELSE session_context_snapshots.live_revision END,
            input_signature=excluded.input_signature
            WHERE ?11 IS NULL OR session_context_snapshots.revision=?11 RETURNING revision",
            params![
                id,
                s.used_tokens,
                s.context_window,
                s.system_prompt_tokens,
                s.tool_definitions_tokens,
                s.conversation_tokens,
                s.model,
                s.is_estimated,
                s.updated_at
                    .clone()
                    .unwrap_or_else(|| Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)),
                line_count,
                expected_revision,
                from_live,
                s.input_signature
            ],
            |r| r.get(0),
        )
        .optional()
        .map_err(Into::into)
    }

    // Revalidate the session's effective model and snapshot revision in one atomic write transaction.
    pub fn write_derived_context_snapshot(
        &self,
        id: &str,
        s: &SessionContextUsage,
        line_count: usize,
        expected_revision: Option<i64>,
        expected_model: Option<&str>,
        from_live: bool,
    ) -> Result<DerivedContextWrite> {
        let mut conn = self.0.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(current_model): Option<Option<String>> = tx
            .query_row(
                "SELECT COALESCE(
                    s.doc->>'model',
                    CASE WHEN s.doc->>'sessionKind' = 'side_chat' THEN parent.doc->>'model' ELSE NULL END,
                    p.doc->>'defaultModel'
                )
                FROM sessions s
                JOIN projects p ON p.id = s.project
                LEFT JOIN sessions parent ON parent.id = s.parent
                WHERE s.id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()?
        else {
            return Ok(DerivedContextWrite::ModelChanged);
        };
        if current_model.as_deref() != expected_model {
            return Ok(DerivedContextWrite::ModelChanged);
        }
        let written = Self::write_context_snapshot_conn(
            &tx,
            id,
            s,
            line_count,
            expected_revision,
            from_live,
        )?;
        tx.commit()?;
        Ok(match written {
            Some(revision) => DerivedContextWrite::Written(revision),
            None => DerivedContextWrite::RevisionChanged,
        })
    }

    /// Reconciles a session's stored snapshot on a successful legacy `session.open`:
    /// when no explicit session/project model is configured and a full reconciled usage + cursor
    /// was computed, commits it atomically with `live_revision = revision`; otherwise clears any
    /// stale `input_signature`.
    pub fn reconcile_legacy_open_snapshot(
        &self,
        id: &str,
        reconciled: Option<(&SessionContextUsage, usize)>,
        max_live_rev: i64,
        max_line_count: Option<usize>,
    ) -> Result<LegacyOpenWrite> {
        let mut conn = self.0.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(db_configured): Option<Option<String>> = tx
            .query_row(
                "SELECT COALESCE(
                    s.doc->>'model',
                    CASE WHEN s.doc->>'sessionKind' = 'side_chat' THEN parent.doc->>'model' ELSE NULL END,
                    p.doc->>'defaultModel'
                )
                FROM sessions s
                JOIN projects p ON p.id = s.project
                LEFT JOIN sessions parent ON parent.id = s.parent
                WHERE s.id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()?
        else {
            return Ok(LegacyOpenWrite::Unchanged {
                revision: None,
                live_revision: 0,
            });
        };
        let existing: Option<(Option<String>, i64, i64, usize)> = tx
            .query_row(
                "SELECT input_signature, revision, live_revision, jsonl_line_count
                 FROM session_context_snapshots WHERE session_id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        if let Some((_, rev, live_rev, line_count)) = &existing {
            if *live_rev > max_live_rev {
                return Ok(LegacyOpenWrite::Superseded {
                    revision: *rev,
                    live_revision: *live_rev,
                });
            }
            if max_line_count.is_some_and(|limit| *line_count > limit) {
                return Ok(LegacyOpenWrite::CursorAdvanced);
            }
        }
        if db_configured.is_none() {
            if let Some((usage, lines)) = reconciled {
                let Some(rev) =
                    Self::write_context_snapshot_conn(&tx, id, usage, lines, None, true)?
                else {
                    return Ok(LegacyOpenWrite::Unchanged {
                        revision: existing.as_ref().map(|(_, rev, _, _)| *rev),
                        live_revision: existing.as_ref().map_or(0, |(_, _, live_rev, _)| *live_rev),
                    });
                };
                tx.commit()?;
                return Ok(LegacyOpenWrite::Committed(rev));
            }
        }
        let outcome = match existing {
            Some((Some(_), _, previous_live_revision, _)) => {
                let rev: i64 = tx.query_row(
                    "UPDATE session_context_snapshots
                     SET input_signature = NULL,
                         revision = revision + 1,
                         live_revision = revision + 1
                     WHERE session_id = ?1
                     RETURNING revision",
                    [id],
                    |r| r.get(0),
                )?;
                tx.commit()?;
                LegacyOpenWrite::ClearedSignature {
                    revision: rev,
                    previous_live_revision,
                }
            }
            Some((None, rev, live_rev, _)) => LegacyOpenWrite::Unchanged {
                revision: Some(rev),
                live_revision: live_rev,
            },
            None => {
                if db_configured.is_none() {
                    LegacyOpenWrite::NoRow
                } else {
                    LegacyOpenWrite::Unchanged {
                        revision: None,
                        live_revision: 0,
                    }
                }
            }
        };
        Ok(outcome)
    }

    pub fn get_context_snapshot_with_meta(
        &self,
        session_id: &str,
    ) -> Result<Option<(SessionContextUsage, ContextSnapshotMeta)>> {
        self.0
            .lock()
            .query_row(
                "SELECT used_tokens, context_window, system_prompt_tokens, tool_definitions_tokens,
            conversation_tokens, model, is_estimated, updated_at, jsonl_line_count, revision, live_revision, input_signature
            FROM session_context_snapshots WHERE session_id=?1",
                [session_id],
                |r| {
                    Ok((
                        SessionContextUsage {
                            used_tokens: r.get(0)?,
                            context_window: r.get(1)?,
                            system_prompt_tokens: r.get(2)?,
                            tool_definitions_tokens: r.get(3)?,
                            conversation_tokens: r.get(4)?,
                            model: r.get(5)?,
                            is_estimated: r.get(6)?,
                            updated_at: r.get(7)?,
                            revision: r.get(9)?,
                            fallback_seq: None,
                            input_signature: r.get(11)?,
                        },
                        ContextSnapshotMeta {
                            line_count: r.get(8)?,
                            live_revision: r.get(10)?,
                        },
                    ))
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn get_context_snapshot(
        &self,
        session_id: &str,
    ) -> Result<Option<(SessionContextUsage, usize)>> {
        Ok(self
            .get_context_snapshot_with_meta(session_id)?
            .map(|(usage, meta)| (usage, meta.line_count)))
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
                let stored = anonymous_event_id(
                    &tx,
                    &ctx.session_id,
                    entry.line_index,
                    entry.batch_index,
                    metadata.batch_id.as_deref(),
                    digest,
                    &mut occurrences,
                )?;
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
