use crate::{
    coordinator::Core,
    db::{field, ExpectedRole, Table::*},
    files,
    models::*,
    notifications::{NotificationClick, PendingNotificationClick},
};
use anyhow::Context;
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::State;
type App<'a> = State<'a, Arc<Core>>;
#[derive(Debug)]
pub struct Error(anyhow::Error);
impl From<anyhow::Error> for Error {
    fn from(e: anyhow::Error) -> Self {
        Self(e)
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Self(e.into())
    }
}
impl Serialize for Error {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&format!("{:#}", self.0))
    }
}
type Reply<T> = Result<T, Error>;
fn take<T: serde::de::DeserializeOwned>(v: Value) -> Reply<T> {
    Ok(serde_json::from_value(v)?)
}
#[tauri::command]
pub fn open_external_url(url: String) -> Reply<bool> {
    crate::browser::open_external(&url)?;
    Ok(true)
}
#[tauri::command]
pub fn get_pending_notification_click(
    c: App<'_>,
    pending: State<'_, PendingNotificationClick>,
) -> Reply<Option<NotificationClick>> {
    Ok(pending.peek(&c.db))
}
#[tauri::command]
pub fn ack_notification_click(
    pending: State<'_, PendingNotificationClick>,
    id: u64,
) -> Reply<bool> {
    Ok(pending.ack(id))
}
#[tauri::command]
pub async fn get_settings(c: App<'_>) -> Reply<AppSettings> {
    Ok(c.settings.lock().clone())
}
#[tauri::command]
pub async fn update_settings(c: App<'_>, settings: Value) -> Reply<AppSettings> {
    Ok(c.save_runtime_settings(&settings).await?)
}
#[tauri::command]
pub async fn list_models(c: App<'_>) -> Reply<Vec<ModelCatalogItem>> {
    Ok(c.models().await?)
}
#[tauri::command]
pub async fn codex_login(c: App<'_>, request: Value) -> Reply<Value> {
    Ok(c.codex_login(request).await?)
}
#[tauri::command]
pub async fn open_subscription_terminal(
    c: App<'_>,
    provider: crate::terminal::SubscriptionCli,
    cols: u16,
    rows: u16,
) -> Reply<TerminalSessionInfo> {
    Ok(c.open_subscription_terminal(provider, cols, rows).await?)
}
#[tauri::command]
pub fn get_model_settings(c: App<'_>) -> Reply<Value> {
    Ok(c.model_settings.public()?)
}
#[tauri::command]
pub fn save_model_settings(
    c: App<'_>,
    input: crate::model_settings::SaveModelSettingsInput,
) -> Reply<Value> {
    Ok(c.model_settings.save(input)?)
}
#[tauri::command]
pub async fn discover_provider_models(
    c: App<'_>,
    input: crate::model_settings::DiscoverModelsInput,
) -> Reply<Vec<crate::model_settings::CustomModel>> {
    let settings = c.settings.lock().clone();
    Ok(c.model_settings.discover(input, settings).await?)
}
#[tauri::command]
pub async fn list_servers(c: App<'_>) -> Reply<Vec<SshServer>> {
    take(json!(c.db.list(Servers, None)?))
}
#[tauri::command]
pub async fn create_server(c: App<'_>, input: SshServerInput) -> Reply<SshServer> {
    take(c.save_server(None, json!(input)).await?)
}
#[tauri::command]
pub async fn update_server(c: App<'_>, id: String, input: Value) -> Reply<SshServer> {
    take(c.save_server(Some(&id), input).await?)
}
#[tauri::command]
pub async fn delete_server(c: App<'_>, id: String) -> Reply<bool> {
    Ok(c.delete_server(&id).await?)
}
#[tauri::command]
pub async fn complete_ssh_directory(
    c: App<'_>,
    server_id: String,
    path_input: Option<String>,
    limit: Option<u32>,
) -> Reply<SshPathCompletionResult> {
    Ok(
        c.complete_ssh_directory(&server_id, path_input.as_deref().unwrap_or_default(), limit)
            .await?,
    )
}
#[tauri::command]
pub async fn connect_server(c: App<'_>, id: String) -> Reply<SshServer> {
    c.node(&id, false).await?;
    take(c.db.get(Servers, &id)?)
}
#[tauri::command]
pub async fn disconnect_server(c: App<'_>, id: String) -> Reply<SshServer> {
    take(c.disconnect(&id).await?)
}
#[tauri::command]
pub async fn deploy_server_agent(c: App<'_>, id: String, force: Option<bool>) -> Reply<SshServer> {
    c.node(&id, force.unwrap_or(false)).await?;
    take(c.db.get(Servers, &id)?)
}
#[tauri::command]
pub async fn discover_ssh_config_hosts(c: App<'_>) -> Reply<SshConfigDiscoveryResult> {
    let core = c.inner().clone();
    Ok(
        tokio::task::spawn_blocking(move || core.discover_ssh_config_hosts())
            .await
            .context("SSH config discovery task failed")??,
    )
}
#[tauri::command]
pub async fn import_ssh_config_hosts(
    c: App<'_>,
    inputs: Vec<Value>,
    conflict_strategy: Option<SshImportConflictStrategy>,
    overwrite_policy: Option<bool>,
) -> Reply<ImportSshServersResult> {
    Ok(c.import_ssh_config_hosts(
        inputs,
        conflict_strategy.unwrap_or_default(),
        overwrite_policy.unwrap_or(false),
    )
    .await?)
}
#[tauri::command]
pub async fn list_projects(c: App<'_>) -> Reply<Vec<Project>> {
    take(json!(c.db.list(Projects, None)?))
}
#[tauri::command]
pub async fn create_project(c: App<'_>, input: ProjectInput) -> Reply<Project> {
    let p = c.db.project(
        None,
        &json!(input),
        &c.settings.lock().default_approval_mode,
    )?;
    let id = field(&p, "id")?;
    if let Err(e) = c.memory.list(id) {
        c.db.delete(Projects, id)?;
        return Err(e.into());
    }
    take(p)
}
#[tauri::command]
pub async fn update_project(c: App<'_>, id: String, input: Value) -> Reply<Project> {
    take(c.db.project(Some(&id), &input, &c.settings.lock().default_approval_mode)?)
}
#[tauri::command]
pub async fn delete_project(c: App<'_>, id: String) -> Reply<DeleteCascadeResult> {
    Ok(c.delete_project(&id).await?)
}
#[tauri::command]
pub async fn list_folders(c: App<'_>, project_id: String) -> Reply<Vec<ProjectFolder>> {
    take(json!(c.db.list(Folders, Some(&project_id))?))
}
#[tauri::command]
pub async fn add_folder(c: App<'_>, input: ProjectFolderInput) -> Reply<ProjectFolder> {
    take(c.save_folder(None, &json!(input))?)
}
#[tauri::command]
pub async fn update_folder(c: App<'_>, id: String, input: Value) -> Reply<ProjectFolder> {
    take(c.save_folder(Some(&id), &input)?)
}
#[tauri::command]
pub async fn remove_folder(c: App<'_>, id: String) -> Reply<DeleteCascadeResult> {
    Ok(c.remove_folder(&id).await?)
}
#[tauri::command]
pub async fn list_tasks(
    c: App<'_>,
    project_id: String,
    status: Option<String>,
    folder_id: Option<String>,
) -> Reply<Vec<ProjectTask>> {
    take(json!(c.tasks(
        &project_id,
        status.as_deref(),
        folder_id.as_deref()
    )?))
}
#[tauri::command]
pub async fn create_task(c: App<'_>, input: CreateTaskInput) -> Reply<ProjectTask> {
    take(c.task(None, &json!(input), None)?)
}
#[tauri::command]
pub async fn update_task(
    c: App<'_>,
    task_id: String,
    patch: UpdateTaskInput,
) -> Reply<ProjectTask> {
    take(c.task(Some(&task_id), &json!(patch), None)?)
}
#[tauri::command]
pub async fn delete_task(c: App<'_>, task_id: String) -> Reply<bool> {
    Ok(c.db.delete(Tasks, &task_id)?)
}
#[tauri::command]
pub async fn list_memory_files(c: App<'_>, project_id: String) -> Reply<Vec<MemoryFileEntry>> {
    c.db.get(Projects, &project_id)?;
    Ok(c.memory.list(&project_id)?)
}
#[tauri::command]
pub async fn read_memory_file(c: App<'_>, project_id: String, path: String) -> Reply<String> {
    c.db.get(Projects, &project_id)?;
    Ok(c.memory
        .read(&project_id, &path)?
        .context("memory file not found")?)
}
#[tauri::command]
pub async fn write_memory_file(
    c: App<'_>,
    project_id: String,
    path: String,
    content: String,
) -> Reply<MemoryFileEntry> {
    c.db.get(Projects, &project_id)?;
    let e = c.memory.write(&project_id, &path, &content)?;
    c.memory_event(&project_id, &path)?;
    Ok(e)
}
#[tauri::command]
pub async fn delete_memory_file(c: App<'_>, project_id: String, path: String) -> Reply<bool> {
    c.db.get(Projects, &project_id)?;
    let removed = c.memory.delete(&project_id, &path)?;
    if removed {
        c.memory_event(&project_id, &path)?
    }
    Ok(removed)
}
#[tauri::command]
pub async fn list_sessions(c: App<'_>, project_id: String) -> Reply<Vec<AgentSessionRecord>> {
    take(json!(c.list_sessions(Some(&project_id))?))
}
#[tauri::command]
pub async fn create_session(c: App<'_>, input: CreateSessionInput) -> Reply<AgentSessionRecord> {
    Ok(c.create_session(&input).await?)
}
#[tauri::command]
pub async fn delete_session(
    c: App<'_>,
    session_id: String,
    expected_session_kind: Option<SessionKind>,
    request: tauri::ipc::Request<'_>,
) -> Reply<DeleteCascadeResult> {
    let role = expected_role(expected_session_kind, &request)?;
    Ok(c.delete_session_checked(&session_id, &role).await?)
}
#[tauri::command]
pub async fn get_session_messages(c: App<'_>, session_id: String) -> Reply<Vec<ChatMessageView>> {
    c.get_session(&session_id)?;
    let mut messages = c.history.messages(&session_id)?;
    if let Err(e) = c.db.enrich_messages(&session_id, &mut messages) {
        log::warn!("Could not enrich chat history for {session_id}: {e:#}");
    }
    Ok(messages)
}
#[tauri::command]
pub async fn get_session_token_stats(c: App<'_>, session_id: String) -> Reply<SessionTokenStats> {
    Ok(c.db.session_token_stats(&session_id)?)
}
#[tauri::command]
pub async fn get_global_token_stats(
    c: App<'_>,
    query: Option<GlobalTokenStatsQuery>,
) -> Reply<GlobalTokenStatsResponse> {
    Ok(c.db.global_token_stats(query.unwrap_or_default())?)
}
fn expected_role(
    kind: Option<SessionKind>,
    request: &tauri::ipc::Request<'_>,
) -> Reply<ExpectedRole> {
    // Tauri's Option argument deserializer would collapse an explicit null and an omitted parent.
    let tauri::ipc::InvokeBody::Json(args) = request.body() else {
        return Err(anyhow::anyhow!("JSON arguments required").into());
    };
    let parent = args
        .get("expectedParentSessionId")
        .map(|v| serde_json::from_value::<Option<String>>(v.clone()))
        .transpose()?;
    Ok(ExpectedRole { kind, parent })
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn send_session_prompt(
    c: App<'_>,
    session_id: String,
    text: String,
    streaming_behavior: Option<String>,
    expected_session_kind: Option<SessionKind>,
    references: Option<Vec<PromptReference>>,
    skill: Option<PromptSkillInvocation>,
    request: tauri::ipc::Request<'_>,
) -> Reply<bool> {
    let role = expected_role(expected_session_kind, &request)?;
    let behavior = streaming_behavior.as_deref();
    Ok(if references.is_none() && skill.is_none() {
        c.prompt(&session_id, &text, behavior, role).await?
    } else {
        c.prompt_with_options(
            &session_id,
            &text,
            behavior,
            role,
            references.as_deref().unwrap_or_default(),
            skill.as_ref(),
        )
        .await?
    })
}
#[tauri::command]
pub async fn abort_session(c: App<'_>, session_id: String) -> Reply<bool> {
    Ok(c.abort(&session_id).await?)
}
#[tauri::command]
pub async fn rename_session(
    c: App<'_>,
    session_id: String,
    title: String,
) -> Reply<AgentSessionRecord> {
    Ok(c.rename_session(&session_id, &title)?)
}
#[tauri::command]
pub async fn recap_session_title(
    c: App<'_>,
    session_id: String,
    hint: Option<String>,
) -> Reply<AgentSessionRecord> {
    Ok(c.recap_session_title(&session_id, hint.as_deref()).await?)
}
#[tauri::command]
pub async fn update_session_config(
    c: App<'_>,
    session_id: String,
    request: tauri::ipc::Request<'_>,
) -> Reply<AgentSessionRecord> {
    let tauri::ipc::InvokeBody::Json(body) = request.body() else {
        return Err(anyhow::anyhow!("JSON arguments required").into());
    };
    let mut p = json!({});
    for k in ["model", "thinkingLevel", "approvalMode"] {
        if let Some(v) = body.get(k) {
            p[k] = v.clone()
        }
    }
    take(c.config(&session_id, p).await?)
}
#[tauri::command]
pub async fn list_pending_questions(c: App<'_>) -> Reply<Vec<AskUserQuestionRequest>> {
    Ok(c.question_list())
}
#[tauri::command]
pub async fn respond_question(c: App<'_>, response: AskUserQuestionResponse) -> Reply<bool> {
    Ok(c.respond_question(response)?)
}
#[tauri::command]
pub async fn get_session_todos(c: App<'_>, session_id: String) -> Reply<SessionTodoState> {
    Ok(c.history.todos(&session_id)?)
}
#[tauri::command]
pub async fn pause_subagent(c: App<'_>, session_id: String) -> Reply<AgentSessionRecord> {
    take(c.pause_subagent(&session_id).await?)
}
#[tauri::command]
pub async fn resume_subagent(
    c: App<'_>,
    session_id: String,
    prompt: Option<String>,
    model: Option<String>,
    thinking_level: Option<String>,
) -> Reply<AgentSessionRecord> {
    take(
        c.resume_subagent(
            &session_id,
            &json!({"prompt":prompt,"model":model,"thinkingLevel":thinking_level}),
        )
        .await?,
    )
}
#[tauri::command]
pub async fn steer_subagent(c: App<'_>, session_id: String, text: String) -> Reply<bool> {
    Ok(c.steer_subagent(&session_id, &text).await?)
}
#[tauri::command]
pub async fn list_pending_approvals(c: App<'_>) -> Reply<Vec<ApprovalRequest>> {
    Ok(c.approval_list())
}
#[tauri::command]
pub async fn respond_approval(c: App<'_>, decision: ApprovalDecision) -> Reply<bool> {
    Ok(c.approve(decision)?)
}
#[tauri::command]
pub async fn list_directory(
    c: App<'_>,
    folder_id: String,
    relative_path: Option<String>,
) -> Reply<Vec<FileEntry>> {
    let f = c.folder(&folder_id)?;
    let r = c.remote(&f).await?;
    Ok(files::list(&f, relative_path.as_deref().unwrap_or(""), r.as_deref()).await?)
}
#[tauri::command]
pub async fn read_file_preview(
    c: App<'_>,
    folder_id: String,
    relative_path: String,
    max_bytes: Option<u64>,
) -> Reply<FileContentPreview> {
    let f = c.folder(&folder_id)?;
    let r = c.remote(&f).await?;
    Ok(files::preview(&f, &relative_path, max_bytes, r.as_deref()).await?)
}
#[tauri::command]
pub async fn search_project_paths(
    c: App<'_>,
    project_id: String,
    folder_id: Option<String>,
    query: Option<String>,
    kind: Option<WorkspacePathSearchKind>,
    limit: Option<usize>,
) -> Reply<WorkspacePathSearchResult> {
    Ok(c.search_project_paths(
        &project_id,
        folder_id.as_deref(),
        query.as_deref().unwrap_or_default(),
        kind.unwrap_or_default(),
        limit.unwrap_or(40),
    )
    .await?)
}
#[tauri::command]
pub async fn list_skills(
    c: App<'_>,
    project_id: Option<String>,
    folder_id: Option<String>,
) -> Reply<Vec<SkillCatalogItem>> {
    Ok(c.list_skills(project_id.as_deref(), folder_id.as_deref())
        .await?)
}
#[tauri::command]
pub async fn open_terminal(
    c: App<'_>,
    folder_id: String,
    cols: u16,
    rows: u16,
) -> Reply<TerminalSessionInfo> {
    Ok(c.open_terminal(&folder_id, cols, rows).await?)
}
#[tauri::command]
pub async fn write_terminal(c: App<'_>, terminal_id: String, data: String) -> Reply<bool> {
    Ok(c.write_terminal(&terminal_id, data).await?)
}
#[tauri::command]
pub async fn resize_terminal(c: App<'_>, terminal_id: String, cols: u16, rows: u16) -> Reply<bool> {
    Ok(c.resize_terminal(&terminal_id, cols, rows).await?)
}
#[tauri::command]
pub async fn close_terminal(c: App<'_>, terminal_id: String) -> Reply<bool> {
    Ok(c.close_terminal(&terminal_id).await?)
}

#[tauri::command]
pub async fn get_update_state(c: App<'_>) -> Reply<UpdateState> {
    Ok(c.updater.state())
}

#[tauri::command]
pub async fn check_for_updates(c: App<'_>, silent: Option<bool>) -> Reply<UpdateState> {
    Ok(c.check_for_updates(silent.unwrap_or(false)).await?)
}

#[tauri::command]
pub async fn download_update(c: App<'_>) -> Reply<UpdateState> {
    let settings = c.settings.lock().clone();
    Ok(c.updater.download(&settings).await?)
}

#[tauri::command]
pub async fn cancel_update_download(c: App<'_>) -> Reply<UpdateState> {
    Ok(c.updater.cancel().await?)
}

#[tauri::command]
pub async fn install_update(
    app: tauri::AppHandle,
    c: App<'_>,
    force: Option<bool>,
    expected_tag: Option<String>,
    expected_sha256: Option<String>,
) -> Reply<InstallUpdateResult> {
    let result = c
        .install_update(
            force.unwrap_or(false),
            expected_tag.as_deref(),
            expected_sha256.as_deref(),
        )
        .await?;
    if result.will_restart {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            app.exit(0);
        });
    }
    Ok(result)
}

#[tauri::command]
pub async fn open_update_release_page(c: App<'_>) -> Reply<bool> {
    c.updater.open_release_page()?;
    Ok(true)
}

#[tauri::command]
pub async fn create_side_chat(c: App<'_>, input: CreateSideChatInput) -> Reply<AgentSessionRecord> {
    Ok(c.create_side_chat(&input).await?)
}
#[tauri::command]
pub async fn promote_side_chat(
    c: App<'_>,
    session_id: String,
    title: Option<String>,
) -> Reply<AgentSessionRecord> {
    Ok(c.promote_side_chat(&session_id, title).await?)
}
#[tauri::command]
pub async fn get_git_diff_summary(c: App<'_>, folder_id: String) -> Reply<GitDiffSummary> {
    let folder = c.folder(&folder_id)?;
    let remote = c.connected_remote(&folder)?;
    Ok(crate::git::Repository::new(&folder, remote.as_deref())
        .summary()
        .await?)
}
#[tauri::command]
pub async fn get_git_file_diff(
    c: App<'_>,
    folder_id: String,
    path: String,
    max_bytes: Option<usize>,
) -> Reply<GitFileDiff> {
    let folder = c.folder(&folder_id)?;
    let remote = c.connected_remote(&folder)?;
    Ok(crate::git::Repository::new(&folder, remote.as_deref())
        .file_diff(&path, max_bytes)
        .await?)
}
