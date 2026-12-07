use super::*;
use chrono::{DateTime, SecondsFormat};
use tempfile::tempdir;

const TIME: &str = "2026-01-31T16:10:00.000Z";
const COORD: &str = "__project_coordinator__";
const OLD_FOLDER_PATH: &str = if cfg!(windows) {
    "C:/dev/Old_API"
} else {
    "/dev/Old_API"
};
const NEW_FOLDER_PATH: &str = if cfg!(windows) {
    "C:/dev/New_API"
} else {
    "/dev/New_API"
};

fn id(v: &Value) -> &str {
    v["id"].as_str().unwrap()
}
fn database_project(db: &Db, name: &str) -> Result<Value> {
    db.project(None, &json!({"name":name}), &ApprovalMode::Auto)
}
fn folder(db: &Db, project: &Value) -> Result<Value> {
    db.folder(
        None,
        &json!({"projectId":id(project),"alias":"api","path":OLD_FOLDER_PATH,"locationType":"local"}),
    )
}
fn session(
    core: &Core,
    project: &Value,
    folder: Option<&Value>,
    parent: Option<&Value>,
) -> Result<Value> {
    let scope = if parent.is_some() {
        "subagent"
    } else if folder.is_some() {
        "folder"
    } else {
        "project"
    };
    let s = core.db.session(
        &json!({"scope":scope,"projectId":id(project),"folderId":folder.map(id)}),
        parent.map(id),
    )?;
    core.bindings.lock().insert(
        id(&s).into(),
        Binding {
            owner: Weak::new(),
            runtime_skills_gen: Some(1),
            runtime_mcp_gen: Some(1),
            live_messages: LiveMessages::default(),
            history_digest: HistoryDigest::new(""),
            retiring: false,
            retire_error: false,
            read_only: false,
            generation: "peer".into(),
            project: id(project).into(),
            active_turn: None,
            latest_turn: 0,
            policy_unconfirmed: false,
            smart_approval_model_gen: 1,
            busy: false,
            turn_lock: None,
            prompt_admission: Weak::new(),
            closing: false,
            notification_turn: None,
            deferred_abort_notification: None,
            unambiguous_side_context: None,
            known_side_contexts: HashSet::new(),
        },
    );
    Ok(s)
}
fn assistant(key: &str, at: &str, output: i64) -> Value {
    json!({"type":"message","id":key,"timestamp":at,"message":{"role":"assistant","content":"done","provider":"test","model":"alias",
        "responseModel":"actual","usage":{"input":10,"output":output,"reasoning":2,"cacheRead":4,"cacheWrite":1,"cost":{"total":0.125}}}})
}
fn append(core: &Core, s: &Value, entries: &[Value]) -> Result<()> {
    core.incoming("peer","event.jsonlAppend",json!({"sessionId":id(s),"lines":entries.iter().map(Value::to_string).collect::<Vec<_>>() }))?;
    Ok(())
}
fn end(
    core: &Core,
    s: &Value,
    entry: &Value,
    duration: i64,
    ttft: i64,
    generation: Option<i64>,
) -> Result<()> {
    core.incoming(
        "peer",
        "event.session",
        end_params(s, entry, duration, ttft, generation),
    )?;
    Ok(())
}
fn end_params(
    s: &Value,
    entry: &Value,
    duration: i64,
    ttft: i64,
    generation: Option<i64>,
) -> Value {
    let mut usage = MessageTokenUsage::from_pi(&entry["message"]).unwrap();
    usage.duration_ms = Some(duration);
    usage.ttft_ms = Some(ttft);
    usage.generation_duration_ms = generation;
    json!({"sessionId":id(s),"rootSessionId":"ignored","timestamp":entry["timestamp"],
        "payload":{"kind":"message_end","messageId":format!("live-{}",id(entry)),"text":"done","usage":usage,
            "entryId":entry["id"],"assistantTimestampMs":entry["message"]["timestamp"]}})
}
fn global(core: &Core, q: Value) -> Result<GlobalTokenStatsResponse> {
    core.db.global_token_stats(serde_json::from_value(q)?)
}

#[test]
fn upgrades_and_backfills_every_pi_source_exactly_once() -> Result<()> {
    let dir = tempdir()?;
    let sid;
    {
        let db = Db::open(&dir.path().join("marisa.db"))?;
        // Model the database of a release predating token stats.
        db.0.lock().execute_batch("DROP TABLE token_usage_events")?;
        let project = database_project(&db, "Legacy")?;
        let s = db.session(&json!({"projectId":id(&project),"scope":"project"}), None)?;
        sid = id(&s).to_owned();
        let store = SessionStore::new(dir.path())?;
        let damaged = db.session(&json!({"projectId":id(&project),"scope":"project"}), None)?;
        std::fs::write(
            dir.path()
                .join("sessions")
                .join(format!("{}.jsonl", id(&damaged))),
            [0xff, b'\n'],
        )?;
        store.append(&sid, &[json!({"type":"session","id":"header"}).to_string()])?;
        let mut msg = assistant("a", TIME, 5);
        msg["message"]["durationMs"] = json!(200);
        let lines = [
            msg,
            json!({"id":"u","type":"usage","provider":"test","model":"test/full","usage":{"totalTokens":9}}),
            json!({"type":"compaction","usage":{"input":3}}),
            json!({"type":"branch_summary","usage":{"input":4}}),
            json!({"type":"message","message":{"role":"toolResult","usage":{"output":3}}}),
            json!({"type":"message","message":{"role":"user","usage":{"input":999}}}),
            json!({"type":"message","message":{"role":"assistant","content":"legacy"}}),
        ];
        store.append(
            &sid,
            &lines.iter().map(Value::to_string).collect::<Vec<_>>(),
        )?;
    }
    for _ in 0..2 {
        let core = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let r = global(&core, json!({}))?;
        assert_eq!(
            r.summary.counts,
            TokenUsageCounts {
                input_tokens: 17,
                output_tokens: 8,
                cache_read_tokens: 4,
                cache_write_tokens: 1,
                reasoning_tokens: 2,
                total_tokens: 39,
                cost_usd: 0.125
            }
        );
        assert_eq!(r.summary.event_count, 5);
        assert_eq!(r.summary.avg_output_tokens_per_sec, Some(25.));
        assert_eq!(
            r.by_model
                .iter()
                .map(|v| (&*v.key, v.counts.total_tokens))
                .collect::<Vec<_>>(),
            [("test/actual", 20), ("unknown", 10), ("test/full", 9)]
        );
        let rows = core.db.0.lock();
        let mut q =
            rows.prepare("SELECT source,entry_id,id FROM token_usage_events ORDER BY rowid")?;
        let rows = q
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            rows.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(),
            [
                "assistant_message",
                "usage_entry",
                "compaction",
                "branch_summary",
                "tool_result"
            ]
        );
        assert!(rows[2].2.starts_with(&format!("anon:{sid}:")));
        assert_eq!(rows[2].1, None);
        let messages = core.history.messages(&sid)?;
        assert_eq!(
            messages[0].usage.as_ref().unwrap().output_tokens_per_sec,
            Some(25.)
        );
        assert!(json!(messages.last().unwrap()).get("usage").is_none());
    }
    Ok(())
}

#[test]
fn correlates_both_arrival_orders_with_history_and_weighted_session_speed() -> Result<()> {
    let dir = tempdir()?;
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(move |name, p| {
            if name == "marisa://token-usage-updated" {
                sink.lock().push(p);
            }
            Ok(())
        }),
    )?;
    let p = database_project(&core.db, "Project")?;
    let f = folder(&core.db, &p)?;
    let root = session(&core, &p, None, None)?;
    let sub = session(&core, &p, Some(&f), Some(&root))?;
    let own = session(&core, &p, Some(&f), None)?;
    // Equal timestamps exercise the rowid tiebreak. Second reply falls back to duration.
    let first = assistant("first", TIME, 20);
    let mut second = assistant("second", TIME, 40);
    second["message"]["durationMs"] = json!(2000);
    end(&core, &root, &first, 900, 200, Some(500))?;
    assert!(events.lock().is_empty());
    append(&core, &root, &[first.clone(), second.clone()])?;
    end(&core, &root, &second, 999, 300, Some(20))?;
    end(&core, &root, &second, 999, 300, Some(20))?;
    append(&core, &root, &[first.clone(), second.clone()])?;
    assert_eq!(events.lock().len(), 2);
    assert_eq!(
        events.lock()[0],
        json!({"sessionId":id(&root),"rootSessionId":id(&root),"projectId":id(&p),"folderId":null})
    );
    let mut messages = core.history.messages(id(&root))?;
    core.db.enrich_messages(id(&root), &mut messages)?;
    let a = messages[0].usage.as_ref().unwrap();
    assert_eq!(
        (
            a.ttft_ms,
            a.generation_duration_ms,
            a.duration_ms,
            a.output_tokens_per_sec
        ),
        (Some(200), Some(500), Some(900), Some(40.))
    );
    let b = messages[1].usage.as_ref().unwrap();
    assert_eq!(
        (
            b.ttft_ms,
            b.generation_duration_ms,
            b.duration_ms,
            b.output_tokens_per_sec
        ),
        (Some(300), None, Some(2000), Some(20.))
    );
    let mut child = assistant("first", TIME, 15);
    child["message"]["responseModel"] = json!("other");
    append(&core, &sub, &[child.clone()])?;
    append(&core, &own, &[child])?;
    let stats = core.db.session_token_stats(id(&root))?;
    assert_eq!(
        (
            stats.direct.total_tokens,
            stats.subagents.total_tokens,
            stats.total.total_tokens
        ),
        (90, 30, 120)
    );
    assert_eq!(
        (
            stats.direct_response_count,
            stats.subagent_response_count,
            stats.total_response_count
        ),
        (2, 1, 3)
    );
    assert_eq!(
        (
            stats.avg_output_tokens_per_sec,
            stats.last_output_tokens_per_sec,
            stats.peak_output_tokens_per_sec,
            stats.avg_ttft_ms
        ),
        (Some(24.), Some(20.), Some(40.), Some(250.))
    );
    assert_eq!(stats.by_model[0].share_percent, 75.);
    assert_eq!(stats.total_duration_ms, 2500);
    let solo = core.db.session_token_stats(id(&own))?;
    assert_eq!(
        (
            solo.direct.total_tokens,
            solo.total_response_count,
            solo.avg_output_tokens_per_sec
        ),
        (30, 1, None)
    );
    assert!(core.db.session_token_stats("missing").is_err());
    end(&core, &own, &assistant("pending", TIME, 100), 101, 99, None)?;
    assert!(core.pending_timings.lock().contains_key(id(&own)));
    core.release(id(&own));
    assert!(!core.pending_timings.lock().contains_key(id(&own)));
    Ok(())
}

#[test]
fn global_filters_snapshots_and_local_bucket_boundaries() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let p = database_project(&core.db, "First")?;
    let other = database_project(&core.db, "Other")?;
    let empty = database_project(&core.db, "Empty")?;
    let _unused = folder(&core.db, &empty)?;
    let f = folder(&core.db, &p)?;
    let s = session(&core, &p, Some(&f), None)?;
    let root = session(&core, &other, None, None)?;
    let mut msg = assistant("a", TIME, 5);
    msg["message"]["durationMs"] = json!(200);
    append(&core, &s, &[msg])?;
    let prev = "2026-01-31T15:59:59.999Z";
    let mut prev_msg = assistant("b", prev, 15);
    prev_msg["message"]["responseModel"] = json!("other");
    append(&core, &root, &[prev_msg])?;
    let all = global(&core, json!({}))?;
    assert_eq!(
        (
            all.summary.counts.total_tokens,
            all.summary.event_count,
            all.summary.session_count,
            all.summary.project_count,
            all.summary.model_count
        ),
        (50, 2, 2, 2, 2)
    );
    assert_eq!(all.by_project[0].key, id(&other));
    assert_eq!(all.by_project[0].share_percent, 60.);
    assert_eq!(all.by_folder[0].key, COORD);
    assert_eq!(all.by_folder[0].label, "项目主协调（无目录）");
    let filtered = global(
        &core,
        json!({"projectId":id(&p),"model":"test/actual","folderId":id(&f),"folderPath":"DEV/old_","from":TIME,"to":TIME}),
    )?;
    assert_eq!(filtered.summary.counts.total_tokens, 20);
    assert_eq!(filtered.filter_options.projects.len(), 3);
    assert_eq!(filtered.filter_options.models.len(), 2);
    assert_eq!(filtered.filter_options.folders.len(), 3);
    assert_eq!(
        global(&core, json!({"folderId":COORD}))?
            .summary
            .counts
            .total_tokens,
        30
    );
    assert!(
        global(&core, json!({"projectId":id(&other),"folderId":id(&f)}))?
            .timeline
            .is_empty()
    );
    assert!(global(&core, json!({"from":"2026-01-31T16:10:00.0001Z"}))?
        .timeline
        .is_empty());
    assert_eq!(
        global(&core, json!({"to":prev}))?
            .summary
            .counts
            .total_tokens,
        30
    );
    assert!(global(&core, json!({"from":"yesterday"})).is_err());
    assert!(global(&core, json!({"to":"bad"})).is_err());
    assert!(global(&core, json!({"from":TIME,"to":prev})).is_err());
    for (g, starts, labels) in [
        (
            "hour",
            ["2026-01-31T15:00:00.000Z", "2026-01-31T16:00:00.000Z"],
            ["2026-01-31 23:00", "2026-02-01 00:00"],
        ),
        (
            "day",
            ["2026-01-30T16:00:00.000Z", "2026-01-31T16:00:00.000Z"],
            ["2026-01-31", "2026-02-01"],
        ),
        (
            "month",
            ["2025-12-31T16:00:00.000Z", "2026-01-31T16:00:00.000Z"],
            ["2026-01", "2026-02"],
        ),
    ] {
        let r = global(&core, json!({"utcOffsetMinutes":480,"granularity":g}))?;
        assert_eq!(
            r.timeline
                .iter()
                .map(|t| t.bucket_start.as_str())
                .collect::<Vec<_>>(),
            starts
        );
        assert_eq!(
            r.timeline
                .iter()
                .map(|t| t.label.as_str())
                .collect::<Vec<_>>(),
            labels
        );
        assert_eq!(
            r.timeline
                .iter()
                .map(|t| t.counts.total_tokens)
                .collect::<Vec<_>>(),
            [30, 20]
        );
    }
    for (offset, clamped) in [(1000, 840), (-1000, -720)] {
        assert_eq!(
            global(
                &core,
                json!({"utcOffsetMinutes":offset,"granularity":"day"})
            )?
            .timeline,
            global(
                &core,
                json!({"utcOffsetMinutes":clamped,"granularity":"day"})
            )?
            .timeline
        );
    }
    let until = DateTime::parse_from_rfc3339(TIME)?.to_utc();
    for (hours, g) in [(48, "hour"), (49, "day"), (2160, "day"), (2161, "month")] {
        let from = until - chrono::Duration::hours(hours);
        let r = global(
            &core,
            json!({"from":from.to_rfc3339_opts(SecondsFormat::Millis,true),"to":TIME}),
        )?;
        assert_eq!(json!(r.granularity), g);
    }
    core.db.delete(Sessions, id(&s))?;
    core.db.project(
        Some(id(&p)),
        &json!({"name":"Renamed"}),
        &ApprovalMode::Auto,
    )?;
    core.db.folder(
        Some(id(&f)),
        &json!({"path":NEW_FOLDER_PATH,"alias":"new alias"}),
    )?;
    for path in ["old_api", "NEW_api"] {
        let r = global(&core, json!({"folderPath":path}))?;
        assert_eq!(r.summary.counts.total_tokens, 20);
        assert_eq!(r.by_project[0].label, "Renamed");
        assert_eq!(r.by_folder[0].label, "new alias");
        assert_eq!(r.by_folder[0].folder_path.as_deref(), Some(NEW_FOLDER_PATH));
    }
    core.db.delete(Folders, id(&f))?;
    core.db.delete(Projects, id(&p))?;
    let r = global(&core, json!({"projectId":id(&p)}))?;
    assert_eq!(r.summary.counts.total_tokens, 20);
    assert_eq!(r.by_project[0].label, "First");
    assert_eq!(r.by_folder[0].label, "api");
    assert_eq!(r.by_folder[0].folder_path.as_deref(), Some(OLD_FOLDER_PATH));
    assert!(r
        .filter_options
        .projects
        .iter()
        .any(|o| o.value == id(&p) && o.label == "First"));
    assert!(r
        .filter_options
        .folders
        .iter()
        .any(|o| o.value == id(&f) && o.label == "api"));
    Ok(())
}

#[test]
fn pending_equal_output_counts_follow_fifo_and_idless_history_keeps_line_keys() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = database_project(&core.db, "FIFO")?;
    let s = session(&core, &project, None, None)?;
    let a = assistant("a", TIME, 10);
    let b = assistant("b", TIME, 10);
    for (entry, duration, ttft) in [(&a, 500, 100), (&b, 900, 300)] {
        let mut p = end_params(&s, entry, duration, ttft, Some(duration - ttft));
        p["payload"].as_object_mut().unwrap().remove("entryId");
        core.incoming("peer", "event.session", p)?;
    }
    append(&core, &s, &[json!({"type":"session"})])?;
    let mut entries = vec![a, b];
    for entry in &mut entries {
        entry.as_object_mut().unwrap().remove("id");
    }
    append(&core, &s, &entries)?;
    append(&core, &s, &entries)?;
    assert_eq!(core.db.session_token_stats(id(&s))?.total_response_count, 2);
    core.db.backfill_usage(&core.history)?;
    let mut messages = core.history.messages(id(&s))?;
    core.db.enrich_messages(id(&s), &mut messages)?;
    assert_eq!(messages[0].id, "line-1");
    assert_eq!(messages[1].id, "line-2");
    assert_eq!(messages[0].usage.as_ref().unwrap().ttft_ms, Some(100));
    assert_eq!(messages[1].usage.as_ref().unwrap().ttft_ms, Some(300));
    assert_eq!(core.db.session_token_stats(id(&s))?.total_response_count, 2);
    assert!(!core.pending_timings.lock().contains_key(id(&s)));
    Ok(())
}

#[test]
fn idless_usage_deduplicates_replays_by_batch_and_original_line_position() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = database_project(&core.db, "Batch replay")?;
    let s = session(&core, &project, None, None)?;
    let entry = json!({"type":"usage","usage":{"output":10}}).to_string();
    let lines = [json!({"type":"session"}).to_string(), entry.clone(), entry];
    for (batch, expected) in [("first", 2), ("first", 2), ("second", 4)] {
        core.incoming(
            "peer",
            "event.jsonlAppend",
            json!({"sessionId":id(&s),"batchId":batch,"lines":lines}),
        )?;
        assert_eq!(global(&core, json!({}))?.summary.event_count, expected);
    }
    core.db.backfill_usage(&core.history)?;
    let conn = core.db.0.lock();
    let mut stmt = conn.prepare("SELECT id FROM token_usage_events ORDER BY rowid")?;
    let keys = stmt
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    assert_eq!(
        keys,
        ["first:1", "first:2", "second:1", "second:2"].map(|key| format!("{}:batch:{key}", id(&s)))
    );
    Ok(())
}

#[test]
fn backfill_skips_unreadable_sessions_failed_inserts_and_malformed_lines() -> Result<()> {
    let dir = tempdir()?;
    let store = SessionStore::new(dir.path())?;
    {
        let db = Db::open(&dir.path().join("marisa.db"))?;
        let project = database_project(&db, "Legacy")?;
        let make_session =
            || db.session(&json!({"projectId":id(&project),"scope":"project"}), None);
        let unreadable = make_session()?;
        let path = |s: &Value| dir.path().join("sessions").join(format!("{}.jsonl", id(s)));
        // A directory yields a read error even when the test runs as root.
        std::fs::create_dir(path(&unreadable))?;
        let rejected = make_session()?;
        store.append(id(&rejected), &[assistant("reject", TIME, 70).to_string()])?;
        let healthy = make_session()?;
        std::fs::write(
            path(&healthy),
            format!(
                "{}\nnot-json\n{}\n",
                assistant("one", TIME, 10),
                assistant("two", TIME, 20)
            ),
        )?;
        db.0.lock().execute_batch("ALTER TABLE token_usage_events DROP COLUMN assistant_timestamp_ms;
            CREATE TRIGGER reject_entry BEFORE INSERT ON token_usage_events WHEN NEW.entry_id='reject'
            BEGIN SELECT RAISE(ABORT,'test failure'); END;")?;
    }
    let core = Core::new_with_version(
        dir.path().into(),
        dir.path().into(),
        "0.1.1".into(),
        Arc::new(|_, _| Ok(())),
        None,
    )?;
    let stats = global(&core, json!({}))?;
    assert_eq!(
        (
            stats.summary.event_count,
            stats.summary.counts.output_tokens
        ),
        (2, 30)
    );
    Ok(())
}

#[tokio::test]
async fn stats_write_failures_preserve_history_stream_delivery_and_rpc() -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let dir = tempdir()?;
    let (send, mut delivered) = tokio::sync::mpsc::unbounded_channel();
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(move |name, p| {
            if name == "marisa://session-stream" {
                send.send(p)?;
            }
            Ok(())
        }),
    )?;
    let project = database_project(&core.db, "Failed index")?;
    let session = session(&core, &project, None, None)?;
    let old = assistant("existing", TIME, 10);
    let new = assistant("new", TIME, 20);
    append(&core, &session, std::slice::from_ref(&old))?;
    core.db.0.lock().execute_batch("
        CREATE TRIGGER no_insert BEFORE INSERT ON token_usage_events BEGIN SELECT RAISE(ABORT,'insert failed'); END;
        CREATE TRIGGER no_update BEFORE UPDATE ON token_usage_events BEGIN SELECT RAISE(ABORT,'update failed'); END;")?;
    let (desktop, mut runtime) = tokio::io::duplex(8192);
    let (r, w) = tokio::io::split(desktop);
    let peer = Peer::spawn(r, w, core.handler("peer".into(), false));
    let mut completion = end_params(&session, &old, 200, 100, None);
    completion["payload"]["usage"]["inputTokens"] = json!(u64::MAX);
    for (method, params) in [
        (
            "event.jsonlAppend",
            json!({"sessionId":id(&session),"lines":[new.to_string()]}),
        ),
        ("event.session", completion),
        (
            "event.session",
            json!({"sessionId":id(&session),"rootSessionId":id(&session),"timestamp":TIME,
            "payload":{"kind":"text_delta","messageId":"next","delta":"still connected"}}),
        ),
    ] {
        let frame = json!({"jsonrpc":"2.0","method":method,"params":params});
        runtime.write_all(format!("{frame}\n").as_bytes()).await?;
    }
    for kind in ["message_end", "text_delta"] {
        let event = tokio::time::timeout(std::time::Duration::from_secs(3), delivered.recv())
            .await?
            .unwrap();
        assert_eq!(event["payload"]["kind"], kind);
        if kind == "message_end" {
            assert_eq!(
                event["payload"]["usage"]["inputTokens"],
                token_usage::MAX_SAFE_INT
            );
        }
    }
    assert!(peer.alive());
    assert_eq!(
        core.history.lines(id(&session))?,
        [old.to_string(), new.to_string()]
    );
    let stats = core.db.session_token_stats(id(&session))?;
    assert_eq!((stats.total_response_count, stats.avg_ttft_ms), (1, None));
    Ok(())
}

#[test]
fn timing_waits_for_exact_reply_despite_identical_recent_usage() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let p = database_project(&core.db, "Timing")?;
    let s = session(&core, &p, None, None)?;
    let ts = DateTime::parse_from_rfc3339(TIME)?.timestamp_millis();
    let mut old = assistant("old", TIME, 10);
    old["message"]["timestamp"] = json!(ts);
    core.history.append(id(&s), &[old.to_string()])?;
    core.db.backfill_usage(&core.history)?;
    let mut new = assistant("new", "2026-01-31T16:10:03.000Z", 10);
    new["message"]["timestamp"] = json!(ts + 3000);
    let mut event = end_params(&s, &new, 200, 80, None);
    event["payload"].as_object_mut().unwrap().remove("entryId");
    core.incoming("peer", "event.session", event)?;
    assert_eq!(core.db.session_token_stats(id(&s))?.avg_ttft_ms, None);
    append(&core, &s, std::slice::from_ref(&new))?;
    let mut messages = core.history.messages(id(&s))?;
    core.db.enrich_messages(id(&s), &mut messages)?;
    assert_eq!(messages[0].usage.as_ref().unwrap().ttft_ms, None);
    assert_eq!(messages[1].usage.as_ref().unwrap().ttft_ms, Some(80));
    // With both keys present, the entry ID takes priority, even if the timestamp collides.
    let mut collision = assistant("collision", TIME, 10);
    collision["message"]["timestamp"] = json!(ts);
    end(&core, &s, &collision, 400, 190, None)?;
    append(&core, &s, &[collision])?;
    let mut messages = core.history.messages(id(&s))?;
    core.db.enrich_messages(id(&s), &mut messages)?;
    assert_eq!(messages[0].usage.as_ref().unwrap().ttft_ms, None);
    assert_eq!(messages[2].usage.as_ref().unwrap().ttft_ms, Some(190));
    Ok(())
}

#[test]
fn message_persisted_requires_an_appended_assistant_and_accepts_legacy_timing() -> Result<()> {
    let dir = tempdir()?;
    let seen = Arc::new(Mutex::new(Vec::new()));
    let events = seen.clone();
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(move |name, p| {
            if name == "marisa://session-stream" {
                events.lock().push(p);
            }
            Ok(())
        }),
    )?;
    let project = database_project(&core.db, "Test")?;
    let source = session(&core, &project, None, None)?;
    let current = assistant("current", TIME, 2);
    let legacy = assistant("legacy", TIME, 3);
    let unmetered =
        json!({"type":"message","id":"free","message":{"role":"assistant","content":"test"}});
    let user = json!({"type":"message","id":"user","message":{"role":"user","content":"test"}});
    let mut batch = json!({"sessionId":id(&source), "lines":["invalid"], "entryMessageIds":[
        {"entryId":"current","messageId":"live1"},{"entryId":"free","messageId":"live2"},{"entryId":"user","messageId":"wrong"},
        {"entryId":"absent","messageId":"wrong"}],
        "entryTimings":[{"entryId":"current","messageId":"live1","usage":MessageTokenUsage::from_pi(&current["message"])},
                        {"entryId":"legacy","messageId":"live3","usage":MessageTokenUsage::from_pi(&legacy["message"])}]});
    assert!(core
        .incoming("peer", "event.jsonlAppend", batch.clone())
        .is_err());
    assert!(seen.lock().is_empty());
    batch["lines"] = json!([current, unmetered, user, legacy].map(|v| v.to_string()));
    core.incoming("peer", "event.jsonlAppend", batch)?;
    let frames = seen.lock().clone();
    assert_eq!(
        frames
            .iter()
            .map(|e| (&e["payload"]["messageId"], &e["payload"]["entryId"]))
            .collect::<Vec<_>>(),
        [
            (&json!("live1"), &json!("current")),
            (&json!("live2"), &json!("free")),
            (&json!("live3"), &json!("legacy"))
        ]
    );
    assert!(
        frames
            .iter()
            .all(|e| e["payload"]["kind"] == "message_persisted"
                && e["rootSessionId"] == source["id"])
    );
    let err = core
        .incoming("peer", "event.session", frames[0].clone())
        .unwrap_err();
    assert!(err.to_string().contains("host-owned"));
    assert_eq!(seen.lock().len(), 3);
    Ok(())
}

#[test]
fn conflicting_live_ids_are_never_published_and_replays_are_idempotent() -> Result<()> {
    let dir = tempdir()?;
    let seen = Arc::new(Mutex::new(Vec::new()));
    let events = seen.clone();
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(move |name, p| {
            if name == "marisa://session-stream" && p["payload"]["kind"] == "message_persisted" {
                events.lock().push(p["payload"].clone());
            }
            Ok(())
        }),
    )?;
    let project = database_project(&core.db, "Mappings")?;
    let source = session(&core, &project, None, None)?;
    let sid = id(&source);
    let stream = |payload| {
        core.incoming(
            "peer",
            "event.session",
            json!({"sessionId":sid,"rootSessionId":sid,"timestamp":TIME,"payload":payload}),
        )
    };
    for (message, role) in [
        ("m1", "assistant"),
        ("m2", "assistant"),
        ("m3", "assistant"),
        ("m4", "assistant"),
        ("user", "user"),
    ] {
        stream(json!({"kind":"message_start","role":role,"messageId":message}))?;
    }
    stream(json!({"kind":"message_end","text":"question","messageId":"user"}))?;
    stream(json!({"kind":"message_end","text":"done","messageId":"ended"}))?;
    let pair = |message: &str, entry: &str| json!({"messageId":message, "entryId":entry});
    let usage = MessageTokenUsage::from_pi(&assistant("e1", TIME, 2)["message"]);
    let publish = |ids: &[&str], pairs: &[Value], timings: &[Value]| {
        core.incoming(
            "peer",
            "event.jsonlAppend",
            json!({"sessionId":sid,
            "lines":ids.iter().map(|id| assistant(id, TIME, 2).to_string()).collect::<Vec<_>>(),
            "entryMessageIds":pairs,"entryTimings":timings}),
        )
    };
    let mut timing = pair("m1", "e2");
    timing["usage"] = json!(usage);
    publish(
        &["e1", "e2", "e3", "valid", "u", "unknown", "last"],
        &[
            pair("m1", "e1"),
            pair("m2", "e3"),
            pair("m3", "e3"),
            pair("m4", "valid"),
            pair("user", "u"),
            pair("unseen", "unknown"),
            pair("ended", "last"),
        ],
        &[timing],
    )?;
    let expected = [
        json!({"kind":"message_persisted","messageId":"m4","entryId":"valid"}),
        json!({"kind":"message_persisted","messageId":"ended","entryId":"last"}),
    ];
    assert_eq!(seen.lock().as_slice(), expected);
    publish(&["new"], &[pair("m4", "new")], &[])?;
    publish(&["valid"], &[pair("m2", "valid")], &[])?;
    publish(&["valid"], &[pair("m4", "valid"), pair("m4", "valid")], &[])?;
    assert_eq!(seen.lock().as_slice(), expected);
    assert_eq!(core.history.lines(sid)?.len(), 10);
    Ok(())
}

#[test]
fn unverified_message_end_entry_id_is_stripped_and_does_not_block_verified_append() -> Result<()> {
    let dir = tempdir()?;
    let forwarded = Arc::new(Mutex::new(Vec::new()));
    let events = forwarded.clone();
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(move |name, p| {
            if name == "marisa://session-stream" {
                events.lock().push(p["payload"].clone());
            }
            Ok(())
        }),
    )?;
    let project = database_project(&core.db, "MessageEndVerify")?;
    let source = session(&core, &project, None, None)?;
    let sid = id(&source);
    let stream = |payload| {
        core.incoming(
            "peer",
            "event.session",
            json!({"sessionId":sid,"rootSessionId":sid,"timestamp":TIME,"payload":payload}),
        )
    };

    // Unpersisted entryId on message_end must be stripped and must not lock LiveMessages.
    stream(json!({"kind":"message_start","role":"assistant","messageId":"m1"}))?;
    stream(json!({"kind":"message_end","text":"hello","messageId":"m1","entryId":"bogus"}))?;
    let m1_end = forwarded
        .lock()
        .iter()
        .find(|p| p["kind"] == "message_end" && p["messageId"] == "m1")
        .cloned()
        .expect("m1 message_end forwarded");
    assert!(m1_end.get("entryId").is_none());

    // Subsequent verified JSONL append still binds m1 -> real1 cleanly.
    core.incoming(
        "peer",
        "event.jsonlAppend",
        json!({
            "sessionId": sid,
            "lines": [assistant("real1", TIME, 2).to_string(), assistant("prewritten", TIME, 2).to_string()],
            "entryMessageIds": [{"messageId": "m1", "entryId": "real1"}],
            "entryTimings": []
        }),
    )?;
    assert!(forwarded.lock().iter().any(|p| {
        p["kind"] == "message_persisted" && p["messageId"] == "m1" && p["entryId"] == "real1"
    }));

    // An already-persisted assistant entryId on message_end is allowed and binds m2 -> prewritten.
    stream(json!({"kind":"message_start","role":"assistant","messageId":"m2"}))?;
    stream(json!({"kind":"message_end","text":"done","messageId":"m2","entryId":"prewritten"}))?;
    let m2_end = forwarded
        .lock()
        .iter()
        .find(|p| p["kind"] == "message_end" && p["messageId"] == "m2")
        .cloned()
        .expect("m2 message_end forwarded");
    assert_eq!(m2_end["entryId"], "prewritten");

    // Rebinding m2 to another persisted entry in a later append is rejected.
    core.incoming(
        "peer",
        "event.jsonlAppend",
        json!({
            "sessionId": sid,
            "lines": [assistant("other", TIME, 2).to_string()],
            "entryMessageIds": [{"messageId": "m2", "entryId": "other"}],
            "entryTimings": []
        }),
    )?;
    assert!(!forwarded
        .lock()
        .iter()
        .any(|p| p["kind"] == "message_persisted" && p["messageId"] == "m2"));
    Ok(())
}

#[test]
fn append_timing_targets_only_the_exact_entry_among_identical_replies() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let p = database_project(&core.db, "Same millisecond")?;
    let s = session(&core, &p, None, None)?;
    let mut old = assistant("old", TIME, 10);
    old["message"]["timestamp"] = json!(DateTime::parse_from_rfc3339(TIME)?.timestamp_millis());
    core.history.append(id(&s), &[old.to_string()])?;
    core.db.backfill_usage(&core.history)?;
    let mut other = old.clone();
    other["id"] = json!("other");
    let mut new = old.clone();
    new["id"] = json!("new");
    let mut event = end_params(&s, &new, 200, 550, Some(75));
    event["payload"].as_object_mut().unwrap().remove("entryId");
    let batch = json!({"sessionId":id(&s),"batchId":"same-ms","lines":[other.to_string(),new.to_string()],
        "entryTimings":[{"entryId":id(&new),"messageId":event["payload"]["messageId"],"usage":event["payload"]["usage"]}]});
    core.incoming("peer", "event.session", event.clone())?;
    assert_eq!(core.db.session_token_stats(id(&s))?.avg_ttft_ms, None);
    core.incoming("peer", "event.jsonlAppend", batch.clone())?;
    core.incoming("peer", "event.session", event)?;
    core.incoming("peer", "event.jsonlAppend", batch)?;
    assert!(!core.pending_timings.lock().contains_key(id(&s)));
    let conn = core.db.0.lock();
    let mut stmt = conn.prepare("SELECT entry_id,timing_message_id,duration_ms,ttft_ms,generation_duration_ms FROM token_usage_events ORDER BY rowid")?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, Option<i64>>(3)?,
                r.get::<_, Option<i64>>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    assert_eq!(
        rows,
        [
            ("old".into(), None, None, None, None),
            ("other".into(), None, None, None, None),
            (
                "new".into(),
                Some("live-new".into()),
                Some(200),
                Some(550),
                Some(75)
            ),
        ]
    );
    Ok(())
}

#[test]
fn iana_buckets_follow_summer_midnight_and_distinguish_repeated_hours() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let p = database_project(&core.db, "Time zones")?;
    let s = session(&core, &p, None, None)?;
    for (id, at) in [
        ("summer", "2026-07-01T07:30:00Z"),
        ("pdt", "2026-11-01T08:30:00Z"),
        ("pst", "2026-11-01T09:30:00Z"),
    ] {
        append(&core, &s, &[assistant(id, at, 10)])?;
    }
    let zone = "America/Los_Angeles";
    let days = global(
        &core,
        json!({"timeZone":zone,"utcOffsetMinutes":-480,"granularity":"day"}),
    )?
    .timeline;
    assert_eq!(
        (&*days[0].label, &*days[0].bucket_start),
        ("2026-07-01", "2026-07-01T07:00:00.000Z")
    );
    assert_eq!(
        (&*days[1].bucket_start, days[1].event_count),
        ("2026-11-01T07:00:00.000Z", 2)
    );
    let hours = global(
        &core,
        json!({"timeZone":zone,"granularity":"hour","from":"2026-11-01T00:00:00Z"}),
    )?
    .timeline;
    assert_eq!(
        hours
            .iter()
            .map(|b| (&*b.bucket_start, &*b.label))
            .collect::<Vec<_>>(),
        [
            ("2026-11-01T08:00:00.000Z", "2026-11-01 01:00 -07:00"),
            ("2026-11-01T09:00:00.000Z", "2026-11-01 01:00 -08:00")
        ]
    );
    assert!(global(&core, json!({"timeZone":"Mars/Olympus"}))
        .unwrap_err()
        .to_string()
        .contains("Mars/Olympus"));
    Ok(())
}

#[test]
fn partial_hour_folds_and_fractional_offsets_use_real_local_boundaries() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let p = database_project(&core.db, "Partial hours")?;
    let s = session(&core, &p, None, None)?;
    for (id, at) in [
        ("first", "2026-04-04T14:15:00Z"),      // 01:15 +11:00
        ("transition", "2026-04-04T15:00:00Z"), // 01:30 +10:30
        ("second", "2026-04-04T15:15:00Z"),     // 01:45 +10:30
    ] {
        append(&core, &s, &[assistant(id, at, 10)])?;
    }
    let timeline = |zone: &str, granularity: &str| -> Result<_> {
        Ok(global(&core, json!({"timeZone":zone,"granularity":granularity}))?.timeline)
    };
    let lord_howe = "Australia/Lord_Howe";
    let hours = timeline(lord_howe, "hour")?;
    assert_eq!(
        hours
            .iter()
            .map(|b| (&*b.bucket_start, &*b.label, b.event_count))
            .collect::<Vec<_>>(),
        [
            ("2026-04-04T14:00:00.000Z", "2026-04-05 01:00 +11:00", 1),
            ("2026-04-04T15:00:00.000Z", "2026-04-05 01:00 +10:30", 2),
        ]
    );
    for (zone, granularity, start) in [
        (lord_howe, "day", "2026-04-04T13:00:00.000Z"),
        (lord_howe, "month", "2026-03-31T13:00:00.000Z"),
        ("Asia/Kolkata", "day", "2026-04-03T18:30:00.000Z"),
        ("Asia/Kolkata", "month", "2026-03-31T18:30:00.000Z"),
    ] {
        let buckets = timeline(zone, granularity)?;
        assert_eq!(buckets.len(), 1);
        assert_eq!(buckets[0].bucket_start, start);
    }
    let kolkata = timeline("Asia/Kolkata", "hour")?;
    assert_eq!(
        kolkata.iter().map(|b| &*b.bucket_start).collect::<Vec<_>>(),
        ["2026-04-04T13:30:00.000Z", "2026-04-04T14:30:00.000Z",]
    );
    Ok(())
}

#[test]
fn provider_groups_and_safe_totals_survive_oversized_values() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let p = database_project(&core.db, "Providers")?;
    let s = session(&core, &p, None, None)?;
    for (provider, model) in [
        ("openrouter", "anthropic/claude-sonnet-4-5"),
        ("anthropic", "claude-sonnet-4-5"),
    ] {
        let mut e = assistant(provider, TIME, 5);
        e["message"]["provider"] = json!(provider);
        e["message"]["responseModel"] = json!(model);
        e["message"]["usage"]["input"] = json!(u64::MAX);
        e["message"]["durationMs"] = json!(i64::MAX);
        append(&core, &s, &[e])?;
    }
    let stats = global(&core, json!({}))?;
    assert_eq!(
        stats
            .by_model
            .iter()
            .map(|g| (&*g.key, g.subtitle.as_deref(), g.share_percent))
            .collect::<Vec<_>>(),
        [
            ("anthropic/claude-sonnet-4-5", Some("anthropic"), 50.),
            (
                "openrouter/anthropic/claude-sonnet-4-5",
                Some("openrouter"),
                50.
            )
        ]
    );
    let max = token_usage::MAX_SAFE_INT;
    for counts in [
        &stats.summary.counts,
        &stats.timeline[0].counts,
        &stats.by_model[0].counts,
    ] {
        assert_eq!((counts.input_tokens, counts.total_tokens), (max, max));
    }
    assert_eq!(core.db.session_token_stats(id(&s))?.total_duration_ms, max);
    Ok(())
}
