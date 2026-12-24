use super::*;
use tempfile::{tempdir, TempDir};

fn setup() -> Result<(TempDir, Arc<Core>, Value)> {
    let dir = tempdir()?;
    let core = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let project = core
        .db
        .project(None, &json!({"name":"Test"}), &ApprovalMode::Ask)?;
    let source = core.db.session(
        &json!({"projectId":project["id"],"scope":"project","title":"Main"}),
        None,
    )?;
    Ok((dir, core, source))
}

fn input(source: &str, message: &str) -> ForkSessionInput {
    ForkSessionInput {
        source_session_id: source.into(),
        message_id: message.into(),
        title: None,
    }
}

fn msg(id: &str, role: &str) -> Value {
    json!({"type":"message","id":id,"message":{"role":role,"content":[{"type":"text","text":id}],"timestamp":123}})
}

fn append(core: &Core, id: &str, entries: &[Value]) -> Result<()> {
    core.history.append(
        id,
        &entries.iter().map(Value::to_string).collect::<Vec<_>>(),
    )?;
    Ok(())
}

#[tokio::test]
async fn forks_first_and_final_replies_with_independent_lifetimes_and_titles() -> Result<()> {
    let (_dir, core, source) = setup()?;
    let id = field(&source, "id")?;
    append(
        &core,
        id,
        &[
            msg("u1", "user"),
            msg("a1", "assistant"),
            msg("u2", "user"),
            msg("a2", "assistant"),
        ],
    )?;
    let archived = core.set_session_archived(id, true).await?;
    let early = core.fork_session(&input(id, "a1")).await?;
    let last = core.fork_session(&input(id, "a2")).await?;
    assert!(early.archived_at.is_none() && last.archived_at.is_none());
    assert_eq!(archived.archive_revision, Some(1));
    assert!(early.archive_revision.is_none() && last.archive_revision.is_none());
    assert_eq!(
        core.db.get(Sessions, id)?["archivedAt"],
        json!(archived.archived_at)
    );
    let nested = core.fork_session(&input(&last.id, "a1")).await?;
    let mut named = input(&nested.id, "a1");
    named.title = Some("   my\n fork  ".into());
    let named = core.fork_session(&named).await?;
    assert_eq!(
        (
            early.title.as_str(),
            last.title.as_str(),
            nested.title.as_str()
        ),
        ("Main (Fork)", "Main (Fork 2)", "Main (Fork 3)")
    );
    assert_eq!(nested.title_source, Some(SessionTitleSource::Auto));
    assert_eq!(
        (named.title.as_str(), named.title_source),
        ("my fork", Some(SessionTitleSource::User))
    );
    assert_eq!(last.session_kind, Some(SessionKind::Standard));
    assert_eq!(
        (last.status, last.parent_session_id),
        (SessionStatus::Idle, None)
    );
    assert_eq!(core.history.messages(&last.id)?.len(), 4);
    assert!(core.bindings.lock().is_empty());
    core.delete_session(id).await?;
    for fork in [&early.id, &last.id, &nested.id, &named.id] {
        assert!(core.get_session(fork).is_ok());
        assert!(core.db.inherited_history_lines(fork)? >= 3);
    }
    assert_eq!(
        core.history
            .messages(&early.id)?
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        ["u1", "a1"]
    );
    core.delete_session(&early.id).await?;
    assert_eq!(core.db.inherited_history_lines(&early.id)?, 0);
    Ok(())
}

#[test]
fn fork_of_resumed_v1_history_keeps_entries_with_transient_pi_parent_ids() -> Result<()> {
    let (_dir, core, source) = setup()?;
    let id = field(&source, "id")?;
    let old = json!({"type":"message", "message":{"role":"assistant","content":"old reply"}});
    let mut added = msg("new", "assistant");
    added["parentId"] = json!("pi-in-memory-v1-id");
    append(
        &core,
        id,
        &[
            json!({"type":"session","version":1,"id":id}),
            old.clone(),
            added.clone(),
        ],
    )?;
    let lines = core
        .history
        .fork_lines(id, "new", "fork", "/fallback", None)?;
    assert_eq!(lines[1..], [old.to_string(), added.to_string()]);
    Ok(())
}

#[test]
fn forks_exact_ancestor_chain_through_all_tool_results() -> Result<()> {
    let (_dir, core, source) = setup()?;
    let id = field(&source, "id")?;
    let entries = [
        json!({"type":"session","version":3,"id":id,"cwd":"/original"}),
        json!({"type":"model_change","id":"model","parentId":null}),
        json!({"type":"custom_message","id":"sibling","parentId":"model"}),
        json!({"type":"thinking_level_change","id":"thinking","parentId":"model"}),
        json!({"type":"compaction","id":"compact","parentId":"thinking"}),
        json!({"type":"branch_summary","id":"summary","parentId":"compact"}),
        json!({"type":"context_edit","id":"edit","parentId":"summary"}),
        json!({"type":"message","id":"calls","parentId":"edit","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1"},{"type":"toolCall","id":"c2"}]}}),
        json!({"type":"message","id":"r2","parentId":"calls","message":{"role":"toolResult","toolCallId":"c2"}}),
        json!({"type":"custom","id":"todo","parentId":"r2","customType":"rpiv-todo-state","data":{"tasks":[],"nextId":5}}),
        json!({"type":"message","id":"r1","parentId":"todo","message":{"role":"toolResult","toolCallId":"c1"}}),
        msg("later", "assistant"),
    ];
    append(&core, id, &entries)?;
    let snapshot = core
        .history
        .fork_lines(id, "calls", "new", "/fallback", None)?;
    let parsed = snapshot
        .iter()
        .map(|s| serde_json::from_str(s))
        .collect::<serde_json::Result<Vec<Value>>>()?;
    assert_eq!(parsed[0]["id"], "new");
    assert_eq!(parsed[0]["parentSession"], id);
    assert_eq!(parsed[0]["cwd"], "/original");
    assert_eq!(parsed[0]["version"], 3);
    assert_eq!(parsed[1..], [&entries[1..2], &entries[3..11]].concat());
    core.history.write_lines("new", &snapshot)?;
    assert!(core.history.write_lines("new", &[]).is_err());
    assert_eq!(core.history.lines("new")?, snapshot);
    assert_eq!(core.history.todos("new")?.next_id, 5);
    Ok(())
}

#[test]
fn interleaved_branches_must_complete_the_calls_on_one_uninterrupted_path() -> Result<()> {
    let (_dir, core, source) = setup()?;
    let id = field(&source, "id")?;
    let result = |id: &str, parent: &str, call: &str| json!({"type":"message","id":id,"parentId":parent,"message":{"role":"toolResult","toolCallId":call}});
    append(
        &core,
        id,
        &[
            json!({"type":"session","version":2,"id":id}),
            json!({"type":"message","id":"root","parentId":null,"message":{"role":"user"}}),
            json!({"type":"message","id":"calls","parentId":"root","message":{"role":"assistant","content":[{"type":"toolCall","id":"a"},{"type":"toolCall","id":"b"}]}}),
            json!({"type":"message","id":"sibling-user","parentId":"root","message":{"role":"user"}}),
            json!({"type":"message","id":"sibling-assistant","parentId":"sibling-user","message":{"role":"assistant"}}),
            result("first-a", "calls", "a"),
            result("other-b", "calls", "b"),
            json!({"type":"message","id":"new-turn","parentId":"first-a","message":{"role":"user"}}),
            result("too-late", "new-turn", "b"),
            json!({"type":"custom","id":"todo","parentId":"first-a","customType":"rpiv-todo-state"}),
        ],
    )?;
    assert!(core
        .history
        .fork_lines(id, "calls", "fork", "/", None)
        .unwrap_err()
        .to_string()
        .contains("tool results"));
    append(
        &core,
        id,
        &[
            result("first-complete", "todo", "b"),
            result("later-complete", "other-b", "a"),
        ],
    )?;
    let ids = core
        .history
        .fork_lines(id, "calls", "fork", "/", None)?
        .iter()
        .map(|line| Ok(serde_json::from_str::<Value>(line)?["id"].clone()))
        .collect::<Result<Vec<_>>>()?;
    assert_eq!(
        ids,
        ["fork", "root", "calls", "first-a", "todo", "first-complete"]
    );
    Ok(())
}

#[tokio::test]
async fn rejects_invalid_targets_and_rolls_back_failed_publication() -> Result<()> {
    let (dir, core, source) = setup()?;
    let id = field(&source, "id")?;
    let call = json!({"type":"message","id":"calls","parentId":null,"message":{"role":"assistant","content":[{"type":"toolCall","id":"c"}]}});
    append(&core, id, &[msg("u", "user"), call])?;
    assert!(core
        .fork_session(&input(id, "calls"))
        .await
        .unwrap_err()
        .to_string()
        .contains("tool results"));
    append(
        &core,
        id,
        &[
            msg("later", "assistant"),
            json!({"type":"message","id":"result","message":{"role":"toolResult","toolCallId":"c"}}),
            json!({"type":"message","id":"cycle","parentId":"cycle","message":{"role":"assistant","content":[]}}),
        ],
    )?;
    for (target, error) in [
        (" ", "required"),
        ("missing", "not found"),
        ("u", "assistant"),
        ("result", "assistant"),
        ("calls", "tool results"),
        ("cycle", "Cycle"),
    ] {
        assert!(
            core.fork_session(&input(id, target))
                .await
                .unwrap_err()
                .to_string()
                .contains(error),
            "{target}"
        );
    }
    core.db.0.lock().execute_batch("CREATE TRIGGER reject_fork BEFORE INSERT ON session_forks BEGIN SELECT RAISE(ABORT,'rejected fork'); END;")?;
    assert!(core
        .fork_session(&input(id, "later"))
        .await
        .unwrap_err()
        .to_string()
        .contains("rejected fork"));
    assert_eq!(core.db.list(Sessions, None)?.len(), 1);
    assert_eq!(dir.path().join("sessions").read_dir()?.count(), 1);
    Ok(())
}

#[tokio::test]
async fn inherits_offline_folder_configuration() -> Result<()> {
    let (_dir, core, project_session) = setup()?;
    let project = &project_session["projectId"];
    let task = core
        .db
        .task(None, &json!({"projectId":project,"title":"Review"}), None)?;
    core.db.server("remote",false,&json!({"name":"Remote","host":"example.test","username":"dev","authMethod":"key","defaultApprovalMode":"ask"}), false, &defaults())?;
    let folder = core.db.folder(None,&json!({"projectId":project,"alias":"remote","locationType":"ssh","sshServerId":"remote","path":"/offline"}))?;
    let config = json!({"projectId":project,"folderId":folder["id"],"scope":"folder","linkedTaskId":task["id"],"model":"test/model","thinkingLevel":"high","approvalMode":"auto","title":"序".repeat(125)});
    let source = core.db.session(&config, None)?;
    let id = field(&source, "id")?;
    append(
        &core,
        id,
        &[json!({"type":"message","message":{"role":"assistant","content":"legacy"}})],
    )?;
    let fork = core.fork_session(&input(id, "line-0")).await?;
    assert_eq!(fork.title.chars().count(), db::MAX_MANUAL_TITLE_CHARS);
    assert_eq!(fork.node_host, "remote");
    assert_eq!(fork.folder_id.as_deref(), folder["id"].as_str());
    assert_eq!(fork.linked_task_id.as_deref(), task["id"].as_str());
    assert_eq!(fork.model.as_deref(), Some("test/model"));
    assert_eq!(fork.thinking_level.as_deref(), Some("high"));
    assert_eq!(fork.requested_approval_mode, Some(ApprovalMode::Auto));
    assert_eq!(fork.approval_mode, ApprovalMode::Ask);
    let header: Value = serde_json::from_str(&core.history.lines(&fork.id)?[0])?;
    assert_eq!(
        (header["version"].as_u64(), header["cwd"].as_str()),
        (Some(1), Some("/offline"))
    );
    core.db.delete(Tasks, field(&task, "id")?)?;
    assert_eq!(
        core.fork_session(&input(id, "line-0"))
            .await?
            .linked_task_id,
        None
    );
    Ok(())
}

#[tokio::test]
async fn side_chat_and_subagent_forks_become_independent_folder_sessions() -> Result<()> {
    let (_dir, core, project_session) = setup()?;
    let project = &project_session["projectId"];
    core.db.server("remote",false,&json!({"name":"Remote","host":"example.test","username":"dev","authMethod":"key","defaultApprovalMode":"ask"}), false, &defaults())?;
    let folder = core.db.folder(None, &json!({"projectId":project,"alias":"remote","locationType":"ssh","sshServerId":"remote","path":"/offline"}))?;
    let parent = core.db.session(
        &json!({"projectId":project,"folderId":folder["id"],"scope":"folder",
        "model":"main/model","thinkingLevel":"high","approvalMode":"auto"}),
        None,
    )?;
    let parent_id = field(&parent, "id")?;
    let side_chat = core.db.session(&json!({"projectId":project,"folderId":folder["id"],"scope":"folder","sessionKind":"side_chat"}), Some(parent_id))?;
    let subagent = core.db.session(&json!({"projectId":project,"folderId":folder["id"],"scope":"subagent","model":"child/model","thinkingLevel":"low"}), Some(parent_id))?;
    let side_id = field(&side_chat, "id")?;
    let sub_id = field(&subagent, "id")?;
    assert!(side_chat["model"].is_null());
    assert_eq!(subagent["approvalMode"], "ask");
    core.db.update::<AgentSessionRecord>(
        Sessions,
        sub_id,
        json!({"requestedApprovalMode":"auto"}),
        &["requestedApprovalMode"],
    )?;
    append(
        &core,
        parent_id,
        &[
            json!({"type":"message","id":"main-q","parentId":null,"timestamp":"2026-12-07T01:00:00Z","message":{"role":"user","content":"MAIN-CTX-TOKEN"}}),
        ],
    )?;
    for id in [side_id, sub_id] {
        let mut reply = msg("reply", "assistant");
        reply["parentId"] = Value::Null;
        reply["timestamp"] = json!("2026-12-07T01:01:00Z");
        append(
            &core,
            id,
            &[json!({"type":"session","version":3,"id":id}), reply],
        )?;
    }
    let side_fork = core.fork_session(&input(side_id, "  reply  ")).await?;
    let sub_fork = core.fork_session(&input(sub_id, "reply")).await?;
    assert_eq!(side_fork.model.as_deref(), Some("main/model"));
    assert_eq!(side_fork.thinking_level.as_deref(), Some("high"));
    assert_eq!(side_fork.requested_approval_mode, Some(ApprovalMode::Auto));
    let target: String = core.db.0.lock().query_row(
        "SELECT source_message_id FROM session_forks WHERE session_id=?1",
        [&side_fork.id],
        |r| r.get(0),
    )?;
    assert_eq!(target, "reply");
    assert_eq!(sub_fork.model.as_deref(), Some("child/model"));
    assert_eq!(sub_fork.thinking_level.as_deref(), Some("low"));
    assert_eq!(sub_fork.requested_approval_mode, Some(ApprovalMode::Ask));
    core.delete_session(side_id).await?;
    core.delete_session(parent_id).await?;
    assert!(core.get_session(sub_id).is_err());
    let side_fork_entries = core
        .history
        .lines(&side_fork.id)?
        .iter()
        .map(|line| serde_json::from_str::<Value>(line))
        .collect::<serde_json::Result<Vec<_>>>()?;
    assert_eq!(side_fork_entries[1]["type"], "custom");
    assert_eq!(side_fork_entries[1]["customType"], "marisa-fork-context");
    assert!(side_fork_entries[1]["data"]["mainSessionContext"]
        .as_str()
        .unwrap_or_default()
        .contains("MAIN-CTX-TOKEN"));
    assert_eq!(side_fork_entries[2]["id"], "reply");
    assert_eq!(side_fork_entries[2]["parentId"], side_fork_entries[1]["id"]);
    let nested_side_fork = core.fork_session(&input(&side_fork.id, "reply")).await?;
    assert!(core
        .history
        .lines(&nested_side_fork.id)?
        .join("\n")
        .contains("MAIN-CTX-TOKEN"));
    for fork in [&side_fork, &sub_fork, &nested_side_fork] {
        assert_eq!(core.get_session(&fork.id)?, serde_json::to_value(fork)?);
        assert_eq!(fork.session_kind, Some(SessionKind::Standard));
        assert_eq!(fork.scope, SessionScope::Folder);
        assert_eq!(fork.folder_id.as_deref(), folder["id"].as_str());
        assert_eq!(fork.approval_mode, ApprovalMode::Ask);
        assert_eq!(fork.node_host, "remote");
        assert_eq!(fork.status, SessionStatus::Idle);
        assert_eq!(fork.parent_session_id, None);
        let msgs = core.history.messages(&fork.id)?;
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].id, "reply");
    }
    Ok(())
}

#[tokio::test]
async fn restart_backfill_counts_only_new_usage_at_each_fork_level() -> Result<()> {
    let (dir, core, source) = setup()?;
    let id = field(&source, "id")?;
    let reply = |key: &str, output| {
        let mut msg = msg(key, "assistant");
        msg["message"]["usage"] = json!({"input":1,"output":output,"cost":{"total":0.25}});
        msg
    };
    append(&core, id, &[reply("base", 4)])?;
    let fork = core.fork_session(&input(id, "base")).await?;
    append(&core, &fork.id, &[reply("added", 6)])?;
    let nested = core.fork_session(&input(&fork.id, "added")).await?;
    append(&core, &nested.id, &[reply("latest", 8)])?;
    let reopened = Core::new(
        dir.path().into(),
        dir.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    reopened.db.backfill_history(&reopened.history)?;
    for (sid, tokens) in [(id, 5), (&fork.id, 7), (&nested.id, 9)] {
        let stats = reopened.db.session_token_stats(sid)?;
        assert_eq!(
            (
                stats.total_response_count,
                stats.total.total_tokens,
                stats.total.cost_usd
            ),
            (1, tokens, 0.25)
        );
    }
    let messages = reopened.history.messages(&nested.id)?;
    assert_eq!(messages.len(), 3);
    assert_eq!(messages[0].usage.as_ref().unwrap().counts.total_tokens, 5);
    Ok(())
}

#[tokio::test]
async fn history_messages_preserve_assistant_stop_reason_and_model_error() -> Result<()> {
    let (_dir, core, source) = setup()?;
    let id = field(&source, "id")?;
    let mut failed = msg("failed", "assistant");
    failed["message"]["content"] = json!([]);
    failed["message"]["stopReason"] = json!("error");
    failed["message"]["errorMessage"] = json!("429 rate limit");
    failed["message"]["usage"] = json!({"input":0,"output":0,"cost":{"total":0.0}});
    let mut stopped = msg("stopped", "assistant");
    stopped["message"]["stopReason"] = json!("stop");
    let mut aborted = msg("aborted", "assistant");
    aborted["message"]["stopReason"] = json!("aborted");
    aborted["message"]["errorMessage"] = json!("Request was aborted");
    append(&core, id, &[msg("u1", "user"), stopped, failed, aborted])?;
    let messages = core.history.messages(id)?;
    assert_eq!(messages.len(), 4);
    assert_eq!(messages[0].stop_reason, None);
    assert_eq!(messages[1].stop_reason.as_deref(), Some("stop"));
    assert_eq!(messages[2].stop_reason.as_deref(), Some("error"));
    assert!(messages[2].content.is_empty());
    assert_eq!(json!(messages[2])["errorMessage"], "429 rate limit");
    assert!(json!(messages[3]).get("errorMessage").is_none());
    Ok(())
}

#[tokio::test]
async fn side_chat_fork_snapshots_main_context_only_up_to_target_reply() -> Result<()> {
    let (_dir, core, parent) = setup()?;
    let parent_id = field(&parent, "id")?;
    let side = core.db.session(
        &json!({"projectId":parent["projectId"],"scope":"project","sessionKind":"side_chat"}),
        Some(parent_id),
    )?;
    let side_id = field(&side, "id")?;

    // Main session turn 1 (with a toolCall whose toolResult arrives AFTER legacy-r1)
    // and turn 2 (arriving AFTER Side Chat reply 1).
    append(
        &core,
        parent_id,
        &[
            json!({"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-07T01:00:00Z","message":{"role":"user","content":"MAIN-TURN-1"}}),
            json!({"type":"message","id":"m1-call","parentId":"m1","timestamp":"2026-12-07T01:00:10Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"tc-late","name":"read","arguments":{"path":"secret.txt"}}]}}),
        ],
    )?;
    let snap_a = core.parent_transcript(&side)?;

    append(
        &core,
        parent_id,
        &[
            json!({"type":"message","id":"m1-res","parentId":"m1-call","timestamp":"2026-12-07T01:45:00Z","message":{"role":"toolResult","toolCallId":"tc-late","toolName":"read","content":[{"type":"text","text":"LATE-TOOL-RESULT-SECRET"}],"isError":false}}),
        ],
    )?;
    let snap_b = core.parent_transcript(&side)?;

    append(
        &core,
        parent_id,
        &[
            json!({"type":"message","id":"m2","parentId":"m1-res","timestamp":"2026-12-07T02:00:00Z","message":{"role":"user","content":"MAIN-TURN-2-FUTURE"}}),
        ],
    )?;
    let snap_c = core.parent_transcript(&side)?;

    // Pre-upgrade replies have separately recorded text snapshots. New replies
    // inherit typed history directly on the selected branch, with no re-snapshot.
    core.db
        .record_side_chat_reply_context(side_id, "r1", &snap_a)?;
    core.db
        .record_side_chat_reply_context(side_id, "r2", &snap_c)?;
    append(
        &core,
        side_id,
        &[
            json!({"type":"session","version":3,"id":side_id}),
            json!({"type":"message","id":"r1","parentId":null,"timestamp":"2026-12-07T01:01:00Z","message":{"role":"assistant","content":"side-1"}}),
            json!({"type":"message","id":"r2","parentId":"r1","timestamp":"2026-12-07T02:01:00Z","message":{"role":"assistant","content":"side-2"}}),
            json!({"type":"custom","customType":"marisa-side-message","id":"h","parentId":"r2","data":{"role":"user","content":"TYPED-QUESTION"}}),
            json!({"type":"custom_message","customType":"marisa-side-sync","id":"sync","parentId":"h","details":{"offset":58},"display":false,"content":"boundary"}),
            json!({"type":"message","id":"r3","parentId":"sync","timestamp":"2026-12-07T03:00:00Z","message":{"role":"assistant","content":"side-3"}}),
            json!({"type":"custom","customType":"marisa-side-message","id":"later","parentId":"r3","data":{"role":"user","content":"LATER-DELTA"}}),
        ],
    )?;
    assert!(snap_b.contains("LATE-TOOL-RESULT-SECRET"));
    // Fork at reply 1 must include MAIN-TURN-1 and exclude later tool result and MAIN-TURN-2-FUTURE.
    let fork1 = core.fork_session(&input(side_id, "r1")).await?;
    let fork1_text = core.history.lines(&fork1.id)?.join("\n");
    assert!(fork1_text.contains("MAIN-TURN-1"));
    assert!(!fork1_text.contains("LATE-TOOL-RESULT-SECRET"));
    assert!(!fork1_text.contains("MAIN-TURN-2-FUTURE"));

    // Fork at reply 2 must record snap_c (what the model actually saw, not FIFO snap_b).
    let fork2 = core.fork_session(&input(side_id, "r2")).await?;
    let fork2_text = core.history.lines(&fork2.id)?.join("\n");
    assert!(fork2_text.contains("MAIN-TURN-1"));
    assert!(fork2_text.contains("LATE-TOOL-RESULT-SECRET"));
    assert!(fork2_text.contains("MAIN-TURN-2-FUTURE"));

    let fork3 = core.fork_session(&input(side_id, "r3")).await?;
    let fork3_text = core.history.lines(&fork3.id)?.join("\n");
    assert!(fork3_text.contains("TYPED-QUESTION"));
    assert!(!fork3_text.contains("LATER-DELTA"));
    assert!(!fork3_text.contains("marisa-fork-context"));
    assert!(!fork3_text.contains("MAIN-TURN-2-FUTURE"));
    assert_eq!(core.history.messages(&fork3.id)?.len(), 3);
    assert_eq!(
        core.history
            .history_entries(side_id, 0)?
            .assistant_ids
            .len(),
        3
    );

    // Legacy fallback (no recorded DB snapshot) uses the target reply's timestamp cutoff BEFORE
    // attaching tool results so neither late toolResults nor late user turns leak.
    let legacy_side = core.db.session(
        &json!({"projectId":parent["projectId"],"scope":"project","sessionKind":"side_chat"}),
        Some(parent_id),
    )?;
    let legacy_id = field(&legacy_side, "id")?;
    append(
        &core,
        legacy_id,
        &[
            json!({"type":"session","version":3,"id":legacy_id}),
            json!({"type":"message","id":"legacy-r1","parentId":null,"timestamp":"2026-12-07T01:30:00Z","message":{"role":"assistant","content":"legacy-reply"}}),
            json!({"type":"message","id":"legacy-no-ts","parentId":"legacy-r1","message":{"role":"assistant","content":"legacy-missing-ts"}}),
        ],
    )?;
    let legacy_fork = core.fork_session(&input(legacy_id, "legacy-r1")).await?;
    let legacy_text = core.history.lines(&legacy_fork.id)?.join("\n");
    assert!(legacy_text.contains("MAIN-TURN-1"));
    assert!(!legacy_text.contains("LATE-TOOL-RESULT-SECRET"));
    assert!(!legacy_text.contains("MAIN-TURN-2-FUTURE"));

    // Legacy reply with missing/unparseable timestamp must omit main context instead of leaking full parent.
    let no_ts_fork = core.fork_session(&input(legacy_id, "legacy-no-ts")).await?;
    let no_ts_text = core.history.lines(&no_ts_fork.id)?.join("\n");
    assert!(!no_ts_text.contains("marisa-fork-context"));
    assert!(!no_ts_text.contains("MAIN-TURN-2-FUTURE"));
    Ok(())
}

#[tokio::test]
#[ignore = "requires built Marisa Pi runtime or a development Node installation"]
async fn real_pi_reopens_large_history_and_fork_on_shared_sidecar() -> Result<()> {
    let (_dir, core, source) = setup()?;
    let id = field(&source, "id")?;
    let model = crate::tests::offline_model(&core, 1)?;
    core.db
        .update::<AgentSessionRecord>(Sessions, id, json!({"model":model}), &["model"])?;
    let other = core.db.session(
        &json!({"projectId":source["projectId"],"scope":"project","model":model}),
        None,
    )?;
    let other_id = field(&other, "id")?;
    let node = core.open(other_id).await?;

    // Even one read result can exceed the entire stdio frame budget.
    let mut question = msg("q", "user");
    question["parentId"] = Value::Null;
    let mut answer = msg("a", "assistant");
    answer["parentId"] = json!("image");
    append(
        &core,
        id,
        &[
            json!({"type":"session","version":3,"id":id,"cwd":core.root}),
            question,
            json!({"type":"message","id":"image","parentId":"q","message":{
                "role":"toolResult","toolCallId":"read-1","toolName":"read","isError":false,
                "content":[{"type":"image","mimeType":"image/png","data":"A".repeat(16 * 1024 * 1024)}],
                "timestamp":123
            }}),
            answer,
        ],
    )?;
    let fork = core.fork_session(&input(id, "a")).await?;
    for session in [id, &fork.id] {
        let history = core.history.contents(session)?;
        assert!(history.len() > 16 * 1024 * 1024);
        assert!(
            core.prompt(session, "继续", None, Default::default())
                .await?
        );
        assert!(core.history.contents(session)?.starts_with(&history));
    }
    assert!(Arc::ptr_eq(&node, &core.open(other_id).await?));
    assert_eq!(
        node.peer.request("runtime.ping", json!({})).await?["activeSessions"],
        3
    );
    core.shutdown().await;
    Ok(())
}

#[tokio::test]
#[ignore = "requires built Marisa Pi runtime or a development Node installation"]
async fn real_pi_opens_forked_jsonl() -> Result<()> {
    let (_dir, core, source) = setup()?;
    let id = field(&source, "id")?;
    let model = crate::tests::offline_model(&core, 1)?;
    core.db
        .update::<AgentSessionRecord>(Sessions, id, json!({"model":model}), &["model"])?;
    let mut question = msg("q", "user");
    question["parentId"] = Value::Null;
    let mut answer = msg("a", "assistant");
    answer["parentId"] = json!("q");
    append(&core, id, &[question, answer, msg("later", "assistant")])?;
    core.set_session_archived(id, true).await?;
    let fork = core.fork_session(&input(id, "a")).await?;
    assert!(fork.archived_at.is_none());
    let node = core.open(&fork.id).await?;
    assert_eq!(
        node.peer.request("runtime.ping", json!({})).await?["activeSessions"],
        1
    );
    assert_eq!(core.history.messages(&fork.id)?.len(), 2);
    core.set_session_archived(&fork.id, true).await?;
    assert_eq!(
        node.peer.request("runtime.ping", json!({})).await?["activeSessions"],
        0
    );
    core.shutdown().await;
    Ok(())
}

#[tokio::test]
#[ignore = "requires built Marisa Pi runtime or a development Node installation"]
async fn real_pi_side_chat_stores_large_parent_history_once() -> Result<()> {
    let (_dir, core, source) = setup()?;
    let id = field(&source, "id")?;
    let model = crate::tests::offline_model(&core, 1)?;
    core.db
        .update::<AgentSessionRecord>(Sessions, id, json!({"model":model}), &["model"])?;
    let large = "历史🖼".repeat(230_000);
    append(
        &core,
        id,
        &[
            json!({"type":"session","version":3,"id":id,"cwd":core.root}),
            json!({"type":"message","id":"question","parentId":null,"message":{
            "role":"user","content":large,"timestamp":123}}),
        ],
    )?;
    let side = core
        .create_side_chat(&serde_json::from_value(json!({"parentSessionId":id}))?)
        .await?;
    let snapshot = core.history.contents(&side.id)?;
    assert!(snapshot.contains(&large));
    assert!(snapshot.contains("marisa-side-sync"));
    assert!(core.history.messages(&side.id)?.is_empty());
    assert!(core
        .history
        .history_entries(&side.id, 0)?
        .assistant_ids
        .is_empty());
    core.set_session_archived(id, true).await?;
    core.set_session_archived(id, false).await?;
    core.open(&side.id).await?;
    assert_eq!(core.history.contents(&side.id)?.matches(&large).count(), 1);
    append(
        &core,
        id,
        &[json!({"type":"message","id":"later","parentId":"question",
        "message":{"role":"user","content":"NEW-PARENT-TEXT","timestamp":456}})],
    )?;
    assert!(
        core.prompt(&side.id, "follow up", None, Default::default())
            .await?
    );
    // Pi can persist its own system update before the first user message.
    let prompts = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let prompts: Vec<_> = core
                .history
                .messages(&side.id)?
                .into_iter()
                .filter(|m| m.role == ChatMessageViewRole::User)
                .map(|m| m.content)
                .collect();
            if !prompts.is_empty() {
                return Ok::<_, anyhow::Error>(prompts);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await??;
    let history = core.history.contents(&side.id)?;
    assert!(history.starts_with(&snapshot));
    assert_eq!(history.matches("NEW-PARENT-TEXT").count(), 1);
    assert_eq!(history.matches(&large).count(), 1);
    assert_eq!(prompts, ["follow up"]);
    core.shutdown().await;
    Ok(())
}
