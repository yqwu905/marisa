mod app_docs;
mod bash;
mod binaries;
mod browser;
mod commands;
mod composer;
mod coordinator;
mod credentials;
mod daemon;
mod db;
mod files;
mod git;
mod global_agents;
mod mcp_settings;
mod memory;
mod model_settings;
mod models;
mod notifications;
mod plugins;
mod preview;
mod proxy;
mod roles;
mod rpc_peer;
mod session_store;
mod sidecar;
mod skills_settings;
mod ssh;
mod ssh_config;
mod terminal;
mod token_stats;
mod token_usage;
mod updater;
mod web_host;
use std::sync::Arc;
use tauri::{Emitter, Manager};
type Events = Arc<dyn Fn(&str, serde_json::Value) -> anyhow::Result<()> + Send + Sync>;

// Only named desktop operations cross the WebView boundary. Daemon lifecycle
// and authentication messages are private to the native shell.
const COMMANDS: &[&str] = &[
    "manage_schedules",
    "search_sessions",
    "scoped_memory",
    "git_operation",
    "save_text_file",
    "write_activity",
    "watch_writes",
    "manage_roles",
    "background_jobs",
    "manage_artifacts",
    "im_channels",
    "open_external_url",
    "get_pending_notification_click",
    "ack_notification_click",
    "get_settings",
    "get_web_host_status",
    "save_web_host_config",
    "update_settings",
    "get_update_state",
    "check_for_updates",
    "download_update",
    "cancel_update_download",
    "install_update",
    "open_update_release_page",
    "read_global_agents",
    "save_global_agents",
    "get_plugins",
    "set_plugin_enabled",
    "save_openviking",
    "test_openviking",
    "get_skills_overview",
    "read_skill_content",
    "create_skill",
    "update_skill",
    "delete_skill",
    "set_skill_enabled",
    "save_skill_extra_paths",
    "get_mcp_settings",
    "save_mcp_server",
    "delete_mcp_server",
    "set_mcp_server_enabled",
    "import_mcp_json",
    "test_mcp_server",
    "list_models",
    "codex_login",
    "open_subscription_terminal",
    "get_model_settings",
    "save_model_settings",
    "discover_provider_models",
    "list_servers",
    "create_server",
    "update_server",
    "delete_server",
    "complete_ssh_directory",
    "connect_server",
    "disconnect_server",
    "deploy_server_agent",
    "discover_ssh_config_hosts",
    "import_ssh_config_hosts",
    "list_projects",
    "create_project",
    "update_project",
    "delete_project",
    "list_folders",
    "add_folder",
    "update_folder",
    "remove_folder",
    "list_tasks",
    "create_task",
    "update_task",
    "delete_task",
    "list_experiments",
    "create_experiment",
    "update_experiment",
    "delete_experiment",
    "list_memory_files",
    "read_memory_file",
    "write_memory_file",
    "delete_memory_file",
    "list_sessions",
    "create_session",
    "create_side_chat",
    "promote_side_chat",
    "set_session_archived",
    "fork_session",
    "get_git_diff_summary",
    "get_git_file_diff",
    "delete_session",
    "get_session_messages",
    "get_session_token_stats",
    "get_global_token_stats",
    "send_session_prompt",
    "compact_session",
    "browser_action",
    "abort_session",
    "rename_session",
    "recap_session_title",
    "update_session_config",
    "list_pending_questions",
    "respond_question",
    "get_session_todos",
    "pause_subagent",
    "resume_subagent",
    "steer_subagent",
    "list_pending_approvals",
    "respond_approval",
    "list_directory",
    "read_file_preview",
    "read_media_chunk",
    "search_project_paths",
    "list_skills",
    "open_terminal",
    "write_terminal",
    "resize_terminal",
    "close_terminal",
    "desktop_connect",
    "list_desktop_terminals",
    "attach_desktop_terminal",
];

pub fn run() {
    let root = dirs::home_dir()
        .expect("home directory unavailable")
        .join(".marisa");
    let context = tauri::generate_context!();
    if std::env::args_os()
        .nth(1)
        .is_some_and(|s| s == "--marisa-daemon")
    {
        daemon::run(root, context).expect("start Marisa Daemon");
        return;
    }
    tauri::Builder::default()
        .register_uri_scheme_protocol("marisa-preview", |_, _| {
            preview::response(preview::BOOTSTRAP.as_bytes().to_vec())
        })
        .manage(notifications::PendingNotificationClick::default())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Focused(true)) {
                notifications::clear_attention(window);
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let version = app.package_info().version.to_string();
            let updates = updater::DesktopUpdates::new(
                root.clone(),
                version.clone(),
                Arc::new(move |name, payload| {
                    handle.emit(name, payload)?;
                    Ok(())
                }),
            )?;
            let client = daemon::Client::new(root, app.path().resource_dir()?, version)?;
            app.manage(client);
            let checker = updates.clone();
            tauri::async_runtime::spawn(async move { checker.start_update_checker() });
            app.manage(updates);
            notifications::register_clicks(app.handle());
            Ok(())
        })
        .invoke_handler(|request| {
            let command = request.message.command().to_owned();
            if !COMMANDS.contains(&command.as_str()) {
                return false;
            }
            let tauri::ipc::InvokeBody::Json(args) = request.message.payload() else {
                request.resolver.reject("JSON arguments required");
                return true;
            };
            let args = args.clone();
            let app = request.message.webview_ref().app_handle().clone();
            let client = app.state::<daemon::Client>().inner().clone();
            request.resolver.respond_async(async move {
                client
                    .invoke(app, command, args)
                    .await
                    .map_err(tauri::ipc::InvokeError::from_anyhow)
            });
            true
        })
        .run(context)
        .expect("initialize Marisa");
}
#[cfg(test)]
mod ssh_tests;
#[cfg(test)]
mod tests;
