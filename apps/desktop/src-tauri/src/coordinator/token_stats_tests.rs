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
            runtime_project_prompt_gen: 0,
            runtime_global_prompt_gen: 1,
            runtime_skills_gen: Some(1),
            runtime_mcp_gen: Some(1),
            runtime_web_search_gen: None,
            live_messages: LiveMessages::default(),
            history_digest: HistoryDigest::new(""),
            opening_history: Weak::new(),
            retiring: false,
            retire_error: false,
            side_chat: false,
            uses_mcp_bridge: false,
            supports_context_usage: true,
            generation: "peer".into(),
            project: id(project).into(),
            active_turn: None,
            latest_turn: 0,
            policy_unconfirmed: false,
            smart_approval_model_gen: 1,
            live_context_seq: 0,
            live_context_frame_seq: 0,
            latest_live_context: None,
            busy: false,
            turn_lock: None,
            prompt_admission: Weak::new(),
            closing: false,
            closing_for_archive: false,
            notification_turn: None,
            deferred_abort_notification: None,
            side_append: None,
            parent_history_bytes: 0,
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
    assert_eq!(stats.model_duration_ms, 2900);
    let mut empty_reply = assistant("no-output", TIME, 0);
    empty_reply["message"]["durationMs"] = json!(37);
    append(&core, &root, &[empty_reply])?;
    let with_empty = core.db.session_token_stats(id(&root))?;
    assert_eq!(
        (with_empty.model_duration_ms, with_empty.total_duration_ms),
        (2937, 2500)
    );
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
    core.db.backfill_history(&core.history)?;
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
    core.db.backfill_history(&core.history)?;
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
    let peer = Peer::spawn(r, w, core.handler("peer".into()));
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
    core.db.backfill_history(&core.history)?;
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
    core.db.backfill_history(&core.history)?;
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
    let session = core.db.session_token_stats(id(&s))?;
    assert_eq!(session.total_duration_ms, max);
    assert_eq!(session.model_duration_ms, max);
    Ok(())
}

#[test]
fn tool_durations_notify_without_usage_and_survive_replay_and_backfill() -> Result<()> {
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
    let project = database_project(&core.db, "Tools")?;
    let root = session(&core, &project, None, None)?;
    let folder = folder(&core.db, &project)?;
    let sub = session(&core, &project, Some(&folder), Some(&root))?;
    let tool = |ms: Value| json!({"type":"message","message":{"role":"toolResult","toolName":"read","durationMs":ms}});
    let mut named = tool(json!(1.5));
    named["id"] = json!("entry");
    let mut called = tool(json!(3));
    called["message"]["toolCallId"] = json!("call");
    let anonymous = tool(json!(4));
    let entries = [
        named,
        called,
        anonymous.clone(),
        anonymous,
        tool(json!(-1)),
        tool(Value::Null),
        tool(json!(0)),
    ];
    let batch = json!({"sessionId": id(&sub), "batchId":"batch",
        "lines":entries.iter().map(Value::to_string).collect::<Vec<_>>()});
    for _ in 0..2 {
        core.incoming("peer", "event.jsonlAppend", batch.clone())?;
    }
    assert_eq!(events.lock().len(), 1);
    assert_eq!(events.lock()[0]["rootSessionId"], root["id"]);
    assert_eq!(core.db.session_token_stats(id(&root))?.tool_duration_ms, 0);
    assert_eq!(core.db.session_token_stats(id(&sub))?.tool_duration_ms, 13);
    // A historical anonymous pair has no batch ID or live index.
    let old = tool(json!(7)).to_string();
    core.history.append(id(&sub), &[old.clone(), old])?;
    for _ in 0..2 {
        core.db.backfill_history(&core.history)?;
        assert_eq!(core.db.session_token_stats(id(&sub))?.tool_duration_ms, 27);
    }
    let mut capped = tool(json!(1e40));
    capped["id"] = json!("huge");
    append(&core, &sub, &[capped])?;
    assert_eq!(
        core.db.session_token_stats(id(&sub))?.tool_duration_ms,
        token_usage::MAX_SAFE_INT
    );
    Ok(())
}

#[test]
fn cold_context_follows_branch_compaction_edits_and_valid_provider_usage() -> Result<()> {
    let dir = tempdir()?;
    let store = SessionStore::new(dir.path())?;
    let add = |e: Value| store.append("s", &[e.to_string()]);
    assert_eq!(store.estimate_context_usage("s", None, None)?, None);
    add(json!({"type":"session","id":"s"}))?;
    add(
        json!({"id":"sys","parentId":null,"type":"message","message":{"role":"system","content":"excluded"}}),
    )?;
    assert_eq!(
        store
            .estimate_context_usage("s", None, None)?
            .unwrap()
            .system_prompt_tokens,
        Some(2)
    );
    add(
        json!({"id":"u","parentId":"sys","type":"message","message":{"role":"user","content":"old discarded text"}}),
    )?;
    let msg = |id: &str, parent: &str, stop: &str, tokens: i64| {
        json!({"type":"message","id":id,"parentId":parent,
        "message":{"role":"assistant","stopReason":stop,"model":"alias","provider":"p","usage":{"totalTokens":tokens},
        "content":[{"type":"thinking","thinking":"abcd"},{"type":"toolCall","name":"read","arguments":{}}]}})
    };
    add(msg("old", "u", "stop", 900))?;
    add(msg("fork", "old", "stop", 9000))?;
    add(
        json!({"id":"compact","parentId":"old","type":"compaction","firstKeptEntryId":"old","summary":"压缩摘要"}),
    )?;
    add(msg("error", "compact", "error", 1000))?;
    add(msg("aborted", "error", "aborted", 2000))?;
    add(msg("zero", "aborted", "stop", 0))?;
    let estimated = store.estimate_context_usage("s", None, None)?.unwrap();
    assert_eq!(estimated.used_tokens, Some(15)); // summary + four retained assistant contents
    assert!(estimated.is_estimated);
    add(msg("new", "zero", "stop", 600))?;
    add(
        json!({"id":"tool","parentId":"new","type":"message","message":{"role":"toolResult","content":[
        {"type":"text","text":"漢字漢字"},{"type":"image","data":"abc","mimeType":"image/png"}]}}),
    )?;
    let measured = store.estimate_context_usage("s", None, None)?.unwrap();
    assert_eq!(measured.used_tokens, Some(1801));
    assert_eq!(measured.conversation_tokens, Some(1221));
    assert_eq!(measured.model.as_deref(), Some("p/alias"));
    assert!(!measured.is_estimated);
    add(
        json!({"type":"context_edit","id":"edit","parentId":"tool","targetId":"tool","replacement":null}),
    )?;
    let edited = store.estimate_context_usage("s", None, None)?.unwrap();
    assert!(edited.is_estimated);
    assert_eq!(edited.used_tokens, Some(18));
    Ok(())
}

#[test]
fn side_chat_stream_snapshot_and_stale_remote_usage_obey_model_and_session_boundaries() -> Result<()>
{
    let dir = tempdir()?;
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(move |name, p| {
            if name == "marisa://session-stream" {
                sink.lock().push(p);
            }
            Ok(())
        }),
    )?;
    let project = database_project(&core.db, "Snapshots")?;
    let root = session(&core, &project, None, None)?;
    let chat = core.db.session(
        &json!({"scope":"project","projectId":id(&project),"sessionKind":"side_chat"}),
        Some(id(&root)),
    )?;
    let sid = id(&chat);
    let binding = core.bindings.lock().remove(id(&root)).unwrap();
    core.bindings.lock().insert(sid.into(), binding);
    let user = json!({"type":"message","message":{"role":"user","content":"文字文字"}});
    append(&core, &chat, std::slice::from_ref(&user))?;
    let mut snapshot = SessionContextUsage {
        revision: None,
        fallback_seq: None,
        input_signature: None,
        used_tokens: Some(50),
        context_window: Some(4096),
        system_prompt_tokens: Some(10),
        tool_definitions_tokens: Some(12),
        conversation_tokens: Some(28),
        model: Some("test/alias".into()),
        is_estimated: true,
        updated_at: Some(TIME.into()),
    };
    for revision in 1..=3 {
        core.incoming(
            "peer",
            "event.session",
            json!({"sessionId":sid,"rootSessionId":"ignored","timestamp":TIME,
            "payload":{"kind":"context_updated","contextUsage":snapshot}}),
        )?;
        snapshot.revision = Some(revision);
        assert_eq!(
            events.lock().last().unwrap()["payload"]["contextUsage"],
            json!(snapshot)
        );
        assert_eq!(
            core.session_token_stats(sid)?.context_usage.as_ref(),
            Some(&snapshot)
        );
    }
    assert_eq!(
        core.db.get_context_snapshot(sid)?,
        Some((snapshot.clone(), 1))
    );
    assert_eq!(core.session_token_stats(sid)?.context_usage, Some(snapshot));
    append(&core, &chat, &[user])?;
    let estimated = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(estimated.used_tokens, Some(28));
    assert_eq!(estimated.revision, Some(4));
    let first = assistant("a", TIME, 20);
    append(&core, &chat, &[first])?;
    let updated = core.session_token_stats(sid)?.context_usage.unwrap();
    assert!(!updated.is_estimated);
    assert_eq!(
        (
            updated.used_tokens,
            updated.system_prompt_tokens,
            updated.tool_definitions_tokens,
            updated.context_window
        ),
        (Some(35), Some(10), Some(12), Some(4096))
    );
    let mc_other = json!({
        "type": "model_change",
        "id": "mc-other",
        "provider": "test",
        "modelId": "other",
        "timestamp": TIME
    });
    let mut new = assistant("b", TIME, 10);
    new["message"]["model"] = json!("other");
    append(&core, &chat, &[mc_other, new])?;
    let other = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(other.model.as_deref(), Some("test/other"));
    assert_eq!(
        (
            other.system_prompt_tokens,
            other.tool_definitions_tokens,
            other.context_window
        ),
        (None, None, None)
    );
    let derived_revision = other.revision.unwrap();
    core.incoming(
        "peer",
        "event.session",
        json!({"sessionId":sid,"rootSessionId":"ignored","timestamp":TIME,
        "payload":{"kind":"context_updated","contextUsage":other}}),
    )?;
    assert_eq!(
        core.session_token_stats(sid)?
            .context_usage
            .unwrap()
            .revision,
        Some(derived_revision + 1)
    );
    assert_eq!(
        core.db
            .write_context_snapshot(sid, &other, 0, Some(derived_revision))?,
        None
    );
    assert_eq!(core.session_token_stats(id(&root))?.context_usage, None);
    core.db.delete(Sessions, id(&root))?;
    assert_eq!(core.db.get_context_snapshot(sid)?, None);
    Ok(())
}

#[test]
fn legacy_context_resolves_custom_window_from_inherited_project_model() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let provider = format!("{CUSTOM_PREFIX}{}", uuid::Uuid::new_v4());
    let model = format!("{provider}/test/model");
    core.model_settings.save(serde_json::from_value(json!({
        "builtinProviders":{}, "customProviders":[{"id":provider,"name":"Test","enabled":true,
        "baseUrl":"http://127.0.0.1:8765/v1","maxTokensField":"max_tokens","models":[{
            "id":"test/model","name":"Test","enabled":true,"contextWindow":16384,"maxTokens":512,
            "modalities":["text"],"thinkingLevels":["off"],"defaultThinkingLevel":"off"}]}]
    }))?)?;
    let project = core.db.project(
        None,
        &json!({"name":"custom","defaultModel":model}),
        &ApprovalMode::Auto,
    )?;
    let s = session(&core, &project, None, None)?;
    assert_eq!(core.session_token_stats(id(&s))?.context_usage, None);
    append(
        &core,
        &s,
        &[json!({"type":"custom_message","content":"㐀漢カ한"})],
    )?;
    let context = core.session_token_stats(id(&s))?.context_usage.unwrap();
    assert_eq!(context.model.as_deref(), Some(model.as_str()));
    assert_eq!(
        (context.context_window, context.used_tokens),
        (Some(16384), Some(3))
    );
    Ok(())
}

#[tokio::test]
async fn older_peer_ignores_open_opt_in_and_supplies_context_by_jsonl() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = database_project(&core.db, "Compatibility")?;
    let server = core.db.server(
        "old-agent",
        false,
        &json!({
            "name":"Legacy", "host":"legacy.test", "username":"user", "authMethod":"key"
        }),
        false,
        &core.settings.lock(),
    )?;
    let remote_folder = core.db.folder(
        None,
        &json!({"projectId":id(&project),"alias":"remote",
        "locationType":"ssh","sshServerId":id(&server),"path":"/work"}),
    )?;
    for (host, scope, folder_id) in [
        ("local", "project", None),
        (id(&server), "folder", Some(id(&remote_folder))),
    ] {
        let session = core.db.session(
            &json!({"scope":scope,"projectId":id(&project),"folderId":folder_id}),
            None,
        )?;
        let sid = id(&session);
        let (legacy, mut calls) = tests::attach(&core, host);
        core.open(sid).await?;
        let (method, params) = calls.try_recv()?;
        assert_eq!(method, "session.open");
        assert_eq!(params["emitContextUpdates"], true);
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId":sid,
            "lines":[assistant("reply", TIME, 20).to_string()]}),
            )
            .await?;
        let usage = core.session_token_stats(sid)?.context_usage.unwrap();
        assert_eq!(usage.used_tokens, Some(35));
        assert!(!usage.is_estimated);

        // Transitioning an already-signed session onto an older peer must clear the stale
        // signature so fresh unsigned same-model replies are accepted (including later replies).
        let signed = core.db.session(
            &json!({"scope":scope,"projectId":id(&project),"folderId":folder_id}),
            None,
        )?;
        let signed_id = id(&signed);
        let initial_user = json!({
            "type": "message",
            "id": "u0",
            "parentId": null,
            "timestamp": TIME,
            "message": {"role": "user", "content": "abcd"}
        });
        core.history
            .append(signed_id, &[initial_user.to_string()])?;
        let prior_signed = SessionContextUsage {
            used_tokens: Some(2201),
            context_window: Some(8192),
            system_prompt_tokens: Some(2000),
            tool_definitions_tokens: Some(200),
            conversation_tokens: Some(1),
            model: Some("test/alias".into()),
            is_estimated: true,
            input_signature: Some("sig-from-newer-agent".into()),
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        assert_eq!(
            core.db
                .upsert_context_snapshot(signed_id, &prior_signed, 1)?,
            1
        );

        core.open(signed_id).await?;
        let (method, params) = calls.try_recv()?;
        assert_eq!(method, "session.open");
        assert_eq!(params["emitContextUpdates"], true);
        assert_eq!(
            core.db
                .get_context_snapshot(signed_id)?
                .unwrap()
                .0
                .input_signature,
            None
        );

        let mut first_legacy = assistant("legacy-1", TIME, 3000);
        first_legacy["parentId"] = json!("u0");
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId":signed_id, "lines":[first_legacy.to_string()]}),
            )
            .await?;
        let after_first = core.session_token_stats(signed_id)?.context_usage.unwrap();
        assert!(!after_first.is_estimated);
        assert_eq!(after_first.used_tokens, Some(3015));
        assert_eq!(after_first.input_signature, None);

        let mut second_legacy = assistant("legacy-2", "2026-01-31T16:11:00.000Z", 4000);
        second_legacy["parentId"] = json!("legacy-1");
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId":signed_id, "lines":[second_legacy.to_string()]}),
            )
            .await?;
        let after_second = core.session_token_stats(signed_id)?.context_usage.unwrap();
        assert!(!after_second.is_estimated);
        assert_eq!(after_second.used_tokens, Some(4015));
        assert_eq!(after_second.input_signature, None);

        // If the open-time SQLite signature clear fails and the legacy peer disconnects before the
        // next stats read, the pending legacy clear must still accept the unsigned reply once
        // SQLite is writable (without advancing the cursor past an estimate).
        let disconnected_signed = core.db.session(
            &json!({"scope":scope,"projectId":id(&project),"folderId":folder_id}),
            None,
        )?;
        let disc_id = id(&disconnected_signed);
        core.history.append(disc_id, &[initial_user.to_string()])?;
        assert_eq!(
            core.db.upsert_context_snapshot(disc_id, &prior_signed, 1)?,
            1
        );
        core.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_legacy_clear_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT, 'locked'); END;",
        )?;
        core.open(disc_id).await?;
        let (method, _) = calls.try_recv()?;
        assert_eq!(method, "session.open");
        // Open-time SQLite clear failed, so SQLite still holds the stale signature.
        assert_eq!(
            core.db
                .get_context_snapshot(disc_id)?
                .unwrap()
                .0
                .input_signature
                .as_deref(),
            Some("sig-from-newer-agent")
        );
        let mut disc_reply = assistant("legacy-disc", TIME, 3000);
        disc_reply["parentId"] = json!("u0");
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId":disc_id, "lines":[disc_reply.to_string()]}),
            )
            .await?;
        // Legacy binding disconnects BEFORE the next stats read.
        core.release(disc_id);
        assert!(core.bindings.lock().get(disc_id).is_none());
        // Even if a stats read also hits the write lock, it must not lose legacy_clear_pending.
        let while_locked = core.session_token_stats(disc_id)?.context_usage.unwrap();
        assert_eq!(while_locked.revision, Some(1));
        assert_eq!(core.db.get_context_snapshot(disc_id)?.unwrap().1, 1);

        core.db
            .0
            .lock()
            .execute_batch("DROP TRIGGER fail_legacy_clear_upd;")?;
        let after_disc = core.session_token_stats(disc_id)?.context_usage.unwrap();
        assert!(!after_disc.is_estimated);
        assert_eq!(after_disc.used_tokens, Some(3015));
        assert_eq!(after_disc.input_signature, None);
        assert_eq!(
            core.db
                .get_context_snapshot(disc_id)?
                .unwrap()
                .0
                .input_signature,
            None
        );
    }
    Ok(())
}

#[test]
fn jsonl_replays_system_deltas_and_compaction_checkpoint() -> Result<()> {
    let dir = tempdir()?;
    let store = SessionStore::new(dir.path())?;
    let add = |e: Value| store.append("s", &[e.to_string()]);
    let tool = json!({"name":"read","description":"read","parameters":{}});
    let tool_tokens = ((tool.to_string().len() + 2) / 4) as i64;
    add(
        json!({"type":"message","id":"sys","parentId":null,"message":{"role":"system",
        "content":[{"type":"text","text":"abcd"},{"type":"text","text":"efgh"}],
        "sections":{"a":"old","b":"old"},"toolsAdded":[tool,{"name":"unused"}]}}),
    )?;
    add(
        json!({"type":"message","id":"delta","parentId":"sys","message":{"role":"system",
        "content":"ijkl","sections":{"a":null,"b":"mnop"},"toolsRemoved":[{"name":"unused"}]}}),
    )?;
    add(
        json!({"type":"message","id":"u","parentId":"delta","message":{"role":"user","content":"abcd"}}),
    )?;
    let usage = store.estimate_context_usage("s", None, None)?.unwrap();
    // "abcd\nefgh\n\nijkl\n\nmnop" has 21 characters.
    assert_eq!(
        (
            usage.system_prompt_tokens,
            usage.tool_definitions_tokens,
            usage.conversation_tokens
        ),
        (Some(5), Some(tool_tokens), Some(1))
    );
    assert_eq!(usage.used_tokens, Some(6 + tool_tokens));
    assert!(usage.is_estimated);
    add(
        json!({"type":"compaction","id":"checkpoint","parentId":"u","firstKeptEntryId":"u",
        "timestamp":TIME,"summary":"摘要","systemMessage":{"role":"system","content":"新提示词",
        "sections":{"current":"demo"},"toolsAdded":[tool]}}),
    )?;
    let usage = store.estimate_context_usage("s", None, None)?.unwrap();
    assert_eq!(
        (
            usage.system_prompt_tokens,
            usage.tool_definitions_tokens,
            usage.conversation_tokens
        ),
        (Some(5), Some(tool_tokens), Some(3))
    );
    assert_eq!(usage.used_tokens, Some(8 + tool_tokens));
    assert_eq!(usage.updated_at.as_deref(), Some(TIME));
    assert!(usage.is_estimated);
    add(
        json!({"type":"message","id":"remove","parentId":"checkpoint","message":{"role":"system",
        "content":"","sections":{"current":null},"toolsRemoved":[{"name":"read"}]}}),
    )?;
    let usage = store.estimate_context_usage("s", None, None)?.unwrap();
    assert_eq!(
        (
            usage.system_prompt_tokens,
            usage.tool_definitions_tokens,
            usage.used_tokens
        ),
        (Some(3), Some(0), Some(6))
    );
    Ok(())
}

#[test]
fn jsonl_and_config_model_changes_invalidate_provider_measurements() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = database_project(&core.db, "Models")?;
    let s = session(&core, &project, None, None)?;
    let sid = id(&s);
    append(&core, &s, &[assistant("reply", TIME, 6985)])?;
    assert_eq!(
        core.session_token_stats(sid)?
            .context_usage
            .unwrap()
            .used_tokens,
        Some(7000)
    );
    let changed = "2026-02-01T00:00:00.000Z";
    append(
        &core,
        &s,
        &[
            json!({"type":"model_change","id":"model","parentId":"reply",
        "modelId":"next","provider":"test","timestamp":changed}),
        ],
    )?;
    let current = core.session_token_stats(sid)?.context_usage.unwrap();
    assert!(current.is_estimated);
    assert_eq!(current.used_tokens, Some(1));
    assert_eq!(current.model.as_deref(), Some("test/next"));
    assert_eq!(current.updated_at.as_deref(), Some(changed));
    let edited = "2026-02-02T00:00:00.000Z";
    append(
        &core,
        &s,
        &[json!({"type":"context_edit","id":"edit","parentId":"model",
        "targetId":"reply","replacement":null,"timestamp":edited})],
    )?;
    let current = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(current.updated_at.as_deref(), Some(edited));
    assert_eq!(current.used_tokens, Some(0));

    let old = SessionContextUsage {
        model: Some("test/next".into()),
        used_tokens: Some(7000),
        context_window: Some(4096),
        system_prompt_tokens: Some(10),
        tool_definitions_tokens: Some(20),
        conversation_tokens: Some(5),
        ..Default::default()
    };
    let rev = core
        .db
        .upsert_context_snapshot(sid, &old, core.history.line_count(sid)?)?;
    core.db.update::<AgentSessionRecord>(
        Sessions,
        sid,
        json!({"model":"other/new"}),
        &["model"],
    )?;
    let current = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(current.model.as_deref(), Some("other/new"));
    assert!(current.is_estimated);
    assert_eq!(
        (
            current.context_window,
            current.used_tokens,
            current.revision
        ),
        (None, Some(35), Some(rev + 1))
    );
    assert_eq!(core.session_token_stats(sid)?.context_usage, Some(current));
    Ok(())
}

#[test]
fn migrated_snapshots_and_legacy_tool_durations_follow_session_deletions() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = database_project(&core.db, "Delete")?;
    let folder = folder(&core.db, &project)?;
    let existing = session(&core, &project, None, None)?;
    core.db
        .upsert_context_snapshot(id(&existing), &Default::default(), 0)?;
    {
        let conn = core.db.0.lock();
        conn.execute_batch(
            "ALTER TABLE session_context_snapshots DROP COLUMN revision;
            ALTER TABLE tool_execution_durations RENAME TO original_durations;
            CREATE TABLE tool_execution_durations AS SELECT * FROM original_durations;
            DROP TABLE original_durations;",
        )?;
        token_usage::init(&conn)?;
        token_usage::init(&conn)?;
    }
    assert_eq!(
        core.db
            .get_context_snapshot(id(&existing))?
            .unwrap()
            .0
            .revision,
        Some(0)
    );
    assert_eq!(
        core.db
            .upsert_context_snapshot(id(&existing), &Default::default(), 0)?,
        1
    );
    for direct in [false, true] {
        let parent = session(&core, &project, None, None)?;
        let child = session(&core, &project, Some(&folder), Some(&parent))?;
        let tool = json!({"type":"message","id":"tool","message":{"role":"toolResult","toolName":"read","durationMs":10}});
        for session in [&parent, &child] {
            append(&core, session, std::slice::from_ref(&tool))?;
            assert_eq!(
                core.db.session_token_stats(id(session))?.tool_duration_ms,
                10
            );
            assert_eq!(
                core.db
                    .upsert_context_snapshot(id(session), &Default::default(), 1)?,
                1
            );
        }
        let entries = core.history.append(id(&child), &[tool.to_string()])?;
        if direct {
            assert!(core.db.delete(Sessions, id(&parent))?);
        } else {
            let (deleted, ids) =
                core.db
                    .delete_cascade(Sessions, id(&parent), &Default::default())?;
            assert!(deleted);
            assert_eq!(ids.len(), 2);
        }
        assert!(!core.db.insert_tool_durations(
            &child,
            &entries.tools,
            &Default::default(),
            chrono::Utc::now()
        )?);
        for session in [&parent, &child] {
            assert_eq!(core.db.get_context_snapshot(id(session))?, None);
            let count: i64 = core.db.0.lock().query_row(
                "SELECT COUNT(*) FROM tool_execution_durations WHERE session_id=?1",
                [id(session)],
                |r| r.get(0),
            )?;
            assert_eq!(count, 0);
        }
    }
    Ok(())
}

#[test]
fn jsonl_tail_cannot_revive_usage_invalidated_by_a_live_prompt_change() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = database_project(&core.db, "Prompt change")?;
    let s = session(&core, &project, None, None)?;
    let sid = id(&s);
    append(
        &core,
        &s,
        &[
            json!({"type":"message","message":{"role":"system","content":"base"}}),
            assistant("old", TIME, 6985),
        ],
    )?;
    let changed = SessionContextUsage {
        model: Some("test/alias".into()),
        system_prompt_tokens: Some(2000),
        tool_definitions_tokens: Some(200),
        conversation_tokens: Some(1),
        used_tokens: Some(2201),
        is_estimated: true,
        ..Default::default()
    };
    core.db.upsert_context_snapshot(sid, &changed, 2)?;
    append(
        &core,
        &s,
        &[json!({"type":"message","message":{"role":"user","content":"abcd"}})],
    )?;
    let context = core.session_token_stats(sid)?.context_usage.unwrap();
    assert!(context.is_estimated);
    assert_eq!(context.used_tokens, Some(2202));
    append(&core, &s, &[assistant("new", TIME, 8985)])?;
    let context = core.session_token_stats(sid)?.context_usage.unwrap();
    assert!(!context.is_estimated);
    assert_eq!(context.used_tokens, Some(9000));

    // Pending estimated snapshot with an unknown cursor (history unreadable when prompt changed):
    // recovery with an older same-model assistant response + new user message must NOT revive the
    // invalidated provider usage, and a later assistant response after recovery can measure again.
    let s2 = session(&core, &project, None, None)?;
    let sid2 = id(&s2);
    let jsonl_path2 = dir.path().join("sessions").join(format!("{sid2}.jsonl"));
    std::fs::create_dir(&jsonl_path2)?;
    let mut pending_changed = changed.clone();
    let (persisted_rev, covered_lines) = core.persist_context_snapshot(sid2, &mut pending_changed);
    assert_eq!((persisted_rev, covered_lines), (None, None));
    assert_eq!(
        (pending_changed.revision, pending_changed.fallback_seq),
        (Some(0), Some(1))
    );

    std::fs::remove_dir(&jsonl_path2)?;
    let recovered_lines = [
        json!({"type":"message","id":"sys0","parentId":null,"message":{"role":"system","content":"base"}})
            .to_string(),
        {
            let mut old_reply = assistant("old", TIME, 6985);
            old_reply["parentId"] = json!("sys0");
            old_reply.to_string()
        },
        json!({"type":"message","id":"u1","parentId":"old","message":{"role":"user","content":"abcd"}})
            .to_string(),
    ];
    std::fs::write(&jsonl_path2, format!("{}\n", recovered_lines.join("\n")))?;

    let recovered = core.session_token_stats(sid2)?.context_usage.unwrap();
    assert!(recovered.is_estimated);
    assert_eq!(recovered.system_prompt_tokens, Some(2000));
    assert_eq!(recovered.tool_definitions_tokens, Some(200));
    assert_eq!(recovered.conversation_tokens, Some(2)); // "done"(1) + "abcd"(1)
    assert_eq!(recovered.used_tokens, Some(2202));
    assert_eq!(
        (recovered.revision, recovered.fallback_seq),
        (Some(1), None)
    );

    let mut new_reply = assistant("new", TIME, 8985);
    new_reply["parentId"] = json!("u1");
    append(&core, &s2, &[new_reply.clone()])?;
    let after_new = core.session_token_stats(sid2)?.context_usage.unwrap();
    assert!(!after_new.is_estimated);
    assert_eq!(after_new.used_tokens, Some(9000));

    // Combined case: writer lock held during the first recovery read of a pending unknown-cursor
    // estimated snapshot; a fresh same-model reply is appended before retry, and the retry must
    // measure that fresh reply (used_tokens == Some(9000), is_estimated == false) instead of
    // expanding the unknown-cursor boundary to cover the appended reply.
    {
        let lock_dir = tempdir()?;
        let core_a = Core::new(
            lock_dir.path().into(),
            lock_dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let core_b = Core::new(
            lock_dir.path().into(),
            lock_dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        core_a.db.0.lock().busy_timeout(std::time::Duration::ZERO)?;
        let lock_project = database_project(&core_a.db, "Prompt change lock retry")?;
        let s3 = session(&core_a, &lock_project, None, None)?;
        let sid3 = id(&s3);
        let jsonl_path3 = lock_dir
            .path()
            .join("sessions")
            .join(format!("{sid3}.jsonl"));

        std::fs::create_dir(&jsonl_path3)?;
        let mut pending_locked = changed.clone();
        assert_eq!(
            core_a.persist_context_snapshot(sid3, &mut pending_locked),
            (None, None)
        );
        assert_eq!(
            (pending_locked.revision, pending_locked.fallback_seq),
            (Some(0), Some(1))
        );

        std::fs::remove_dir(&jsonl_path3)?;
        std::fs::write(&jsonl_path3, format!("{}\n", recovered_lines.join("\n")))?;

        let locked_recovery = {
            let mut conn_b = core_b.db.0.lock();
            let _writer_lock =
                conn_b.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            core_a.session_token_stats(sid3)?.context_usage.unwrap()
        };
        assert!(locked_recovery.is_estimated);
        assert_eq!(
            (locked_recovery.revision, locked_recovery.fallback_seq),
            (Some(0), Some(1))
        );
        assert_eq!(core_a.db.get_context_snapshot(sid3)?, None);

        // Append the fresh same-model reply before retrying the reconciliation write.
        append(&core_a, &s3, &[new_reply.clone()])?;
        let retried = core_a.session_token_stats(sid3)?.context_usage.unwrap();
        assert!(!retried.is_estimated);
        assert_eq!(retried.used_tokens, Some(9000));
        assert_eq!(retried.system_prompt_tokens, Some(2000));
        assert_eq!(retried.tool_definitions_tokens, Some(200));
        assert_eq!((retried.revision, retried.fallback_seq), (Some(1), None));
        assert_eq!(core_a.db.get_context_snapshot(sid3)?.unwrap(), (retried, 4));
    }

    // Overlapping concurrent stats reads using `before_derived_write`:
    // 1. Reverse order (B writes FIRST before A resumes): Request A reads 3 lines (recording
    //    observed_boundary = Some(3) as soon as history becomes readable) and pauses before write;
    //    line 4 (fresh 9000-token reply) arrives and Request B runs to completion BEFORE A
    //    resumes. B sees observed_boundary = Some(3), measures the 9000-token reply, and commits
    //    rev 1 at 4 lines. A then resumes, hits RevisionChanged, and reloads rev 1.
    // 2. Boundary-shrink revalidation: Request B reads 4 lines with unknown boundary (recording
    //    Some(4)) and pauses in `before_derived_write`; an overlapping earlier 3-line read shrinks
    //    observed_boundary to Some(3) before B saves. B revalidates before saving, recomputes with
    //    cursor Some(3), and persists the 9000-token provider measurement.
    {
        let overlap_dir = tempdir()?;
        let core_a = Arc::new(Core::new(
            overlap_dir.path().into(),
            overlap_dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?);
        let overlap_project = database_project(&core_a.db, "Prompt change concurrent overlap")?;

        // Case 1: Overlap BEFORE boundary publication + B commits BEFORE A resumes.
        // Request A counts 3 lines and pauses in `after_line_count` BEFORE publishing
        // `observed_boundary`. Line 4 (fresh 9000-token reply) arrives and Request B starts while
        // A is still paused before publication. Because counting and boundary publication are
        // serialized per session, B must wait for A to publish `Some(3)` before counting line 4,
        // then B commits `used_tokens == Some(9000), !is_estimated` while A is paused in
        // `before_derived_write`, and A reloads rev 1 on resume.
        let s4 = session(&core_a, &overlap_project, None, None)?;
        let sid4 = id(&s4).to_owned();
        let jsonl_path4 = overlap_dir
            .path()
            .join("sessions")
            .join(format!("{sid4}.jsonl"));

        std::fs::create_dir(&jsonl_path4)?;
        let mut pending_overlap = changed.clone();
        assert_eq!(
            core_a.persist_context_snapshot(&sid4, &mut pending_overlap),
            (None, None)
        );
        assert_eq!(
            (pending_overlap.revision, pending_overlap.fallback_seq),
            (Some(0), Some(1))
        );

        std::fs::remove_dir(&jsonl_path4)?;
        std::fs::write(&jsonl_path4, format!("{}\n", recovered_lines.join("\n")))?;

        let (a_counted_tx, a_counted_rx) = std::sync::mpsc::channel();
        let (a_publish_tx, a_publish_rx) = std::sync::mpsc::channel();
        let (a_write_paused_tx, a_write_paused_rx) = std::sync::mpsc::channel();
        let (a_write_resume_tx, a_write_resume_rx) = std::sync::mpsc::channel();

        let core_for_a = core_a.clone();
        let sid_for_a = sid4.clone();
        let handle_a = std::thread::spawn(move || {
            let mut counted = Some(a_counted_tx);
            let mut publish = Some(a_publish_rx);
            let mut write_paused = Some(a_write_paused_tx);
            let mut write_resume = Some(a_write_resume_rx);
            core_for_a.session_token_stats_with_hooks(
                &sid_for_a,
                || {
                    if let Some(tx) = counted.take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = publish.take() {
                        let _ = rx.recv();
                    }
                },
                || {
                    if let Some(tx) = write_paused.take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = write_resume.take() {
                        let _ = rx.recv();
                    }
                },
            )
        });
        if let Err(err) = a_counted_rx.recv_timeout(std::time::Duration::from_secs(5)) {
            drop(a_publish_tx);
            drop(a_write_resume_tx);
            panic!("request A did not reach after_line_count: {err}");
        }
        // Confirm A has counted 3 lines but has NOT published observed_boundary yet.
        assert_eq!(
            core_a
                .context_revisions
                .lock()
                .get(&sid4)
                .and_then(|state| state.pending_live.as_ref())
                .and_then(|pending| pending.observed_boundary),
            None
        );

        // Fresh same-model reply arrives on line 4 while request A is paused before publication.
        append(&core_a, &s4, &[new_reply.clone()])?;

        // Spawn request B while A is still paused BEFORE publication; B must be blocked from
        // counting line 4 / committing until A publishes `observed_boundary = Some(3)`.
        let (b_started_tx, b_started_rx) = std::sync::mpsc::channel();
        let (b_done_tx, b_done_rx) = std::sync::mpsc::channel();
        let core_for_b = core_a.clone();
        let sid_for_b = sid4.clone();
        let handle_b = std::thread::spawn(move || {
            let _ = b_started_tx.send(());
            let result = core_for_b.session_token_stats(&sid_for_b);
            let _ = b_done_tx.send(());
            result
        });
        if let Err(err) = b_started_rx.recv_timeout(std::time::Duration::from_secs(5)) {
            drop(a_publish_tx);
            drop(a_write_resume_tx);
            panic!("request B did not start: {err}");
        }
        assert!(
            matches!(
                b_done_rx.recv_timeout(std::time::Duration::from_millis(50)),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            ),
            "request B must wait for request A to publish observed_boundary"
        );
        assert_eq!(core_a.db.get_context_snapshot(&sid4)?, None);

        // Let A publish observed_boundary = Some(3) and pause in before_derived_write; B now runs
        // to completion FIRST and must measure the fresh 9000-token reply.
        let _ = a_publish_tx.send(());
        if let Err(err) = a_write_paused_rx.recv_timeout(std::time::Duration::from_secs(5)) {
            drop(a_write_resume_tx);
            panic!("request A did not reach before_derived_write: {err}");
        }
        let stats_b = handle_b
            .join()
            .expect("request B thread should not panic")?;
        let b_ctx = stats_b.context_usage.unwrap();
        assert!(!b_ctx.is_estimated);
        assert_eq!(b_ctx.used_tokens, Some(9000));
        assert_eq!(b_ctx.system_prompt_tokens, Some(2000));
        assert_eq!(b_ctx.tool_definitions_tokens, Some(200));
        assert_eq!((b_ctx.revision, b_ctx.fallback_seq), (Some(1), None));
        assert_eq!(
            core_a.db.get_context_snapshot(&sid4)?.unwrap(),
            (b_ctx.clone(), 4)
        );

        let _ = a_write_resume_tx.send(());
        let stats_a = handle_a
            .join()
            .expect("request A thread should not panic")?;
        assert_eq!(stats_a.context_usage, Some(b_ctx.clone()));
        assert_eq!(
            core_a.session_token_stats(&sid4)?.context_usage,
            Some(b_ctx)
        );

        // Case 2: B computes with boundary Some(4) before an overlapping 3-line read tightens
        // observed_boundary to Some(3); B's write-time revalidation must recompute and persist 9000.
        let s5 = session(&core_a, &overlap_project, None, None)?;
        let sid5 = id(&s5).to_owned();
        let jsonl_path5 = overlap_dir
            .path()
            .join("sessions")
            .join(format!("{sid5}.jsonl"));

        std::fs::create_dir(&jsonl_path5)?;
        let mut pending_shrink = changed.clone();
        assert_eq!(
            core_a.persist_context_snapshot(&sid5, &mut pending_shrink),
            (None, None)
        );

        std::fs::remove_dir(&jsonl_path5)?;
        std::fs::write(
            &jsonl_path5,
            format!("{}\n{}\n", recovered_lines.join("\n"), new_reply),
        )?;

        let b_attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let b_attempts_hook = b_attempts.clone();
        let core_for_hook = core_a.clone();
        let sid_for_hook = sid5.clone();
        let stats_revalidated = core_a.session_token_stats_with_hook(&sid5, || {
            let call = b_attempts_hook.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if call == 0 {
                // Simulate an overlapping reader that observed 3 lines before line 4 was appended.
                let mut floors = core_for_hook.context_revisions.lock();
                let pending = floors
                    .get_mut(&sid_for_hook)
                    .and_then(|entry| entry.pending_live.as_mut())
                    .expect("pending_live must be present before write");
                assert_eq!(pending.observed_boundary, Some(4));
                assert_eq!(pending.record_observed_boundary(3), Some(3));
            }
        })?;
        assert_eq!(
            b_attempts.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "request B must recompute after observed_boundary shrinks before write"
        );
        let revalidated_ctx = stats_revalidated.context_usage.unwrap();
        assert!(!revalidated_ctx.is_estimated);
        assert_eq!(revalidated_ctx.used_tokens, Some(9000));
        assert_eq!(revalidated_ctx.system_prompt_tokens, Some(2000));
        assert_eq!(revalidated_ctx.tool_definitions_tokens, Some(200));
        assert_eq!(
            (revalidated_ctx.revision, revalidated_ctx.fallback_seq),
            (Some(1), None)
        );
        assert_eq!(
            core_a.db.get_context_snapshot(&sid5)?.unwrap(),
            (revalidated_ctx, 4)
        );
    }
    Ok(())
}

#[tokio::test]
async fn config_context_commits_after_model_persist_and_cannot_be_overwritten_by_stats_read(
) -> Result<()> {
    let dir = tempdir()?;
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(move |name, p| {
            if name == "marisa://session-stream" {
                sink.lock().push(p);
            }
            Ok(())
        }),
    )?;
    let project = core.db.project(
        None,
        &json!({"name":"ModelSwitch","defaultModel":"test/old"}),
        &ApprovalMode::Auto,
    )?;
    let s = core.db.session(
        &json!({"scope":"project","projectId":id(&project),"model":"test/old"}),
        None,
    )?;
    let sid = id(&s).to_owned();
    let core_in_handler = core.clone();
    let sid_in_handler = sid.clone();
    let events_in_handler = events.clone();
    let gap_stats_revision = Arc::new(Mutex::new(None::<i64>));
    let gap_rev_out = gap_stats_revision.clone();
    let _peer = tests::attach_with(
        &core,
        "local",
        Arc::new(move |method, _params| {
            let core = core_in_handler.clone();
            let sid = sid_in_handler.clone();
            let events = events_in_handler.clone();
            let gap_rev = gap_rev_out.clone();
            async move {
                match method.as_str() {
                    "session.open" => Ok(json!({"sessionId": sid, "model": "test/old"})),
                    "session.updateConfig" => {
                        // Simulate a concurrent stats read arriving before host commits the new model.
                        core.history.append(
                            &sid,
                            &[json!({
                                "type":"model_change",
                                "id":"mc-1",
                                "parentId":"old-1",
                                "provider":"test",
                                "modelId":"next",
                                "timestamp":TIME
                            })
                            .to_string()],
                        )?;
                        assert!(
                            !events
                                .lock()
                                .iter()
                                .any(|e| e["payload"]["kind"] == "context_updated"),
                            "runtime must not emit context_updated before host DB commit"
                        );
                        let during_gap = core.session_token_stats(&sid)?.context_usage.unwrap();
                        assert_eq!(during_gap.model.as_deref(), Some("test/old"));
                        *gap_rev.lock() = during_gap.revision;
                        Ok(json!({
                            "ok": true,
                            "contextUsage": {
                                "usedTokens": 120,
                                "contextWindow": 8192,
                                "systemPromptTokens": 40,
                                "toolDefinitionsTokens": 60,
                                "conversationTokens": 20,
                                "model": "test/next",
                                "isEstimated": true,
                                "updatedAt": TIME
                            }
                        }))
                    }
                    _ => Ok(json!({"ok": true})),
                }
            }
            .boxed()
        }),
    );
    core.history
        .append(&sid, &[assistant("old-1", TIME, 50).to_string()])?;
    core.open(&sid).await?;
    let initial_rev = core.db.upsert_context_snapshot(
        &sid,
        &SessionContextUsage {
            used_tokens: Some(7000),
            context_window: Some(4096),
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(60),
            conversation_tokens: Some(20),
            model: Some("test/old".into()),
            is_estimated: false,
            updated_at: Some(TIME.into()),
            ..Default::default()
        },
        1,
    )?;

    let updated_session = core.config(&sid, json!({"model": "test/next"})).await?;
    assert_eq!(updated_session["model"], "test/next");
    let gap_rev = gap_stats_revision.lock().unwrap();
    assert!(gap_rev > initial_rev);

    let after = core.session_token_stats(&sid)?.context_usage.unwrap();
    assert_eq!(after.model.as_deref(), Some("test/next"));
    assert_eq!(after.used_tokens, Some(120));
    assert_eq!(after.context_window, Some(8192));
    assert!(after.is_estimated);
    assert!(after.revision.unwrap() > gap_rev);

    let emitted = events
        .lock()
        .iter()
        .rev()
        .find(|e| e["payload"]["kind"] == "context_updated")
        .cloned()
        .expect("host must emit context_updated after DB commit");
    assert_eq!(emitted["payload"]["contextUsage"], json!(after));
    Ok(())
}

#[tokio::test]
async fn config_reply_does_not_overwrite_newer_live_context_arriving_before_resume() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    for sequenced in [true, false] {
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
        let project = core.db.project(
            None,
            &json!({"name":"ConfigRace","defaultModel":"test/old"}),
            &ApprovalMode::Auto,
        )?;
        let s = core.db.session(
            &json!({"scope":"project","projectId":id(&project),"model":"test/old"}),
            None,
        )?;
        let sid = id(&s).to_owned();
        let (desktop, runtime) = tokio::io::duplex(131072);
        let (dr, dw) = tokio::io::split(desktop);
        let generation = db::id();
        let peer = Peer::spawn(dr, dw, core.handler(generation.clone()));
        core.nodes.lock().current.insert(
            ("local".into(), false),
            Arc::new(Node {
                side_chat: false,
                supports_session_title: false,
                supports_context_usage: true,
                supports_remote_mcp_bridge: false,
                supports_inline_skills: false,
                remote_channel: None,
                last_used: Mutex::new(Instant::now()),
                exited: None,
                remote: None,
                generation,
                peer,
                local_model_gateway: tokio::sync::OnceCell::new(),
                local_fetch_proxy: tokio::sync::OnceCell::new(),
                supports_network_settings: false,
            }),
        );
        let (rr, mut rw) = tokio::io::split(runtime);
        let mut lines = BufReader::new(rr).lines();

        let open_task = tokio::spawn({
            let core = core.clone();
            let sid = sid.clone();
            async move { core.open(&sid).await }
        });
        let open_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
        assert_eq!(open_req["method"], "session.open");
        let open_reply = json!({
            "jsonrpc": "2.0",
            "id": open_req["id"],
            "result": {"sessionId": sid, "model": "test/old"}
        });
        rw.write_all(format!("{open_reply}\n").as_bytes()).await?;
        open_task.await??;

        let config_task = tokio::spawn({
            let core = core.clone();
            let sid = sid.clone();
            async move { core.config(&sid, json!({"model": "test/next"})).await }
        });
        let config_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
        assert_eq!(config_req["method"], "session.updateConfig");

        let mut reply_result = json!({
            "ok": true,
            "contextUsage": {
                "usedTokens": 120,
                "contextWindow": 8192,
                "systemPromptTokens": 40,
                "toolDefinitionsTokens": 60,
                "conversationTokens": 20,
                "model": "test/next",
                "isEstimated": true,
                "updatedAt": TIME
            }
        });
        let mut live_payload = json!({
            "kind": "context_updated",
            "contextUsage": {
                "usedTokens": 5000,
                "contextWindow": 8192,
                "systemPromptTokens": 40,
                "toolDefinitionsTokens": 60,
                "conversationTokens": 4900,
                "model": "test/next",
                "isEstimated": false,
                "updatedAt": TIME
            }
        });
        if sequenced {
            reply_result["contextSeq"] = json!(2);
            live_payload["contextSeq"] = json!(3);
        }
        // Deliver the config reply followed immediately by a newer same-model live update
        // in one write so the peer reader processes both before config_task resumes.
        let batch = format!(
            "{}\n{}\n",
            json!({"jsonrpc": "2.0", "id": config_req["id"], "result": reply_result}),
            json!({
                "jsonrpc": "2.0",
                "method": "event.session",
                "params": {
                    "sessionId": sid,
                    "rootSessionId": sid,
                    "timestamp": TIME,
                    "payload": live_payload
                }
            }),
        );
        rw.write_all(batch.as_bytes()).await?;

        let updated = config_task.await??;
        assert_eq!(updated["model"], "test/next");

        let stored = core.db.get_context_snapshot(&sid)?.unwrap().0;
        assert_eq!(stored.model.as_deref(), Some("test/next"));
        assert_eq!(stored.used_tokens, Some(5000));
        assert!(!stored.is_estimated);

        let stats = core.session_token_stats(&sid)?.context_usage.unwrap();
        assert_eq!(stats, stored);

        let mut emitted = Vec::new();
        while let Ok(event) = delivered.try_recv() {
            if event["payload"]["kind"] == "context_updated" {
                emitted.push(event["payload"]["contextUsage"]["usedTokens"].as_i64());
            }
        }
        assert_eq!(emitted, vec![Some(5000)], "sequenced={sequenced}");
    }
    Ok(())
}

#[tokio::test]
async fn context_snapshot_write_errors_do_not_disconnect_shared_peer() -> Result<()> {
    use tokio::io::AsyncWriteExt;
    for cause in ["sqlite_error", "unreadable_history"] {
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
        let project = database_project(&core.db, cause)?;
        let s = session(&core, &project, None, None)?;
        let sid = id(&s);
        // Seed an existing revisioned snapshot (as if loaded across a restart before the failure).
        let seed = SessionContextUsage {
            used_tokens: Some(120),
            context_window: Some(4096),
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(50),
            conversation_tokens: Some(30),
            model: Some("test/alias".into()),
            is_estimated: true,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let mut initial_rev = 0;
        for _ in 0..5 {
            initial_rev = core.db.upsert_context_snapshot(sid, &seed, 0)?;
        }
        assert_eq!(initial_rev, 5);
        if cause == "sqlite_error" {
            core.db.0.lock().execute_batch(
                "CREATE TRIGGER fail_context_snapshot_ins BEFORE INSERT ON session_context_snapshots \
                 BEGIN SELECT RAISE(ABORT,'snapshot insert failed'); END; \
                 CREATE TRIGGER fail_context_snapshot_upd BEFORE UPDATE ON session_context_snapshots \
                 BEGIN SELECT RAISE(ABORT,'snapshot update failed'); END;",
            )?;
        } else {
            // A directory at the JSONL path triggers a read/metadata error even as root.
            std::fs::create_dir(dir.path().join("sessions").join(format!("{sid}.jsonl")))?;
        }
        let (desktop, mut runtime) = tokio::io::duplex(8192);
        let (r, w) = tokio::io::split(desktop);
        let peer = Peer::spawn(r, w, core.handler("peer".into()));
        let context_frame = |tokens: i64| {
            json!({
                "jsonrpc": "2.0",
                "method": "event.session",
                "params": {
                    "sessionId": sid,
                    "rootSessionId": sid,
                    "timestamp": TIME,
                    "payload": {
                        "kind": "context_updated",
                        "contextUsage": {
                            "usedTokens": tokens,
                            "contextWindow": 4096,
                            "systemPromptTokens": 40,
                            "toolDefinitionsTokens": 50,
                            "conversationTokens": tokens - 90,
                            "model": "test/alias",
                            "isEstimated": false,
                            "updatedAt": TIME
                        }
                    }
                }
            })
        };
        let frames = [
            context_frame(9000),
            context_frame(12000),
            json!({
                "jsonrpc": "2.0",
                "method": "event.session",
                "params": {
                    "sessionId": sid,
                    "rootSessionId": sid,
                    "timestamp": TIME,
                    "payload": {
                        "kind": "text_delta",
                        "messageId": "m-next",
                        "delta": "peer still alive"
                    }
                }
            }),
        ];
        for frame in frames {
            runtime.write_all(format!("{frame}\n").as_bytes()).await?;
        }
        let first = tokio::time::timeout(std::time::Duration::from_secs(3), delivered.recv())
            .await?
            .unwrap();
        assert_eq!(first["payload"]["kind"], "context_updated");
        assert_eq!(first["payload"]["contextUsage"]["usedTokens"], 9000);
        assert_eq!(first["payload"]["contextUsage"]["revision"], initial_rev);
        assert_eq!(first["payload"]["contextUsage"]["fallbackSeq"], 1);

        let second = tokio::time::timeout(std::time::Duration::from_secs(3), delivered.recv())
            .await?
            .unwrap();
        assert_eq!(second["payload"]["kind"], "context_updated");
        assert_eq!(second["payload"]["contextUsage"]["usedTokens"], 12000);
        assert_eq!(second["payload"]["contextUsage"]["revision"], initial_rev);
        assert_eq!(second["payload"]["contextUsage"]["fallbackSeq"], 2);

        let delta = tokio::time::timeout(std::time::Duration::from_secs(3), delivered.recv())
            .await?
            .unwrap();
        assert_eq!(delta["payload"]["kind"], "text_delta");
        assert!(peer.alive(), "shared peer disconnected on {cause}");

        if cause == "sqlite_error" {
            // Once persistence recovers, SQLite advances to revision 6 with no fallbackSeq,
            // strictly above (5, 2) under lexicographic ordering.
            core.db.0.lock().execute_batch(
                "DROP TRIGGER fail_context_snapshot_ins; DROP TRIGGER fail_context_snapshot_upd;",
            )?;
            runtime
                .write_all(format!("{}\n", context_frame(15000)).as_bytes())
                .await?;
            let recovered =
                tokio::time::timeout(std::time::Duration::from_secs(3), delivered.recv())
                    .await?
                    .unwrap();
            assert_eq!(recovered["payload"]["kind"], "context_updated");
            assert_eq!(recovered["payload"]["contextUsage"]["usedTokens"], 15000);
            assert_eq!(recovered["payload"]["contextUsage"]["revision"], 6);
            assert!(recovered["payload"]["contextUsage"]["fallbackSeq"].is_null());
            let stored = core.session_token_stats(sid)?.context_usage.unwrap();
            assert_eq!(stored.used_tokens, Some(15000));
            assert_eq!(stored.revision, Some(6));
            assert_eq!(stored.fallback_seq, None);
        }
    }
    Ok(())
}

#[tokio::test]
async fn delayed_stats_read_cannot_overwrite_live_snapshot_after_config_reconciliation(
) -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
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
    let project = core.db.project(
        None,
        &json!({"name":"DelayedStats","defaultModel":"test/old"}),
        &ApprovalMode::Auto,
    )?;
    let s = core.db.session(
        &json!({"scope":"project","projectId":id(&project),"model":"test/old"}),
        None,
    )?;
    let sid = id(&s).to_owned();
    let (desktop, runtime) = tokio::io::duplex(131072);
    let (dr, dw) = tokio::io::split(desktop);
    let generation = db::id();
    let peer = Peer::spawn(dr, dw, core.handler(generation.clone()));
    core.nodes.lock().current.insert(
        ("local".into(), false),
        Arc::new(Node {
            side_chat: false,
            supports_session_title: false,
            supports_context_usage: true,
            supports_remote_mcp_bridge: false,
            supports_inline_skills: false,
            remote_channel: None,
            last_used: Mutex::new(Instant::now()),
            exited: None,
            remote: None,
            generation,
            peer,
            local_model_gateway: tokio::sync::OnceCell::new(),
            local_fetch_proxy: tokio::sync::OnceCell::new(),
            supports_network_settings: false,
        }),
    );
    let (rr, mut rw) = tokio::io::split(runtime);
    let mut lines = BufReader::new(rr).lines();

    let open_task = tokio::spawn({
        let core = core.clone();
        let sid = sid.clone();
        async move { core.open(&sid).await }
    });
    let open_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
    rw.write_all(
        format!(
            "{}\n",
            json!({"jsonrpc":"2.0","id":open_req["id"],"result":{"sessionId":sid,"model":"test/old"}})
        )
        .as_bytes(),
    )
    .await?;
    open_task.await??;

    let config_task = tokio::spawn({
        let core = core.clone();
        let sid = sid.clone();
        async move { core.config(&sid, json!({"model": "test/next"})).await }
    });
    let config_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
    assert_eq!(config_req["method"], "session.updateConfig");

    // Persist a newer B snapshot while the session row in SQLite still says A.
    let live_b = json!({
        "jsonrpc": "2.0",
        "method": "event.session",
        "params": {
            "sessionId": sid,
            "rootSessionId": sid,
            "timestamp": TIME,
            "payload": {
                "kind": "context_updated",
                "contextSeq": 3,
                "contextUsage": {
                    "usedTokens": 5000,
                    "contextWindow": 8192,
                    "systemPromptTokens": 40,
                    "toolDefinitionsTokens": 60,
                    "conversationTokens": 4900,
                    "model": "test/next",
                    "isEstimated": false,
                    "updatedAt": TIME
                }
            }
        }
    });
    rw.write_all(format!("{live_b}\n").as_bytes()).await?;
    let event = tokio::time::timeout(std::time::Duration::from_secs(3), delivered.recv())
        .await?
        .unwrap();
    assert_eq!(event["payload"]["kind"], "context_updated");
    let live_rev = event["payload"]["contextUsage"]["revision"]
        .as_i64()
        .unwrap();

    // Start session_token_stats while the session row is still A, pausing right before its DB write.
    let (paused_tx, paused_rx) = tokio::sync::oneshot::channel();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel::<()>();
    let paused_tx = Mutex::new(Some(paused_tx));
    let stats_core = core.clone();
    let stats_sid = sid.clone();
    let stats_thread = std::thread::spawn(move || {
        stats_core.session_token_stats_with_hook(&stats_sid, || {
            if let Some(tx) = paused_tx.lock().take() {
                let _ = tx.send(());
                let _ = resume_rx.recv();
            }
        })
    });
    tokio::time::timeout(std::time::Duration::from_secs(3), paused_rx).await??;

    // Complete commit_config: SQLite updates sessions.model to B, reconciliation sees B at live_rev and skips.
    let reply = json!({
        "jsonrpc": "2.0",
        "id": config_req["id"],
        "result": {
            "ok": true,
            "contextSeq": 2,
            "contextUsage": {
                "usedTokens": 120,
                "contextWindow": 8192,
                "systemPromptTokens": 40,
                "toolDefinitionsTokens": 60,
                "conversationTokens": 20,
                "model": "test/next",
                "isEstimated": true,
                "updatedAt": TIME
            }
        }
    });
    rw.write_all(format!("{reply}\n").as_bytes()).await?;
    let updated = config_task.await??;
    assert_eq!(updated["model"], "test/next");

    // Resume the delayed stats write; effective-model revalidation must reject writing A over B.
    resume_tx.send(()).unwrap();
    let stats = stats_thread.join().unwrap()?;
    let usage = stats.context_usage.unwrap();
    assert_eq!(usage.model.as_deref(), Some("test/next"));
    assert_eq!(usage.used_tokens, Some(5000));
    assert_eq!(usage.revision, Some(live_rev));
    assert!(!usage.is_estimated);

    let stored = core.db.get_context_snapshot(&sid)?.unwrap().0;
    assert_eq!(stored, usage);
    Ok(())
}

#[tokio::test]
async fn unsequenced_old_model_event_in_flight_does_not_suppress_new_model_config_reply(
) -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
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
    let project = core.db.project(
        None,
        &json!({"name":"UnsequencedOrder","defaultModel":"test/old"}),
        &ApprovalMode::Auto,
    )?;
    let s = core.db.session(
        &json!({"scope":"project","projectId":id(&project),"model":"test/old"}),
        None,
    )?;
    let sid = id(&s).to_owned();
    let (desktop, runtime) = tokio::io::duplex(131072);
    let (dr, dw) = tokio::io::split(desktop);
    let generation = db::id();
    let peer = Peer::spawn(dr, dw, core.handler(generation.clone()));
    core.nodes.lock().current.insert(
        ("local".into(), false),
        Arc::new(Node {
            side_chat: false,
            supports_session_title: false,
            supports_context_usage: true,
            supports_remote_mcp_bridge: false,
            supports_inline_skills: false,
            remote_channel: None,
            last_used: Mutex::new(Instant::now()),
            exited: None,
            remote: None,
            generation,
            peer,
            local_model_gateway: tokio::sync::OnceCell::new(),
            local_fetch_proxy: tokio::sync::OnceCell::new(),
            supports_network_settings: false,
        }),
    );
    let (rr, mut rw) = tokio::io::split(runtime);
    let mut lines = BufReader::new(rr).lines();

    let open_task = tokio::spawn({
        let core = core.clone();
        let sid = sid.clone();
        async move { core.open(&sid).await }
    });
    let open_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
    rw.write_all(
        format!(
            "{}\n",
            json!({"jsonrpc":"2.0","id":open_req["id"],"result":{"sessionId":sid,"model":"test/old"}})
        )
        .as_bytes(),
    )
    .await?;
    open_task.await??;

    let config_task = tokio::spawn({
        let core = core.clone();
        let sid = sid.clone();
        async move { core.config(&sid, json!({"model": "test/next"})).await }
    });
    let config_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
    assert_eq!(config_req["method"], "session.updateConfig");

    // Unsequenced peer emits an in-flight old-model event BEFORE replying with the new model.
    let old_event = json!({
        "jsonrpc": "2.0",
        "method": "event.session",
        "params": {
            "sessionId": sid,
            "rootSessionId": sid,
            "timestamp": TIME,
            "payload": {
                "kind": "context_updated",
                "contextUsage": {
                    "usedTokens": 7000,
                    "contextWindow": 4096,
                    "systemPromptTokens": 40,
                    "toolDefinitionsTokens": 60,
                    "conversationTokens": 6900,
                    "model": "test/old",
                    "isEstimated": false,
                    "updatedAt": TIME
                }
            }
        }
    });
    let reply = json!({
        "jsonrpc": "2.0",
        "id": config_req["id"],
        "result": {
            "ok": true,
            "contextUsage": {
                "usedTokens": 120,
                "contextWindow": 8192,
                "systemPromptTokens": 40,
                "toolDefinitionsTokens": 60,
                "conversationTokens": 20,
                "model": "test/next",
                "isEstimated": true,
                "updatedAt": TIME
            }
        }
    });
    rw.write_all(format!("{old_event}\n{reply}\n").as_bytes())
        .await?;

    let updated = config_task.await??;
    assert_eq!(updated["model"], "test/next");

    let stored = core.db.get_context_snapshot(&sid)?.unwrap().0;
    assert_eq!(stored.model.as_deref(), Some("test/next"));
    assert_eq!(stored.used_tokens, Some(120));
    assert!(stored.is_estimated);

    let stats = core.session_token_stats(&sid)?.context_usage.unwrap();
    assert_eq!(stats, stored);

    let mut models = Vec::new();
    while let Ok(event) = delivered.try_recv() {
        if event["payload"]["kind"] == "context_updated" {
            models.push(
                event["payload"]["contextUsage"]["model"]
                    .as_str()
                    .map(str::to_owned),
            );
        }
    }
    assert_eq!(
        models,
        vec![Some("test/old".into()), Some("test/next".into())]
    );
    Ok(())
}

#[tokio::test]
async fn stats_reads_around_model_commit_cannot_displace_live_snapshot() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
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
    let project = core.db.project(
        None,
        &json!({"name":"TwoReads","defaultModel":"test/old"}),
        &ApprovalMode::Auto,
    )?;
    let s = core.db.session(
        &json!({"scope":"project","projectId":id(&project),"model":"test/old"}),
        None,
    )?;
    let sid = id(&s).to_owned();
    let (desktop, runtime) = tokio::io::duplex(131072);
    let (dr, dw) = tokio::io::split(desktop);
    let generation = db::id();
    let peer = Peer::spawn(dr, dw, core.handler(generation.clone()));
    core.nodes.lock().current.insert(
        ("local".into(), false),
        Arc::new(Node {
            side_chat: false,
            supports_session_title: false,
            supports_context_usage: true,
            supports_remote_mcp_bridge: false,
            supports_inline_skills: false,
            remote_channel: None,
            last_used: Mutex::new(Instant::now()),
            exited: None,
            remote: None,
            generation,
            peer,
            local_model_gateway: tokio::sync::OnceCell::new(),
            local_fetch_proxy: tokio::sync::OnceCell::new(),
            supports_network_settings: false,
        }),
    );
    let (rr, mut rw) = tokio::io::split(runtime);
    let mut lines = BufReader::new(rr).lines();

    let open_task = tokio::spawn({
        let core = core.clone();
        let sid = sid.clone();
        async move { core.open(&sid).await }
    });
    let open_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
    rw.write_all(
        format!(
            "{}\n",
            json!({"jsonrpc":"2.0","id":open_req["id"],"result":{"sessionId":sid,"model":"test/old"}})
        )
        .as_bytes(),
    )
    .await?;
    open_task.await??;

    let config_task = tokio::spawn({
        let core = core.clone();
        let sid = sid.clone();
        async move { core.config(&sid, json!({"model": "test/next"})).await }
    });
    let config_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
    assert_eq!(config_req["method"], "session.updateConfig");

    // 1. Newer live B snapshot arrives while SQLite still shows model A.
    let live_b = json!({
        "jsonrpc": "2.0",
        "method": "event.session",
        "params": {
            "sessionId": sid,
            "rootSessionId": sid,
            "timestamp": TIME,
            "payload": {
                "kind": "context_updated",
                "contextSeq": 3,
                "contextUsage": {
                    "usedTokens": 5000,
                    "contextWindow": 8192,
                    "systemPromptTokens": 40,
                    "toolDefinitionsTokens": 60,
                    "conversationTokens": 200,
                    "model": "test/next",
                    "isEstimated": false,
                    "updatedAt": TIME
                }
            }
        }
    });
    rw.write_all(format!("{live_b}\n").as_bytes()).await?;
    let event = tokio::time::timeout(std::time::Duration::from_secs(3), delivered.recv())
        .await?
        .unwrap();
    assert_eq!(event["payload"]["contextUsage"]["usedTokens"], 5000);

    // 2. First stats read before model commit replaces live B with an A estimate.
    let before_commit = core.session_token_stats(&sid)?.context_usage.unwrap();
    assert_eq!(before_commit.model.as_deref(), Some("test/old"));
    assert!(before_commit.is_estimated);
    assert_eq!(before_commit.used_tokens, Some(300));

    // 3. Hold notification_gate so commit_config commits sessions.model=B, then pauses before reconciliation.
    let (commit_done_tx, commit_done_rx) = tokio::sync::oneshot::channel();
    let gate_core = core.clone();
    let gate_sid = sid.clone();
    let gate_thread = std::thread::spawn(move || -> Result<()> {
        let _hold = gate_core.notification_gate.lock();
        let _ = commit_done_tx.send(());
        // Wait until commit_config commits sessions.model = B in SQLite.
        let deadline = Instant::now() + std::time::Duration::from_secs(3);
        while gate_core.db.get(Sessions, &gate_sid)?["model"] != "test/next" {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for model commit"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        // 4. Second stats read AFTER model commit relabels the A estimate as B (estimated 300),
        // then dropping _hold releases reconciliation.
        let after_commit = gate_core
            .session_token_stats(&gate_sid)?
            .context_usage
            .unwrap();
        assert_eq!(after_commit.model.as_deref(), Some("test/next"));
        assert!(after_commit.is_estimated);
        assert_eq!(after_commit.used_tokens, Some(300));
        Ok(())
    });
    commit_done_rx.await?;

    let reply = json!({
        "jsonrpc": "2.0",
        "id": config_req["id"],
        "result": {
            "ok": true,
            "contextSeq": 2,
            "contextUsage": {
                "usedTokens": 120,
                "contextWindow": 8192,
                "systemPromptTokens": 40,
                "toolDefinitionsTokens": 60,
                "conversationTokens": 20,
                "model": "test/next",
                "isEstimated": true,
                "updatedAt": TIME
            }
        }
    });
    rw.write_all(format!("{reply}\n").as_bytes()).await?;

    let updated = config_task.await??;
    gate_thread.join().unwrap()?;
    assert_eq!(updated["model"], "test/next");

    // 5. Reconciliation checks provenance (revision changed from 1 to 3) and restores live B (measured).
    let stored = core.db.get_context_snapshot(&sid)?.unwrap().0;
    assert_eq!(stored.model.as_deref(), Some("test/next"));
    assert_eq!(stored.used_tokens, Some(5000));
    assert!(!stored.is_estimated);
    assert_eq!(core.session_token_stats(&sid)?.context_usage, Some(stored));
    Ok(())
}

#[tokio::test]
async fn config_reconciliation_preserves_newer_history_cursor() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    for stats_after_commit in [true, false] {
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
        let project = core.db.project(
            None,
            &json!({"name":"CursorReconcile","defaultModel":"test/old"}),
            &ApprovalMode::Auto,
        )?;
        let s = core.db.session(
            &json!({"scope":"project","projectId":id(&project),"model":"test/old"}),
            None,
        )?;
        let sid = id(&s).to_owned();
        // Seed initial JSONL line (N = 1).
        core.history.append(
            &sid,
            &[
                json!({"type":"message","id":"m1","message":{"role":"user","content":"abcd"}})
                    .to_string(),
            ],
        )?;
        let (desktop, runtime) = tokio::io::duplex(131072);
        let (dr, dw) = tokio::io::split(desktop);
        let generation = db::id();
        let peer = Peer::spawn(dr, dw, core.handler(generation.clone()));
        core.nodes.lock().current.insert(
            ("local".into(), false),
            Arc::new(Node {
                side_chat: false,
                supports_session_title: false,
                supports_context_usage: true,
                supports_remote_mcp_bridge: false,
                supports_inline_skills: false,
                remote_channel: None,
                last_used: Mutex::new(Instant::now()),
                exited: None,
                remote: None,
                generation,
                peer,
                local_model_gateway: tokio::sync::OnceCell::new(),
                local_fetch_proxy: tokio::sync::OnceCell::new(),
                supports_network_settings: false,
            }),
        );
        let (rr, mut rw) = tokio::io::split(runtime);
        let mut lines = BufReader::new(rr).lines();

        let open_task = tokio::spawn({
            let core = core.clone();
            let sid = sid.clone();
            async move { core.open(&sid).await }
        });
        let open_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
        rw.write_all(
            format!(
                "{}\n",
                json!({"jsonrpc":"2.0","id":open_req["id"],"result":{"sessionId":sid,"model":"test/old"}})
            )
            .as_bytes(),
        )
        .await?;
        open_task.await??;

        let config_task = tokio::spawn({
            let core = core.clone();
            let sid = sid.clone();
            async move { core.config(&sid, json!({"model": "test/next"})).await }
        });
        let config_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
        assert_eq!(config_req["method"], "session.updateConfig");

        // Live B snapshot covers N = 1 line (5000 tokens).
        let live_b = json!({
            "jsonrpc": "2.0",
            "method": "event.session",
            "params": {
                "sessionId": sid,
                "rootSessionId": sid,
                "timestamp": TIME,
                "payload": {
                    "kind": "context_updated",
                    "contextSeq": 3,
                    "contextUsage": {
                        "usedTokens": 5000,
                        "contextWindow": 8192,
                        "systemPromptTokens": 40,
                        "toolDefinitionsTokens": 60,
                        "conversationTokens": 200,
                        "model": "test/next",
                        "isEstimated": false,
                        "updatedAt": TIME
                    }
                }
            }
        });
        rw.write_all(format!("{live_b}\n").as_bytes()).await?;
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), delivered.recv())
            .await?
            .unwrap();
        assert_eq!(core.db.get_context_snapshot(&sid)?.unwrap().1, 1);

        // Append line N+1 = 2 (user text "文字文字" -> 1 Pi tail token / 3 CJK tokens).
        let extra = json!({"type":"message","id":"m2","parentId":"m1","message":{"role":"user","content":"文字文字"}});
        if !stats_after_commit {
            core.history.append(&sid, &[extra.to_string()])?;
            // Stats read before commit writes wrong model A covering 2 lines.
            let pre = core.session_token_stats(&sid)?.context_usage.unwrap();
            assert_eq!(pre.model.as_deref(), Some("test/old"));
            assert_eq!(core.db.get_context_snapshot(&sid)?.unwrap().1, 2);
        }

        let (gate_ready_tx, gate_ready_rx) = tokio::sync::oneshot::channel();
        let gate_core = core.clone();
        let gate_sid = sid.clone();
        let extra_line = extra.to_string();
        let gate_thread = stats_after_commit.then(|| {
            std::thread::spawn(move || -> Result<()> {
                let _hold = gate_core.notification_gate.lock();
                let _ = gate_ready_tx.send(());
                let deadline = Instant::now() + std::time::Duration::from_secs(3);
                while gate_core.db.get(Sessions, &gate_sid)?["model"] != "test/next" {
                    assert!(Instant::now() < deadline, "timed out waiting for commit");
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                gate_core.history.append(&gate_sid, &[extra_line])?;
                let post = gate_core
                    .session_token_stats(&gate_sid)?
                    .context_usage
                    .unwrap();
                assert_eq!(post.model.as_deref(), Some("test/next"));
                assert_eq!(gate_core.db.get_context_snapshot(&gate_sid)?.unwrap().1, 2);
                Ok(())
            })
        });
        if stats_after_commit {
            gate_ready_rx.await?;
        }

        let reply = json!({
            "jsonrpc": "2.0",
            "id": config_req["id"],
            "result": {
                "ok": true,
                "contextSeq": 2,
                "contextUsage": {
                    "usedTokens": 120,
                    "contextWindow": 8192,
                    "systemPromptTokens": 40,
                    "toolDefinitionsTokens": 60,
                    "conversationTokens": 20,
                    "model": "test/next",
                    "isEstimated": true,
                    "updatedAt": TIME
                }
            }
        });
        rw.write_all(format!("{reply}\n").as_bytes()).await?;
        let updated = config_task.await??;
        if let Some(handle) = gate_thread {
            handle.join().unwrap()?;
        }
        assert_eq!(updated["model"], "test/next");

        if stats_after_commit {
            // Reconciliation saw stored_lines (2) > covered_lines (1) for model B and preserved it.
            let (stored, stored_lines) = core.db.get_context_snapshot(&sid)?.unwrap();
            assert_eq!(stored_lines, 2);
            assert_eq!(stored.model.as_deref(), Some("test/next"));
            assert_eq!(stored.conversation_tokens, Some(4)); // m1 ("abcd"=1) + m2 ("文字文字"=3)
        } else {
            // Reconciliation restored live B at its original cursor (1 line), NOT 2 lines,
            // so the next stats read still accounts for appended line 2.
            let (stored, stored_lines) = core.db.get_context_snapshot(&sid)?.unwrap();
            assert_eq!(stored_lines, 1);
            assert_eq!(stored.model.as_deref(), Some("test/next"));
            assert_eq!(stored.used_tokens, Some(5000));
            let after = core.session_token_stats(&sid)?.context_usage.unwrap();
            assert_eq!(after.model.as_deref(), Some("test/next"));
            assert_eq!(after.conversation_tokens, Some(4));
            assert_eq!(core.db.get_context_snapshot(&sid)?.unwrap().1, 2);
        }
    }
    Ok(())
}

#[tokio::test]
async fn unsequenced_same_model_events_follow_rpc_receive_order() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    for event_before_reply in [true, false] {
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
        let project = core.db.project(
            None,
            &json!({"name":"SameModelOrder","defaultModel":"test/old"}),
            &ApprovalMode::Auto,
        )?;
        let s = core.db.session(
            &json!({"scope":"project","projectId":id(&project),"model":"test/old"}),
            None,
        )?;
        let sid = id(&s).to_owned();
        let (desktop, runtime) = tokio::io::duplex(131072);
        let (dr, dw) = tokio::io::split(desktop);
        let generation = db::id();
        let peer = Peer::spawn(dr, dw, core.handler(generation.clone()));
        core.nodes.lock().current.insert(
            ("local".into(), false),
            Arc::new(Node {
                side_chat: false,
                supports_session_title: false,
                supports_context_usage: true,
                supports_remote_mcp_bridge: false,
                supports_inline_skills: false,
                remote_channel: None,
                last_used: Mutex::new(Instant::now()),
                exited: None,
                remote: None,
                generation,
                peer,
                local_model_gateway: tokio::sync::OnceCell::new(),
                local_fetch_proxy: tokio::sync::OnceCell::new(),
                supports_network_settings: false,
            }),
        );
        let (rr, mut rw) = tokio::io::split(runtime);
        let mut lines = BufReader::new(rr).lines();

        let open_task = tokio::spawn({
            let core = core.clone();
            let sid = sid.clone();
            async move { core.open(&sid).await }
        });
        let open_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
        rw.write_all(
            format!(
                "{}\n",
                json!({"jsonrpc":"2.0","id":open_req["id"],"result":{"sessionId":sid,"model":"test/old"}})
            )
            .as_bytes(),
        )
        .await?;
        open_task.await??;

        let config_task = tokio::spawn({
            let core = core.clone();
            let sid = sid.clone();
            async move { core.config(&sid, json!({"thinkingLevel": "high"})).await }
        });
        let config_req: Value = serde_json::from_str(&lines.next_line().await?.unwrap())?;
        assert_eq!(config_req["method"], "session.updateConfig");

        let live_event = json!({
            "jsonrpc": "2.0",
            "method": "event.session",
            "params": {
                "sessionId": sid,
                "rootSessionId": sid,
                "timestamp": TIME,
                "payload": {
                    "kind": "context_updated",
                    "contextUsage": {
                        "usedTokens": 7000,
                        "contextWindow": 4096,
                        "systemPromptTokens": 40,
                        "toolDefinitionsTokens": 60,
                        "conversationTokens": 6900,
                        "model": "test/old",
                        "isEstimated": false,
                        "updatedAt": TIME
                    }
                }
            }
        });
        let config_reply = json!({
            "jsonrpc": "2.0",
            "id": config_req["id"],
            "result": {
                "ok": true,
                "contextUsage": {
                    "usedTokens": 120,
                    "contextWindow": 4096,
                    "systemPromptTokens": 40,
                    "toolDefinitionsTokens": 60,
                    "conversationTokens": 20,
                    "model": "test/old",
                    "isEstimated": true,
                    "updatedAt": TIME
                }
            }
        });
        let batch = if event_before_reply {
            format!("{live_event}\n{config_reply}\n")
        } else {
            format!("{config_reply}\n{live_event}\n")
        };
        rw.write_all(batch.as_bytes()).await?;

        let updated = config_task.await??;
        assert_eq!(updated["thinkingLevel"], "high");

        let stored = core.db.get_context_snapshot(&sid)?.unwrap().0;
        let expected_tokens = if event_before_reply { 120 } else { 7000 };
        assert_eq!(
            stored.used_tokens,
            Some(expected_tokens),
            "event_before_reply={event_before_reply}"
        );
        assert_eq!(core.session_token_stats(&sid)?.context_usage, Some(stored));

        let mut emitted = Vec::new();
        while let Ok(event) = delivered.try_recv() {
            if event["payload"]["kind"] == "context_updated" {
                emitted.push(event["payload"]["contextUsage"]["usedTokens"].as_i64());
            }
        }
        assert_eq!(
            emitted.last().copied().flatten(),
            Some(expected_tokens),
            "event_before_reply={event_before_reply}"
        );
    }
    Ok(())
}

#[test]
fn failed_live_write_and_concurrent_stats_write_never_share_a_revision() -> Result<()> {
    let seed_rev_5 = |core: &Core, sid: &str| -> Result<()> {
        let seed = SessionContextUsage {
            used_tokens: Some(120),
            context_window: Some(4096),
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(50),
            conversation_tokens: Some(30),
            model: Some("test/alias".into()),
            is_estimated: true,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let mut rev = 0;
        for _ in 0..5 {
            rev = core.db.upsert_context_snapshot(sid, &seed, 0)?;
        }
        assert_eq!(rev, 5);
        Ok(())
    };
    let live_event = |sid: &str, tokens: i64| {
        json!({
            "sessionId": sid,
            "rootSessionId": sid,
            "timestamp": TIME,
            "payload": {
                "kind": "context_updated",
                "contextUsage": {
                    "usedTokens": tokens,
                    "contextWindow": 4096,
                    "systemPromptTokens": 40,
                    "toolDefinitionsTokens": 50,
                    "conversationTokens": tokens - 90,
                    "model": "test/alias",
                    "isEstimated": false,
                    "updatedAt": TIME
                }
            }
        })
    };

    // Case A: stats read starts at rev 5, live write fails and claims (5, 1),
    // storage recovers, then stats resumes — stats rejects the stale write, AND an
    // immediate repeated stats read recovers the 9,000-token live snapshot instead of
    // replacing it with a stale estimate.
    {
        let dir = tempdir()?;
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let core = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(move |name, p| {
                if name == "marisa://session-stream" {
                    sink.lock().push(p);
                }
                Ok(())
            }),
        )?;
        let project = database_project(&core.db, "AtomicRevA")?;
        let s = session(&core, &project, None, None)?;
        let sid = id(&s);
        seed_rev_5(&core, sid)?;
        append(
            &core,
            &s,
            &[json!({"type":"message","id":"u1","message":{"role":"user","content":"abcd"}})],
        )?;
        core.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_ins_a BEFORE INSERT ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT,'insert failed'); END; \
             CREATE TRIGGER fail_upd_a BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT,'update failed'); END;",
        )?;

        let mut injected = false;
        let stats = core.session_token_stats_with_hook(sid, || {
            if injected {
                return;
            }
            injected = true;
            core.incoming("peer", "event.session", live_event(sid, 9000))
                .unwrap();
            core.db
                .0
                .lock()
                .execute_batch("DROP TRIGGER fail_ins_a; DROP TRIGGER fail_upd_a;")
                .unwrap();
        })?;
        let live_usage = events.lock().last().unwrap()["payload"]["contextUsage"].clone();
        assert_eq!(
            (
                live_usage["revision"].as_i64(),
                live_usage["fallbackSeq"].as_i64()
            ),
            (Some(5), Some(1))
        );
        // After rejecting its stale write due to LocalChanged, stats immediately reconciles the
        // retained 9,000-token live snapshot to SQLite at (6, 0) instead of returning stale rev 5.
        let stats_usage = stats.context_usage.unwrap();
        assert_eq!(stats_usage.used_tokens, Some(9000));
        assert!(!stats_usage.is_estimated);
        assert_eq!(
            (stats_usage.revision, stats_usage.fallback_seq),
            (Some(6), None)
        );
        assert_eq!(core.db.get_context_snapshot(sid)?.unwrap().0, stats_usage);

        // Immediate repeated stats read stays on the reconciled 9,000-token snapshot at (6, 0).
        let second_read = core.session_token_stats(sid)?.context_usage.unwrap();
        assert_eq!(second_read, stats_usage);

        core.incoming("peer", "event.session", live_event(sid, 15000))?;
        let recovered = events.lock().last().unwrap()["payload"]["contextUsage"].clone();
        assert_eq!(
            (
                recovered["revision"].as_i64(),
                recovered["fallbackSeq"].as_i64()
            ),
            (Some(7), None)
        );
    }

    // Case B: deterministically force BOTH lock acquisition orders right at context_revisions.
    for live_first in [true, false] {
        let dir = tempdir()?;
        let core = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = database_project(&core.db, if live_first { "OrderB1" } else { "OrderB2" })?;
        let s = session(&core, &project, None, None)?;
        let sid = id(&s).to_owned();
        seed_rev_5(&core, &sid)?;
        append(
            &core,
            &s,
            &[json!({"type":"message","id":"u2","message":{"role":"user","content":"abcd"}})],
        )?;
        core.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_live_only BEFORE UPDATE ON session_context_snapshots \
             WHEN NEW.is_estimated = 0 BEGIN SELECT RAISE(ABORT,'live write failed'); END;",
        )?;

        let (stats_ready_tx, stats_ready_rx) = std::sync::mpsc::channel::<()>();
        let (live_ready_tx, live_ready_rx) = std::sync::mpsc::channel::<()>();
        let (stats_go_tx, stats_go_rx) = std::sync::mpsc::channel::<()>();
        let (live_go_tx, live_go_rx) = std::sync::mpsc::channel::<()>();
        let (stats_done_tx, stats_done_rx) = std::sync::mpsc::channel();
        let (live_done_tx, live_done_rx) = std::sync::mpsc::channel();

        let stats_core = core.clone();
        let stats_sid = sid.clone();
        let stats_thread = std::thread::spawn(move || {
            let mut ready = Some(stats_ready_tx);
            let mut go = Some(stats_go_rx);
            let res = stats_core.session_token_stats_with_hook(&stats_sid, || {
                if let Some(tx) = ready.take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = go.take() {
                    let _ = rx.recv();
                }
            });
            let _ = stats_done_tx.send(res);
        });

        let live_core = core.clone();
        let live_sid = sid.clone();
        let live_thread = std::thread::spawn(move || {
            let mut usage = SessionContextUsage {
                used_tokens: Some(9000),
                context_window: Some(4096),
                system_prompt_tokens: Some(40),
                tool_definitions_tokens: Some(50),
                conversation_tokens: Some(8910),
                model: Some("test/alias".into()),
                is_estimated: false,
                updated_at: Some(TIME.into()),
                ..Default::default()
            };
            live_core.persist_context_snapshot_with_hooks(
                &live_sid,
                &mut usage,
                None,
                || {
                    let _ = live_ready_tx.send(());
                    let _ = live_go_rx.recv();
                },
                || {},
            );
            let _ = live_done_tx.send(usage);
        });

        // Both threads are now parked immediately before acquiring context_revisions.lock().
        let wait = std::time::Duration::from_secs(3);
        if stats_ready_rx.recv_timeout(wait).is_err() || live_ready_rx.recv_timeout(wait).is_err() {
            let _ = stats_go_tx.send(());
            let _ = live_go_tx.send(());
            panic!("workers failed to reach allocation boundary");
        }
        if live_first {
            live_go_tx.send(()).unwrap();
            let live_usage = match live_done_rx.recv_timeout(wait) {
                Ok(usage) => usage,
                Err(error) => {
                    let _ = stats_go_tx.send(());
                    panic!("live worker timed out while stats worker was parked: {error}");
                }
            };
            stats_go_tx.send(()).unwrap();
            let stats_usage = stats_done_rx
                .recv_timeout(wait)
                .expect("stats worker timed out")?
                .context_usage
                .unwrap();
            stats_thread.join().unwrap();
            live_thread.join().unwrap();
            assert_eq!(
                (live_usage.revision, live_usage.fallback_seq),
                (Some(5), Some(1))
            );
            assert_eq!(
                (stats_usage.revision, stats_usage.fallback_seq),
                (Some(5), Some(1))
            );
            assert_eq!(stats_usage.used_tokens, Some(9000));
            assert_eq!(
                core.db.get_context_snapshot(&sid)?.unwrap().0.revision,
                Some(5)
            );
        } else {
            stats_go_tx.send(()).unwrap();
            let stats_usage = match stats_done_rx.recv_timeout(wait) {
                Ok(res) => res?.context_usage.unwrap(),
                Err(error) => {
                    let _ = live_go_tx.send(());
                    panic!("stats worker timed out while live worker was parked: {error}");
                }
            };
            live_go_tx.send(()).unwrap();
            let live_usage = live_done_rx
                .recv_timeout(wait)
                .expect("live worker timed out");
            stats_thread.join().unwrap();
            live_thread.join().unwrap();
            assert_eq!(
                (stats_usage.revision, stats_usage.fallback_seq),
                (Some(6), None)
            );
            assert_eq!(
                (live_usage.revision, live_usage.fallback_seq),
                (Some(6), Some(1))
            );
        }
    }

    // Case C: two separate desktop Core instances sharing one SQLite database.
    // Instance A fails at revision 5, and Instance B commits revision 6 BEFORE Instance A
    // finishes computing its fallback — Instance A must still emit (5, 1) so B's (6, 0) wins.
    {
        let dir = tempdir()?;
        let core_a = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let core_b = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = database_project(&core_a.db, "SharedDb")?;
        let s = session(&core_a, &project, None, None)?;
        let sid = id(&s);
        seed_rev_5(&core_a, sid)?;
        core_a.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_shared_ins BEFORE INSERT ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT,'insert failed'); END; \
             CREATE TRIGGER fail_shared_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT,'update failed'); END;",
        )?;

        let mut usage_a = SessionContextUsage {
            used_tokens: Some(9000),
            context_window: Some(4096),
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(50),
            conversation_tokens: Some(8910),
            model: Some("test/alias".into()),
            is_estimated: false,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let mut persisted_b = None;
        core_a.persist_context_snapshot_with_hooks(
            sid,
            &mut usage_a,
            None,
            || {},
            || {
                // Storage recovers and Instance B commits revision 6 BEFORE A computes its fallback!
                core_b
                    .db
                    .0
                    .lock()
                    .execute_batch("DROP TRIGGER fail_shared_ins; DROP TRIGGER fail_shared_upd;")
                    .unwrap();
                core_b
                    .history
                    .append(
                        sid,
                        &[json!({"type":"message","id":"u3","message":{"role":"user","content":"abcd"}})
                            .to_string()],
                    )
                    .unwrap();
                persisted_b = core_b.session_token_stats(sid).unwrap().context_usage;
            },
        );
        let order_a = (usage_a.revision.unwrap(), usage_a.fallback_seq.unwrap_or(0));
        let persisted_b = persisted_b.unwrap();
        let order_b = (
            persisted_b.revision.unwrap(),
            persisted_b.fallback_seq.unwrap_or(0),
        );
        assert_eq!(order_a, (5, 1));
        assert_eq!(order_b, (6, 0));
        assert!(order_b > order_a);
    }

    // Case D: two desktop Core instances sharing SQLite & JSONL.
    // Desktop A receives a same-model live prompt-change snapshot (invalidating an older
    // 7,000-token assistant response) and cannot persist it. SQLite recovers, a user message
    // is appended (no new assistant reply), and Desktop B derives revision 6 from the old row +
    // JSONL tail without seeing A's prompt change. Desktop A's next stats read must NOT discard
    // its pending live prompt change: it must keep the 2,000/200 prompt breakdown, keep the old
    // 7,000-token provider count invalidated, and commit revision 7 for both instances.
    // Conversely, if Desktop B commits a newer LIVE snapshot (rev 8) and derives rev 9 on top,
    // Desktop A must discard an older failed pending snapshot from rev 7 and adopt rev 9.
    {
        let dir = tempdir()?;
        let core_a = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let core_b = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = database_project(&core_a.db, "SharedDbPromptChange")?;
        let s = session(&core_a, &project, None, None)?;
        let sid = id(&s);
        let old_reply = {
            let mut reply = assistant("old", TIME, 6985);
            reply["parentId"] = json!("sys0");
            reply
        };
        core_a.history.append(
            sid,
            &[
                json!({"type":"message","id":"sys0","parentId":null,"message":{"role":"system","content":"base"}})
                    .to_string(),
                old_reply.to_string(),
            ],
        )?;
        let mut rev = 0;
        let old_measured = SessionContextUsage {
            used_tokens: Some(7000),
            context_window: Some(4096),
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(50),
            conversation_tokens: Some(1),
            model: Some("test/alias".into()),
            is_estimated: false,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        for _ in 0..5 {
            rev = core_a.db.upsert_context_snapshot(sid, &old_measured, 2)?;
        }
        assert_eq!(rev, 5);

        core_a.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_prompt_ins BEFORE INSERT ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT,'insert failed'); END; \
             CREATE TRIGGER fail_prompt_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT,'update failed'); END;",
        )?;

        let mut prompt_changed_a = SessionContextUsage {
            used_tokens: Some(2201),
            context_window: Some(4096),
            system_prompt_tokens: Some(2000),
            tool_definitions_tokens: Some(200),
            conversation_tokens: Some(1),
            model: Some("test/alias".into()),
            is_estimated: true,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let mut derived_b = None;
        core_a.persist_context_snapshot_with_hooks(
            sid,
            &mut prompt_changed_a,
            None,
            || {},
            || {
                core_b
                    .db
                    .0
                    .lock()
                    .execute_batch("DROP TRIGGER fail_prompt_ins; DROP TRIGGER fail_prompt_upd;")
                    .unwrap();
                core_b
                    .history
                    .append(
                        sid,
                        &[json!({"type":"message","id":"u3","parentId":"old","message":{"role":"user","content":"abcd"}})
                            .to_string()],
                    )
                    .unwrap();
                derived_b = core_b.session_token_stats(sid).unwrap().context_usage;
            },
        );
        assert_eq!(
            (prompt_changed_a.revision, prompt_changed_a.fallback_seq),
            (Some(5), Some(1))
        );
        let derived_b = derived_b.unwrap();
        assert_eq!(
            (derived_b.revision, derived_b.fallback_seq),
            (Some(6), None)
        );
        assert!(!derived_b.is_estimated);
        assert_eq!(derived_b.used_tokens, Some(7001));
        assert_eq!(derived_b.system_prompt_tokens, Some(40));

        // Desktop A reconciles its retained live prompt change over B's derived rev 6:
        // live prompt breakdown survives, old 7,000 provider count stays invalidated, and rev 7
        // is persisted for both instances.
        let reconciled_a = core_a.session_token_stats(sid)?.context_usage.unwrap();
        assert!(reconciled_a.is_estimated);
        assert_eq!(reconciled_a.system_prompt_tokens, Some(2000));
        assert_eq!(reconciled_a.tool_definitions_tokens, Some(200));
        assert_eq!(reconciled_a.conversation_tokens, Some(2)); // "done"(1) + "abcd"(1)
        assert_eq!(reconciled_a.used_tokens, Some(2202));
        assert_eq!(
            (reconciled_a.revision, reconciled_a.fallback_seq),
            (Some(7), None)
        );
        assert_eq!(
            core_b.session_token_stats(sid)?.context_usage,
            Some(reconciled_a.clone())
        );
        assert_eq!(
            core_a.db.get_context_snapshot(sid)?.unwrap(),
            (reconciled_a, 3)
        );

        // Conversely, if Desktop A fails at rev 7 and Desktop B commits a newer LIVE snapshot
        // (rev 8) followed by a derived snapshot (rev 9), Desktop A must adopt rev 9 and clear
        // its older pending live update.
        core_a.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_sup_ins BEFORE INSERT ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT,'insert failed'); END; \
             CREATE TRIGGER fail_sup_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT,'update failed'); END;",
        )?;
        let mut stale_a = SessionContextUsage {
            used_tokens: Some(3333),
            context_window: Some(4096),
            system_prompt_tokens: Some(3000),
            tool_definitions_tokens: Some(300),
            conversation_tokens: Some(33),
            model: Some("test/alias".into()),
            is_estimated: true,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let mut live_then_derived_b = None;
        core_a.persist_context_snapshot_with_hooks(
            sid,
            &mut stale_a,
            None,
            || {},
            || {
                core_b
                    .db
                    .0
                    .lock()
                    .execute_batch("DROP TRIGGER fail_sup_ins; DROP TRIGGER fail_sup_upd;")
                    .unwrap();
                let mut live_b = SessionContextUsage {
                    used_tokens: Some(550),
                    context_window: Some(4096),
                    system_prompt_tokens: Some(120),
                    tool_definitions_tokens: Some(80),
                    conversation_tokens: Some(2),
                    model: Some("test/alias".into()),
                    is_estimated: true,
                    updated_at: Some(TIME.into()),
                    ..Default::default()
                };
                assert_eq!(core_b.persist_context_snapshot(sid, &mut live_b).0, Some(8));
                core_b
                    .history
                    .append(
                        sid,
                        &[json!({"type":"message","id":"u4","parentId":"u3","message":{"role":"user","content":"efgh"}})
                            .to_string()],
                    )
                    .unwrap();
                live_then_derived_b = core_b.session_token_stats(sid).unwrap().context_usage;
            },
        );
        let live_then_derived_b = live_then_derived_b.unwrap();
        assert_eq!(live_then_derived_b.revision, Some(9));
        assert_eq!(live_then_derived_b.system_prompt_tokens, Some(120));
        assert_eq!(live_then_derived_b.tool_definitions_tokens, Some(80));
        let adopted_a = core_a.session_token_stats(sid)?.context_usage.unwrap();
        assert_eq!(adopted_a, live_then_derived_b);
        assert!(core_a
            .context_revisions
            .lock()
            .get(sid)
            .and_then(|state| state.pending_live.as_ref())
            .is_none());
    }

    // Case E: In-flight stats read on Desktop A overlaps with a failed live prompt-change update
    // retained at (5, 1) AND Desktop B's derived rev 6 (live_revision = 5) — covering BOTH:
    // 1. Derived-write path (`derived = true`): A must revalidate in-memory state independently of
    //    SQLite rev 6, refuse to overwrite/clear `pending_live`, and reconcile to rev 7 keeping
    //    the live 2,000/200 prompt breakdown and keeping the 7,000 provider count invalidated.
    // 2. Read-only path (`derived = false`, rev 6 already covers all JSONL lines): A must
    //    revalidate before returning so it never returns derived rev 6 `(6, 0)` over `(5, 1)`
    //    (reconciling to rev 7 when writable, or returning `(5, 1)` when writes are still blocked).
    for mode in ["derived_write", "readonly_writable", "readonly_blocked"] {
        let dir = tempdir()?;
        let core_a = Arc::new(Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?);
        let core_b = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let provider = format!("{CUSTOM_PREFIX}{}", uuid::Uuid::new_v4());
        let custom_model = format!("{provider}/m1");
        let project = core_a.db.project(
            None,
            &json!({"name": "InFlightPendingLive", "defaultModel": custom_model}),
            &ApprovalMode::Auto,
        )?;
        let s = session(&core_a, &project, None, None)?;
        let sid = id(&s);
        let old_reply = json!({
            "type": "message",
            "id": "old",
            "parentId": "sys0",
            "timestamp": TIME,
            "message": {
                "role": "assistant",
                "content": "done",
                "provider": provider,
                "model": "m1",
                "usage": {"input": 10, "output": 6985, "reasoning": 2, "cacheRead": 4, "cacheWrite": 1}
            }
        });
        core_a.history.append(
            sid,
            &[
                json!({"type":"message","id":"sys0","parentId":null,"message":{"role":"system","content":"base"}})
                    .to_string(),
                old_reply.to_string(),
                json!({"type":"message","id":"u3","parentId":"old","message":{"role":"user","content":"abcd"}})
                    .to_string(),
            ],
        )?;
        let mut rev = 0;
        let old_measured = SessionContextUsage {
            used_tokens: Some(7000),
            context_window: None,
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(50),
            conversation_tokens: Some(1),
            model: Some(custom_model.clone()),
            is_estimated: false,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        for _ in 0..5 {
            rev = core_a.db.upsert_context_snapshot(sid, &old_measured, 2)?;
        }
        assert_eq!(rev, 5);
        // Seed Desktop A's in-memory floor at (5, 0) to match the exact (5, 0) -> (5, 1) vs (6, 0) race.
        core_a.note_context_revision(sid, 5, 5);

        core_a.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_inflight_ins BEFORE INSERT ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT,'insert failed'); END; \
             CREATE TRIGGER fail_inflight_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT,'update failed'); END;",
        )?;

        let mut injected = false;
        let in_flight = core_a.session_token_stats_with_hooks(
            sid,
            || {
                if injected {
                    return;
                }
                injected = true;
                // While this stats read is in flight (captured state_before = (5, 0), 3 lines),
                // Desktop A's live prompt-change fails at base_rev = 5 while Desktop B commits
                // derived rev 6 (live_revision = 5, 3 lines).
                let mut prompt_changed_a = SessionContextUsage {
                    used_tokens: Some(2201),
                    context_window: None,
                    system_prompt_tokens: Some(2000),
                    tool_definitions_tokens: Some(200),
                    conversation_tokens: Some(1),
                    model: Some(custom_model.clone()),
                    is_estimated: true,
                    updated_at: Some(TIME.into()),
                    ..Default::default()
                };
                core_a.persist_context_snapshot_with_hooks(
                    sid,
                    &mut prompt_changed_a,
                    Some(2),
                    || {},
                    || {
                        core_b
                            .db
                            .0
                            .lock()
                            .execute_batch(
                                "DROP TRIGGER fail_inflight_ins; DROP TRIGGER fail_inflight_upd;",
                            )
                            .unwrap();
                        let b_derived = core_b
                            .session_token_stats(sid)
                            .unwrap()
                            .context_usage
                            .unwrap();
                        assert_eq!((b_derived.revision, b_derived.fallback_seq), (Some(6), None));
                        assert!(!b_derived.is_estimated);
                        assert_eq!(b_derived.used_tokens, Some(7001));
                    },
                );
                assert_eq!(
                    (prompt_changed_a.revision, prompt_changed_a.fallback_seq),
                    (Some(5), Some(1))
                );
                match mode {
                    "readonly_blocked" => {
                        // Read-only path (`derived = false`, rev 6 covers all 3 lines) while
                        // writes are blocked again: must never return derived rev 6 `(6, 0)` over `(5, 1)`.
                        core_a
                            .db
                            .0
                            .lock()
                            .execute_batch(
                                "CREATE TRIGGER fail_ro_ins BEFORE INSERT ON session_context_snapshots \
                                 BEGIN SELECT RAISE(ABORT,'insert failed'); END; \
                                 CREATE TRIGGER fail_ro_upd BEFORE UPDATE ON session_context_snapshots \
                                 BEGIN SELECT RAISE(ABORT,'update failed'); END;",
                            )
                            .unwrap();
                    }
                    "readonly_writable" => {
                        // Read-only path (`derived = false`, rev 6 covers all 3 lines) while
                        // SQLite is writable: revalidation retries and commits rev 7 immediately.
                    }
                    "derived_write" => {
                        // Derived-write path (`window_resolved = true` -> `derived = true`): A computes
                        // a derived write on top of rev 6, then MUST catch LocalChanged (5, 1) > (5, 0),
                        // preserve pending_live, and reconcile to rev 7 with 2,000/200 and 32768 window.
                        core_a
                            .model_settings
                            .save(
                                serde_json::from_value(json!({
                                    "builtinProviders": {},
                                    "customProviders": [{
                                        "id": provider,
                                        "name": "InFlight",
                                        "enabled": true,
                                        "baseUrl": "http://127.0.0.1:8765/v1",
                                        "maxTokensField": "max_tokens",
                                        "models": [{
                                            "id": "m1",
                                            "name": "M1",
                                            "enabled": true,
                                            "contextWindow": 32768,
                                            "maxTokens": 512,
                                            "modalities": ["text"],
                                            "thinkingLevels": ["off"],
                                            "defaultThinkingLevel": "off"
                                        }]
                                    }]
                                }))
                                .unwrap(),
                            )
                            .unwrap();
                    }
                    _ => unreachable!(),
                }
            },
            || {},
        )?;
        let ctx = in_flight.context_usage.unwrap();
        assert!(ctx.is_estimated);
        assert_eq!(ctx.system_prompt_tokens, Some(2000));
        assert_eq!(ctx.tool_definitions_tokens, Some(200));
        if mode == "readonly_blocked" {
            assert_eq!((ctx.revision, ctx.fallback_seq), (Some(5), Some(1)));
            assert_eq!(ctx.used_tokens, Some(2201));
            // Once writable again, the next read reconciles and commits rev 7.
            core_a
                .db
                .0
                .lock()
                .execute_batch("DROP TRIGGER fail_ro_ins; DROP TRIGGER fail_ro_upd;")?;
            let recovered = core_a.session_token_stats(sid)?.context_usage.unwrap();
            assert!(recovered.is_estimated);
            assert_eq!(recovered.system_prompt_tokens, Some(2000));
            assert_eq!(recovered.tool_definitions_tokens, Some(200));
            assert_eq!(recovered.used_tokens, Some(2202));
            assert_eq!(
                (recovered.revision, recovered.fallback_seq),
                (Some(7), None)
            );
        } else {
            assert_eq!((ctx.revision, ctx.fallback_seq), (Some(7), None));
            assert_eq!(ctx.used_tokens, Some(2202));
            if mode == "derived_write" {
                assert_eq!(ctx.context_window, Some(32768));
            }
            assert_eq!(core_a.db.get_context_snapshot(sid)?.unwrap(), (ctx, 3));
        }
    }

    // Case F: Fallback arrives AFTER SQLite rejects a derived write (`RevisionChanged`) and
    // releases `context_revisions.lock()`.
    // Desktop A reads rev 4, Desktop B derives rev 5 (`live_revision = 4`, rejecting A's
    // conditional write). After rejection, A retains a failed live prompt-change update at
    // `(5, 1)`. Covers six interleavings:
    // 1-4. B also derives rev 6 (`live_revision = 4 <= 5`): `writable`, `blocked`,
    //      `reconciled_before_reload`, and `reconciled_across_reload`.
    // 5-6. B stops at rev 5 (`rev == entry.persisted_rev == 5`, `live_revision = 4 <= 5`):
    //      `rev5_writable` (retries and commits rev 6 keeping 2000/200) and `rev5_blocked`
    //      (returns `(5, 1)` rather than B's stale `(5, 0)` 7001, then commits rev 6 once writable).
    for mode in [
        "writable",
        "blocked",
        "reconciled_before_reload",
        "reconciled_across_reload",
        "rev5_writable",
        "rev5_blocked",
    ] {
        let dir = tempdir()?;
        let core_a = Arc::new(Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?);
        let core_b = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = database_project(&core_a.db, "PostRejectionPendingLive")?;
        let s = session(&core_a, &project, None, None)?;
        let sid = id(&s);
        let old_reply = {
            let mut reply = assistant("old", TIME, 6985);
            reply["parentId"] = json!("sys0");
            reply
        };
        core_a.history.append(
            sid,
            &[
                json!({"type":"message","id":"sys0","parentId":null,"message":{"role":"system","content":"base"}})
                    .to_string(),
                old_reply.to_string(),
            ],
        )?;
        let old_measured = SessionContextUsage {
            used_tokens: Some(7000),
            context_window: Some(4096),
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(50),
            conversation_tokens: Some(1),
            model: Some("test/alias".into()),
            is_estimated: false,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let mut rev = 0;
        for _ in 0..4 {
            rev = core_a.db.upsert_context_snapshot(sid, &old_measured, 2)?;
        }
        assert_eq!(rev, 4);

        // Append u3 (line 3) so Desktop A's read at rev 4 attempts a derived write.
        core_a.history.append(
            sid,
            &[json!({"type":"message","id":"u3","parentId":"old","message":{"role":"user","content":"abcd"}})
                .to_string()],
        )?;

        let stop_at_rev5 = matches!(mode, "rev5_writable" | "rev5_blocked");
        let blocked = matches!(mode, "blocked" | "rev5_blocked");
        let mut b_derived_rev5 = false;
        let mut injected_after_reject = false;
        let mut spawned_across_reload = false;
        let mut second_handle: Option<std::thread::JoinHandle<Result<SessionTokenStats>>> = None;
        let result = core_a.session_token_stats_with_all_hooks(
            sid,
            || {},
            || {
                if b_derived_rev5 {
                    return;
                }
                b_derived_rev5 = true;
                // Desktop B derives rev 5 (live_revision = 4) before A's conditional write at rev 4.
                let rev5 = core_b
                    .session_token_stats(sid)
                    .unwrap()
                    .context_usage
                    .unwrap();
                assert_eq!((rev5.revision, rev5.fallback_seq), (Some(5), None));
                assert!(!rev5.is_estimated);
                assert_eq!(rev5.used_tokens, Some(7001));
            },
            || {
                if injected_after_reject {
                    return;
                }
                injected_after_reject = true;
                // After A's write is rejected with RevisionChanged and lock is released:
                // A retains a failed live prompt-change update at (5, 1), and (unless stop_at_rev5)
                // B derives rev 6 (live_revision = 4 <= 5) before A reloads.
                core_a
                    .db
                    .0
                    .lock()
                    .execute_batch(
                        "CREATE TRIGGER fail_rej_ins BEFORE INSERT ON session_context_snapshots \
                         BEGIN SELECT RAISE(ABORT,'insert failed'); END; \
                         CREATE TRIGGER fail_rej_upd BEFORE UPDATE ON session_context_snapshots \
                         BEGIN SELECT RAISE(ABORT,'update failed'); END;",
                    )
                    .unwrap();
                let mut prompt_changed_a = SessionContextUsage {
                    used_tokens: Some(2202),
                    context_window: Some(4096),
                    system_prompt_tokens: Some(2000),
                    tool_definitions_tokens: Some(200),
                    conversation_tokens: Some(2),
                    model: Some("test/alias".into()),
                    is_estimated: true,
                    updated_at: Some(TIME.into()),
                    ..Default::default()
                };
                core_a.persist_context_snapshot_with_hooks(
                    sid,
                    &mut prompt_changed_a,
                    Some(3),
                    || {},
                    || {
                        core_b
                            .db
                            .0
                            .lock()
                            .execute_batch("DROP TRIGGER fail_rej_ins; DROP TRIGGER fail_rej_upd;")
                            .unwrap();
                        if !stop_at_rev5 {
                            core_b
                                .history
                                .append(
                                    sid,
                                    &[json!({"type":"message","id":"u4","parentId":"u3","message":{"role":"user","content":"efgh"}})
                                        .to_string()],
                                )
                                .unwrap();
                            let rev6 = core_b
                                .session_token_stats(sid)
                                .unwrap()
                                .context_usage
                                .unwrap();
                            assert_eq!((rev6.revision, rev6.fallback_seq), (Some(6), None));
                            assert!(!rev6.is_estimated);
                            assert_eq!(rev6.used_tokens, Some(7002));
                        }
                    },
                );
                assert_eq!(
                    (prompt_changed_a.revision, prompt_changed_a.fallback_seq),
                    (Some(5), Some(1))
                );
                match mode {
                    "blocked" | "rev5_blocked" => {
                        core_a
                            .db
                            .0
                            .lock()
                            .execute_batch(
                                "CREATE TRIGGER fail_rej_retry_ins BEFORE INSERT ON session_context_snapshots \
                                 BEGIN SELECT RAISE(ABORT,'insert failed'); END; \
                                 CREATE TRIGGER fail_rej_retry_upd BEFORE UPDATE ON session_context_snapshots \
                                 BEGIN SELECT RAISE(ABORT,'update failed'); END;",
                            )
                            .unwrap();
                    }
                    "reconciled_before_reload" => {
                        let rev7 = core_a
                            .session_token_stats(sid)
                            .unwrap()
                            .context_usage
                            .unwrap();
                        assert_eq!((rev7.revision, rev7.fallback_seq), (Some(7), None));
                        assert!(rev7.is_estimated);
                        assert_eq!(rev7.used_tokens, Some(2203));
                        assert!(core_a
                            .context_revisions
                            .lock()
                            .get(sid)
                            .and_then(|state| state.pending_live.as_ref())
                            .is_none());
                    }
                    "writable" | "reconciled_across_reload" | "rev5_writable" => {}
                    _ => unreachable!(),
                }
            },
            || {
                if mode != "reconciled_across_reload" || spawned_across_reload {
                    return;
                }
                spawned_across_reload = true;
                let (started_tx, started_rx) = std::sync::mpsc::channel();
                let (done_tx, done_rx) = std::sync::mpsc::channel();
                let core_second = core_a.clone();
                let sid_second = sid.to_owned();
                second_handle = Some(std::thread::spawn(move || {
                    let _ = started_tx.send(());
                    let res = core_second.session_token_stats(&sid_second);
                    let _ = done_tx.send(());
                    res
                }));
                started_rx
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .expect("second request should start");
                assert!(
                    matches!(
                        done_rx.recv_timeout(std::time::Duration::from_millis(50)),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    ),
                    "second stats request must be blocked while context_revisions is held across reload"
                );
            },
        )?;
        assert!(injected_after_reject);
        let ctx = result.context_usage.unwrap();
        assert!(ctx.is_estimated);
        assert_eq!(ctx.system_prompt_tokens, Some(2000));
        assert_eq!(ctx.tool_definitions_tokens, Some(200));
        let (expected_rev, expected_conv, expected_used, expected_lines) = if stop_at_rev5 {
            (6, 2, 2202, 3)
        } else {
            (7, 3, 2203, 4)
        };
        if blocked {
            assert_eq!((ctx.revision, ctx.fallback_seq), (Some(5), Some(1)));
            assert_eq!(ctx.used_tokens, Some(2202));
            core_a.db.0.lock().execute_batch(
                "DROP TRIGGER fail_rej_retry_ins; DROP TRIGGER fail_rej_retry_upd;",
            )?;
            let recovered = core_a.session_token_stats(sid)?.context_usage.unwrap();
            assert!(recovered.is_estimated);
            assert_eq!(recovered.system_prompt_tokens, Some(2000));
            assert_eq!(recovered.tool_definitions_tokens, Some(200));
            assert_eq!(recovered.conversation_tokens, Some(expected_conv));
            assert_eq!(recovered.used_tokens, Some(expected_used));
            assert_eq!(
                (recovered.revision, recovered.fallback_seq),
                (Some(expected_rev), None)
            );
            assert_eq!(
                core_a.db.get_context_snapshot(sid)?.unwrap(),
                (recovered, expected_lines)
            );
        } else {
            assert_eq!((ctx.revision, ctx.fallback_seq), (Some(expected_rev), None));
            assert_eq!(ctx.conversation_tokens, Some(expected_conv));
            assert_eq!(ctx.used_tokens, Some(expected_used));
            assert_eq!(
                core_a.db.get_context_snapshot(sid)?.unwrap(),
                (ctx.clone(), expected_lines)
            );
            if let Some(handle) = second_handle {
                let second_ctx = handle
                    .join()
                    .expect("second stats thread should not panic")?
                    .context_usage
                    .unwrap();
                assert_eq!(second_ctx, ctx);
            }
        }
    }

    // Case G: Read-only reload when a stats request captured pending `(5, 1)` while history was
    // unreadable, and before it revalidates, Desktop B derives rev 6 (`live_revision = 5`),
    // Desktop A retains a newer live update at `(6, 1)`, and Desktop B derives rev 7
    // (`live_revision = 5`). Revalidation must compare the current pending `(6, 1)` against the
    // reloaded row's `live_revision` under `context_revisions.lock()` and return `(6, 1)` instead
    // of derived rev 7 `(7, 0)`, then reconcile to rev 8 on the next readable stats read.
    {
        let dir = tempdir()?;
        let core_a = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let core_b = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = database_project(&core_a.db, "ReadOnlyReloadNewerPending")?;
        let s = session(&core_a, &project, None, None)?;
        let sid = id(&s);
        let jsonl_path = dir.path().join("sessions").join(format!("{sid}.jsonl"));

        let sys0 = json!({
            "type": "message",
            "id": "sys0",
            "parentId": null,
            "message": {"role": "system", "content": "base"}
        });
        let old_reply = {
            let mut reply = assistant("old", TIME, 6985);
            reply["parentId"] = json!("sys0");
            reply
        };
        core_a
            .history
            .append(sid, &[sys0.to_string(), old_reply.to_string()])?;
        let old_measured = SessionContextUsage {
            used_tokens: Some(7000),
            context_window: Some(4096),
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(50),
            conversation_tokens: Some(1),
            model: Some("test/alias".into()),
            is_estimated: false,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let mut rev = 0;
        for _ in 0..5 {
            rev = core_a.db.upsert_context_snapshot(sid, &old_measured, 2)?;
        }
        assert_eq!(rev, 5);

        // Make history unreadable so Desktop A retains an initial pending live update at (5, 1).
        std::fs::remove_file(&jsonl_path)?;
        std::fs::create_dir(&jsonl_path)?;
        let mut live_1 = SessionContextUsage {
            used_tokens: Some(1101),
            context_window: Some(4096),
            system_prompt_tokens: Some(1000),
            tool_definitions_tokens: Some(100),
            conversation_tokens: Some(1),
            model: Some("test/alias".into()),
            is_estimated: true,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        assert_eq!(
            core_a.persist_context_snapshot(sid, &mut live_1),
            (None, None)
        );
        assert_eq!((live_1.revision, live_1.fallback_seq), (Some(5), Some(1)));

        let mut injected = false;
        let in_flight = core_a.session_token_stats_with_hooks(
            sid,
            || {
                if injected {
                    return;
                }
                injected = true;
                // History becomes readable with u3; Desktop B derives rev 6 (live_revision = 5).
                std::fs::remove_dir(&jsonl_path).unwrap();
                let u3 = json!({
                    "type": "message",
                    "id": "u3",
                    "parentId": "old",
                    "message": {"role": "user", "content": "abcd"}
                });
                std::fs::write(&jsonl_path, format!("{sys0}\n{old_reply}\n{u3}\n")).unwrap();
                let rev6 = core_b
                    .session_token_stats(sid)
                    .unwrap()
                    .context_usage
                    .unwrap();
                assert_eq!((rev6.revision, rev6.fallback_seq), (Some(6), None));
                assert!(!rev6.is_estimated);
                assert_eq!(rev6.used_tokens, Some(7001));

                // Desktop A retains a newer live prompt-change update at (6, 1) while writes fail,
                // then storage recovers and Desktop B derives rev 7 (live_revision = 5) before this
                // request revalidates on its read-only/skipped-write path.
                core_a
                    .db
                    .0
                    .lock()
                    .execute_batch(
                        "CREATE TRIGGER fail_g_ins BEFORE INSERT ON session_context_snapshots \
                         BEGIN SELECT RAISE(ABORT,'insert failed'); END; \
                         CREATE TRIGGER fail_g_upd BEFORE UPDATE ON session_context_snapshots \
                         BEGIN SELECT RAISE(ABORT,'update failed'); END;",
                    )
                    .unwrap();
                let mut live_2 = SessionContextUsage {
                    used_tokens: Some(2752),
                    context_window: Some(4096),
                    system_prompt_tokens: Some(2500),
                    tool_definitions_tokens: Some(250),
                    conversation_tokens: Some(2),
                    model: Some("test/alias".into()),
                    is_estimated: true,
                    updated_at: Some(TIME.into()),
                    ..Default::default()
                };
                core_a.persist_context_snapshot_with_hooks(
                    sid,
                    &mut live_2,
                    Some(3),
                    || {},
                    || {
                        core_b
                            .db
                            .0
                            .lock()
                            .execute_batch("DROP TRIGGER fail_g_ins; DROP TRIGGER fail_g_upd;")
                            .unwrap();
                        core_b
                            .history
                            .append(
                                sid,
                                &[json!({"type":"message","id":"u4","parentId":"u3","message":{"role":"user","content":"efgh"}})
                                    .to_string()],
                            )
                            .unwrap();
                        let rev7 = core_b
                            .session_token_stats(sid)
                            .unwrap()
                            .context_usage
                            .unwrap();
                        assert_eq!((rev7.revision, rev7.fallback_seq), (Some(7), None));
                        assert!(!rev7.is_estimated);
                        assert_eq!(rev7.used_tokens, Some(7002));
                    },
                );
                assert_eq!((live_2.revision, live_2.fallback_seq), (Some(6), Some(1)));
            },
            || {},
        )?;
        assert!(injected);
        let ctx = in_flight.context_usage.unwrap();
        assert!(ctx.is_estimated);
        assert_eq!((ctx.revision, ctx.fallback_seq), (Some(6), Some(1)));
        assert_eq!(ctx.system_prompt_tokens, Some(2500));
        assert_eq!(ctx.tool_definitions_tokens, Some(250));
        assert_eq!(ctx.used_tokens, Some(2752));

        // Next readable stats call reconciles (6, 1) over derived rev 7 into rev 8.
        let reconciled = core_a.session_token_stats(sid)?.context_usage.unwrap();
        assert!(reconciled.is_estimated);
        assert_eq!(
            (reconciled.revision, reconciled.fallback_seq),
            (Some(8), None)
        );
        assert_eq!(reconciled.system_prompt_tokens, Some(2500));
        assert_eq!(reconciled.tool_definitions_tokens, Some(250));
        assert_eq!(reconciled.conversation_tokens, Some(3)); // "done"(1) + "abcd"(1) + "efgh"(1)
        assert_eq!(reconciled.used_tokens, Some(2753));
        assert_eq!(
            core_a.db.get_context_snapshot(sid)?.unwrap(),
            (reconciled, 4)
        );
    }
    Ok(())
}

#[test]
fn restore_if_displaced_atomically_skips_when_stats_commits_newer_cursor_before_restore_tx(
) -> Result<()> {
    let dir = tempdir()?;
    let core_a = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let core_b = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = core_a.db.project(
        None,
        &json!({"name":"AtomicRestore","defaultModel":"test/next"}),
        &ApprovalMode::Auto,
    )?;
    let s = core_a.db.session(
        &json!({"scope":"project","projectId":id(&project),"model":"test/next"}),
        None,
    )?;
    let sid = id(&s);
    core_a.history.append(
        sid,
        &[
            json!({"type":"message","id":"m1","message":{"role":"user","content":"abcd"}})
                .to_string(),
        ],
    )?;
    let mut live_b = SessionContextUsage {
        used_tokens: Some(5000),
        context_window: Some(8192),
        system_prompt_tokens: Some(40),
        tool_definitions_tokens: Some(60),
        conversation_tokens: Some(200),
        model: Some("test/next".into()),
        is_estimated: false,
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    let live_rev = core_a.db.upsert_context_snapshot(sid, &live_b, 1)?;
    assert_eq!(live_rev, 1);
    // Displace live_b with a wrong-model snapshot at cursor 1 (rev 2).
    let displaced = SessionContextUsage {
        model: Some("test/old".into()),
        used_tokens: Some(300),
        is_estimated: true,
        ..live_b.clone()
    };
    assert_eq!(core_a.db.upsert_context_snapshot(sid, &displaced, 1)?, 2);

    // 1. Prove the check and conditional write hold a single SQLite IMMEDIATE writer lock:
    // a competing writer attempting BEGIN IMMEDIATE after the row read must get SQLITE_BUSY.
    core_b.db.0.lock().busy_timeout(std::time::Duration::ZERO)?;
    let mut writer_error_code = None;
    let outcome = core_a
        .db
        .restore_live_context_snapshot_if_displaced_with_hook(
            sid,
            &live_b,
            1,
            Some(live_rev),
            Some(1),
            || {
                let mut conn_b = core_b.db.0.lock();
                writer_error_code = conn_b
                    .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                    .err()
                    .and_then(|err| err.sqlite_error_code());
            },
        )?;
    assert_eq!(
        writer_error_code,
        Some(rusqlite::ErrorCode::DatabaseBusy),
        "competing writer must hit SQLITE_BUSY between check and conditional write"
    );
    assert_eq!(outcome, LiveRestoreWrite::Written(3));
    assert_eq!(
        core_a.db.get_context_snapshot(sid)?.unwrap().0.revision,
        Some(3)
    );

    // 2. Displace again, then have core_b commit cursor 2 for model B AND hold SQLite's writer
    // lock while core_a attempts a conditional restore — core_a must neither overwrite cursor 2
    // nor publish a stale cursor-1 fallback ranked above core_b's cursor-2 revision.
    core_a.db.0.lock().busy_timeout(std::time::Duration::ZERO)?;
    assert_eq!(core_a.db.upsert_context_snapshot(sid, &displaced, 1)?, 4);
    core_b.history.append(
        sid,
        &[json!({
            "type": "message",
            "id": "m2",
            "parentId": "m1",
            "message": {"role": "user", "content": "文字文字"}
        })
        .to_string()],
    )?;
    let committed = core_b.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(committed.model.as_deref(), Some("test/next"));
    assert_eq!(committed.revision, Some(5));

    let restored = {
        let mut conn_b = core_b.db.0.lock();
        let _writer_lock =
            conn_b.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        core_a.restore_live_context_snapshot_if_displaced(sid, &mut live_b, Some(3), Some(1))
    };
    assert_eq!(restored, None);
    assert_eq!(live_b.fallback_seq, None);
    let (stored, stored_lines) = core_a.db.get_context_snapshot(sid)?.unwrap();
    assert_eq!(stored_lines, 2);
    assert_eq!(stored.model.as_deref(), Some("test/next"));
    assert_eq!(stored.revision, Some(5));
    assert_eq!(stored.conversation_tokens, Some(4));

    // 3. Hold SQLite's writer lock while the committed row still requires restoration (wrong-model
    // displaced row). That exercises the DB `Err(SQLITE_BUSY)` and coordinator `Err` branches and
    // verifies that coordinator returns `None` without assigning a fallback sequence.
    assert_eq!(core_a.db.upsert_context_snapshot(sid, &displaced, 1)?, 6);
    {
        let mut conn_b = core_b.db.0.lock();
        let _writer_lock =
            conn_b.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let db_err = core_a
            .db
            .restore_live_context_snapshot_if_displaced(sid, &live_b, 1, Some(3), Some(1))
            .expect_err("locked writer with displaced row must return SQLITE_BUSY error");
        assert_eq!(
            db_err
                .downcast_ref::<rusqlite::Error>()
                .and_then(|err| err.sqlite_error_code()),
            Some(rusqlite::ErrorCode::DatabaseBusy)
        );
        let restored_on_err =
            core_a.restore_live_context_snapshot_if_displaced(sid, &mut live_b, Some(3), Some(1));
        assert_eq!(restored_on_err, None);
    }
    assert_eq!(live_b.fallback_seq, None);
    assert_eq!(
        core_a
            .context_revisions
            .lock()
            .get(sid)
            .map(|state| state.fallback_seq),
        Some(0)
    );
    let (stored_after_err, stored_lines_after_err) = core_a.db.get_context_snapshot(sid)?.unwrap();
    assert_eq!(stored_lines_after_err, 1);
    assert_eq!(stored_after_err.model.as_deref(), Some("test/old"));
    assert_eq!(stored_after_err.revision, Some(6));

    // 4. Same-cursor regression: Desktop B commits a newer live snapshot for the SAME model at
    // the SAME cursor (e.g. updated prompt/tools with no new JSONL line). Conditional restore
    // must skip instead of overwriting Desktop B's newer `live_revision` (both when Desktop A's
    // older record had a `persisted_rev` and when its original persist had failed).
    let newer_same_cursor = SessionContextUsage {
        used_tokens: Some(6500),
        context_window: Some(8192),
        system_prompt_tokens: Some(250),
        tool_definitions_tokens: Some(120),
        conversation_tokens: Some(200),
        model: Some("test/next".into()),
        is_estimated: false,
        input_signature: Some("sig-desktop-b-same-cursor".into()),
        updated_at: Some("2026-04-01T00:10:00.000Z".into()),
        ..Default::default()
    };
    let newer_same_cursor_rev = core_b
        .db
        .upsert_context_snapshot(sid, &newer_same_cursor, 1)?;
    assert_eq!(newer_same_cursor_rev, 7);

    let skipped_db =
        core_a
            .db
            .restore_live_context_snapshot_if_displaced(sid, &live_b, 1, Some(3), Some(1))?;
    assert_eq!(
        skipped_db,
        LiveRestoreWrite::Skipped {
            revision: 7,
            live_revision: 7,
        }
    );
    assert_eq!(
        core_a.restore_live_context_snapshot_if_displaced(sid, &mut live_b, Some(3), Some(1)),
        None
    );

    // Also verify when Desktop A's older record had `persisted_rev = None` (fallback from rev 3).
    let mut unpersisted_older = live_b.clone();
    unpersisted_older.revision = Some(3);
    unpersisted_older.fallback_seq = Some(1);
    assert_eq!(
        core_a.restore_live_context_snapshot_if_displaced(
            sid,
            &mut unpersisted_older,
            None,
            Some(1),
        ),
        None
    );

    let (stored_same_cursor, stored_same_cursor_lines) =
        core_a.db.get_context_snapshot(sid)?.unwrap();
    assert_eq!(stored_same_cursor_lines, 1);
    assert_eq!(stored_same_cursor.revision, Some(7));
    assert_eq!(stored_same_cursor.used_tokens, Some(6500));
    assert_eq!(stored_same_cursor.system_prompt_tokens, Some(250));
    assert_eq!(
        stored_same_cursor.input_signature.as_deref(),
        Some("sig-desktop-b-same-cursor")
    );
    Ok(())
}

#[test]
fn pending_live_with_unknown_cursor_reconciles_newly_appended_jsonl_on_recovery() -> Result<()> {
    for with_measured_reply in [false, true] {
        let dir = tempdir()?;
        let core = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = database_project(&core.db, "UnknownCursor")?;
        let s = session(&core, &project, None, None)?;
        let sid = id(&s);
        let jsonl_path = dir.path().join("sessions").join(format!("{sid}.jsonl"));

        let line1 = if with_measured_reply {
            let mut reply = assistant("a1", TIME, 8985);
            reply["message"]["content"] = json!([{"type":"text","text":"abcd"}]);
            reply.to_string()
        } else {
            json!({"type":"message","id":"m1","message":{"role":"user","content":"abcd"}})
                .to_string()
        };
        core.history.append(sid, std::slice::from_ref(&line1))?;
        let initial = SessionContextUsage {
            used_tokens: Some(120),
            context_window: Some(4096),
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(50),
            conversation_tokens: Some(30),
            model: Some("test/alias".into()),
            is_estimated: true,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        assert_eq!(core.db.upsert_context_snapshot(sid, &initial, 1)?, 1);

        // Make history unreadable so live persistence fails with an unknown cursor (covered_lines = None).
        std::fs::remove_file(&jsonl_path)?;
        std::fs::create_dir(&jsonl_path)?;
        let mut live = SessionContextUsage {
            used_tokens: Some(9000),
            context_window: Some(4096),
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(50),
            conversation_tokens: Some(8910),
            model: Some("test/alias".into()),
            is_estimated: false,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let (persisted_rev, covered_lines) = core.persist_context_snapshot(sid, &mut live);
        assert_eq!((persisted_rev, covered_lines), (None, None));
        assert_eq!((live.revision, live.fallback_seq), (Some(1), Some(1)));

        // History becomes readable again with a newly appended line 2 ("文字文字").
        std::fs::remove_dir(&jsonl_path)?;
        let line2 = json!({
            "type": "message",
            "id": "m2",
            "parentId": if with_measured_reply { "a1" } else { "m1" },
            "message": {"role": "user", "content": "文字文字"}
        })
        .to_string();
        std::fs::write(&jsonl_path, format!("{line1}\n{line2}\n"))?;

        let recovered = core.session_token_stats(sid)?.context_usage.unwrap();
        assert_eq!(
            (recovered.revision, recovered.fallback_seq),
            (Some(2), None)
        );
        assert_eq!(recovered.system_prompt_tokens, Some(40));
        assert_eq!(recovered.tool_definitions_tokens, Some(50));
        assert_eq!(recovered.conversation_tokens, Some(4)); // line1 (1) + line2 ("文字文字"=3)
        if with_measured_reply {
            assert!(!recovered.is_estimated);
            assert_eq!(recovered.used_tokens, Some(9001)); // 9000 provider + 1 Pi tail token for "文字文字"
        } else {
            assert!(recovered.is_estimated);
            assert_eq!(recovered.used_tokens, Some(94)); // 40 + 50 + 4, NOT stale 9000 skipping line2
        }
        assert_eq!(core.db.get_context_snapshot(sid)?.unwrap(), (recovered, 2));
    }

    // No prior SQLite row, an older system message or compaction checkpoint excluded by a newer
    // summary-only compaction (no systemMessage), and a newly appended user message — recovery
    // must preserve live prompt & tool counts instead of dropping them.
    for with_older_checkpoint in [false, true] {
        let dir = tempdir()?;
        let core = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = database_project(&core.db, "SummaryOnlyCompaction")?;
        let s = session(&core, &project, None, None)?;
        let sid = id(&s);
        let jsonl_path = dir.path().join("sessions").join(format!("{sid}.jsonl"));

        std::fs::create_dir(&jsonl_path)?;
        let mut live = SessionContextUsage {
            used_tokens: Some(9000),
            context_window: Some(4096),
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(50),
            conversation_tokens: Some(8910),
            model: Some("test/alias".into()),
            is_estimated: false,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let (persisted_rev, covered_lines) = core.persist_context_snapshot(sid, &mut live);
        assert_eq!((persisted_rev, covered_lines), (None, None));
        assert_eq!((live.revision, live.fallback_seq), (Some(0), Some(1)));

        std::fs::remove_dir(&jsonl_path)?;
        let mut lines = Vec::new();
        let (compaction_parent, first_kept, expected_conversation) = if with_older_checkpoint {
            lines.push(
                json!({
                    "type": "compaction",
                    "id": "c0",
                    "parentId": null,
                    "firstKeptEntryId": null,
                    "summary": "旧摘要",
                    "systemMessage": {
                        "role": "system",
                        "content": "旧检查点系统提示词",
                        "toolsAdded": [{"name": "read", "description": "read", "parameters": {}}]
                    }
                })
                .to_string(),
            );
            lines.push(
                json!({
                    "type": "message",
                    "id": "u0",
                    "parentId": "c0",
                    "message": {"role": "user", "content": "abcd"}
                })
                .to_string(),
            );
            lines.push(
                json!({
                    "type": "message",
                    "id": "sys0",
                    "parentId": "u0",
                    "message": {"role": "system", "content": "旧系统提示词增量"}
                })
                .to_string(),
            );
            ("sys0", json!("u0"), 7) // "压缩摘要"(3) + "abcd"(1) + "文字文字"(3)
        } else {
            lines.push(
                json!({
                    "type": "message",
                    "id": "sys0",
                    "parentId": null,
                    "message": {"role": "system", "content": "旧系统提示词"}
                })
                .to_string(),
            );
            ("sys0", json!(null), 6) // "压缩摘要"(3) + "文字文字"(3)
        };
        lines.push(
            json!({
                "type": "compaction",
                "id": "c1",
                "parentId": compaction_parent,
                "firstKeptEntryId": first_kept,
                "summary": "压缩摘要"
            })
            .to_string(),
        );
        lines.push(
            json!({
                "type": "message",
                "id": "u1",
                "parentId": "c1",
                "message": {"role": "user", "content": "文字文字"}
            })
            .to_string(),
        );
        let expected_lines = lines.len();
        std::fs::write(&jsonl_path, format!("{}\n", lines.join("\n")))?;

        let recovered = core.session_token_stats(sid)?.context_usage.unwrap();
        assert_eq!(
            (recovered.revision, recovered.fallback_seq),
            (Some(1), None)
        );
        assert_eq!(recovered.context_window, Some(4096));
        assert_eq!(recovered.system_prompt_tokens, Some(40));
        assert_eq!(recovered.tool_definitions_tokens, Some(50));
        assert_eq!(recovered.conversation_tokens, Some(expected_conversation));
        assert_eq!(recovered.used_tokens, Some(90 + expected_conversation));
        assert!(recovered.is_estimated);
        assert_eq!(
            core.db.get_context_snapshot(sid)?.unwrap(),
            (recovered, expected_lines)
        );
    }

    // Older system entry that SURVIVES projection (no compaction) during unknown-cursor recovery
    // (both with no prior SQLite row and with an older SQLite row predating the system entry)
    // must preserve live forced prompt/tool counts, whereas a known cursor at line 0 (`Some(0)`)
    // treats line 0's system entry as a genuine post-snapshot system change.
    for with_prior_db_row in [false, true] {
        let dir = tempdir()?;
        let core = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = database_project(&core.db, "ProjectedSystemRecovery")?;
        let s = session(&core, &project, None, None)?;
        let sid = id(&s);
        let jsonl_path = dir.path().join("sessions").join(format!("{sid}.jsonl"));

        if with_prior_db_row {
            let line0 = json!({
                "type": "message",
                "id": "u0",
                "parentId": null,
                "message": {"role": "user", "content": "abcd"}
            })
            .to_string();
            core.history.append(sid, &[line0])?;
            let initial = SessionContextUsage {
                used_tokens: Some(100),
                context_window: Some(4096),
                system_prompt_tokens: Some(10),
                tool_definitions_tokens: Some(20),
                conversation_tokens: Some(1),
                model: Some("test/alias".into()),
                is_estimated: true,
                updated_at: Some(TIME.into()),
                ..Default::default()
            };
            assert_eq!(core.db.upsert_context_snapshot(sid, &initial, 1)?, 1);
            std::fs::remove_file(&jsonl_path)?;
        }

        std::fs::create_dir(&jsonl_path)?;
        let mut live = SessionContextUsage {
            used_tokens: Some(9000),
            context_window: Some(4096),
            system_prompt_tokens: Some(40),
            tool_definitions_tokens: Some(50),
            conversation_tokens: Some(8910),
            model: Some("test/alias".into()),
            is_estimated: false,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let (persisted_rev, covered_lines) = core.persist_context_snapshot(sid, &mut live);
        assert_eq!((persisted_rev, covered_lines), (None, None));
        let expected_rev = if with_prior_db_row { 2 } else { 1 };

        std::fs::remove_dir(&jsonl_path)?;
        let tool = json!({"name": "read", "description": "read", "parameters": {}});
        let lines = if with_prior_db_row {
            vec![
                json!({
                    "type": "message",
                    "id": "u0",
                    "parentId": null,
                    "message": {"role": "user", "content": "abcd"}
                })
                .to_string(),
                json!({
                    "type": "message",
                    "id": "sys1",
                    "parentId": "u0",
                    "message": {"role": "system", "content": "abcd", "toolsAdded": [tool]}
                })
                .to_string(),
                json!({
                    "type": "message",
                    "id": "u1",
                    "parentId": "sys1",
                    "message": {"role": "user", "content": "文字文字"}
                })
                .to_string(),
            ]
        } else {
            vec![
                json!({
                    "type": "message",
                    "id": "sys0",
                    "parentId": null,
                    "message": {"role": "system", "content": "abcd", "toolsAdded": [tool]}
                })
                .to_string(),
                json!({
                    "type": "message",
                    "id": "u0",
                    "parentId": "sys0",
                    "message": {"role": "user", "content": "abcd"}
                })
                .to_string(),
                json!({
                    "type": "message",
                    "id": "u1",
                    "parentId": "u0",
                    "message": {"role": "user", "content": "文字文字"}
                })
                .to_string(),
            ]
        };
        std::fs::write(&jsonl_path, format!("{}\n", lines.join("\n")))?;

        let recovered = core.session_token_stats(sid)?.context_usage.unwrap();
        assert_eq!(
            (recovered.revision, recovered.fallback_seq),
            (Some(expected_rev), None)
        );
        assert_eq!(recovered.context_window, Some(4096));
        assert_eq!(recovered.system_prompt_tokens, Some(40));
        assert_eq!(recovered.tool_definitions_tokens, Some(50));
        assert_eq!(recovered.conversation_tokens, Some(4)); // "abcd"(1) + "文字文字"(3)
        assert_eq!(recovered.used_tokens, Some(94)); // 40 + 50 + 4
        assert!(recovered.is_estimated);
        assert_eq!(core.db.get_context_snapshot(sid)?.unwrap(), (recovered, 3));

        // Direct check: unknown cursor (`None`) preserves live forced prompt/tool counts, while
        // known cursor at line zero (`Some(0)`) treats the projected system entry as new.
        if !with_prior_db_row {
            let unknown_cursor = core
                .history
                .estimate_context_usage(sid, Some("test/alias"), Some((&live, None)))?
                .unwrap();
            assert_eq!(unknown_cursor.system_prompt_tokens, Some(40));
            assert_eq!(unknown_cursor.tool_definitions_tokens, Some(50));

            let line_zero_cursor = core
                .history
                .estimate_context_usage(sid, Some("test/alias"), Some((&live, Some(0))))?
                .unwrap();
            assert_eq!(line_zero_cursor.system_prompt_tokens, Some(1)); // "abcd" = 1 token
            assert_ne!(line_zero_cursor.tool_definitions_tokens, Some(50));
        }
    }
    Ok(())
}

#[test]
fn unreadable_jsonl_preserves_indexed_token_stats_and_retries_reconciliation() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = database_project(&core.db, "UnreadableJsonl")?;
    let s = session(&core, &project, None, None)?;
    let sid = id(&s);
    let jsonl_path = dir.path().join("sessions").join(format!("{sid}.jsonl"));

    let mut reply = assistant("a1", TIME, 25);
    reply["message"]["content"] = json!([{"type": "text", "text": "abcd"}]);
    let tool_result = json!({
        "type": "message",
        "id": "tr1",
        "parentId": "a1",
        "timestamp": TIME,
        "message": {
            "role": "toolResult",
            "toolCallId": "call-1",
            "toolName": "read",
            "content": [{"type": "text", "text": "ok"}],
            "durationMs": 450
        }
    });
    append(&core, &s, &[reply.clone(), tool_result.clone()])?;
    end(&core, &s, &reply, 1200, 300, Some(900))?;

    // 1. Make JSONL unreadable when SQLite has indexed usage & durations but no context snapshot.
    std::fs::remove_file(&jsonl_path)?;
    std::fs::create_dir(&jsonl_path)?;
    let stats_no_snapshot = core.session_token_stats(sid)?;
    assert_eq!(stats_no_snapshot.direct.output_tokens, 25);
    assert_eq!(stats_no_snapshot.total.input_tokens, 10);
    assert_eq!(stats_no_snapshot.model_duration_ms, 1200);
    assert_eq!(stats_no_snapshot.tool_duration_ms, 450);
    assert_eq!(stats_no_snapshot.avg_ttft_ms, Some(300.0));
    assert_eq!(stats_no_snapshot.context_usage, None);

    // 2. With a persisted SQLite snapshot (rev 1) and unreadable JSONL, return indexed stats plus
    // the stored SQLite snapshot without failing.
    let initial = SessionContextUsage {
        used_tokens: Some(120),
        context_window: Some(4096),
        system_prompt_tokens: Some(40),
        tool_definitions_tokens: Some(50),
        conversation_tokens: Some(30),
        model: Some("test/alias".into()),
        is_estimated: true,
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(core.db.upsert_context_snapshot(sid, &initial, 2)?, 1);
    let stats_db_snapshot = core.session_token_stats(sid)?;
    assert_eq!(stats_db_snapshot.direct.output_tokens, 25);
    assert_eq!(stats_db_snapshot.model_duration_ms, 1200);
    assert_eq!(stats_db_snapshot.tool_duration_ms, 450);
    let db_ctx = stats_db_snapshot.context_usage.unwrap();
    assert_eq!(db_ctx.revision, Some(1));
    assert_eq!(db_ctx.used_tokens, Some(120));

    // 3. With a newer pending live snapshot while JSONL remains unreadable, return indexed stats
    // plus the pending live snapshot without clearing pending_live or overwriting SQLite.
    let mut live = SessionContextUsage {
        used_tokens: Some(9000),
        context_window: Some(4096),
        system_prompt_tokens: Some(40),
        tool_definitions_tokens: Some(50),
        conversation_tokens: Some(8910),
        model: Some("test/alias".into()),
        is_estimated: false,
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    let (persisted_rev, covered_lines) = core.persist_context_snapshot(sid, &mut live);
    assert_eq!((persisted_rev, covered_lines), (None, None));
    assert_eq!((live.revision, live.fallback_seq), (Some(1), Some(1)));

    let stats_pending_live = core.session_token_stats(sid)?;
    assert_eq!(stats_pending_live.direct.output_tokens, 25);
    assert_eq!(stats_pending_live.model_duration_ms, 1200);
    assert_eq!(stats_pending_live.tool_duration_ms, 450);
    let pending_ctx = stats_pending_live.context_usage.unwrap();
    assert_eq!(
        (pending_ctx.revision, pending_ctx.fallback_seq),
        (Some(1), Some(1))
    );
    assert_eq!(pending_ctx.used_tokens, Some(9000));
    assert_eq!(
        core.db.get_context_snapshot(sid)?.unwrap().0.revision,
        Some(1)
    );
    assert!(core
        .context_revisions
        .lock()
        .get(sid)
        .and_then(|state| state.pending_live.as_ref())
        .is_some());

    // 4. Once JSONL becomes readable again with a newly appended user message, reconciliation
    // retries, persists rev 2 at 3 lines, and clears pending_live.
    std::fs::remove_dir(&jsonl_path)?;
    let user = json!({
        "type": "message",
        "id": "u2",
        "parentId": "tr1",
        "message": {"role": "user", "content": "文字文字"}
    });
    std::fs::write(
        &jsonl_path,
        format!("{}\n{}\n{}\n", reply, tool_result, user),
    )?;

    let stats_recovered = core.session_token_stats(sid)?;
    assert_eq!(stats_recovered.direct.output_tokens, 25);
    assert_eq!(stats_recovered.model_duration_ms, 1200);
    assert_eq!(stats_recovered.tool_duration_ms, 450);
    let recovered_ctx = stats_recovered.context_usage.unwrap();
    assert_eq!(
        (recovered_ctx.revision, recovered_ctx.fallback_seq),
        (Some(2), None)
    );
    assert_eq!(recovered_ctx.system_prompt_tokens, Some(40));
    assert_eq!(recovered_ctx.tool_definitions_tokens, Some(50));
    assert_eq!(recovered_ctx.conversation_tokens, Some(5)); // "abcd"(1) + "ok"(1) + "文字文字"(3)
    assert_eq!(recovered_ctx.used_tokens, Some(95)); // 40 + 50 + 5
    assert_eq!(
        core.db.get_context_snapshot(sid)?.unwrap(),
        (recovered_ctx, 3)
    );
    assert!(core
        .context_revisions
        .lock()
        .get(sid)
        .and_then(|state| state.pending_live.as_ref())
        .is_none());
    Ok(())
}

#[test]
fn reconciliation_write_lock_and_unreadable_model_settings_preserve_indexed_token_stats(
) -> Result<()> {
    let dir = tempdir()?;
    let core_a = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let core_b = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    core_a.db.0.lock().busy_timeout(std::time::Duration::ZERO)?;

    let project = database_project(&core_a.db, "ReconcileFallback")?;
    let s1 = session(&core_a, &project, None, None)?;
    let sid1 = id(&s1);
    let jsonl_path1 = dir.path().join("sessions").join(format!("{sid1}.jsonl"));

    let mut reply = assistant("a1", TIME, 25);
    reply["message"]["content"] = json!([{"type": "text", "text": "abcd"}]);
    let tool_result = json!({
        "type": "message",
        "id": "tr1",
        "parentId": "a1",
        "timestamp": TIME,
        "message": {
            "role": "toolResult",
            "toolCallId": "call-1",
            "toolName": "read",
            "content": [{"type": "text", "text": "ok"}],
            "durationMs": 450
        }
    });
    append(&core_a, &s1, &[reply.clone(), tool_result.clone()])?;
    end(&core_a, &s1, &reply, 1200, 300, Some(900))?;

    let initial = SessionContextUsage {
        used_tokens: Some(120),
        context_window: Some(4096),
        system_prompt_tokens: Some(40),
        tool_definitions_tokens: Some(50),
        conversation_tokens: Some(30),
        model: Some("test/alias".into()),
        is_estimated: true,
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(core_a.db.upsert_context_snapshot(sid1, &initial, 2)?, 1);

    // Stage a pending live snapshot, then restore readable JSONL with a 3rd line so reconciliation
    // requires a SQLite write.
    std::fs::remove_file(&jsonl_path1)?;
    std::fs::create_dir(&jsonl_path1)?;
    let mut live = SessionContextUsage {
        used_tokens: Some(9000),
        context_window: Some(4096),
        system_prompt_tokens: Some(40),
        tool_definitions_tokens: Some(50),
        conversation_tokens: Some(8910),
        model: Some("test/alias".into()),
        is_estimated: false,
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(
        core_a.persist_context_snapshot(sid1, &mut live),
        (None, None)
    );
    assert_eq!((live.revision, live.fallback_seq), (Some(1), Some(1)));

    std::fs::remove_dir(&jsonl_path1)?;
    let user = json!({
        "type": "message",
        "id": "u2",
        "parentId": "tr1",
        "message": {"role": "user", "content": "文字文字"}
    });
    std::fs::write(
        &jsonl_path1,
        format!("{}\n{}\n{}\n", reply, tool_result, user),
    )?;

    // 1. Another desktop holds SQLite's writer lock past busy_timeout during reconciliation:
    // return indexed stats + best available snapshot (pending_live) and retry once unlocked.
    let locked_stats = {
        let mut conn_b = core_b.db.0.lock();
        let _writer_lock =
            conn_b.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        core_a.session_token_stats(sid1)?
    };
    assert_eq!(locked_stats.direct.output_tokens, 25);
    assert_eq!(locked_stats.total.input_tokens, 10);
    assert_eq!(locked_stats.model_duration_ms, 1200);
    assert_eq!(locked_stats.tool_duration_ms, 450);
    assert_eq!(locked_stats.avg_ttft_ms, Some(300.0));
    assert!(locked_stats.avg_output_tokens_per_sec.is_some());
    let locked_ctx = locked_stats.context_usage.unwrap();
    assert_eq!(
        (locked_ctx.revision, locked_ctx.fallback_seq),
        (Some(1), Some(1))
    );
    assert_eq!(locked_ctx.used_tokens, Some(9000));
    assert_eq!(
        core_a.db.get_context_snapshot(sid1)?.unwrap().0.revision,
        Some(1)
    );
    assert!(core_a
        .context_revisions
        .lock()
        .get(sid1)
        .and_then(|state| state.pending_live.as_ref())
        .is_some());

    let retried = core_a.session_token_stats(sid1)?;
    assert_eq!(retried.direct.output_tokens, 25);
    assert_eq!(retried.model_duration_ms, 1200);
    assert_eq!(retried.tool_duration_ms, 450);
    let retried_ctx = retried.context_usage.unwrap();
    assert_eq!(
        (retried_ctx.revision, retried_ctx.fallback_seq),
        (Some(2), None)
    );
    assert_eq!(retried_ctx.used_tokens, Some(95));
    assert_eq!(
        core_a.db.get_context_snapshot(sid1)?.unwrap(),
        (retried_ctx, 3)
    );

    // 2. Cold session with no persisted snapshot yet while writer lock is held: return indexed
    // stats + computed unpersisted snapshot, then persist on retry once unlocked.
    let s2 = session(&core_a, &project, None, None)?;
    let sid2 = id(&s2);
    append(&core_a, &s2, &[reply.clone(), tool_result.clone()])?;
    end(&core_a, &s2, &reply, 1200, 300, Some(900))?;
    let cold_locked = {
        let mut conn_b = core_b.db.0.lock();
        let _writer_lock =
            conn_b.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        core_a.session_token_stats(sid2)?
    };
    assert_eq!(cold_locked.direct.output_tokens, 25);
    assert_eq!(cold_locked.model_duration_ms, 1200);
    assert_eq!(cold_locked.tool_duration_ms, 450);
    let cold_ctx = cold_locked.context_usage.unwrap();
    assert_eq!(cold_ctx.revision, None);
    assert_eq!(cold_ctx.used_tokens, Some(41)); // 40 provider + 1 Pi tail for "ok"
    assert_eq!(core_a.db.get_context_snapshot(sid2)?, None);

    let cold_retried = core_a.session_token_stats(sid2)?;
    let cold_persisted = cold_retried.context_usage.unwrap();
    assert_eq!(cold_persisted.revision, Some(1));
    assert_eq!(cold_persisted.used_tokens, Some(41));
    assert_eq!(
        core_a.db.get_context_snapshot(sid2)?.unwrap(),
        (cold_persisted, 2)
    );

    // 3. Unreadable custom-model settings file during context-window lookup must not discard
    // indexed token stats, must leave SQLite unpersisted until readable, and must retry cleanly.
    let provider = format!("{CUSTOM_PREFIX}{}", uuid::Uuid::new_v4());
    let custom_model = format!("{provider}/my-model");
    let custom_project = core_a.db.project(
        None,
        &json!({"name": "CustomModel", "defaultModel": custom_model}),
        &ApprovalMode::Auto,
    )?;
    let s3 = session(&core_a, &custom_project, None, None)?;
    let sid3 = id(&s3);
    append(&core_a, &s3, &[reply.clone(), tool_result.clone()])?;
    end(&core_a, &s3, &reply, 1200, 300, Some(900))?;

    let settings_path = dir.path().join("model-settings.json");
    std::fs::write(&settings_path, "{corrupt json")?;
    let corrupt_stats = core_a.session_token_stats(sid3)?;
    assert_eq!(corrupt_stats.direct.output_tokens, 25);
    assert_eq!(corrupt_stats.model_duration_ms, 1200);
    assert_eq!(corrupt_stats.tool_duration_ms, 450);
    assert_eq!(corrupt_stats.avg_ttft_ms, Some(300.0));
    let corrupt_ctx = corrupt_stats.context_usage.unwrap();
    assert_eq!(corrupt_ctx.model.as_deref(), Some(custom_model.as_str()));
    assert_eq!(corrupt_ctx.context_window, None);
    assert_eq!(corrupt_ctx.revision, None);
    assert_eq!(core_a.db.get_context_snapshot(sid3)?, None);

    std::fs::remove_file(&settings_path)?;
    core_a.model_settings.save(serde_json::from_value(json!({
        "builtinProviders": {},
        "customProviders": [{
            "id": provider,
            "name": "Reconcile",
            "enabled": true,
            "baseUrl": "http://127.0.0.1:8765/v1",
            "maxTokensField": "max_tokens",
            "models": [{
                "id": "my-model",
                "name": "My Model",
                "enabled": true,
                "contextWindow": 32768,
                "maxTokens": 512,
                "modalities": ["text"],
                "thinkingLevels": ["off"],
                "defaultThinkingLevel": "off"
            }]
        }]
    }))?)?;
    let recovered_custom = core_a.session_token_stats(sid3)?;
    assert_eq!(recovered_custom.direct.output_tokens, 25);
    assert_eq!(recovered_custom.model_duration_ms, 1200);
    assert_eq!(recovered_custom.tool_duration_ms, 450);
    let custom_ctx = recovered_custom.context_usage.unwrap();
    assert_eq!(custom_ctx.context_window, Some(32768));
    assert_eq!(custom_ctx.revision, Some(1));
    assert_eq!(
        core_a.db.get_context_snapshot(sid3)?.unwrap(),
        (custom_ctx, 2)
    );
    Ok(())
}

#[test]
fn delayed_reply_with_invalidated_input_signature_cannot_restore_stale_provider_usage() -> Result<()>
{
    // 1. Verify schema migration adds `input_signature` cleanly to older DBs.
    let mig_conn = rusqlite::Connection::open_in_memory()?;
    mig_conn.execute_batch(
        "CREATE TABLE sessions (id TEXT PRIMARY KEY);
         CREATE TABLE session_context_snapshots (
           session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
           used_tokens INTEGER, context_window INTEGER, system_prompt_tokens INTEGER,
           tool_definitions_tokens INTEGER, conversation_tokens INTEGER, model TEXT,
           is_estimated INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
           jsonl_line_count INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
           live_revision INTEGER NOT NULL DEFAULT 0
         );",
    )?;
    token_usage::init(&mig_conn)?;
    let has_col: bool = mig_conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_context_snapshots') WHERE name='input_signature')",
        [],
        |r| r.get(0),
    )?;
    assert!(has_col);

    // 2. Verify inputSignature deserializes from runtime payloads but is omitted from frontend JSON.
    let from_runtime: SessionContextUsage = serde_json::from_value(json!({
        "usedTokens": 2201,
        "contextWindow": 8192,
        "systemPromptTokens": 2000,
        "toolDefinitionsTokens": 200,
        "conversationTokens": 1,
        "model": "test/alias",
        "isEstimated": true,
        "inputSignature": "sig-new",
        "updatedAt": TIME
    }))?;
    assert_eq!(from_runtime.input_signature.as_deref(), Some("sig-new"));
    assert!(serde_json::to_value(&from_runtime)?
        .get("inputSignature")
        .is_none());

    // 3. Reconciling a delayed empty same-model reply tagged with an invalidated signature
    // must keep the active prompt-changed estimate (2,201) rather than restoring 9,000.
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = database_project(&core.db, "InputSig")?;
    let s = session(&core, &project, None, None)?;
    let sid = id(&s);

    let u1 = json!({
        "type": "message",
        "id": "u1",
        "parentId": null,
        "timestamp": TIME,
        "message": {"role": "user", "content": "abcd"}
    });
    let a1 = json!({
        "type": "message",
        "id": "a1",
        "parentId": "u1",
        "timestamp": TIME,
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "alias",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 7000, "output": 0, "totalTokens": 7000}
        }
    });
    let sig_a1 = json!({
        "type": "custom",
        "id": "c1",
        "parentId": "a1",
        "timestamp": TIME,
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a1", "signature": "sig-old"}
    });
    append(&core, &s, &[u1, a1, sig_a1])?;

    // Side Chat transcript changed while an in-flight same-model request was running with sig-old.
    let mut prompt_changed = from_runtime;
    let (rev1, lines1) = core.persist_context_snapshot(sid, &mut prompt_changed);
    assert_eq!((rev1, lines1), (Some(1), Some(3)));

    // Delayed empty reply from the invalidated request lands in JSONL with 9,000 provider tokens
    // and its persisted marisa-context-inputs entry carrying sig-old.
    let delayed_empty = json!({
        "type": "message",
        "id": "a2",
        "parentId": "c1",
        "timestamp": "2026-04-01T00:00:01.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "alias",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 9000, "output": 0, "totalTokens": 9000}
        }
    });
    let sig_a2 = json!({
        "type": "custom",
        "id": "c2",
        "parentId": "a2",
        "timestamp": "2026-04-01T00:00:01.000Z",
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a2", "signature": "sig-old"}
    });
    append(&core, &s, &[delayed_empty, sig_a2])?;

    let stats_after_delayed = core.session_token_stats(sid)?;
    let ctx_after_delayed = stats_after_delayed.context_usage.unwrap();
    assert_eq!(ctx_after_delayed.revision, Some(2));
    assert!(ctx_after_delayed.is_estimated);
    assert_eq!(ctx_after_delayed.used_tokens, Some(2201));
    assert_eq!(ctx_after_delayed.system_prompt_tokens, Some(2000));
    assert_eq!(ctx_after_delayed.tool_definitions_tokens, Some(200));
    assert_eq!(ctx_after_delayed.conversation_tokens, Some(1));
    assert_eq!(
        ctx_after_delayed.input_signature.as_deref(),
        Some("sig-new")
    );
    assert_eq!(
        core.db.get_context_snapshot(sid)?.unwrap(),
        (ctx_after_delayed, 5)
    );

    // 4. An unsigned delayed reply (missing marisa-context-inputs) is also rejected while sig-new
    // is active.
    let unsigned_empty = json!({
        "type": "message",
        "id": "a3",
        "parentId": "c2",
        "timestamp": "2026-04-01T00:00:02.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "alias",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 9500, "output": 0, "totalTokens": 9500}
        }
    });
    append(&core, &s, &[unsigned_empty])?;
    let ctx_after_unsigned = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(ctx_after_unsigned.revision, Some(3));
    assert!(ctx_after_unsigned.is_estimated);
    assert_eq!(ctx_after_unsigned.used_tokens, Some(2201));
    assert_eq!(
        ctx_after_unsigned.input_signature.as_deref(),
        Some("sig-new")
    );

    // 5. A fresh same-model reply carrying the matching active signature sig-new IS accepted.
    let fresh_matching = json!({
        "type": "message",
        "id": "a4",
        "parentId": "a3",
        "timestamp": "2026-04-01T00:00:03.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "alias",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 8400, "output": 0, "totalTokens": 8400}
        }
    });
    let sig_a4 = json!({
        "type": "custom",
        "id": "c4",
        "parentId": "a4",
        "timestamp": "2026-04-01T00:00:03.000Z",
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a4", "signature": "sig-new"}
    });
    append(&core, &s, &[fresh_matching, sig_a4])?;
    let ctx_after_matching = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(ctx_after_matching.revision, Some(4));
    assert!(!ctx_after_matching.is_estimated);
    assert_eq!(ctx_after_matching.used_tokens, Some(8400));
    assert_eq!(
        ctx_after_matching.input_signature.as_deref(),
        Some("sig-new")
    );

    // 6. Changing the session's model offline clears input_signature so a subsequent reply for the
    // new model is not rejected against the old model's signature.
    core.db
        .update::<Value>(Sessions, sid, json!({"model": "test/other"}), &["model"])?;
    let ctx_after_model_change = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(ctx_after_model_change.revision, Some(5));
    assert!(ctx_after_model_change.is_estimated);
    assert_eq!(ctx_after_model_change.model.as_deref(), Some("test/other"));
    assert_eq!(ctx_after_model_change.input_signature, None);

    let other_reply = json!({
        "type": "message",
        "id": "a5",
        "parentId": "c4",
        "timestamp": "2026-04-01T00:00:04.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "other",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 6100, "output": 0, "totalTokens": 6100}
        }
    });
    let sig_a5 = json!({
        "type": "custom",
        "id": "c5",
        "parentId": "a5",
        "timestamp": "2026-04-01T00:00:04.000Z",
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a5", "signature": "sig-other-model"}
    });
    append(&core, &s, &[other_reply, sig_a5])?;
    let ctx_after_other_reply = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(ctx_after_other_reply.revision, Some(6));
    assert!(!ctx_after_other_reply.is_estimated);
    assert_eq!(ctx_after_other_reply.used_tokens, Some(6100));
    Ok(())
}

#[test]
fn system_noop_deltas_and_compaction_checkpoint_preserve_active_input_signature() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = database_project(&core.db, "SystemNoopSig")?;

    // Case A: An empty system delta after the snapshot cursor must not clear sig-new or let
    // a delayed 9,000-token reply tagged sig-old overwrite the 2,201 estimate.
    let s1 = session(&core, &project, None, None)?;
    let sid1 = id(&s1);
    let u1 = json!({
        "type": "message",
        "id": "u1",
        "parentId": null,
        "timestamp": TIME,
        "message": {"role": "user", "content": "abcd"}
    });
    append(&core, &s1, &[u1])?;
    let mut prompt_changed = SessionContextUsage {
        used_tokens: Some(2201),
        context_window: Some(8192),
        system_prompt_tokens: Some(2000),
        tool_definitions_tokens: Some(200),
        conversation_tokens: Some(1),
        model: Some("test/alias".into()),
        is_estimated: true,
        input_signature: Some("sig-new".into()),
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(
        core.persist_context_snapshot(sid1, &mut prompt_changed),
        (Some(1), Some(1))
    );
    let empty_sys = json!({
        "type": "message",
        "id": "sys-empty",
        "parentId": "u1",
        "timestamp": "2026-04-01T00:00:01.000Z",
        "message": {"role": "system", "content": ""}
    });
    let delayed_empty = json!({
        "type": "message",
        "id": "a-delayed",
        "parentId": "sys-empty",
        "timestamp": "2026-04-01T00:00:02.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "alias",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 9000, "output": 0, "totalTokens": 9000}
        }
    });
    let sig_old = json!({
        "type": "custom",
        "id": "c-old",
        "parentId": "a-delayed",
        "timestamp": "2026-04-01T00:00:02.000Z",
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a-delayed", "signature": "sig-old"}
    });
    append(&core, &s1, &[empty_sys, delayed_empty, sig_old])?;
    let ctx1 = core.session_token_stats(sid1)?.context_usage.unwrap();
    assert!(ctx1.is_estimated);
    assert_eq!(ctx1.used_tokens, Some(2201));
    assert_eq!(ctx1.input_signature.as_deref(), Some("sig-new"));

    // Case B: Pi's compaction checkpoint carrying a collapsed copy of the prior system state
    // must preserve sig-new and keep rejecting delayed sig-old replies, while accepting sig-new.
    let s2 = session(&core, &project, None, None)?;
    let sid2 = id(&s2);
    let tool = json!({"name": "read", "description": "read", "parameters": {}});
    let sys0 = json!({
        "type": "message",
        "id": "sys0",
        "parentId": null,
        "timestamp": TIME,
        "message": {
            "role": "system",
            "content": "part1",
            "sections": {"a": "drop", "b": "keep"},
            "toolsAdded": [tool.clone(), {"name": "unused"}]
        }
    });
    let sys1 = json!({
        "type": "message",
        "id": "sys1",
        "parentId": "sys0",
        "timestamp": TIME,
        "message": {
            "role": "system",
            "content": "part2",
            "sections": {"a": null},
            "toolsRemoved": [{"name": "unused"}]
        }
    });
    let u2 = json!({
        "type": "message",
        "id": "u2",
        "parentId": "sys1",
        "timestamp": TIME,
        "message": {"role": "user", "content": "abcd"}
    });
    append(&core, &s2, &[sys0, sys1, u2])?;
    let mut live2 = SessionContextUsage {
        used_tokens: Some(2201),
        context_window: Some(8192),
        system_prompt_tokens: Some(2000),
        tool_definitions_tokens: Some(200),
        conversation_tokens: Some(1),
        model: Some("test/alias".into()),
        is_estimated: true,
        input_signature: Some("sig-new".into()),
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(
        core.persist_context_snapshot(sid2, &mut live2),
        (Some(1), Some(3))
    );
    let compaction = json!({
        "type": "compaction",
        "id": "cmp1",
        "parentId": "u2",
        "firstKeptEntryId": "u2",
        "timestamp": "2026-04-01T00:00:01.000Z",
        "summary": "abcd",
        "systemMessage": {
            "role": "system",
            "content": "part1\n\npart2",
            "sections": {"b": "keep"},
            "toolsAdded": [tool]
        }
    });
    let delayed_after_cmp = json!({
        "type": "message",
        "id": "a-cmp-old",
        "parentId": "cmp1",
        "timestamp": "2026-04-01T00:00:02.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "alias",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 9000, "output": 0, "totalTokens": 9000}
        }
    });
    let sig_cmp_old = json!({
        "type": "custom",
        "id": "c-cmp-old",
        "parentId": "a-cmp-old",
        "timestamp": "2026-04-01T00:00:02.000Z",
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a-cmp-old", "signature": "sig-old"}
    });
    append(&core, &s2, &[compaction, delayed_after_cmp, sig_cmp_old])?;
    let ctx2 = core.session_token_stats(sid2)?.context_usage.unwrap();
    assert!(ctx2.is_estimated);
    assert_eq!(ctx2.used_tokens, Some(2202)); // 2000 + 200 + summary("abcd"=1) + u2("abcd"=1)
    assert_eq!(ctx2.input_signature.as_deref(), Some("sig-new"));

    let fresh_after_cmp = json!({
        "type": "message",
        "id": "a-cmp-new",
        "parentId": "c-cmp-old",
        "timestamp": "2026-04-01T00:00:03.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "alias",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 8400, "output": 0, "totalTokens": 8400}
        }
    });
    let sig_cmp_new = json!({
        "type": "custom",
        "id": "c-cmp-new",
        "parentId": "a-cmp-new",
        "timestamp": "2026-04-01T00:00:03.000Z",
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a-cmp-new", "signature": "sig-new"}
    });
    append(&core, &s2, &[fresh_after_cmp, sig_cmp_new])?;
    let ctx2_fresh = core.session_token_stats(sid2)?.context_usage.unwrap();
    assert!(!ctx2_fresh.is_estimated);
    assert_eq!(ctx2_fresh.used_tokens, Some(8400));
    assert_eq!(ctx2_fresh.input_signature.as_deref(), Some("sig-new"));

    // Case B2: A no-op system delta that removes the only declared tool and adds back the
    // identical tool declaration produces the same effective system state and must preserve
    // both the valid provider measurement (8,400) and active input_signature.
    let noop_tool_redeclare = json!({
        "type": "message",
        "id": "sys-noop-tool",
        "parentId": "c-cmp-new",
        "timestamp": "2026-04-01T00:00:03.500Z",
        "message": {
            "role": "system",
            "content": "",
            "toolsRemoved": [{"name": "read"}],
            "toolsAdded": [{"name": "read", "description": "read", "parameters": {}}]
        }
    });
    append(&core, &s2, &[noop_tool_redeclare])?;
    let ctx2_noop_tool = core.session_token_stats(sid2)?.context_usage.unwrap();
    assert!(!ctx2_noop_tool.is_estimated);
    assert_eq!(ctx2_noop_tool.used_tokens, Some(8400));
    assert_eq!(ctx2_noop_tool.input_signature.as_deref(), Some("sig-new"));

    // Case B3: With two declared tools [read, write], removing and re-adding identical `read`
    // changes Pi's effective tool order to [write, read] (a real input change), so replay must
    // invalidate both the measured usage and active input_signature.
    let s3 = session(&core, &project, None, None)?;
    let sid3 = id(&s3);
    let read_tool = json!({"name": "read", "description": "read", "parameters": {}});
    let write_tool = json!({"name": "write", "description": "write", "parameters": {}});
    let sys_two = json!({
        "type": "message",
        "id": "sys-two",
        "parentId": null,
        "timestamp": TIME,
        "message": {
            "role": "system",
            "content": "base",
            "toolsAdded": [read_tool.clone(), write_tool]
        }
    });
    let a_two = json!({
        "type": "message",
        "id": "a-two",
        "parentId": "sys-two",
        "timestamp": TIME,
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "alias",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 8400, "output": 0, "totalTokens": 8400}
        }
    });
    let sig_two = json!({
        "type": "custom",
        "id": "c-two",
        "parentId": "a-two",
        "timestamp": TIME,
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a-two", "signature": "sig-order-1"}
    });
    append(&core, &s3, &[sys_two, a_two, sig_two])?;
    let mut live3 = SessionContextUsage {
        used_tokens: Some(8400),
        context_window: Some(8192),
        system_prompt_tokens: Some(2000),
        tool_definitions_tokens: Some(200),
        conversation_tokens: Some(0),
        model: Some("test/alias".into()),
        is_estimated: false,
        input_signature: Some("sig-order-1".into()),
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(
        core.persist_context_snapshot(sid3, &mut live3),
        (Some(1), Some(3))
    );
    let reorder_tools = json!({
        "type": "message",
        "id": "sys-reorder",
        "parentId": "c-two",
        "timestamp": "2026-04-01T00:00:01.000Z",
        "message": {
            "role": "system",
            "content": "",
            "toolsRemoved": [{"name": "read"}],
            "toolsAdded": [read_tool]
        }
    });
    append(&core, &s3, &[reorder_tools])?;
    let ctx3_reordered = core.session_token_stats(sid3)?.context_usage.unwrap();
    assert!(ctx3_reordered.is_estimated);
    assert_ne!(ctx3_reordered.used_tokens, Some(8400));
    assert_eq!(ctx3_reordered.input_signature, None);

    // Case C: A genuine system delta changing prompt content clears sig-new so subsequent
    // replies under the changed prompt are not rejected against the stale signature.
    let real_sys = json!({
        "type": "message",
        "id": "sys-real",
        "parentId": "sys-noop-tool",
        "timestamp": "2026-04-01T00:00:04.000Z",
        "message": {"role": "system", "content": "brand new instructions"}
    });
    let reply_after_real = json!({
        "type": "message",
        "id": "a-after-real",
        "parentId": "sys-real",
        "timestamp": "2026-04-01T00:00:05.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "alias",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 7500, "output": 0, "totalTokens": 7500}
        }
    });
    append(&core, &s2, &[real_sys, reply_after_real])?;
    let ctx2_real = core.session_token_stats(sid2)?.context_usage.unwrap();
    assert!(!ctx2_real.is_estimated);
    assert_eq!(ctx2_real.used_tokens, Some(7500));
    assert_eq!(ctx2_real.input_signature, None);
    Ok(())
}

#[test]
fn reopened_default_model_snapshot_is_not_reverted_by_historical_model_change() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    // Project and session have no configured model (relies on runtime default).
    let project = database_project(&core.db, "RuntimeDefault")?;
    let s = session(&core, &project, None, None)?;
    let sid = id(&s);

    let mc_a = json!({
        "type": "model_change",
        "id": "mc-a",
        "parentId": null,
        "provider": "test",
        "modelId": "model-a",
        "timestamp": TIME
    });
    let u1 = json!({
        "type": "message",
        "id": "u1",
        "parentId": "mc-a",
        "timestamp": TIME,
        "message": {"role": "user", "content": "abcd"}
    });
    let a1 = json!({
        "type": "message",
        "id": "a1",
        "parentId": "u1",
        "timestamp": TIME,
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "model-a",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 7000, "output": 0, "totalTokens": 7000}
        }
    });
    let sig_a1 = json!({
        "type": "custom",
        "id": "c1",
        "parentId": "a1",
        "timestamp": TIME,
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a1", "signature": "sig-a"}
    });
    append(&core, &s, &[mc_a, u1, a1, sig_a1])?;

    // Runtime default changed from A to B with identical prompt and tool definitions, so both
    // models share the exact same inputSignature ("shared-sig") while old model_change(A)
    // remains in JSONL before the snapshot cursor.
    let mut reopened_b = SessionContextUsage {
        used_tokens: Some(2201),
        context_window: Some(16384),
        system_prompt_tokens: Some(2000),
        tool_definitions_tokens: Some(200),
        conversation_tokens: Some(1),
        model: Some("test/model-b".into()),
        is_estimated: true,
        input_signature: Some("shared-sig".into()),
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(
        core.persist_context_snapshot(sid, &mut reopened_b),
        (Some(1), Some(4))
    );

    // Appending a user message (no new model_change) must keep model B, its context window,
    // and its signature instead of reverting to historical model A.
    let u2 = json!({
        "type": "message",
        "id": "u2",
        "parentId": "c1",
        "timestamp": "2026-04-01T00:00:01.000Z",
        "message": {"role": "user", "content": "文字文字"}
    });
    append(&core, &s, &[u2])?;
    let after_user = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(after_user.model.as_deref(), Some("test/model-b"));
    assert_eq!(after_user.context_window, Some(16384));
    assert_eq!(after_user.input_signature.as_deref(), Some("shared-sig"));
    assert!(after_user.is_estimated);
    assert_eq!(after_user.used_tokens, Some(2204)); // 2000 + 200 + 1 + 3

    // A delayed reply from A sharing the EXACT SAME inputSignature ("shared-sig") must neither
    // revert the model from B back to A nor replace B's context window or usage with A's.
    let delayed_a = json!({
        "type": "message",
        "id": "a-late",
        "parentId": "u2",
        "timestamp": "2026-04-01T00:00:02.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "model-a",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 9100, "output": 0, "totalTokens": 9100}
        }
    });
    let sig_late = json!({
        "type": "custom",
        "id": "c-late",
        "parentId": "a-late",
        "timestamp": "2026-04-01T00:00:02.000Z",
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a-late", "signature": "shared-sig"}
    });
    append(&core, &s, &[delayed_a, sig_late])?;
    let after_delayed_a = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(after_delayed_a.model.as_deref(), Some("test/model-b"));
    assert_eq!(after_delayed_a.context_window, Some(16384));
    assert_eq!(
        after_delayed_a.input_signature.as_deref(),
        Some("shared-sig")
    );
    assert!(after_delayed_a.is_estimated);
    assert_eq!(after_delayed_a.used_tokens, Some(2204));

    // A fresh reply from B carrying shared-sig IS accepted with B's context window intact.
    let reply_b = json!({
        "type": "message",
        "id": "a-b",
        "parentId": "c-late",
        "timestamp": "2026-04-01T00:00:03.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "model-b",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 8800, "output": 0, "totalTokens": 8800}
        }
    });
    let sig_b = json!({
        "type": "custom",
        "id": "c-b",
        "parentId": "a-b",
        "timestamp": "2026-04-01T00:00:03.000Z",
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a-b", "signature": "shared-sig"}
    });
    append(&core, &s, &[reply_b, sig_b])?;
    let after_b = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(after_b.model.as_deref(), Some("test/model-b"));
    assert_eq!(after_b.context_window, Some(16384));
    assert_eq!(after_b.input_signature.as_deref(), Some("shared-sig"));
    assert!(!after_b.is_estimated);
    assert_eq!(after_b.used_tokens, Some(8800));

    // A post-cursor model_change(C) switches the model to C and drops B's window & signature.
    let mc_c = json!({
        "type": "model_change",
        "id": "mc-c",
        "parentId": "c-b",
        "provider": "test",
        "modelId": "model-c",
        "timestamp": "2026-04-01T00:00:04.000Z"
    });
    append(&core, &s, &[mc_c])?;
    let after_c = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(after_c.model.as_deref(), Some("test/model-c"));
    assert_eq!(after_c.context_window, None);
    assert_eq!(after_c.input_signature, None);
    assert!(after_c.is_estimated);

    // Once C is saved (with input_signature cleared and cursor past model_change(C)), a delayed
    // reply from A arriving in a session with no configured model must NOT undo model_change(C).
    let delayed_a_after_c = json!({
        "type": "message",
        "id": "a-late-after-c",
        "parentId": "mc-c",
        "timestamp": "2026-04-01T00:00:05.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "model-a",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 9300, "output": 0, "totalTokens": 9300}
        }
    });
    append(&core, &s, &[delayed_a_after_c])?;
    let after_delayed_a_after_c = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(
        after_delayed_a_after_c.model.as_deref(),
        Some("test/model-c")
    );
    assert!(after_delayed_a_after_c.is_estimated);
    assert_ne!(after_delayed_a_after_c.used_tokens, Some(9300));

    // A fresh reply from C IS accepted.
    let reply_c = json!({
        "type": "message",
        "id": "a-c",
        "parentId": "a-late-after-c",
        "timestamp": "2026-04-01T00:00:06.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "model-c",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 7200, "output": 0, "totalTokens": 7200}
        }
    });
    append(&core, &s, &[reply_c])?;
    let after_reply_c = core.session_token_stats(sid)?.context_usage.unwrap();
    assert_eq!(after_reply_c.model.as_deref(), Some("test/model-c"));
    assert!(!after_reply_c.is_estimated);
    assert_eq!(after_reply_c.used_tokens, Some(7200));
    Ok(())
}

#[tokio::test]
async fn promoting_side_chat_invalidates_parent_context_snapshot_and_signature() -> Result<()> {
    let dir = tempdir()?;
    let emitted = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let emitted_sink = emitted.clone();
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(move |name, payload| {
            emitted_sink.lock().push((name.to_owned(), payload));
            Ok(())
        }),
    )?;
    let project = database_project(&core.db, "PromoteSideChat")?;
    let parent = core.db.session(
        &json!({"scope": "project", "projectId": id(&project), "model": "test/alias"}),
        None,
    )?;

    // Case A: Side Chat with cached measured Side Chat snapshot; model and JSONL line count
    // remain unchanged across promotion.
    let side_a = core.db.session(
        &json!({
            "scope": "project",
            "projectId": id(&project),
            "sessionKind": "side_chat"
        }),
        Some(id(&parent)),
    )?;
    let sid_a = id(&side_a);
    let u1 = json!({
        "type": "message",
        "id": "u1",
        "parentId": null,
        "timestamp": TIME,
        "message": {"role": "user", "content": "文字文字"}
    });
    let a1 = json!({
        "type": "message",
        "id": "a1",
        "parentId": "u1",
        "timestamp": TIME,
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "alias",
            "content": [{"type": "text", "text": "abcd"}],
            "stopReason": "stop",
            "usage": {"input": 7000, "output": 0, "totalTokens": 7000}
        }
    });
    let sig_side = json!({
        "type": "custom",
        "id": "c1",
        "parentId": "a1",
        "timestamp": TIME,
        "customType": "marisa-context-inputs",
        "data": {"entryId": "a1", "signature": "side-context-sig"}
    });
    core.history.append(
        sid_a,
        &[u1.to_string(), a1.to_string(), sig_side.to_string()],
    )?;
    let mut side_measured = SessionContextUsage {
        used_tokens: Some(7000),
        context_window: Some(8192),
        system_prompt_tokens: Some(2000),
        tool_definitions_tokens: Some(200),
        conversation_tokens: Some(4),
        model: Some("test/alias".into()),
        is_estimated: false,
        input_signature: Some("side-context-sig".into()),
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(
        core.persist_context_snapshot(sid_a, &mut side_measured),
        (Some(1), Some(3))
    );

    let promoted_a = core
        .promote_side_chat(sid_a, Some("Promoted A".into()))
        .await?;
    assert_eq!(promoted_a.session_kind, Some(SessionKind::Standard));
    assert_eq!(promoted_a.model.as_deref(), Some("test/alias"));

    // Immediate stats read (same model, same JSONL line count) must return the invalidated
    // promoted snapshot rather than the cached 7,000-token Side Chat measurement.
    let after_promote = core.session_token_stats(sid_a)?.context_usage.unwrap();
    assert_eq!(after_promote.revision, Some(2));
    assert!(after_promote.is_estimated);
    assert_eq!(after_promote.used_tokens, Some(4));
    assert_eq!(after_promote.conversation_tokens, Some(4));
    assert_eq!(after_promote.system_prompt_tokens, None);
    assert_eq!(after_promote.tool_definitions_tokens, None);
    assert_eq!(after_promote.context_window, Some(8192));
    assert_eq!(after_promote.input_signature, None);

    // Promotion must also emit a context_updated stream event with the invalidated rev 2 snapshot.
    let emitted_ctx = emitted
        .lock()
        .iter()
        .rev()
        .find(|(name, payload)| {
            name == "marisa://session-stream"
                && payload["sessionId"] == sid_a
                && payload["payload"]["kind"] == "context_updated"
        })
        .map(|(_, payload)| payload["payload"]["contextUsage"].clone())
        .expect("expected context_updated event on promotion");
    assert_eq!(emitted_ctx["revision"], 2);
    assert_eq!(emitted_ctx["isEstimated"], true);
    assert_eq!(emitted_ctx["usedTokens"], 4);

    // Appending a new user message before reopening must keep is_estimated=true and never revive
    // the pre-promotion 7,000-token Side Chat reply.
    let u2 = json!({
        "type": "message",
        "id": "u2",
        "parentId": "c1",
        "timestamp": "2026-04-01T00:00:01.000Z",
        "message": {"role": "user", "content": "文字文字"}
    });
    core.history.append(sid_a, &[u2.to_string()])?;
    let after_u2 = core.session_token_stats(sid_a)?.context_usage.unwrap();
    assert!(after_u2.is_estimated);
    assert_eq!(after_u2.used_tokens, Some(7));
    assert_eq!(after_u2.conversation_tokens, Some(7));
    assert_eq!(after_u2.input_signature, None);

    // A fresh reply after promotion IS accepted.
    let a2 = json!({
        "type": "message",
        "id": "a2",
        "parentId": "u2",
        "timestamp": "2026-04-01T00:00:02.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "alias",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 4500, "output": 0, "totalTokens": 4500}
        }
    });
    core.history.append(sid_a, &[a2.to_string()])?;
    let after_a2 = core.session_token_stats(sid_a)?.context_usage.unwrap();
    assert!(!after_a2.is_estimated);
    assert_eq!(after_a2.used_tokens, Some(4500));

    // Case B: Side Chat with JSONL lines and no persisted snapshot row (e.g., failed live write
    // retained in pending_live) must also invalidate on promotion and never revive 7,000 tokens.
    let side_b = core.db.session(
        &json!({
            "scope": "project",
            "projectId": id(&project),
            "sessionKind": "side_chat"
        }),
        Some(id(&parent)),
    )?;
    let sid_b = id(&side_b);
    core.history.append(
        sid_b,
        &[u1.to_string(), a1.to_string(), sig_side.to_string()],
    )?;
    core.db.0.lock().execute_batch(
        "CREATE TRIGGER fail_side_b_ins BEFORE INSERT ON session_context_snapshots \
         BEGIN SELECT RAISE(ABORT, 'locked'); END;",
    )?;
    let mut pending_side = SessionContextUsage {
        used_tokens: Some(7000),
        context_window: Some(8192),
        system_prompt_tokens: Some(2000),
        tool_definitions_tokens: Some(200),
        conversation_tokens: Some(4),
        model: Some("test/alias".into()),
        is_estimated: false,
        input_signature: Some("side-pending-sig".into()),
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(
        core.persist_context_snapshot(sid_b, &mut pending_side),
        (None, Some(3))
    );
    core.db
        .0
        .lock()
        .execute_batch("DROP TRIGGER fail_side_b_ins;")?;

    core.promote_side_chat(sid_b, None).await?;
    assert!(core
        .context_revisions
        .lock()
        .get(sid_b)
        .and_then(|s| s.pending_live.as_ref())
        .is_none());
    let after_promote_b = core.session_token_stats(sid_b)?.context_usage.unwrap();
    assert_eq!(after_promote_b.revision, Some(1));
    assert!(after_promote_b.is_estimated);
    assert_eq!(after_promote_b.used_tokens, Some(4));
    assert_eq!(after_promote_b.system_prompt_tokens, None);
    assert_eq!(after_promote_b.tool_definitions_tokens, None);
    assert_eq!(after_promote_b.input_signature, None);
    Ok(())
}

#[tokio::test]
async fn legacy_open_invalidates_inflight_stats_write_of_signed_pending_live() -> Result<()> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = database_project(&core.db, "LegacyInflight")?;
    let s = core.db.session(
        &json!({"scope": "project", "projectId": id(&project)}),
        None,
    )?;
    let sid = id(&s);

    let u0 = json!({
        "type": "message",
        "id": "u0",
        "parentId": null,
        "timestamp": TIME,
        "message": {"role": "user", "content": "abcd"}
    });
    core.history.append(sid, &[u0.to_string()])?;

    // 1. SQLite already holds an UNSIGNED snapshot at rev 1.
    let unsigned_db = SessionContextUsage {
        used_tokens: Some(120),
        context_window: Some(8192),
        system_prompt_tokens: Some(50),
        tool_definitions_tokens: Some(69),
        conversation_tokens: Some(1),
        model: Some("test/alias".into()),
        is_estimated: true,
        input_signature: None,
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(core.db.upsert_context_snapshot(sid, &unsigned_db, 1)?, 1);

    // 2. A failed modern live write retains a SIGNED pending_live snapshot in memory.
    core.db.0.lock().execute_batch(
        "CREATE TRIGGER fail_modern_upd BEFORE UPDATE ON session_context_snapshots \
         BEGIN SELECT RAISE(ABORT, 'locked'); END;",
    )?;
    let mut signed_modern = SessionContextUsage {
        used_tokens: Some(2201),
        context_window: Some(8192),
        system_prompt_tokens: Some(2000),
        tool_definitions_tokens: Some(200),
        conversation_tokens: Some(1),
        model: Some("test/alias".into()),
        is_estimated: true,
        input_signature: Some("sig-modern".into()),
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(
        core.persist_context_snapshot(sid, &mut signed_modern),
        (None, Some(1))
    );
    core.db
        .0
        .lock()
        .execute_batch("DROP TRIGGER fail_modern_upd;")?;

    // 3. Start a stats read that captures signed pending_live and pauses before its derived write.
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel();
    let core_reader = core.clone();
    let sid_owned = sid.to_owned();
    let reader = std::thread::spawn(move || {
        let mut paused = false;
        core_reader.session_token_stats_with_all_hooks(
            &sid_owned,
            || {},
            || {
                if !paused {
                    paused = true;
                    let _ = entered_tx.send(());
                    let _ = resume_rx.recv();
                }
            },
            || {},
            || {},
        )
    });
    entered_rx.recv().unwrap();

    // 4. While the stats read is paused, open a legacy peer (clears pending_live's signature;
    // SQLite row is already unsigned so SQLite returns Ok(None)), then disconnect it.
    let (legacy, mut calls) = tests::attach(&core, "local");
    core.open(sid).await?;
    assert_eq!(calls.try_recv()?.0, "session.open");
    core.release(sid);

    // 5. Resume the paused stats read: LocalChanged must reject its stale signed write and retry
    // with the cleared (unsigned) pending_live snapshot.
    resume_tx.send(()).unwrap();
    let stats_after_resume = reader.join().unwrap()?;
    let ctx_after_resume = stats_after_resume.context_usage.unwrap();
    assert_eq!(ctx_after_resume.revision, Some(2));
    assert_eq!(ctx_after_resume.input_signature, None);
    assert_eq!(
        core.db
            .get_context_snapshot(sid)?
            .unwrap()
            .0
            .input_signature,
        None
    );

    // 6. The next unsigned legacy reply MUST be accepted rather than rejected.
    let mut legacy_reply = assistant("legacy-after-inflight", TIME, 3000);
    legacy_reply["parentId"] = json!("u0");
    core.history.append(sid, &[legacy_reply.to_string()])?;
    let after_legacy = core.session_token_stats(sid)?.context_usage.unwrap();
    assert!(!after_legacy.is_estimated);
    assert_eq!(after_legacy.used_tokens, Some(3015));
    assert_eq!(after_legacy.input_signature, None);
    drop(legacy);
    Ok(())
}

#[tokio::test]
async fn legacy_reopen_uses_reported_default_model_and_rejects_delayed_old_model_reply(
) -> Result<()> {
    let dir = tempdir()?;
    type TokenUsageHook = Box<dyn FnMut(&str) + Send>;
    let on_token_usage: Arc<Mutex<Option<TokenUsageHook>>> = Arc::new(Mutex::new(None));
    let on_token_usage_emit = on_token_usage.clone();
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(move |event, payload| {
            if event == "marisa://token-usage-updated" {
                if let Some(sid) = payload["sessionId"].as_str() {
                    if let Some(hook) = on_token_usage_emit.lock().as_mut() {
                        hook(sid);
                    }
                }
            }
            Ok(())
        }),
    )?;
    // Project and session have no configured model (relies on runtime default).
    let project = database_project(&core.db, "LegacyDefaultReopen")?;

    // Attach a legacy peer whose `session.open` replies with runtime default model `test/model-b`
    // and emits no `context_updated` events.
    let (desktop, runtime) = tokio::io::duplex(131072);
    let (dr, dw) = tokio::io::split(desktop);
    let generation = db::id();
    let peer = Peer::spawn(dr, dw, core.handler(generation.clone()));
    core.nodes.lock().current.insert(
        ("local".into(), false),
        Arc::new(Node {
            side_chat: false,
            supports_session_title: false,
            supports_context_usage: false,
            supports_remote_mcp_bridge: false,
            supports_inline_skills: false,
            remote_channel: None,
            last_used: Mutex::new(Instant::now()),
            exited: None,
            remote: None,
            generation,
            peer,
            local_model_gateway: tokio::sync::OnceCell::new(),
            local_fetch_proxy: tokio::sync::OnceCell::new(),
            supports_network_settings: false,
        }),
    );
    let (rr, rw) = tokio::io::split(runtime);
    let legacy = Peer::spawn(
        rr,
        rw,
        Arc::new(|method, params| {
            Box::pin(async move {
                match method.as_str() {
                    "session.open" => Ok(json!({
                        "sessionId": params["session"]["id"],
                        "model": "test/model-b"
                    })),
                    _ => Ok(json!({"ok": true})),
                }
            })
        }),
    );

    let mc_a = json!({
        "type": "model_change",
        "id": "mc-a",
        "parentId": null,
        "provider": "test",
        "modelId": "model-a",
        "timestamp": TIME
    });
    let u1 = json!({
        "type": "message",
        "id": "u1",
        "parentId": "mc-a",
        "timestamp": TIME,
        "message": {"role": "user", "content": "abcd"}
    });
    let a1 = json!({
        "type": "message",
        "id": "a1",
        "parentId": "u1",
        "timestamp": TIME,
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "model-a",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 7000, "output": 0, "totalTokens": 7000}
        }
    });

    // Case 1: Existing snapshot for A (with historical model_change(A)); legacy reopen reports B.
    let s1 = core.db.session(
        &json!({"scope": "project", "projectId": id(&project)}),
        None,
    )?;
    let sid1 = id(&s1);
    core.history
        .append(sid1, &[mc_a.to_string(), u1.to_string(), a1.to_string()])?;
    let snapshot_a = SessionContextUsage {
        used_tokens: Some(7000),
        context_window: Some(8192),
        system_prompt_tokens: Some(2000),
        tool_definitions_tokens: Some(200),
        conversation_tokens: Some(1),
        model: Some("test/model-a".into()),
        is_estimated: false,
        input_signature: Some("sig-a".into()),
        updated_at: Some(TIME.into()),
        ..Default::default()
    };
    assert_eq!(core.db.upsert_context_snapshot(sid1, &snapshot_a, 3)?, 1);

    core.open(sid1).await?;
    let after_open1 = core.session_token_stats(sid1)?.context_usage.unwrap();
    assert_eq!(after_open1.model.as_deref(), Some("test/model-b"));
    assert_eq!(after_open1.context_window, None);
    assert!(after_open1.is_estimated);
    assert_eq!(after_open1.used_tokens, Some(2201));
    assert_eq!(after_open1.input_signature, None);

    // Delayed A reply arriving after legacy reopen must NOT revert model B back to A.
    let delayed_a = json!({
        "type": "message",
        "id": "a-late",
        "parentId": "a1",
        "timestamp": "2026-04-01T00:00:01.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "model-a",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 9000, "output": 0, "totalTokens": 9000}
        }
    });
    legacy
        .request(
            "event.jsonlAppend",
            json!({"sessionId": sid1, "lines": [delayed_a.to_string()]}),
        )
        .await?;
    let after_delayed1 = core.session_token_stats(sid1)?.context_usage.unwrap();
    assert_eq!(after_delayed1.model.as_deref(), Some("test/model-b"));
    assert!(after_delayed1.is_estimated);
    assert_eq!(after_delayed1.used_tokens, Some(2201));

    // Fresh unsigned B reply IS accepted.
    let fresh_b = json!({
        "type": "message",
        "id": "a-b",
        "parentId": "a-late",
        "timestamp": "2026-04-01T00:00:02.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "model-b",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 8500, "output": 0, "totalTokens": 8500}
        }
    });
    legacy
        .request(
            "event.jsonlAppend",
            json!({"sessionId": sid1, "lines": [fresh_b.to_string()]}),
        )
        .await?;
    let after_b1 = core.session_token_stats(sid1)?.context_usage.unwrap();
    assert_eq!(after_b1.model.as_deref(), Some("test/model-b"));
    assert!(!after_b1.is_estimated);
    assert_eq!(after_b1.used_tokens, Some(8500));

    // Explicit post-open model_change(C) still switches cleanly to C.
    let mc_c = json!({
        "type": "model_change",
        "id": "mc-c",
        "parentId": "a-b",
        "provider": "test",
        "modelId": "model-c",
        "timestamp": "2026-04-01T00:00:03.000Z"
    });
    legacy
        .request(
            "event.jsonlAppend",
            json!({"sessionId": sid1, "lines": [mc_c.to_string()]}),
        )
        .await?;
    let after_c1 = core.session_token_stats(sid1)?.context_usage.unwrap();
    assert_eq!(after_c1.model.as_deref(), Some("test/model-c"));
    assert!(after_c1.is_estimated);

    // Reusing the already-open legacy session (e.g. on the next prompt) must NOT reapply the
    // initial session.open model B over the post-open model_change(C).
    core.open(sid1).await?;
    let after_reuse1 = core.session_token_stats(sid1)?.context_usage.unwrap();
    assert_eq!(after_reuse1.model.as_deref(), Some("test/model-c"));
    assert!(after_reuse1.is_estimated);

    // Case 2: Cold session with no persisted SQLite snapshot yet; legacy reopen reports B.
    let s2 = core.db.session(
        &json!({"scope": "project", "projectId": id(&project)}),
        None,
    )?;
    let sid2 = id(&s2);
    core.history
        .append(sid2, &[mc_a.to_string(), u1.to_string(), a1.to_string()])?;
    core.open(sid2).await?;
    let after_open2 = core.session_token_stats(sid2)?.context_usage.unwrap();
    assert_eq!(after_open2.model.as_deref(), Some("test/model-b"));
    assert!(after_open2.is_estimated);
    assert_eq!(after_open2.used_tokens, Some(1));

    legacy
        .request(
            "event.jsonlAppend",
            json!({"sessionId": sid2, "lines": [delayed_a.to_string()]}),
        )
        .await?;
    let after_delayed2 = core.session_token_stats(sid2)?.context_usage.unwrap();
    assert_eq!(after_delayed2.model.as_deref(), Some("test/model-b"));
    assert!(after_delayed2.is_estimated);
    assert_eq!(after_delayed2.used_tokens, Some(1));

    legacy
        .request(
            "event.jsonlAppend",
            json!({"sessionId": sid2, "lines": [fresh_b.to_string()]}),
        )
        .await?;
    let after_b2 = core.session_token_stats(sid2)?.context_usage.unwrap();
    assert_eq!(after_b2.model.as_deref(), Some("test/model-b"));
    assert!(!after_b2.is_estimated);
    assert_eq!(after_b2.used_tokens, Some(8500));

    // Case 3: Open-time SQLite write fails, then legacy peer appends delayed A + fresh B and
    // disconnects before the next stats read.
    let s3 = core.db.session(
        &json!({"scope": "project", "projectId": id(&project)}),
        None,
    )?;
    let sid3 = id(&s3);
    core.history
        .append(sid3, &[mc_a.to_string(), u1.to_string(), a1.to_string()])?;
    assert_eq!(core.db.upsert_context_snapshot(sid3, &snapshot_a, 3)?, 1);
    core.db.0.lock().execute_batch(
        "CREATE TRIGGER fail_legacy_reopen_upd BEFORE UPDATE ON session_context_snapshots \
         BEGIN SELECT RAISE(ABORT, 'locked'); END;",
    )?;
    core.open(sid3).await?;
    legacy
        .request(
            "event.jsonlAppend",
            json!({"sessionId": sid3, "lines": [delayed_a.to_string(), fresh_b.to_string()]}),
        )
        .await?;
    core.release(sid3);
    core.db
        .0
        .lock()
        .execute_batch("DROP TRIGGER fail_legacy_reopen_upd;")?;

    let after_disc3 = core.session_token_stats(sid3)?.context_usage.unwrap();
    assert_eq!(after_disc3.model.as_deref(), Some("test/model-b"));
    assert!(!after_disc3.is_estimated);
    assert_eq!(after_disc3.used_tokens, Some(8500));
    assert_eq!(after_disc3.input_signature, None);

    // Case 4: Active history has NO `model_change` entry (only user + assistant(A)); legacy
    // reopen reports B. Neither a delayed A reply before first B nor an ultra-delayed A reply
    // after B can revert the model to A or restore A's usage.
    let s4 = core.db.session(
        &json!({"scope": "project", "projectId": id(&project)}),
        None,
    )?;
    let sid4 = id(&s4);
    let u1_no_mc = json!({
        "type": "message",
        "id": "u1",
        "parentId": null,
        "timestamp": TIME,
        "message": {"role": "user", "content": "abcd"}
    });
    core.history
        .append(sid4, &[u1_no_mc.to_string(), a1.to_string()])?;
    assert_eq!(core.db.upsert_context_snapshot(sid4, &snapshot_a, 2)?, 1);
    core.open(sid4).await?;
    let after_open4 = core.session_token_stats(sid4)?.context_usage.unwrap();
    assert_eq!(after_open4.model.as_deref(), Some("test/model-b"));
    assert!(after_open4.is_estimated);

    legacy
        .request(
            "event.jsonlAppend",
            json!({"sessionId": sid4, "lines": [delayed_a.to_string()]}),
        )
        .await?;
    let after_delayed4 = core.session_token_stats(sid4)?.context_usage.unwrap();
    assert_eq!(after_delayed4.model.as_deref(), Some("test/model-b"));
    assert!(after_delayed4.is_estimated);
    assert_ne!(after_delayed4.used_tokens, Some(9000));

    legacy
        .request(
            "event.jsonlAppend",
            json!({"sessionId": sid4, "lines": [fresh_b.to_string()]}),
        )
        .await?;
    let after_b4 = core.session_token_stats(sid4)?.context_usage.unwrap();
    assert_eq!(after_b4.model.as_deref(), Some("test/model-b"));
    assert!(!after_b4.is_estimated);
    assert_eq!(after_b4.used_tokens, Some(8500));

    let delayed_a_after_b = json!({
        "type": "message",
        "id": "a-late-2",
        "parentId": "a-b",
        "timestamp": "2026-04-01T00:00:04.000Z",
        "message": {
            "role": "assistant",
            "provider": "test",
            "model": "model-a",
            "content": [],
            "stopReason": "stop",
            "usage": {"input": 9400, "output": 0, "totalTokens": 9400}
        }
    });
    legacy
        .request(
            "event.jsonlAppend",
            json!({"sessionId": sid4, "lines": [delayed_a_after_b.to_string()]}),
        )
        .await?;
    let after_late4 = core.session_token_stats(sid4)?.context_usage.unwrap();
    assert_eq!(after_late4.model.as_deref(), Some("test/model-b"));
    assert!(after_late4.is_estimated);
    assert_ne!(after_late4.used_tokens, Some(9400));

    // Case 5: Same-model reopen after pre-open `model_change(A)` — SQLite last recorded B at
    // line count 2, JSONL then recorded `model_change(A)` at line 2, and legacy `session.open`
    // reports B. Must advance the cursor past `model_change(A)` (both when SQLite is writable
    // and when open-time SQLite write fails before disconnect).
    for lock_during_open in [false, true] {
        let s5 = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid5 = id(&s5);
        let b1 = json!({
            "type": "message",
            "id": "b1",
            "parentId": "u1",
            "timestamp": TIME,
            "message": {
                "role": "assistant",
                "provider": "test",
                "model": "model-b",
                "content": [],
                "stopReason": "stop",
                "usage": {"input": 6000, "output": 0, "totalTokens": 6000}
            }
        });
        let mc_a_mid = json!({
            "type": "model_change",
            "id": "mc-a-mid",
            "parentId": "b1",
            "provider": "test",
            "modelId": "model-a",
            "timestamp": "2026-04-01T00:00:00.500Z"
        });
        core.history.append(
            sid5,
            &[u1_no_mc.to_string(), b1.to_string(), mc_a_mid.to_string()],
        )?;
        let snapshot_b = SessionContextUsage {
            used_tokens: Some(6000),
            context_window: Some(16384),
            system_prompt_tokens: Some(2000),
            tool_definitions_tokens: Some(200),
            conversation_tokens: Some(1),
            model: Some("test/model-b".into()),
            is_estimated: false,
            input_signature: None,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        assert_eq!(core.db.upsert_context_snapshot(sid5, &snapshot_b, 2)?, 1);

        if lock_during_open {
            core.db.0.lock().execute_batch(
                "CREATE TRIGGER fail_same_model_upd BEFORE UPDATE ON session_context_snapshots \
                 BEGIN SELECT RAISE(ABORT, 'locked'); END;",
            )?;
        }
        core.open(sid5).await?;
        if lock_during_open {
            core.release(sid5);
            core.db
                .0
                .lock()
                .execute_batch("DROP TRIGGER fail_same_model_upd;")?;
        }
        let after_open5 = core.session_token_stats(sid5)?.context_usage.unwrap();
        assert_eq!(after_open5.model.as_deref(), Some("test/model-b"));
        assert_eq!(after_open5.context_window, Some(16384));
        assert!(after_open5.is_estimated);
        assert_eq!(core.db.get_context_snapshot(sid5)?.unwrap().1, 3);

        let mut fresh_b5 = fresh_b.clone();
        fresh_b5["parentId"] = json!("mc-a-mid");
        core.history.append(sid5, &[fresh_b5.to_string()])?;
        let after_b5 = core.session_token_stats(sid5)?.context_usage.unwrap();
        assert_eq!(after_b5.model.as_deref(), Some("test/model-b"));
        assert_eq!(after_b5.context_window, Some(16384));
        assert!(!after_b5.is_estimated);
        assert_eq!(after_b5.used_tokens, Some(8500));
    }

    // Case 5b: Cached open after a write-locked fresh open must preserve and commit the
    // unreconciled model and original open cursor (never dropping pending open or swallowing
    // a post-open `model_change(C)` appended before the cached open).
    for append_post_open_c in [false, true] {
        let s5b = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid5b = id(&s5b);
        let b1 = json!({
            "type": "message",
            "id": "b1",
            "parentId": "u1",
            "timestamp": TIME,
            "message": {
                "role": "assistant",
                "provider": "test",
                "model": "model-b",
                "content": [],
                "stopReason": "stop",
                "usage": {"input": 6000, "output": 0, "totalTokens": 6000}
            }
        });
        let mc_a_mid = json!({
            "type": "model_change",
            "id": "mc-a-mid",
            "parentId": "b1",
            "provider": "test",
            "modelId": "model-a",
            "timestamp": "2026-04-01T00:00:00.500Z"
        });
        core.history.append(
            sid5b,
            &[u1_no_mc.to_string(), b1.to_string(), mc_a_mid.to_string()],
        )?;
        let snapshot_b = SessionContextUsage {
            used_tokens: Some(6000),
            context_window: Some(16384),
            system_prompt_tokens: Some(2000),
            tool_definitions_tokens: Some(200),
            conversation_tokens: Some(1),
            model: Some("test/model-b".into()),
            is_estimated: false,
            input_signature: None,
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        assert_eq!(core.db.upsert_context_snapshot(sid5b, &snapshot_b, 2)?, 1);

        core.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_cached_retry_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT, 'locked'); END;",
        )?;
        core.open(sid5b).await?;
        if append_post_open_c {
            let mc_c_post = json!({
                "type": "model_change",
                "id": "mc-c-post",
                "parentId": "mc-a-mid",
                "provider": "test",
                "modelId": "model-c",
                "timestamp": "2026-04-01T00:00:01.000Z"
            });
            legacy
                .request(
                    "event.jsonlAppend",
                    json!({"sessionId": sid5b, "lines": [mc_c_post.to_string()]}),
                )
                .await?;
        }
        core.db
            .0
            .lock()
            .execute_batch("DROP TRIGGER fail_cached_retry_upd;")?;

        // Cached open before reading stats commits the pending open at its original cursor 3.
        core.open(sid5b).await?;
        assert_eq!(core.db.get_context_snapshot(sid5b)?.unwrap().1, 3);
        let after_cached = core.session_token_stats(sid5b)?.context_usage.unwrap();
        if append_post_open_c {
            assert_eq!(after_cached.model.as_deref(), Some("test/model-c"));
            assert_eq!(core.db.get_context_snapshot(sid5b)?.unwrap().1, 4);
        } else {
            assert_eq!(after_cached.model.as_deref(), Some("test/model-b"));
            assert_eq!(after_cached.context_window, Some(16384));
            assert!(after_cached.is_estimated);
            assert_eq!(after_cached.used_tokens, Some(2201));
        }
    }

    // Case 6: User-only history + stored snapshot for A -> reopen on B -> fresh measured B
    // (`is_estimated = false`) -> first delayed A reply cannot replace measured B.
    {
        let s6 = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid6 = id(&s6);
        core.history.append(sid6, &[u1_no_mc.to_string()])?;
        assert_eq!(core.db.upsert_context_snapshot(sid6, &snapshot_a, 1)?, 1);

        core.open(sid6).await?;
        let mut fresh_b6 = fresh_b.clone();
        fresh_b6["parentId"] = json!("u1");
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid6, "lines": [fresh_b6.to_string()]}),
            )
            .await?;
        let after_b6 = core.session_token_stats(sid6)?.context_usage.unwrap();
        assert_eq!(after_b6.model.as_deref(), Some("test/model-b"));
        assert!(!after_b6.is_estimated);
        assert_eq!(after_b6.used_tokens, Some(8500));

        let mut first_delayed_a6 = delayed_a.clone();
        first_delayed_a6["parentId"] = json!("a-b");
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid6, "lines": [first_delayed_a6.to_string()]}),
            )
            .await?;
        let after_late6 = core.session_token_stats(sid6)?.context_usage.unwrap();
        assert_eq!(after_late6.model.as_deref(), Some("test/model-b"));
        assert!(after_late6.is_estimated);
        assert_ne!(after_late6.used_tokens, Some(9000));

        // Case 6b: Sibling-branch delayed A reply whose parent is also `u1` (outside measured B's
        // leaf path) must still preserve measured B's model and reject A's token count.
        let s6b = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid6b = id(&s6b);
        core.history.append(sid6b, &[u1_no_mc.to_string()])?;
        assert_eq!(core.db.upsert_context_snapshot(sid6b, &snapshot_a, 1)?, 1);
        core.open(sid6b).await?;
        let mut fresh_b6b = fresh_b.clone();
        fresh_b6b["parentId"] = json!("u1");
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid6b, "lines": [fresh_b6b.to_string()]}),
            )
            .await?;
        let after_b6b = core.session_token_stats(sid6b)?.context_usage.unwrap();
        assert_eq!(after_b6b.model.as_deref(), Some("test/model-b"));
        assert!(!after_b6b.is_estimated);
        assert_eq!(after_b6b.used_tokens, Some(8500));

        let mut sibling_delayed_a = delayed_a.clone();
        sibling_delayed_a["id"] = json!("a-sibling-late");
        sibling_delayed_a["parentId"] = json!("u1");
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid6b, "lines": [sibling_delayed_a.to_string()]}),
            )
            .await?;
        let after_sibling6b = core.session_token_stats(sid6b)?.context_usage.unwrap();
        assert_eq!(after_sibling6b.model.as_deref(), Some("test/model-b"));
        assert!(after_sibling6b.is_estimated);
        assert_ne!(after_sibling6b.used_tokens, Some(9000));
    }

    // Case 7: Pending live B snapshot at cursor 2 from a failed live write + `model_change(A)` at
    // line index 2; legacy open on B must reconcile BOTH SQLite and the pending live snapshot's
    // cursor and usage (both when SQLite is writable at open and when still write-locked).
    for lock_during_open in [false, true] {
        let s7 = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid7 = id(&s7);
        let b1 = json!({
            "type": "message",
            "id": "b1",
            "parentId": "u1",
            "timestamp": TIME,
            "message": {
                "role": "assistant",
                "provider": "test",
                "model": "model-b",
                "content": [],
                "stopReason": "stop",
                "usage": {"input": 6000, "output": 0, "totalTokens": 6000}
            }
        });
        let mc_a_mid = json!({
            "type": "model_change",
            "id": "mc-a-mid",
            "parentId": "b1",
            "provider": "test",
            "modelId": "model-a",
            "timestamp": "2026-04-01T00:00:00.500Z"
        });
        core.history
            .append(sid7, &[u1_no_mc.to_string(), b1.to_string()])?;
        assert_eq!(core.db.upsert_context_snapshot(sid7, &snapshot_a, 1)?, 1);

        // Fail a live write at cursor 2 to install `pending_live` for B with covered_lines = 2.
        core.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_pending_live_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT, 'locked'); END;",
        )?;
        let mut live_b = SessionContextUsage {
            used_tokens: Some(6000),
            context_window: Some(16384),
            system_prompt_tokens: Some(2000),
            tool_definitions_tokens: Some(200),
            conversation_tokens: Some(1),
            model: Some("test/model-b".into()),
            is_estimated: false,
            input_signature: Some("sig-live".into()),
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        assert_eq!(
            core.persist_context_snapshot(sid7, &mut live_b),
            (None, Some(2))
        );
        assert_eq!((live_b.revision, live_b.fallback_seq), (Some(1), Some(1)));

        // Append pre-open `model_change(A)` at line index 2.
        core.history.append(sid7, &[mc_a_mid.to_string()])?;

        if !lock_during_open {
            core.db
                .0
                .lock()
                .execute_batch("DROP TRIGGER fail_pending_live_upd;")?;
        }
        core.open(sid7).await?;
        if lock_during_open {
            // Even while SQLite stays write-locked, stats must see reconciled B (not A).
            let locked_stats = core.session_token_stats(sid7)?.context_usage.unwrap();
            assert_eq!(locked_stats.model.as_deref(), Some("test/model-b"));
            assert_eq!(locked_stats.context_window, Some(16384));
            assert!(locked_stats.is_estimated);
            assert_eq!(locked_stats.used_tokens, Some(2201));

            core.db
                .0
                .lock()
                .execute_batch("DROP TRIGGER fail_pending_live_upd;")?;
        }
        let after_open7 = core.session_token_stats(sid7)?.context_usage.unwrap();
        assert_eq!(after_open7.model.as_deref(), Some("test/model-b"));
        assert_eq!(after_open7.context_window, Some(16384));
        assert!(after_open7.is_estimated);
        assert_eq!(after_open7.used_tokens, Some(2201));
        assert_eq!(after_open7.input_signature, None);
        assert_eq!(core.db.get_context_snapshot(sid7)?.unwrap().1, 3);
    }

    // Case 8: Same-model reopen with a post-cursor `system` message updating prompt and removing
    // tool `read` (plus pre-open `model_change(A)`). Must reconcile updated prompt and tool token
    // counts before advancing the cursor (both writable and write-locked + disconnect).
    for lock_during_open in [false, true] {
        let s8 = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid8 = id(&s8);
        let read_tool = json!({
            "name": "read",
            "description": "Read a file from disk",
            "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}
        });
        let sys_initial = json!({
            "type": "message",
            "id": "sys0",
            "parentId": null,
            "timestamp": TIME,
            "message": {
                "role": "system",
                "content": "abcd",
                "toolsAdded": [read_tool]
            }
        });
        let u1_sys = json!({
            "type": "message",
            "id": "u1",
            "parentId": "sys0",
            "timestamp": TIME,
            "message": {"role": "user", "content": "abcd"}
        });
        core.history
            .append(sid8, &[sys_initial.to_string(), u1_sys.to_string()])?;
        let baseline = core
            .history
            .estimate_context_usage(sid8, Some("test/model-b"), None)?
            .unwrap();
        let initial_sys_tokens = baseline.system_prompt_tokens.unwrap();
        let initial_tool_tokens = baseline.tool_definitions_tokens.unwrap();
        assert!(initial_tool_tokens > 0);
        let mut snapshot_b8 = baseline;
        snapshot_b8.context_window = Some(16384);
        snapshot_b8.is_estimated = false;
        snapshot_b8.used_tokens = Some(5000);
        assert_eq!(core.db.upsert_context_snapshot(sid8, &snapshot_b8, 2)?, 1);

        let sys_update = json!({
            "type": "message",
            "id": "sys1",
            "parentId": "u1",
            "timestamp": "2026-04-01T00:00:00.400Z",
            "message": {
                "role": "system",
                "content": "additional system instructions that clearly increase the prompt token count",
                "toolsRemoved": [{"name": "read"}]
            }
        });
        let mc_a8 = json!({
            "type": "model_change",
            "id": "mc-a-8",
            "parentId": "sys1",
            "provider": "test",
            "modelId": "model-a",
            "timestamp": "2026-04-01T00:00:00.500Z"
        });
        core.history
            .append(sid8, &[sys_update.to_string(), mc_a8.to_string()])?;

        if lock_during_open {
            core.db.0.lock().execute_batch(
                "CREATE TRIGGER fail_sys_reopen_upd BEFORE UPDATE ON session_context_snapshots \
                 BEGIN SELECT RAISE(ABORT, 'locked'); END;",
            )?;
        }
        core.open(sid8).await?;
        if lock_during_open {
            core.release(sid8);
            core.db
                .0
                .lock()
                .execute_batch("DROP TRIGGER fail_sys_reopen_upd;")?;
        }

        let after_open8 = core.session_token_stats(sid8)?.context_usage.unwrap();
        assert_eq!(after_open8.model.as_deref(), Some("test/model-b"));
        assert_eq!(after_open8.context_window, Some(16384));
        assert!(after_open8.is_estimated);
        assert!(
            after_open8.system_prompt_tokens.unwrap() > initial_sys_tokens,
            "expected updated system prompt tokens > {initial_sys_tokens}, got {:?}",
            after_open8.system_prompt_tokens
        );
        assert_eq!(after_open8.tool_definitions_tokens, Some(0));
        assert_eq!(
            after_open8.used_tokens,
            Some(
                after_open8.system_prompt_tokens.unwrap()
                    + after_open8.conversation_tokens.unwrap()
            )
        );
        assert_eq!(core.db.get_context_snapshot(sid8)?.unwrap().1, 4);
    }

    // Case 9: Clearing a stale signature during legacy open when history is unreadable must
    // retain the pending open (`opened_model` and `base_live_rev = Some(cleared_rev)`) so a
    // later cached open once history is readable still reconciles model B instead of losing it.
    {
        let s9 = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid9 = id(&s9);
        assert_eq!(core.db.upsert_context_snapshot(sid9, &snapshot_a, 2)?, 1);
        let jsonl_path9 = dir.path().join("sessions").join(format!("{sid9}.jsonl"));
        std::fs::create_dir(&jsonl_path9)?;

        // History is unreadable during fresh legacy open: SQLite clears `sig-a` at rev 2,
        // and must retain `legacy_clear_pending` with model B and `base_live_rev = Some(2)`.
        core.reconcile_legacy_open(sid9, Some("test/model-b"), true);
        let after_clear9 = core.db.get_context_snapshot(sid9)?.unwrap().0;
        assert_eq!(after_clear9.input_signature, None);
        assert_eq!(after_clear9.revision, Some(2));
        assert_eq!(after_clear9.model.as_deref(), Some("test/model-a"));

        // Restore readable history, then run a cached open before reading stats.
        std::fs::remove_dir(&jsonl_path9)?;
        core.history
            .append(sid9, &[u1_no_mc.to_string(), a1.to_string()])?;
        core.reconcile_legacy_open(sid9, None, false);

        let after_retry9 = core.session_token_stats(sid9)?.context_usage.unwrap();
        assert_eq!(after_retry9.model.as_deref(), Some("test/model-b"));
        assert!(after_retry9.is_estimated);
        assert_eq!(after_retry9.input_signature, None);
        assert_eq!(core.db.get_context_snapshot(sid9)?.unwrap().1, 2);
    }

    // Case 10: A cached open must NEVER revive a stale `pending_live` fallback after another
    // desktop committed a newer signed live snapshot — both when a superseded `legacy_clear_pending`
    // exists (10a: preserve the newer signature and discard both) and when no pending open exists
    // (10b: discard the superseded fallback even if `ClearedSignature` runs).
    for has_pending_open in [true, false] {
        let s10 = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid10 = id(&s10);
        core.history
            .append(sid10, &[u1_no_mc.to_string(), a1.to_string()])?;
        assert_eq!(core.db.upsert_context_snapshot(sid10, &snapshot_a, 2)?, 1);

        // Open on legacy peer so subsequent `core.open(sid10)` takes the cached-open path.
        if !has_pending_open {
            core.open(sid10).await?;
        }

        // Install a stale `pending_live` fallback on Desktop A at persisted_rev = 1 (or 2).
        core.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_case10_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT, 'locked'); END;",
        )?;
        let mut stale_fallback = SessionContextUsage {
            used_tokens: Some(7777),
            context_window: Some(8192),
            system_prompt_tokens: Some(2000),
            tool_definitions_tokens: Some(200),
            conversation_tokens: Some(1),
            model: Some("test/model-b".into()),
            is_estimated: false,
            input_signature: Some("sig-stale".into()),
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        assert_eq!(
            core.persist_context_snapshot(sid10, &mut stale_fallback),
            (None, Some(2))
        );
        if has_pending_open {
            // Fresh legacy open fails SQLite write, installing `legacy_clear_pending`.
            core.open(sid10).await?;
        }
        core.db
            .0
            .lock()
            .execute_batch("DROP TRIGGER fail_case10_upd;")?;

        // Another desktop commits a newer signed live snapshot directly to SQLite.
        let newer_live = SessionContextUsage {
            used_tokens: Some(4321),
            context_window: Some(32768),
            system_prompt_tokens: Some(1500),
            tool_definitions_tokens: Some(100),
            conversation_tokens: Some(1),
            model: Some("test/model-b".into()),
            is_estimated: false,
            input_signature: Some("sig-desktop-b".into()),
            updated_at: Some("2026-04-01T00:05:00.000Z".into()),
            ..Default::default()
        };
        let newer_rev = core.db.upsert_context_snapshot(sid10, &newer_live, 2)?;

        // Cached open on Desktop A must discard the superseded fallback and preserve Desktop B's
        // newer snapshot + signature across BOTH the first and second cached opens and stats reads.
        core.open(sid10).await?;
        let db_after_cached = core.db.get_context_snapshot(sid10)?.unwrap().0;
        assert_eq!(db_after_cached.revision, Some(newer_rev));
        assert_eq!(
            db_after_cached.input_signature.as_deref(),
            Some("sig-desktop-b")
        );
        let stats10 = core.session_token_stats(sid10)?.context_usage.unwrap();
        assert_eq!(stats10.used_tokens, Some(4321));
        assert_eq!(stats10.context_window, Some(32768));
        assert_ne!(stats10.used_tokens, Some(7777));
        let db_after_stats = core.db.get_context_snapshot(sid10)?.unwrap().0;
        assert_eq!(db_after_stats.revision, Some(newer_rev));
        assert_eq!(
            db_after_stats.input_signature.as_deref(),
            Some("sig-desktop-b")
        );

        // A second cached open after `legacy_clear_pending` has been cleared must still NOT clear
        // Desktop B's signature or increment the revision.
        core.open(sid10).await?;
        let db_after_second_cached = core.db.get_context_snapshot(sid10)?.unwrap().0;
        assert_eq!(db_after_second_cached.revision, Some(newer_rev));
        assert_eq!(
            db_after_second_cached.input_signature.as_deref(),
            Some("sig-desktop-b")
        );
        let stats10_second = core.session_token_stats(sid10)?.context_usage.unwrap();
        assert_eq!(stats10_second.revision, Some(newer_rev));
        assert_eq!(stats10_second.used_tokens, Some(4321));
    }

    // Case 11: Partial system deltas must reconcile prompt and tool counts independently so a
    // `toolsRemoved`-only delta does not zero a live forced prompt absent from JSONL, and a
    // prompt-only delta does not zero live tool definitions absent from JSONL.
    {
        let read_tool = json!({
            "name": "read",
            "description": "Read a file from disk",
            "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}
        });

        // 11a: Live forced prompt (2000) absent from JSONL + post-cursor `toolsRemoved` delta.
        let s11a = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid11a = id(&s11a);
        let sys_tools_only = json!({
            "type": "message",
            "id": "sys-tools",
            "parentId": null,
            "timestamp": TIME,
            "message": {"role": "system", "content": "", "toolsAdded": [read_tool]}
        });
        let u11a = json!({
            "type": "message",
            "id": "u11a",
            "parentId": "sys-tools",
            "timestamp": TIME,
            "message": {"role": "user", "content": "abcd"}
        });
        core.history
            .append(sid11a, &[sys_tools_only.to_string(), u11a.to_string()])?;
        let base11a = core
            .history
            .estimate_context_usage(sid11a, Some("test/model-b"), None)?
            .unwrap();
        let tool_tokens = base11a.tool_definitions_tokens.unwrap();
        assert!(tool_tokens > 0);
        let forced_prompt_snap = SessionContextUsage {
            used_tokens: Some(5000),
            context_window: Some(16384),
            system_prompt_tokens: Some(2000),
            tool_definitions_tokens: Some(tool_tokens),
            conversation_tokens: Some(1),
            model: Some("test/model-b".into()),
            is_estimated: false,
            input_signature: Some("sig-11a".into()),
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        assert_eq!(
            core.db
                .upsert_context_snapshot(sid11a, &forced_prompt_snap, 2)?,
            1
        );
        let remove_tool_only = json!({
            "type": "message",
            "id": "sys-rm-tool",
            "parentId": "u11a",
            "timestamp": "2026-04-01T00:00:01.000Z",
            "message": {"role": "system", "content": "", "toolsRemoved": [{"name": "read"}]}
        });
        core.history
            .append(sid11a, &[remove_tool_only.to_string()])?;

        core.open(sid11a).await?;
        let after11a = core.session_token_stats(sid11a)?.context_usage.unwrap();
        assert_eq!(after11a.model.as_deref(), Some("test/model-b"));
        assert!(after11a.is_estimated);
        assert_eq!(after11a.system_prompt_tokens, Some(2000));
        assert_eq!(after11a.tool_definitions_tokens, Some(0));
        assert_eq!(after11a.used_tokens, Some(2001));
        assert_eq!(core.db.get_context_snapshot(sid11a)?.unwrap().1, 3);

        // 11b: Live tool definitions (500) absent from JSONL + post-cursor prompt-only delta.
        let s11b = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid11b = id(&s11b);
        let sys_prompt_only = json!({
            "type": "message",
            "id": "sys-prompt",
            "parentId": null,
            "timestamp": TIME,
            "message": {"role": "system", "content": "abcd"}
        });
        let u11b = json!({
            "type": "message",
            "id": "u11b",
            "parentId": "sys-prompt",
            "timestamp": TIME,
            "message": {"role": "user", "content": "abcd"}
        });
        core.history
            .append(sid11b, &[sys_prompt_only.to_string(), u11b.to_string()])?;
        let live_tools_snap = SessionContextUsage {
            used_tokens: Some(5000),
            context_window: Some(16384),
            system_prompt_tokens: Some(1),
            tool_definitions_tokens: Some(500),
            conversation_tokens: Some(1),
            model: Some("test/model-b".into()),
            is_estimated: false,
            input_signature: Some("sig-11b".into()),
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        assert_eq!(
            core.db
                .upsert_context_snapshot(sid11b, &live_tools_snap, 2)?,
            1
        );
        let add_prompt_only = json!({
            "type": "message",
            "id": "sys-add-prompt",
            "parentId": "u11b",
            "timestamp": "2026-04-01T00:00:01.000Z",
            "message": {
                "role": "system",
                "content": "additional system instructions that clearly increase the prompt token count"
            }
        });
        core.history
            .append(sid11b, &[add_prompt_only.to_string()])?;

        core.open(sid11b).await?;
        let after11b = core.session_token_stats(sid11b)?.context_usage.unwrap();
        assert_eq!(after11b.model.as_deref(), Some("test/model-b"));
        assert!(after11b.is_estimated);
        assert!(after11b.system_prompt_tokens.unwrap() > 1);
        assert_eq!(after11b.tool_definitions_tokens, Some(500));
        assert_eq!(
            after11b.used_tokens,
            Some(
                after11b.system_prompt_tokens.unwrap()
                    + 500
                    + after11b.conversation_tokens.unwrap()
            )
        );
        assert_eq!(core.db.get_context_snapshot(sid11b)?.unwrap().1, 3);
    }

    // Case 12: A fresh legacy open superseded by another desktop committing a newer live snapshot
    // between the initial snapshot read and the write transaction — or whose initial metadata read
    // fails transiently — must NOT retry with a raised ceiling, authorize an unguarded write,
    // overwrite the newer snapshot, clear its signature, or defer an unguarded pending open.
    enum Case12Mode {
        PriorRow,
        NoPriorRow,
        FailedInitialRead,
    }
    for mode in [
        Case12Mode::PriorRow,
        Case12Mode::NoPriorRow,
        Case12Mode::FailedInitialRead,
    ] {
        let s12 = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid12 = id(&s12);
        core.history
            .append(sid12, &[u1_no_mc.to_string(), a1.to_string()])?;
        if matches!(mode, Case12Mode::PriorRow | Case12Mode::FailedInitialRead) {
            assert_eq!(core.db.upsert_context_snapshot(sid12, &snapshot_a, 2)?, 1);
        }
        let newer_desktop_b = SessionContextUsage {
            used_tokens: Some(4321),
            context_window: Some(32768),
            system_prompt_tokens: Some(1500),
            tool_definitions_tokens: Some(100),
            conversation_tokens: Some(1),
            model: Some("test/model-c".into()),
            is_estimated: false,
            input_signature: Some("sig-desktop-b-fresh".into()),
            updated_at: Some("2026-04-01T00:08:00.000Z".into()),
            ..Default::default()
        };
        let injected = std::cell::Cell::new(false);
        let desktop_b_rev = std::cell::Cell::new(0i64);
        let mut write_attempted = false;
        core.reconcile_legacy_open_with_hooks(
            sid12,
            Some("test/model-b"),
            true,
            || {
                if matches!(mode, Case12Mode::FailedInitialRead) {
                    if !injected.replace(true) {
                        desktop_b_rev.set(
                            core.db
                                .upsert_context_snapshot(sid12, &newer_desktop_b, 2)
                                .expect("Desktop B concurrent live commit succeeds"),
                        );
                    }
                    Err(anyhow::anyhow!("transient sqlite read failure"))
                } else {
                    core.db.get_context_snapshot_with_meta(sid12)
                }
            },
            || {
                write_attempted = true;
                if !injected.replace(true) {
                    desktop_b_rev.set(
                        core.db
                            .upsert_context_snapshot(sid12, &newer_desktop_b, 2)
                            .expect("Desktop B concurrent live commit succeeds"),
                    );
                }
            },
        );
        let desktop_b_rev = desktop_b_rev.get();
        assert!(injected.get());
        if matches!(mode, Case12Mode::FailedInitialRead) {
            assert!(
                !write_attempted,
                "failed initial metadata read must not authorize a write"
            );
        }
        let db_after_open12 = core.db.get_context_snapshot(sid12)?.unwrap().0;
        assert_eq!(db_after_open12.revision, Some(desktop_b_rev));
        assert_eq!(db_after_open12.model.as_deref(), Some("test/model-c"));
        assert_eq!(db_after_open12.used_tokens, Some(4321));
        assert_eq!(
            db_after_open12.input_signature.as_deref(),
            Some("sig-desktop-b-fresh")
        );

        // Neither a subsequent cached open nor a stats read may overwrite Desktop B's commit.
        core.reconcile_legacy_open(sid12, None, false);
        let stats12 = core.session_token_stats(sid12)?.context_usage.unwrap();
        assert_eq!(stats12.revision, Some(desktop_b_rev));
        assert_eq!(stats12.model.as_deref(), Some("test/model-c"));
        assert_eq!(stats12.used_tokens, Some(4321));
        let db_after_stats12 = core.db.get_context_snapshot(sid12)?.unwrap().0;
        assert_eq!(db_after_stats12.revision, Some(desktop_b_rev));
        assert_eq!(
            db_after_stats12.input_signature.as_deref(),
            Some("sig-desktop-b-fresh")
        );
    }

    // Case 12d: Transient initial baseline read failure with NO competing Desktop B write:
    // the failed open does not authorize an unguarded write and cached opens stay read-only,
    // yet the next unsigned same-model legacy reply via `event.jsonlAppend` clears the stale
    // signature and supplies measured usage (even if SQLite is briefly write-locked on append).
    for lock_on_reply in [false, true] {
        let s12d = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid12d = id(&s12d);
        let b1 = json!({
            "type": "message",
            "id": "b1",
            "parentId": "u1",
            "timestamp": TIME,
            "message": {
                "role": "assistant",
                "provider": "test",
                "model": "model-b",
                "content": [],
                "stopReason": "stop",
                "usage": {"input": 6000, "output": 0, "totalTokens": 6000}
            }
        });
        core.history
            .append(sid12d, &[u1_no_mc.to_string(), b1.to_string()])?;
        core.open(sid12d).await?;

        let signed_b = SessionContextUsage {
            used_tokens: Some(6000),
            context_window: Some(16384),
            system_prompt_tokens: Some(2000),
            tool_definitions_tokens: Some(200),
            conversation_tokens: Some(1),
            model: Some("test/model-b".into()),
            is_estimated: false,
            input_signature: Some("sig-old-b".into()),
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let signed_rev = core.db.upsert_context_snapshot(sid12d, &signed_b, 2)?;

        let mut write_attempted = false;
        core.reconcile_legacy_open_with_hooks(
            sid12d,
            Some("test/model-b"),
            true,
            || Err(anyhow::anyhow!("transient sqlite read failure")),
            || {
                write_attempted = true;
            },
        );
        assert!(!write_attempted);

        // Cached open before any legacy reply must leave SQLite untouched.
        core.open(sid12d).await?;
        let db_before_reply = core.db.get_context_snapshot(sid12d)?.unwrap().0;
        assert_eq!(db_before_reply.revision, Some(signed_rev));
        assert_eq!(
            db_before_reply.input_signature.as_deref(),
            Some("sig-old-b")
        );

        if lock_on_reply {
            core.db.0.lock().execute_batch(
                "CREATE TRIGGER fail_reply_clear_upd BEFORE UPDATE ON session_context_snapshots \
                 BEGIN SELECT RAISE(ABORT, 'locked'); END;",
            )?;
        }
        // Simulate the UI immediately fetching stats on `marisa://token-usage-updated` before
        // `event.jsonlAppend` returns (both when writable and when the write trigger is active).
        let hook_result: Arc<Mutex<Option<SessionContextUsage>>> = Arc::new(Mutex::new(None));
        {
            let core_hook = core.clone();
            let sid_expected = sid12d.to_owned();
            let hook_result_cb = hook_result.clone();
            *on_token_usage.lock() = Some(Box::new(move |emitted_sid| {
                if emitted_sid == sid_expected {
                    let usage = core_hook
                        .session_token_stats(emitted_sid)
                        .expect("stats refresh on TOKEN_USAGE_UPDATED succeeds")
                        .context_usage
                        .expect("context usage present");
                    *hook_result_cb.lock() = Some(usage);
                }
            }));
        }
        let mut fresh_b12d = fresh_b.clone();
        fresh_b12d["parentId"] = json!("b1");
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid12d, "lines": [fresh_b12d.to_string()]}),
            )
            .await?;
        *on_token_usage.lock() = None;
        let during_event = hook_result
            .lock()
            .take()
            .expect("marisa://token-usage-updated must fire for the legacy reply");
        assert_eq!(during_event.model.as_deref(), Some("test/model-b"));
        assert!(!during_event.is_estimated);
        assert_eq!(during_event.used_tokens, Some(8500));
        assert_eq!(during_event.input_signature, None);
        if lock_on_reply {
            assert_eq!(during_event.revision, Some(signed_rev));
            assert_eq!(during_event.fallback_seq, Some(1));
            let (db_while_locked, db_lines_locked) = core.db.get_context_snapshot(sid12d)?.unwrap();
            assert_eq!(db_lines_locked, 2);
            assert_eq!(db_while_locked.revision, Some(signed_rev));
            core.db
                .0
                .lock()
                .execute_batch("DROP TRIGGER fail_reply_clear_upd;")?;
        }

        let after_reply = core.session_token_stats(sid12d)?.context_usage.unwrap();
        assert_eq!(after_reply.model.as_deref(), Some("test/model-b"));
        assert!(!after_reply.is_estimated);
        assert_eq!(after_reply.used_tokens, Some(8500));
        assert_eq!(after_reply.input_signature, None);
        assert_eq!(after_reply.fallback_seq, None);
        let (db_after_reply, db_after_lines) = core.db.get_context_snapshot(sid12d)?.unwrap();
        assert_eq!(db_after_lines, 3);
        assert_eq!(db_after_reply.used_tokens, Some(8500));
        assert_eq!(db_after_reply.input_signature, None);
    }

    // Case 12e: Signed in-memory `pending_live` fallback over either a missing SQLite row or an
    // unsigned SQLite row after a transient initial baseline read failure: the legacy reply must
    // still clear the fallback's signature before appending/emitting so stats measures 8,500.
    for has_unsigned_db_row in [false, true] {
        let s12e = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid12e = id(&s12e);
        let b1 = json!({
            "type": "message",
            "id": "b1",
            "parentId": "u1",
            "timestamp": TIME,
            "message": {
                "role": "assistant",
                "provider": "test",
                "model": "model-b",
                "content": [],
                "stopReason": "stop",
                "usage": {"input": 6000, "output": 0, "totalTokens": 6000}
            }
        });
        core.history
            .append(sid12e, &[u1_no_mc.to_string(), b1.to_string()])?;
        core.open(sid12e).await?;
        if has_unsigned_db_row {
            let unsigned_b = SessionContextUsage {
                used_tokens: Some(6000),
                context_window: Some(16384),
                system_prompt_tokens: Some(2000),
                tool_definitions_tokens: Some(200),
                conversation_tokens: Some(1),
                model: Some("test/model-b".into()),
                is_estimated: false,
                input_signature: None,
                updated_at: Some(TIME.into()),
                ..Default::default()
            };
            let rev = core.db.upsert_context_snapshot(sid12e, &unsigned_b, 2)?;
            core.note_context_revision(sid12e, rev, rev);
        } else {
            core.db.0.lock().execute(
                "DELETE FROM session_context_snapshots WHERE session_id = ?1",
                [sid12e],
            )?;
            core.context_revisions.lock().remove(sid12e);
        }

        // Install a signed in-memory `pending_live` fallback via a failed live write.
        core.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_case12e_ins BEFORE INSERT ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT, 'locked'); END; \
             CREATE TRIGGER fail_case12e_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT, 'locked'); END;",
        )?;
        let mut signed_pending = SessionContextUsage {
            used_tokens: Some(2201),
            context_window: Some(16384),
            system_prompt_tokens: Some(2000),
            tool_definitions_tokens: Some(200),
            conversation_tokens: Some(1),
            model: Some("test/model-b".into()),
            is_estimated: true,
            input_signature: Some("sig-pending-fallback".into()),
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        assert_eq!(
            core.persist_context_snapshot(sid12e, &mut signed_pending),
            (None, Some(2))
        );
        core.db
            .0
            .lock()
            .execute_batch("DROP TRIGGER fail_case12e_ins; DROP TRIGGER fail_case12e_upd;")?;

        // Simulate transient initial baseline read failure on fresh legacy open.
        core.reconcile_legacy_open_with_hooks(
            sid12e,
            Some("test/model-b"),
            true,
            || Err(anyhow::anyhow!("transient sqlite read failure")),
            || {},
        );

        let hook_result: Arc<Mutex<Option<SessionContextUsage>>> = Arc::new(Mutex::new(None));
        let core_hook = core.clone();
        let sid_expected = sid12e.to_owned();
        let hook_result_cb = hook_result.clone();
        *on_token_usage.lock() = Some(Box::new(move |emitted_sid| {
            if emitted_sid == sid_expected {
                let usage = core_hook
                    .session_token_stats(emitted_sid)
                    .expect("stats refresh on TOKEN_USAGE_UPDATED succeeds")
                    .context_usage
                    .expect("context usage present");
                *hook_result_cb.lock() = Some(usage);
            }
        }));
        let mut fresh_b12e = fresh_b.clone();
        fresh_b12e["parentId"] = json!("b1");
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid12e, "lines": [fresh_b12e.to_string()]}),
            )
            .await?;
        *on_token_usage.lock() = None;

        let during_event = hook_result
            .lock()
            .take()
            .expect("marisa://token-usage-updated must fire for the legacy reply");
        assert_eq!(during_event.model.as_deref(), Some("test/model-b"));
        assert!(!during_event.is_estimated);
        assert_eq!(during_event.used_tokens, Some(8500));
        assert_eq!(during_event.input_signature, None);

        let (db_after12e, db_lines12e) = core.db.get_context_snapshot(sid12e)?.unwrap();
        assert_eq!(db_lines12e, 3);
        assert_eq!(db_after12e.used_tokens, Some(8500));
        assert_eq!(db_after12e.input_signature, None);
    }

    // Case 12f: Failed `event.jsonlAppend` batches (malformed JSON line or filesystem write error)
    // must NOT clear SQLite's signature, bump its revision, or consume `legacy_clear_sig_on_reply`;
    // a subsequent valid append must still recover and measure 8,500 tokens.
    {
        let s12f = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid12f = id(&s12f);
        let b1 = json!({
            "type": "message",
            "id": "b1",
            "parentId": "u1",
            "timestamp": TIME,
            "message": {
                "role": "assistant",
                "provider": "test",
                "model": "model-b",
                "content": [],
                "stopReason": "stop",
                "usage": {"input": 6000, "output": 0, "totalTokens": 6000}
            }
        });
        core.history
            .append(sid12f, &[u1_no_mc.to_string(), b1.to_string()])?;
        core.open(sid12f).await?;
        let signed_b = SessionContextUsage {
            used_tokens: Some(6000),
            context_window: Some(16384),
            system_prompt_tokens: Some(2000),
            tool_definitions_tokens: Some(200),
            conversation_tokens: Some(1),
            model: Some("test/model-b".into()),
            is_estimated: false,
            input_signature: Some("sig-old-12f".into()),
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let signed_rev = core.db.upsert_context_snapshot(sid12f, &signed_b, 2)?;
        core.reconcile_legacy_open_with_hooks(
            sid12f,
            Some("test/model-b"),
            true,
            || Err(anyhow::anyhow!("transient sqlite read failure")),
            || {},
        );

        let mut fresh_b12f = fresh_b.clone();
        fresh_b12f["parentId"] = json!("b1");

        // 1. Batch with a valid unsigned reply + malformed JSON line fails without touching SQLite.
        let malformed_err = legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid12f, "lines": [fresh_b12f.to_string(), "{not-json"]}),
            )
            .await;
        assert!(malformed_err.is_err());
        let db_after_malformed = core.db.get_context_snapshot(sid12f)?.unwrap().0;
        assert_eq!(db_after_malformed.revision, Some(signed_rev));
        assert_eq!(
            db_after_malformed.input_signature.as_deref(),
            Some("sig-old-12f")
        );

        // 2. Filesystem write failure (JSONL path replaced by a directory) fails without touching SQLite.
        let jsonl_path12f = dir.path().join("sessions").join(format!("{sid12f}.jsonl"));
        let saved_jsonl = std::fs::read(&jsonl_path12f)?;
        std::fs::remove_file(&jsonl_path12f)?;
        std::fs::create_dir(&jsonl_path12f)?;
        let fs_err = legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid12f, "lines": [fresh_b12f.to_string()]}),
            )
            .await;
        assert!(fs_err.is_err());
        let db_after_fs_err = core.db.get_context_snapshot(sid12f)?.unwrap().0;
        assert_eq!(db_after_fs_err.revision, Some(signed_rev));
        assert_eq!(
            db_after_fs_err.input_signature.as_deref(),
            Some("sig-old-12f")
        );

        // 3. Restoring JSONL and sending a valid append still clears the signature and measures 8,500.
        std::fs::remove_dir(&jsonl_path12f)?;
        std::fs::write(&jsonl_path12f, saved_jsonl)?;
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid12f, "lines": [fresh_b12f.to_string()]}),
            )
            .await?;
        let recovered12f = core.session_token_stats(sid12f)?.context_usage.unwrap();
        assert_eq!(recovered12f.model.as_deref(), Some("test/model-b"));
        assert!(!recovered12f.is_estimated);
        assert_eq!(recovered12f.used_tokens, Some(8500));
        assert_eq!(recovered12f.input_signature, None);
    }

    // Case 12g: Two-instance test where Desktop A's reply-time signature clear hits a SQLite write
    // lock (storing `replay_from_lines = Some(2)`), then Desktop B refreshes first once SQLite
    // unlocks and advances SQLite's derived cursor to line 3 under the stale signature. Desktop A
    // must still replay from line 2 (even after a cached open) and recover the 8,500-token reply.
    {
        let core_b = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let s12g = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid12g = id(&s12g);
        let b1 = json!({
            "type": "message",
            "id": "b1",
            "parentId": "u1",
            "timestamp": TIME,
            "message": {
                "role": "assistant",
                "provider": "test",
                "model": "model-b",
                "content": [],
                "stopReason": "stop",
                "usage": {"input": 6000, "output": 0, "totalTokens": 6000}
            }
        });
        core.history
            .append(sid12g, &[u1_no_mc.to_string(), b1.to_string()])?;
        core.open(sid12g).await?;

        let signed_b = SessionContextUsage {
            used_tokens: Some(6000),
            context_window: Some(16384),
            system_prompt_tokens: Some(2000),
            tool_definitions_tokens: Some(200),
            conversation_tokens: Some(1),
            model: Some("test/model-b".into()),
            is_estimated: false,
            input_signature: Some("sig-old-12g".into()),
            updated_at: Some(TIME.into()),
            ..Default::default()
        };
        let signed_rev = core.db.upsert_context_snapshot(sid12g, &signed_b, 2)?;
        core.reconcile_legacy_open_with_hooks(
            sid12g,
            Some("test/model-b"),
            true,
            || Err(anyhow::anyhow!("transient sqlite read failure")),
            || {},
        );

        core.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_12g_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT, 'locked'); END;",
        )?;
        let mut fresh_b12g = fresh_b.clone();
        fresh_b12g["parentId"] = json!("b1");
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid12g, "lines": [fresh_b12g.to_string()]}),
            )
            .await?;
        // A second SQLite write failure on cached open while SQLite's cursor is still at line 2
        // must preserve `replay_from_lines = Some(2)` instead of dropping it to `None`.
        core.open(sid12g).await?;
        core.db
            .0
            .lock()
            .execute_batch("DROP TRIGGER fail_12g_upd;")?;

        // Desktop B refreshes FIRST once SQLite unlocks: rejects `fresh_b12g` under `sig-old-12g`
        // and persists a derived estimate at line 3 without advancing `live_revision`.
        let desktop_b_est = core_b.session_token_stats(sid12g)?.context_usage.unwrap();
        assert!(desktop_b_est.is_estimated);
        assert_eq!(desktop_b_est.used_tokens, Some(2201));
        assert_eq!(
            desktop_b_est.input_signature.as_deref(),
            Some("sig-old-12g")
        );
        let (_, meta_after_b) = core.db.get_context_snapshot_with_meta(sid12g)?.unwrap();
        assert_eq!(meta_after_b.line_count, 3);
        assert_eq!(meta_after_b.live_revision, signed_rev);

        // Even if Desktop A reuses its cached open or performs a fresh legacy reconnect before
        // refreshing stats, it must NOT strip the signature off Desktop B's line-3 estimate
        // without replaying from line 2.
        core.open(sid12g).await?;
        assert_eq!(
            core.db
                .get_context_snapshot(sid12g)?
                .unwrap()
                .0
                .input_signature
                .as_deref(),
            Some("sig-old-12g")
        );
        core.reconcile_legacy_open(sid12g, Some("test/model-b"), true);
        assert_eq!(
            core.db
                .get_context_snapshot(sid12g)?
                .unwrap()
                .0
                .input_signature
                .as_deref(),
            Some("sig-old-12g")
        );
        core.reconcile_legacy_open(sid12g, None, true);
        assert_eq!(
            core.db
                .get_context_snapshot(sid12g)?
                .unwrap()
                .0
                .input_signature
                .as_deref(),
            Some("sig-old-12g")
        );

        // Desktop A refreshes stats: replays from `replay_from_lines = Some(2)` and recovers 8,500.
        let recovered_a = core.session_token_stats(sid12g)?.context_usage.unwrap();
        assert_eq!(recovered_a.model.as_deref(), Some("test/model-b"));
        assert!(!recovered_a.is_estimated);
        assert_eq!(recovered_a.used_tokens, Some(8500));
        assert_eq!(recovered_a.input_signature, None);

        // Desktop B's next refresh converges to the persisted 8,500-token measurement.
        let converged_b = core_b.session_token_stats(sid12g)?.context_usage.unwrap();
        assert!(!converged_b.is_estimated);
        assert_eq!(converged_b.used_tokens, Some(8500));
        assert_eq!(converged_b.input_signature, None);

        // Sub-case 12g-race: Desktop A's cached open reads line 2 (passing the pre-tx guard), then
        // Desktop B commits a signed derived estimate at line 3 right before Desktop A's write tx.
        // The `Immediate` tx must detect `CursorAdvanced`, preserve `sig-old-12g-race` +
        // `replay_from_lines = Some(2)`, and let Desktop A's next stats read recover 8,500.
        let s12gr = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid12gr = id(&s12gr);
        core.history
            .append(sid12gr, &[u1_no_mc.to_string(), b1.to_string()])?;
        core.open(sid12gr).await?;
        let mut signed_b_race = signed_b.clone();
        signed_b_race.input_signature = Some("sig-old-12g-race".into());
        assert_eq!(
            core.db
                .upsert_context_snapshot(sid12gr, &signed_b_race, 2)?,
            2
        );
        core.reconcile_legacy_open_with_hooks(
            sid12gr,
            Some("test/model-b"),
            true,
            || Err(anyhow::anyhow!("transient sqlite read failure")),
            || {},
        );
        core.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_12gr_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT, 'locked'); END;",
        )?;
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid12gr, "lines": [fresh_b12g.to_string()]}),
            )
            .await?;
        core.db
            .0
            .lock()
            .execute_batch("DROP TRIGGER fail_12gr_upd;")?;

        let mut desktop_b_raced = false;
        core.reconcile_legacy_open_with_hooks(
            sid12gr,
            None,
            false,
            || core.db.get_context_snapshot_with_meta(sid12gr),
            || {
                if !desktop_b_raced {
                    desktop_b_raced = true;
                    let est = core_b
                        .session_token_stats(sid12gr)
                        .expect("Desktop B derived refresh succeeds")
                        .context_usage
                        .unwrap();
                    assert!(est.is_estimated);
                    assert_eq!(est.used_tokens, Some(2201));
                }
            },
        );
        assert!(desktop_b_raced);
        let (db_after_race, db_race_lines) = core.db.get_context_snapshot(sid12gr)?.unwrap();
        assert_eq!(db_race_lines, 3);
        assert_eq!(
            db_after_race.input_signature.as_deref(),
            Some("sig-old-12g-race")
        );
        let recovered_race = core.session_token_stats(sid12gr)?.context_usage.unwrap();
        assert!(!recovered_race.is_estimated);
        assert_eq!(recovered_race.used_tokens, Some(8500));
        assert_eq!(recovered_race.input_signature, None);

        // Sub-case 12h: Concurrent same-process stats read while `legacy_clear_sig_on_reply` is
        // active must serialize on `context_boundary_lock` so it cannot observe the newly appended
        // reply before signature recovery clears `sig-old-12h`; also verify cross-process race
        // between `history.append` and `clear_legacy_signature_on_reply` hits `CursorAdvanced`.
        let s12h = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid12h = id(&s12h);
        core.history
            .append(sid12h, &[u1_no_mc.to_string(), b1.to_string()])?;
        core.open(sid12h).await?;
        let mut signed_b_12h = signed_b.clone();
        signed_b_12h.input_signature = Some("sig-old-12h".into());
        assert_eq!(
            core.db.upsert_context_snapshot(sid12h, &signed_b_12h, 2)?,
            2
        );
        core.reconcile_legacy_open_with_hooks(
            sid12h,
            Some("test/model-b"),
            true,
            || Err(anyhow::anyhow!("transient sqlite read failure")),
            || {},
        );
        let boundary_lock = core.context_boundary_lock(sid12h);
        let guard = boundary_lock.lock();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let core_reader = core.clone();
        let sid12h_owned = sid12h.to_owned();
        let reader = std::thread::spawn(move || {
            let res = core_reader.session_token_stats(&sid12h_owned);
            let _ = done_tx.send(());
            res
        });
        core.history.append(sid12h, &[fresh_b12g.to_string()])?;
        // Reader must block on `context_boundary_lock` until signature recovery completes.
        assert!(done_rx
            .recv_timeout(std::time::Duration::from_millis(50))
            .is_err());
        core.clear_legacy_signature_on_reply(sid12h, Some("test/model-b"), Some(2));
        drop(guard);
        let concurrent_usage = reader.join().unwrap()?.context_usage.unwrap();
        assert!(!concurrent_usage.is_estimated);
        assert_eq!(concurrent_usage.used_tokens, Some(8500));
        assert_eq!(concurrent_usage.input_signature, None);

        // Cross-process race between `history.append` and `clear_legacy_signature_on_reply`:
        let s12hb = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid12hb = id(&s12hb);
        core.history
            .append(sid12hb, &[u1_no_mc.to_string(), b1.to_string()])?;
        core.open(sid12hb).await?;
        let mut signed_b_12hb = signed_b.clone();
        signed_b_12hb.input_signature = Some("sig-old-12hb".into());
        assert_eq!(
            core.db
                .upsert_context_snapshot(sid12hb, &signed_b_12hb, 2)?,
            2
        );
        core.reconcile_legacy_open_with_hooks(
            sid12hb,
            Some("test/model-b"),
            true,
            || Err(anyhow::anyhow!("transient sqlite read failure")),
            || {},
        );
        core.history.append(sid12hb, &[fresh_b12g.to_string()])?;
        let b_mid = core_b.session_token_stats(sid12hb)?.context_usage.unwrap();
        assert!(b_mid.is_estimated);
        assert_eq!(b_mid.used_tokens, Some(2201));
        core.clear_legacy_signature_on_reply(sid12hb, Some("test/model-b"), Some(2));
        let recovered_12hb = core.session_token_stats(sid12hb)?.context_usage.unwrap();
        assert!(!recovered_12hb.is_estimated);
        assert_eq!(recovered_12hb.used_tokens, Some(8500));
        assert_eq!(recovered_12hb.input_signature, None);

        // Sub-case 12i: (a) Fresh legacy open succeeds on read but fails its SQLite write; when
        // another desktop later advances the derived cursor past the legacy reply under the stale
        // signature, cached open preserves `legacy_clear_pending` and stats recovers 8,500.
        let s12ia = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid12ia = id(&s12ia);
        core.history
            .append(sid12ia, &[u1_no_mc.to_string(), b1.to_string()])?;
        core.open(sid12ia).await?;
        let mut signed_b_12ia = signed_b.clone();
        signed_b_12ia.input_signature = Some("sig-old-12ia".into());
        assert_eq!(
            core.db
                .upsert_context_snapshot(sid12ia, &signed_b_12ia, 2)?,
            2
        );
        core.db.0.lock().execute_batch(
            "CREATE TRIGGER fail_12ia_upd BEFORE UPDATE ON session_context_snapshots \
             BEGIN SELECT RAISE(ABORT, 'locked'); END;",
        )?;
        core.reconcile_legacy_open(sid12ia, Some("test/model-b"), true);
        core.db
            .0
            .lock()
            .execute_batch("DROP TRIGGER fail_12ia_upd;")?;
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid12ia, "lines": [fresh_b12g.to_string()]}),
            )
            .await?;
        let b_12ia = core_b.session_token_stats(sid12ia)?.context_usage.unwrap();
        assert!(b_12ia.is_estimated);
        assert_eq!(b_12ia.used_tokens, Some(2201));
        core.open(sid12ia).await?;
        let recovered_12ia = core.session_token_stats(sid12ia)?.context_usage.unwrap();
        assert!(!recovered_12ia.is_estimated);
        assert_eq!(recovered_12ia.used_tokens, Some(8500));
        assert_eq!(recovered_12ia.input_signature, None);

        // (b) Fresh legacy open reported a new default model (`test/model-b`) over a signed
        // `test/model-a` snapshot while SQLite read failed; a delayed `test/model-a` reply cannot
        // clear the signature, whereas a `test/model-b` reply reconciles and recovers 8,500.
        let s12ib = core.db.session(
            &json!({"scope": "project", "projectId": id(&project)}),
            None,
        )?;
        let sid12ib = id(&s12ib);
        core.history
            .append(sid12ib, &[u1_no_mc.to_string(), a1.to_string()])?;
        core.open(sid12ib).await?;
        let mut signed_a_12ib = signed_b;
        signed_a_12ib.model = Some("test/model-a".into());
        signed_a_12ib.input_signature = Some("sig-old-12ib".into());
        assert_eq!(
            core.db
                .upsert_context_snapshot(sid12ib, &signed_a_12ib, 2)?,
            2
        );
        core.reconcile_legacy_open_with_hooks(
            sid12ib,
            Some("test/model-b"),
            true,
            || Err(anyhow::anyhow!("transient sqlite read failure")),
            || {},
        );
        // Delayed model-a reply must not clear `sig-old-12ib`.
        core.clear_legacy_signature_on_reply(sid12ib, Some("test/model-a"), Some(2));
        assert_eq!(
            core.db
                .get_context_snapshot(sid12ib)?
                .unwrap()
                .0
                .input_signature
                .as_deref(),
            Some("sig-old-12ib")
        );
        legacy
            .request(
                "event.jsonlAppend",
                json!({"sessionId": sid12ib, "lines": [fresh_b12g.to_string()]}),
            )
            .await?;
        let recovered_12ib = core.session_token_stats(sid12ib)?.context_usage.unwrap();
        assert_eq!(recovered_12ib.model.as_deref(), Some("test/model-b"));
        assert!(!recovered_12ib.is_estimated);
        assert_eq!(recovered_12ib.used_tokens, Some(8500));
        assert_eq!(recovered_12ib.input_signature, None);

        // (c) Deferred reply recovery across reply-time SQLite read failures: a delayed
        // `test/model-a` reply hitting the same read failure must NOT overwrite a valid deferred
        // `test/model-b` reply (in either arrival order), so recovery still reconciles model B
        // and returns 8,500 once SQLite reads succeed again.
        for model_b_first in [true, false] {
            let s12ic = core.db.session(
                &json!({"scope": "project", "projectId": id(&project)}),
                None,
            )?;
            let sid12ic = id(&s12ic);
            core.history
                .append(sid12ic, &[u1_no_mc.to_string(), a1.to_string()])?;
            core.open(sid12ic).await?;
            let mut signed_a_12ic = signed_a_12ib.clone();
            signed_a_12ic.input_signature = Some(if model_b_first {
                "sig-old-12ic-bf".into()
            } else {
                "sig-old-12ic-af".into()
            });
            assert_eq!(
                core.db
                    .upsert_context_snapshot(sid12ic, &signed_a_12ic, 2)?,
                2
            );
            core.reconcile_legacy_open_with_hooks(
                sid12ic,
                Some("test/model-b"),
                true,
                || Err(anyhow::anyhow!("transient open sqlite read failure")),
                || {},
            );
            if model_b_first {
                let fresh_b_bf = json!({
                    "type": "message",
                    "id": "b12ic_bf",
                    "parentId": "a1",
                    "timestamp": "2026-06-01T00:04:00Z",
                    "message": {
                        "role": "assistant",
                        "provider": "test",
                        "model": "model-b",
                        "content": [{"type": "text", "text": "fresh-b"}],
                        "usage": {"input": 8000, "output": 500, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 8500}
                    }
                });
                let delayed_a_bf = json!({
                    "type": "message",
                    "id": "a12ic_bf",
                    "parentId": "b12ic_bf",
                    "timestamp": "2026-06-01T00:05:00Z",
                    "message": {
                        "role": "assistant",
                        "provider": "test",
                        "model": "model-a",
                        "content": [{"type": "text", "text": "delayed-a"}],
                        "usage": {"input": 1200, "output": 50, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 1250}
                    }
                });
                core.history.append(sid12ic, &[fresh_b_bf.to_string()])?;
                assert!(!core.clear_legacy_signature_on_reply_with_reader(
                    sid12ic,
                    Some("test/model-b"),
                    Some(2),
                    false,
                    || Err(anyhow::anyhow!("transient reply sqlite read failure")),
                ));
                core.history.append(sid12ic, &[delayed_a_bf.to_string()])?;
                assert!(!core.clear_legacy_signature_on_reply_with_reader(
                    sid12ic,
                    Some("test/model-a"),
                    Some(3),
                    false,
                    || Err(anyhow::anyhow!("transient reply sqlite read failure")),
                ));
            } else {
                let early_delayed_a = json!({
                    "type": "message",
                    "id": "a12ic_early",
                    "parentId": "a1",
                    "timestamp": "2026-06-01T00:04:00Z",
                    "message": {
                        "role": "assistant",
                        "provider": "test",
                        "model": "model-a",
                        "content": [{"type": "text", "text": "delayed-a"}],
                        "usage": {"input": 1200, "output": 50, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 1250}
                    }
                });
                core.history
                    .append(sid12ic, &[early_delayed_a.to_string()])?;
                assert!(!core.clear_legacy_signature_on_reply_with_reader(
                    sid12ic,
                    Some("test/model-a"),
                    Some(2),
                    false,
                    || Err(anyhow::anyhow!("transient reply sqlite read failure")),
                ));
                let fresh_b_after_a = json!({
                    "type": "message",
                    "id": "b12ic_after_a",
                    "parentId": "a12ic_early",
                    "timestamp": "2026-06-01T00:05:00Z",
                    "message": {
                        "role": "assistant",
                        "provider": "test",
                        "model": "model-b",
                        "content": [{"type": "text", "text": "fresh-b"}],
                        "usage": {"input": 8000, "output": 500, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 8500}
                    }
                });
                core.history
                    .append(sid12ic, &[fresh_b_after_a.to_string()])?;
                assert!(!core.clear_legacy_signature_on_reply_with_reader(
                    sid12ic,
                    Some("test/model-b"),
                    Some(3),
                    false,
                    || Err(anyhow::anyhow!("transient reply sqlite read failure")),
                ));
            }
            let recovered_12ic = core.session_token_stats(sid12ic)?.context_usage.unwrap();
            assert_eq!(recovered_12ic.model.as_deref(), Some("test/model-b"));
            assert_eq!(recovered_12ic.input_signature, None);
            assert_ne!(recovered_12ic.used_tokens, Some(1250));
            if model_b_first {
                let next_b = json!({
                    "type": "message",
                    "id": "b12ic_next",
                    "parentId": "a12ic_bf",
                    "timestamp": "2026-06-01T00:06:00Z",
                    "message": {
                        "role": "assistant",
                        "provider": "test",
                        "model": "model-b",
                        "content": [{"type": "text", "text": "next-b"}],
                        "usage": {"input": 8600, "output": 500, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 9100}
                    }
                });
                core.history.append(sid12ic, &[next_b.to_string()])?;
                let next_stats = core.session_token_stats(sid12ic)?.context_usage.unwrap();
                assert_eq!(next_stats.model.as_deref(), Some("test/model-b"));
                assert!(!next_stats.is_estimated);
                assert_eq!(next_stats.used_tokens, Some(9100));
            } else {
                assert!(!recovered_12ic.is_estimated);
                assert_eq!(recovered_12ic.used_tokens, Some(8500));
            }
        }

        // (d) Fresh legacy reconnect after deferred model-B reply recovery once SQLite recovers:
        // must preserve the deferred model-B transition and replay floor whether the reconnect
        // reports no model or `test/model-b`, and whether or not Desktop B already advanced SQLite
        // past the floor with a stale `model-a` derived estimate.
        for (idx, (reconnect_model, desktop_b_advanced)) in
            [(None, false), (None, true), (Some("test/model-b"), true)]
                .into_iter()
                .enumerate()
        {
            let s12id = core.db.session(
                &json!({"scope": "project", "projectId": id(&project)}),
                None,
            )?;
            let sid12id = id(&s12id);
            core.history
                .append(sid12id, &[u1_no_mc.to_string(), a1.to_string()])?;
            core.open(sid12id).await?;
            let mut signed_a_12id = signed_a_12ib.clone();
            signed_a_12id.input_signature = Some(format!("sig-old-12id-{idx}"));
            assert_eq!(
                core.db
                    .upsert_context_snapshot(sid12id, &signed_a_12id, 2)?,
                2
            );
            core.reconcile_legacy_open_with_hooks(
                sid12id,
                Some("test/model-b"),
                true,
                || Err(anyhow::anyhow!("transient open sqlite read failure")),
                || {},
            );
            let fresh_b_12id = json!({
                "type": "message",
                "id": format!("b12id_{idx}"),
                "parentId": "a1",
                "timestamp": "2026-06-01T00:05:00Z",
                "message": {
                    "role": "assistant",
                    "provider": "test",
                    "model": "model-b",
                    "content": [{"type": "text", "text": "fresh-b"}],
                    "usage": {"input": 8000, "output": 500, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 8500}
                }
            });
            core.history.append(sid12id, &[fresh_b_12id.to_string()])?;
            assert!(!core.clear_legacy_signature_on_reply_with_reader(
                sid12id,
                Some("test/model-b"),
                Some(2),
                false,
                || Err(anyhow::anyhow!("transient reply sqlite read failure")),
            ));
            if desktop_b_advanced {
                let est_b = core_b.session_token_stats(sid12id)?.context_usage.unwrap();
                assert_eq!(est_b.model.as_deref(), Some("test/model-a"));
                assert!(est_b.is_estimated);
                assert_ne!(est_b.used_tokens, Some(8500));
            }
            core.reconcile_legacy_open(sid12id, reconnect_model, true);
            let recovered_12id = core.session_token_stats(sid12id)?.context_usage.unwrap();
            assert_eq!(recovered_12id.model.as_deref(), Some("test/model-b"));
            assert!(!recovered_12id.is_estimated);
            assert_eq!(recovered_12id.used_tokens, Some(8500));
            assert_eq!(recovered_12id.input_signature, None);
        }
    }
    drop(legacy);
    Ok(())
}
