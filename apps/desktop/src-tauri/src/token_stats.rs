//! Aggregate immutable usage facts, resolving display names against the current catalog.
use crate::{
    db::Db,
    models::*,
    token_usage::{ContextSnapshotMeta, MAX_SAFE_INT},
};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, FixedOffset, SecondsFormat, Utc};
use jiff::{
    tz::{Offset, TimeZone},
    Timestamp,
};
use rusqlite::{params_from_iter, types::Value, Connection, Row};
use std::collections::{BTreeMap, HashMap, HashSet};

const COORDINATOR: &str = "__project_coordinator__";
const COORDINATOR_LABEL: &str = "项目主协调（无目录）";
const FROM: &str = " FROM token_usage_events e LEFT JOIN projects p ON p.id=e.project_id
    LEFT JOIN folders f ON f.id=e.folder_id ";
const SELECT: &str = "SELECT e.session_id,e.project_id,coalesce(p.doc->>'name',e.project_name),
    e.folder_id,coalesce(f.alias,e.folder_alias),coalesce(f.doc->>'path',e.folder_path),
    e.node_host,e.model,e.source,e.created_at_ms,e.input_tokens,e.output_tokens,e.cache_read_tokens,
    e.cache_write_tokens,e.reasoning_tokens,e.total_tokens,e.cost_usd,e.duration_ms,e.ttft_ms,e.generation_duration_ms,e.provider";

struct Fact {
    session: String,
    project: String,
    project_name: String,
    folder: Option<String>,
    alias: Option<String>,
    path: Option<String>,
    host: String,
    model: String,
    provider: Option<String>,
    assistant: bool,
    at_ms: i64,
    counts: TokenUsageCounts,
    duration: Option<i64>,
    ttft: Option<i64>,
    generation: Option<i64>,
}

impl Fact {
    fn read(r: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            session: r.get(0)?,
            project: r.get(1)?,
            project_name: r.get(2)?,
            folder: r.get(3)?,
            alias: r.get(4)?,
            path: r.get(5)?,
            host: r.get(6)?,
            model: r.get(7)?,
            provider: r.get(20)?,
            assistant: r.get::<_, String>(8)? == "assistant_message",
            at_ms: r.get(9)?,
            counts: TokenUsageCounts {
                input_tokens: r.get::<_, i64>(10)?.clamp(0, MAX_SAFE_INT),
                output_tokens: r.get::<_, i64>(11)?.clamp(0, MAX_SAFE_INT),
                cache_read_tokens: r.get::<_, i64>(12)?.clamp(0, MAX_SAFE_INT),
                cache_write_tokens: r.get::<_, i64>(13)?.clamp(0, MAX_SAFE_INT),
                reasoning_tokens: r.get::<_, i64>(14)?.clamp(0, MAX_SAFE_INT),
                total_tokens: r.get::<_, i64>(15)?.clamp(0, MAX_SAFE_INT),
                cost_usd: r.get(16)?,
            },
            duration: r.get(17)?,
            ttft: r.get(18)?,
            generation: r.get(19)?,
        })
    }
}

impl TokenUsageCounts {
    fn add(&mut self, other: &Self) {
        self.input_tokens = (self.input_tokens + other.input_tokens).min(MAX_SAFE_INT);
        self.output_tokens = (self.output_tokens + other.output_tokens).min(MAX_SAFE_INT);
        self.cache_read_tokens =
            (self.cache_read_tokens + other.cache_read_tokens).min(MAX_SAFE_INT);
        self.cache_write_tokens =
            (self.cache_write_tokens + other.cache_write_tokens).min(MAX_SAFE_INT);
        self.reasoning_tokens = (self.reasoning_tokens + other.reasoning_tokens).min(MAX_SAFE_INT);
        self.total_tokens = (self.total_tokens + other.total_tokens).min(MAX_SAFE_INT);
        self.cost_usd = (self.cost_usd + other.cost_usd).min(f64::MAX);
    }
}

#[derive(Default)]
struct Totals {
    counts: TokenUsageCounts,
    events: i64,
    responses: i64,
    raw_total: i128,
    timed_tokens: i128,
    timed_ms: i128,
    model_duration_ms: i128,
    ttft_sum: i128,
    ttft_count: i64,
    peak: Option<f64>,
    last: Option<f64>,
}
impl Totals {
    // Call in chronological (created_at_ms, rowid) order.
    fn add(&mut self, e: &Fact) {
        self.events = (self.events + 1).min(MAX_SAFE_INT);
        self.raw_total += i128::from(e.counts.total_tokens);
        self.counts.add(&e.counts);
        if !e.assistant {
            return;
        }
        if let Some(ms) = e.duration.or(e.generation).filter(|v| *v > 0) {
            self.model_duration_ms += i128::from(ms);
        }
        self.responses = (self.responses + 1).min(MAX_SAFE_INT);
        if let Some(t) = e.ttft {
            self.ttft_sum += i128::from(t);
            self.ttft_count += 1;
        }
        let ms = e
            .generation
            .filter(|t| *t >= 50)
            .or(e.duration)
            .filter(|t| *t > 0);
        if let Some(ms) = ms.filter(|_| e.counts.output_tokens > 0) {
            self.timed_tokens += i128::from(e.counts.output_tokens);
            self.timed_ms += i128::from(ms);
            let rate = e.counts.output_tokens as f64 * 1000. / ms as f64;
            self.last = Some(rate);
            self.peak = Some(self.peak.map_or(rate, |v| v.max(rate)));
        }
    }
    fn avg_speed(&self) -> Option<f64> {
        if self.timed_ms <= 0 {
            return None;
        }
        Some(self.timed_tokens as f64 * 1000. / self.timed_ms as f64)
    }
    fn avg_ttft(&self) -> Option<f64> {
        if self.ttft_count <= 0 {
            return None;
        }
        Some(self.ttft_sum as f64 / self.ttft_count as f64)
    }
}

#[derive(Clone, Copy)]
enum Dimension {
    Project,
    Model,
    Folder,
}
#[derive(Default)]
struct Group {
    totals: Totals,
    sessions: HashSet<String>,
    item: TokenStatsBreakdownItem,
}
type Groups = HashMap<String, Group>;
fn add_group(groups: &mut Groups, dim: Dimension, e: &Fact) {
    let (key, label) = match dim {
        Dimension::Project => (e.project.as_str(), e.project_name.as_str()),
        Dimension::Model => (e.model.as_str(), e.model.as_str()),
        Dimension::Folder => (
            e.folder.as_deref().unwrap_or(COORDINATOR),
            e.alias
                .as_deref()
                .or(e.path.as_deref())
                .unwrap_or(COORDINATOR_LABEL),
        ),
    };
    let group = groups.entry(key.into()).or_default();
    group.totals.add(e);
    group.sessions.insert(e.session.clone());
    group.item.label = label.into();
    match dim {
        Dimension::Folder if e.folder.is_some() => {
            group.item.folder_id = e.folder.clone();
            group.item.folder_path = e.path.clone();
            group.item.subtitle = e.path.clone();
            group.item.node_host = Some(e.host.clone());
            group.item.project_id = Some(e.project.clone());
            group.item.project_name = Some(e.project_name.clone());
        }
        Dimension::Model => group.item.subtitle = e.provider.clone(),
        Dimension::Project => {
            group.item.project_id = Some(e.project.clone());
            group.item.project_name = Some(e.project_name.clone());
        }
        _ => {}
    }
}
fn breakdown(groups: Groups, total: i128) -> Vec<TokenStatsBreakdownItem> {
    let mut result: Vec<_> = groups
        .into_iter()
        .map(|(key, g)| {
            let n = &g.totals;
            TokenStatsBreakdownItem {
                key,
                counts: n.counts.clone(),
                event_count: n.events,
                session_count: g.sessions.len() as i64,
                avg_output_tokens_per_sec: n.avg_speed(),
                share_percent: if total > 0 {
                    100. * n.raw_total as f64 / total as f64
                } else {
                    0.
                },
                ..g.item
            }
        })
        .collect();
    result.sort_by(|a, b| {
        b.counts
            .total_tokens
            .cmp(&a.counts.total_tokens)
            .then(a.key.cmp(&b.key))
    });
    result
}

fn range_bound(value: Option<&str>, name: &str) -> Result<Option<DateTime<FixedOffset>>> {
    value
        .map(|s| {
            DateTime::parse_from_rfc3339(s).with_context(|| {
                format!("Invalid {name} time (expected ISO-8601 with timezone): {s}")
            })
        })
        .transpose()
}

fn filter_options(c: &Connection) -> Result<GlobalTokenStatsFilterOptions> {
    // MAX(rowid) selects the most recently recorded snapshot for each deleted entity.
    let query = |sql: &str| -> Result<Vec<TokenStatsFilterOption>> {
        let mut stmt = c.prepare(sql)?;
        let rows = stmt.query_map([], |r| {
            Ok(TokenStatsFilterOption {
                value: r.get(0)?,
                label: r.get(1)?,
                subtitle: r.get(2)?,
                project_id: r.get(3)?,
                folder_path: r.get(4)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    };
    let projects = query("SELECT id,doc->>'name' AS label,NULL,NULL,NULL FROM projects UNION ALL
        SELECT project_id,project_name,NULL,NULL,NULL FROM (SELECT project_id,project_name,max(rowid) FROM token_usage_events GROUP BY project_id) h
        WHERE NOT EXISTS(SELECT 1 FROM projects WHERE id=h.project_id) ORDER BY label,1")?;
    let models =
        query("SELECT DISTINCT model,model,NULL,NULL,NULL FROM token_usage_events ORDER BY model")?;
    let mut folders = query("SELECT id,alias AS label,doc->>'path',project,doc->>'path' FROM folders UNION ALL
        SELECT folder_id,coalesce(folder_alias,folder_path,folder_id),folder_path,project_id,folder_path
        FROM (SELECT folder_id,folder_alias,folder_path,project_id,max(rowid) FROM token_usage_events WHERE folder_id IS NOT NULL GROUP BY folder_id) h
        WHERE NOT EXISTS(SELECT 1 FROM folders WHERE id=h.folder_id) ORDER BY label,1")?;
    let has_coordinator: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE folder IS NULL)
             OR EXISTS(SELECT 1 FROM token_usage_events WHERE folder_id IS NULL)",
        [],
        |row| row.get(0),
    )?;
    if has_coordinator {
        folders.insert(
            0,
            TokenStatsFilterOption {
                value: COORDINATOR.into(),
                label: COORDINATOR_LABEL.into(),
                ..Default::default()
            },
        );
    }
    Ok(GlobalTokenStatsFilterOptions {
        projects,
        models,
        folders,
    })
}

fn bucket(
    at_ms: i64,
    granularity: TokenStatsTimeGranularity,
    tz: &TimeZone,
    show_offset: bool,
) -> Result<(Timestamp, String)> {
    let local = Timestamp::from_millisecond(at_ms)?.to_zoned_datetime(tz.clone());
    let (start, format) = match granularity {
        TokenStatsTimeGranularity::Hour => {
            let offset = local.offset();
            let hour = local.date().at(local.hour(), 0, 0, 0);
            let candidate = offset.to_timestamp(hour)?;
            let start = if tz.to_offset(candidate) == offset {
                candidate
            } else {
                // A partial hour starts at the transition. preceding() is exclusive,
                // so include the event itself when it lands exactly on the boundary.
                let after = local
                    .timestamp()
                    .checked_add(std::time::Duration::from_nanos(1))?;
                tz.preceding(after)
                    .next()
                    .context("No time zone transition at the start of the partial hour")?
                    .timestamp()
            };
            (
                start.to_zoned_datetime(tz.clone()),
                if show_offset {
                    "%Y-%m-%d %H:00 %:z"
                } else {
                    "%Y-%m-%d %H:00"
                },
            )
        }
        TokenStatsTimeGranularity::Day => (local.start_of_day()?, "%Y-%m-%d"),
        TokenStatsTimeGranularity::Month => (
            local
                .date()
                .first_of_month()
                .to_zoned_datetime(tz.clone())?
                .start_of_day()?,
            "%Y-%m",
        ),
    };
    Ok((start.timestamp(), start.strftime(format).to_string()))
}

impl Db {
    #[cfg(test)]
    pub fn session_token_stats(&self, id: &str) -> Result<SessionTokenStats> {
        Ok(self.session_token_stats_with_snapshot_meta(id)?.0)
    }

    pub fn session_token_stats_with_snapshot_meta(
        &self,
        id: &str,
    ) -> Result<(SessionTokenStats, Option<ContextSnapshotMeta>)> {
        let snapshot = self.get_context_snapshot_with_meta(id)?;
        let snapshot_meta = snapshot.as_ref().map(|(_, meta)| *meta);
        let c = self.0.lock();
        ensure!(
            c.query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1)",
                [id],
                |r| r.get::<_, bool>(0)
            )?,
            "Session not found: {id}"
        );
        let mut direct = Totals::default();
        let mut children = Totals::default();
        let mut models = Groups::new();
        let mut last_updated = None;
        let sql = format!("{SELECT}{FROM} WHERE e.root_session_id=?1 OR e.session_id IN (WITH RECURSIVE branch(id) AS (SELECT ?1 UNION SELECT s.id FROM sessions s JOIN branch ON s.parent=branch.id WHERE s.doc->>'scope'='subagent') SELECT id FROM branch) ORDER BY e.created_at_ms,e.rowid");
        let mut stmt = c.prepare(&sql)?;
        for row in stmt.query_map([id], Fact::read)? {
            let e = row?;
            if e.session == id {
                direct.add(&e);
            } else {
                children.add(&e);
            }
            add_group(&mut models, Dimension::Model, &e);
            last_updated = Some(e.at_ms);
        }
        let mut total = direct.counts.clone();
        total.add(&children.counts);
        // TOTAL uses a float accumulator and cannot overflow SQLite's signed SUM.
        // Integers below the display cap are exactly representable.
        let tool_ms: f64 = c.query_row(
            "SELECT TOTAL(duration_ms) FROM tool_execution_durations WHERE session_id=?1",
            [id],
            |r| r.get(0),
        )?;
        Ok((
            SessionTokenStats {
                model_duration_ms: direct.model_duration_ms.min(i128::from(MAX_SAFE_INT)) as i64,
                tool_duration_ms: (tool_ms as i64).clamp(0, MAX_SAFE_INT),
                context_usage: snapshot.map(|(context, _)| context),
                session_id: id.into(),
                direct_response_count: direct.responses,
                subagent_response_count: children.responses,
                total_response_count: (direct.responses + children.responses).min(MAX_SAFE_INT),
                avg_output_tokens_per_sec: direct.avg_speed(),
                avg_ttft_ms: direct.avg_ttft(),
                last_output_tokens_per_sec: direct.last,
                peak_output_tokens_per_sec: direct.peak,
                total_duration_ms: direct.timed_ms.min(i128::from(MAX_SAFE_INT)) as i64,
                by_model: breakdown(models, direct.raw_total + children.raw_total),
                last_updated_at: last_updated
                    .and_then(DateTime::<Utc>::from_timestamp_millis)
                    .map(|t| t.to_rfc3339_opts(SecondsFormat::Millis, true)),
                total,
                direct: direct.counts,
                subagents: children.counts,
            },
            snapshot_meta,
        ))
    }

    pub fn global_token_stats(
        &self,
        query: GlobalTokenStatsQuery,
    ) -> Result<GlobalTokenStatsResponse> {
        let from = range_bound(query.from.as_deref(), "from")?;
        let to = range_bound(query.to.as_deref(), "to")?;
        ensure!(
            from.zip(to).is_none_or(|(l, r)| l <= r),
            "from must be at or before to"
        );
        // Round the lower bound up for millisecond-resolution facts.
        let lo = from
            .map(|t| t.timestamp_millis() + i64::from(t.timestamp_subsec_nanos() % 1_000_000 != 0));
        let hi = to.map(|t| t.timestamp_millis());
        let zone_name = query.time_zone.as_deref().filter(|name| !name.is_empty());
        let tz = match zone_name {
            Some(name) => {
                TimeZone::get(name).with_context(|| format!("Invalid IANA time zone: {name}"))?
            }
            None => TimeZone::fixed(Offset::from_seconds(
                (query.utc_offset_minutes.unwrap_or(0).clamp(-720, 840) * 60) as i32,
            )?),
        };
        let mut conn = self.0.lock();
        let tx = conn.transaction()?;
        let mut conditions = Vec::new();
        let mut args: Vec<Value> = Vec::new();
        for (col, val) in [
            ("e.project_id", query.project_id),
            ("e.model", query.model),
            ("e.folder_id", query.folder_id),
        ] {
            if let Some(v) = val {
                if col == "e.folder_id" && v == COORDINATOR {
                    conditions.push("e.folder_id IS NULL".into());
                } else {
                    conditions.push(format!("{col}=?"));
                    args.push(v.into());
                }
            }
        }
        if let Some(path) = query.folder_path.filter(|s| !s.is_empty()) {
            args.push(path.to_lowercase().into());
            let i = args.len();
            conditions.push(format!(
                "(instr(unicode_lower(e.folder_path),?{i})>0 OR instr(unicode_lower(f.doc->>'path'),?{i})>0)"
            ));
        }
        for (cond, value) in [("e.created_at_ms>=?", lo), ("e.created_at_ms<=?", hi)] {
            if let Some(v) = value {
                conditions.push(cond.into());
                args.push(v.into());
            }
        }
        let mut source = FROM.to_owned();
        if !conditions.is_empty() {
            source += " WHERE ";
            source += &conditions.join(" AND ");
        }
        let granularity = match query.granularity {
            Some(g) => g,
            None => {
                let (min, max): (Option<i64>, Option<i64>) = tx.query_row(
                    &format!("SELECT min(e.created_at_ms),max(e.created_at_ms){source}"),
                    params_from_iter(&args),
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                let span = lo
                    .or(min)
                    .zip(hi.or(max))
                    .map_or(0, |(a, b)| b.saturating_sub(a));
                if span <= 48 * 3_600_000 {
                    TokenStatsTimeGranularity::Hour
                } else if span <= 90 * 86_400_000 {
                    TokenStatsTimeGranularity::Day
                } else {
                    TokenStatsTimeGranularity::Month
                }
            }
        };
        let mut totals = Totals::default();
        let mut sessions = HashSet::new();
        let (mut projects, mut models, mut folders) = (Groups::new(), Groups::new(), Groups::new());
        let mut buckets = BTreeMap::new();
        let mut stmt = tx.prepare(&format!(
            "{SELECT}{source} ORDER BY e.created_at_ms,e.rowid"
        ))?;
        for row in stmt.query_map(params_from_iter(&args), Fact::read)? {
            let e = row?;
            totals.add(&e);
            sessions.insert(e.session.clone());
            add_group(&mut projects, Dimension::Project, &e);
            add_group(&mut models, Dimension::Model, &e);
            add_group(&mut folders, Dimension::Folder, &e);
            let (start, label) = bucket(e.at_ms, granularity, &tz, zone_name.is_some())?;
            buckets
                .entry(start)
                .or_insert_with(|| (label, Totals::default()))
                .1
                .add(&e);
        }
        let timeline = buckets
            .into_iter()
            .map(|(start, (label, b)): (Timestamp, _)| TokenStatsTimeBucket {
                bucket_start: format!("{start:.3}"),
                label,
                avg_output_tokens_per_sec: b.avg_speed(),
                event_count: b.events,
                counts: b.counts,
            })
            .collect();
        let sum = totals.raw_total;
        Ok(GlobalTokenStatsResponse {
            summary: GlobalTokenStatsSummary {
                event_count: totals.events,
                session_count: sessions.len() as i64,
                project_count: projects.len() as i64,
                model_count: models.len() as i64,
                folder_count: folders.len() as i64,
                avg_output_tokens_per_sec: totals.avg_speed(),
                avg_ttft_ms: totals.avg_ttft(),
                counts: totals.counts,
            },
            by_project: breakdown(projects, sum),
            by_model: breakdown(models, sum),
            by_folder: breakdown(folders, sum),
            timeline,
            granularity,
            filter_options: filter_options(&tx)?,
        })
    }
}
