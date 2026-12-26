use super::{auth::Identity, WebHostManager};
use crate::commands::{self, App, JsonArgs};
use anyhow::{ensure, Context, Result};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

pub enum Dispatch {
    Data(Value),
    DataWithResyncSeq(Value, u64),
    Forbidden,
    Unknown,
}

fn arg<T: DeserializeOwned>(args: &Value, field: &str) -> Result<T> {
    serde_json::from_value(args[field].clone()).with_context(|| format!("invalid argument {field}"))
}

pub async fn invoke(
    host: &WebHostManager,
    identity: &Identity,
    client_id: &str,
    command: &str,
    args: &Value,
) -> Result<Dispatch> {
    let _call = host.calls.read().await;
    host.core.ensure_accepting_work()?;
    dispatch(host, Some((identity, client_id)), command, args).await
}

pub(crate) async fn desktop(
    host: &std::sync::Arc<WebHostManager>,
    command: &str,
    args: &Value,
) -> Result<Value> {
    let c = App(&host.core);
    match command {
        "get_web_host_status" => return Ok(json!(host.status())),
        "save_web_host_config" => return Ok(json!(host.configure(arg(args, "input")?).await?)),
        "codex_login" => {
            return commands::codex_login(c, arg(args, "request")?)
                .await
                .map_err(|e| e.0)
        }
        _ => {}
    }
    match dispatch(host, None, command, args).await? {
        Dispatch::Data(value) => Ok(value),
        _ => anyhow::bail!("Unknown desktop command: {command}"),
    }
}

async fn dispatch(
    host: &WebHostManager,
    web: Option<(&Identity, &str)>,
    command: &str,
    args: &Value,
) -> Result<Dispatch> {
    let c = App(&host.core);
    macro_rules! call {
        ($name:ident $(, $key:literal)*) => {
            // The largest SSH/Git future would otherwise inflate the stack of
            // every request in this match, including simple read-only commands.
            json!(Box::pin(commands::$name(c, $(arg(args, $key)?),*)).await.map_err(|e| e.0)?)
        };
    }

    let data = match command {
        "manage_schedules" => call!(manage_schedules, "input"),
        "search_sessions" => call!(search_sessions, "input"),
        "scoped_memory" => call!(scoped_memory, "input"),
        "git_operation" => call!(git_operation, "input"),
        "save_text_file" => call!(save_text_file, "input"),
        "write_activity" => call!(write_activity, "projectId"),
        "watch_writes" => call!(watch_writes, "input"),
        "manage_roles" => call!(manage_roles, "input"),
        "background_jobs" => call!(background_jobs, "input"),
        "manage_artifacts" => call!(manage_artifacts, "input"),
        "im_channels" => call!(im_channels, "input"),
        "read_global_agents" => call!(read_global_agents),
        "save_global_agents" => call!(save_global_agents, "content", "expectedContent"),
        "get_plugins" => call!(get_plugins),
        "set_plugin_enabled" => call!(set_plugin_enabled, "id", "enabled"),
        "save_openviking" => call!(save_openviking, "input"),
        "test_openviking" => call!(test_openviking, "input"),
        "get_skills_overview" => call!(get_skills_overview),
        "read_skill_content" => call!(read_skill_content, "id", "relativePath"),
        "create_skill" => call!(create_skill, "input"),
        "update_skill" => call!(update_skill, "input"),
        "delete_skill" => call!(delete_skill, "id"),
        "set_skill_enabled" => call!(set_skill_enabled, "input"),
        "save_skill_extra_paths" => call!(save_skill_extra_paths, "input"),
        "get_mcp_settings" => call!(get_mcp_settings),
        "save_mcp_server" => call!(save_mcp_server, "input"),
        "delete_mcp_server" => call!(delete_mcp_server, "name"),
        "set_mcp_server_enabled" => call!(set_mcp_server_enabled, "input"),
        "import_mcp_json" => call!(import_mcp_json, "input"),
        "test_mcp_server" => call!(test_mcp_server, "input"),
        "get_settings" => call!(get_settings),
        "update_settings" => call!(update_settings, "settings"),
        "list_models" => call!(list_models),
        "get_model_settings" => json!(commands::get_model_settings(c).map_err(|e| e.0)?),
        "save_model_settings" => {
            json!(commands::save_model_settings(c, arg(args, "input")?).map_err(|e| e.0)?)
        }
        "discover_provider_models" => call!(discover_provider_models, "input"),
        "list_servers" => call!(list_servers),
        "create_server" => call!(create_server, "input"),
        "update_server" => call!(update_server, "id", "input"),
        "delete_server" => call!(delete_server, "id"),
        "complete_ssh_directory" => call!(complete_ssh_directory, "serverId", "pathInput", "limit"),
        "connect_server" => call!(connect_server, "id"),
        "disconnect_server" => call!(disconnect_server, "id"),
        "deploy_server_agent" => call!(deploy_server_agent, "id", "force"),
        "discover_ssh_config_hosts" => call!(discover_ssh_config_hosts),
        "import_ssh_config_hosts" => call!(
            import_ssh_config_hosts,
            "inputs",
            "conflictStrategy",
            "overwritePolicy"
        ),
        "list_projects" => call!(list_projects),
        "create_project" => call!(create_project, "input"),
        "update_project" => call!(update_project, "id", "input"),
        "delete_project" => call!(delete_project, "id"),
        "list_folders" => call!(list_folders, "projectId"),
        "add_folder" => call!(add_folder, "input"),
        "update_folder" => call!(update_folder, "id", "input"),
        "remove_folder" => call!(remove_folder, "id"),
        "list_tasks" => call!(list_tasks, "projectId", "status", "folderId"),
        "create_task" => call!(create_task, "input"),
        "update_task" => call!(update_task, "taskId", "patch"),
        "delete_task" => call!(delete_task, "taskId"),
        "list_experiments" => call!(list_experiments, "projectId"),
        "create_experiment" => call!(create_experiment, "input"),
        "update_experiment" => call!(update_experiment, "projectId", "experimentIdOrKey", "patch"),
        "delete_experiment" => call!(delete_experiment, "projectId", "experimentIdOrKey"),
        "list_memory_files" => call!(list_memory_files, "projectId"),
        "read_memory_file" => call!(read_memory_file, "projectId", "path"),
        "write_memory_file" => call!(write_memory_file, "projectId", "path", "content"),
        "delete_memory_file" => call!(delete_memory_file, "projectId", "path"),
        "list_sessions" => call!(list_sessions, "projectId"),
        "create_session" => call!(create_session, "input"),
        "delete_session" => json!(commands::delete_session(
            c,
            arg(args, "sessionId")?,
            arg(args, "expectedSessionKind")?,
            JsonArgs(args)
        )
        .await
        .map_err(|e| e.0)?),
        "get_session_messages" => call!(get_session_messages, "sessionId"),
        "get_session_token_stats" => call!(get_session_token_stats, "sessionId"),
        "get_global_token_stats" => call!(get_global_token_stats, "query"),
        "send_session_prompt" => json!(commands::send_session_prompt(
            c,
            arg(args, "sessionId")?,
            arg(args, "text")?,
            arg(args, "streamingBehavior")?,
            arg(args, "expectedSessionKind")?,
            arg(args, "references")?,
            arg(args, "skill")?,
            JsonArgs(args)
        )
        .await
        .map_err(|e| e.0)?),
        "compact_session" => json!(commands::compact_session(
            c,
            arg(args, "sessionId")?,
            arg(args, "customInstructions")?,
            arg(args, "expectedSessionKind")?,
            JsonArgs(args)
        )
        .await
        .map_err(|e| e.0)?),
        "browser_action" => call!(browser_action, "sessionId", "input"),
        "abort_session" => call!(abort_session, "sessionId"),
        "rename_session" => call!(rename_session, "sessionId", "title"),
        "recap_session_title" => call!(recap_session_title, "sessionId", "hint"),
        "update_session_config" => {
            json!(
                commands::update_session_config(c, arg(args, "sessionId")?, JsonArgs(args))
                    .await
                    .map_err(|e| e.0)?
            )
        }
        "list_pending_questions" => call!(list_pending_questions),
        "respond_question" => call!(respond_question, "response"),
        "get_session_todos" => call!(get_session_todos, "sessionId"),
        "pause_subagent" => call!(pause_subagent, "sessionId"),
        "resume_subagent" => call!(
            resume_subagent,
            "sessionId",
            "prompt",
            "model",
            "thinkingLevel"
        ),
        "steer_subagent" => call!(steer_subagent, "sessionId", "text"),
        "list_pending_approvals" => call!(list_pending_approvals),
        "respond_approval" => call!(respond_approval, "decision"),
        "list_directory" => call!(list_directory, "folderId", "relativePath"),
        "read_media_chunk" => call!(
            read_media_chunk,
            "folderId",
            "relativePath",
            "offset",
            "sizeBytes"
        ),
        "read_file_preview" => call!(read_file_preview, "folderId", "relativePath", "maxBytes"),
        "search_project_paths" => call!(
            search_project_paths,
            "projectId",
            "folderId",
            "query",
            "kind",
            "limit"
        ),
        "list_skills" => call!(list_skills, "projectId", "folderId"),
        "get_update_state" => call!(get_update_state),
        "check_for_updates" => call!(check_for_updates, "silent"),
        "create_side_chat" => call!(create_side_chat, "input"),
        "fork_session" => call!(fork_session, "input"),
        "set_session_archived" => call!(set_session_archived, "sessionId", "archived"),
        "promote_side_chat" => call!(promote_side_chat, "sessionId", "title"),
        "get_git_diff_summary" => call!(get_git_diff_summary, "folderId"),
        "get_git_file_diff" => call!(get_git_file_diff, "folderId", "path", "maxBytes"),

        "get_web_host_status"
        | "save_web_host_config"
        | "desktop_connect"
        | "list_desktop_terminals"
        | "attach_desktop_terminal"
        | "download_update"
        | "cancel_update_download"
        | "install_update"
        | "open_update_release_page"
        | "open_external_url" => return Ok(Dispatch::Forbidden),
        "get_pending_notification_click" => Value::Null,
        "ack_notification_click" => json!(true),
        "codex_login" => {
            c.codex_login_with_browser_open(arg(args, "request")?, false)
                .await?
        }
        "open_terminal" | "open_subscription_terminal" => {
            let cols = arg(args, "cols")?;
            let rows = arg(args, "rows")?;
            let (identity, client_id) = web.context("Missing web client")?;
            let reservation = host.reserve_terminal(client_id, identity)?;
            let id = reservation.terminal.clone();
            let resync_seq = reservation.resync_seq;
            let info = if command == "open_terminal" {
                c.open_terminal(id, &arg::<String>(args, "folderId")?, cols, rows)
                    .await?
            } else {
                c.open_subscription_terminal(id, arg(args, "provider")?, cols, rows)
                    .await?
            };
            // A disconnect during SSH setup may have already tried to close this ID.
            if !host.authorized_client(client_id, identity, None) {
                c.close_terminal(&info.id).await?;
                anyhow::bail!("终端连接已断开");
            }
            reservation.commit();
            return Ok(Dispatch::DataWithResyncSeq(json!(info), resync_seq));
        }
        "write_terminal" | "resize_terminal" | "close_terminal" => {
            if let Some((identity, client_id)) = web {
                let id: String = arg(args, "terminalId")?;
                ensure!(
                    host.authorized_client(client_id, identity, Some(&id)),
                    "终端不属于当前网页连接"
                );
            }
            match command {
                "write_terminal" => call!(write_terminal, "terminalId", "data"),
                "resize_terminal" => call!(resize_terminal, "terminalId", "cols", "rows"),
                _ => call!(close_terminal, "terminalId"),
            }
        }
        _ => return Ok(Dispatch::Unknown),
    };
    Ok(Dispatch::Data(data))
}
