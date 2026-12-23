mod app_docs;
mod bash;
mod binaries;
mod browser;
mod commands;
mod composer;
mod coordinator;
mod credentials;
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
use coordinator::Core;
use std::sync::Arc;
use tauri::{Emitter, Manager};
type Events = Arc<dyn Fn(&str, serde_json::Value) -> anyhow::Result<()> + Send + Sync>;
pub fn run() {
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
        .setup(|app| {
            let handle = app.handle().clone();
            let root = dirs::home_dir()
                .ok_or("home directory unavailable")?
                .join(".marisa");
            let hub = web_host::EventHub::new();
            let core = Core::new_with_version(
                root,
                app.path().resource_dir()?,
                app.package_info().version.to_string(),
                hub.events(Arc::new(move |event, p| {
                    handle.emit(event, p)?;
                    Ok(())
                })),
                Some(notifications::desktop_notifier(app.handle().clone())),
            )?;
            let reaper = core.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = reaper.recover_team_mail() {
                    log::warn!("Could not recover team mail: {error:#}");
                }
                reaper.start_reaper();
                reaper.start_scheduler();
                reaper.start_update_checker();
            });
            let host = web_host::WebHostManager::new(
                core.clone(),
                hub,
                web_host::assets::Assets::desktop(app.handle().clone())?,
            );
            app.manage(host.clone());
            tauri::async_runtime::spawn(async move { host.start_if_enabled().await });
            app.manage(core);
            notifications::register_clicks(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::manage_schedules,
            commands::search_sessions,
            commands::scoped_memory,
            commands::git_operation,
            commands::save_text_file,
            commands::write_activity,
            commands::watch_writes,
            commands::manage_roles,
            commands::background_jobs,
            commands::manage_artifacts,
            commands::im_channels,
            commands::open_external_url,
            commands::get_pending_notification_click,
            commands::ack_notification_click,
            commands::get_settings,
            commands::get_web_host_status,
            commands::save_web_host_config,
            commands::update_settings,
            commands::get_update_state,
            commands::check_for_updates,
            commands::download_update,
            commands::cancel_update_download,
            commands::install_update,
            commands::open_update_release_page,
            commands::read_global_agents,
            commands::save_global_agents,
            commands::get_plugins,
            commands::set_plugin_enabled,
            commands::save_openviking,
            commands::test_openviking,
            commands::get_skills_overview,
            commands::read_skill_content,
            commands::create_skill,
            commands::update_skill,
            commands::delete_skill,
            commands::set_skill_enabled,
            commands::save_skill_extra_paths,
            commands::get_mcp_settings,
            commands::save_mcp_server,
            commands::delete_mcp_server,
            commands::set_mcp_server_enabled,
            commands::import_mcp_json,
            commands::test_mcp_server,
            commands::list_models,
            commands::codex_login,
            commands::open_subscription_terminal,
            commands::get_model_settings,
            commands::save_model_settings,
            commands::discover_provider_models,
            commands::list_servers,
            commands::create_server,
            commands::update_server,
            commands::delete_server,
            commands::complete_ssh_directory,
            commands::connect_server,
            commands::disconnect_server,
            commands::deploy_server_agent,
            commands::discover_ssh_config_hosts,
            commands::import_ssh_config_hosts,
            commands::list_projects,
            commands::create_project,
            commands::update_project,
            commands::delete_project,
            commands::list_folders,
            commands::add_folder,
            commands::update_folder,
            commands::remove_folder,
            commands::list_tasks,
            commands::create_task,
            commands::update_task,
            commands::delete_task,
            commands::list_memory_files,
            commands::read_memory_file,
            commands::write_memory_file,
            commands::delete_memory_file,
            commands::list_sessions,
            commands::create_session,
            commands::create_side_chat,
            commands::promote_side_chat,
            commands::set_session_archived,
            commands::fork_session,
            commands::get_git_diff_summary,
            commands::get_git_file_diff,
            commands::delete_session,
            commands::get_session_messages,
            commands::get_session_token_stats,
            commands::get_global_token_stats,
            commands::send_session_prompt,
            commands::compact_session,
            commands::browser_action,
            commands::abort_session,
            commands::rename_session,
            commands::recap_session_title,
            commands::update_session_config,
            commands::list_pending_questions,
            commands::respond_question,
            commands::get_session_todos,
            commands::pause_subagent,
            commands::resume_subagent,
            commands::steer_subagent,
            commands::list_pending_approvals,
            commands::respond_approval,
            commands::list_directory,
            commands::read_file_preview,
            commands::read_media_chunk,
            commands::search_project_paths,
            commands::list_skills,
            commands::open_terminal,
            commands::write_terminal,
            commands::resize_terminal,
            commands::close_terminal
        ])
        .build(tauri::generate_context!())
        .expect("initialize Marisa")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                let core = app.state::<Arc<Core>>();
                let host = app.state::<Arc<web_host::WebHostManager>>();
                tauri::async_runtime::block_on(async {
                    host.shutdown().await;
                    core.shutdown().await;
                });
            }
        });
}
#[cfg(test)]
mod ssh_tests;
#[cfg(test)]
mod tests;
