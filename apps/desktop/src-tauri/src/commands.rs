use crate::{
    coordinator::Core,
    db::{field, ExpectedRole, Table::*},
    files,
    models::*,
    notifications::{NotificationClick, PendingNotificationClick},
    plugins::{self, openviking, PluginsOverview},
};
use anyhow::Context;
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{
    ipc::{CommandArg, CommandItem, InvokeError},
    Runtime, State,
};
/// The same typed business commands serve both IPC and the embedded HTTP adapter.
#[derive(Clone, Copy)]
pub struct App<'a>(pub &'a Arc<Core>);
impl std::ops::Deref for App<'_> {
    type Target = Arc<Core>;
    fn deref(&self) -> &Self::Target {
        self.0
    }
}
impl<'a, R: Runtime> CommandArg<'a, R> for App<'a> {
    fn from_command(item: CommandItem<'a, R>) -> Result<Self, InvokeError> {
        Ok(Self(State::<Arc<Core>>::from_command(item)?.inner()))
    }
}
#[derive(Clone, Copy)]
pub struct JsonArgs<'a>(pub &'a Value);
impl<'a, R: Runtime> CommandArg<'a, R> for JsonArgs<'a> {
    fn from_command(item: CommandItem<'a, R>) -> Result<Self, InvokeError> {
        match item.message.payload() {
            tauri::ipc::InvokeBody::Json(args) => Ok(Self(args)),
            _ => Err("JSON arguments required".into()),
        }
    }
}
#[derive(Debug)]
pub struct Error(pub(crate) anyhow::Error);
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
    let result: AppSettings = c.save_runtime_settings(&settings).await?;
    c.emit_state_changed(StateChangeScope::Settings, None);
    Ok(result)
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
    Ok(
        c.open_subscription_terminal(crate::db::id(), provider, cols, rows)
            .await?,
    )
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
    let result: Value = c.model_settings.save(input)?;
    c.emit_state_changed(StateChangeScope::Models, None);
    Ok(result)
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
    let result: SshServer = take(c.save_server(None, json!(input)).await?)?;
    c.emit_state_changed(StateChangeScope::Servers, None);
    Ok(result)
}
#[tauri::command]
pub async fn update_server(c: App<'_>, id: String, input: Value) -> Reply<SshServer> {
    let result: SshServer = take(c.save_server(Some(&id), input).await?)?;
    c.emit_state_changed(StateChangeScope::Servers, None);
    Ok(result)
}
#[tauri::command]
pub async fn delete_server(c: App<'_>, id: String) -> Reply<bool> {
    let result: bool = c.delete_server(&id).await?;
    c.emit_state_changed(StateChangeScope::Servers, None);
    Ok(result)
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
    let core = c.0.clone();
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
    let result: ImportSshServersResult = c
        .import_ssh_config_hosts(
            inputs,
            conflict_strategy.unwrap_or_default(),
            overwrite_policy.unwrap_or(false),
        )
        .await?;
    c.emit_state_changed(StateChangeScope::Servers, None);
    Ok(result)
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
    if plugins::memory_enabled(&c.root) {
        if let Err(e) = c.memory.list(id) {
            c.db.delete(Projects, id)?;
            return Err(e.into());
        }
    }
    let result: Project = take(p)?;
    c.emit_state_changed(StateChangeScope::Projects, Some(result.id.clone()));
    Ok(result)
}
#[tauri::command]
pub async fn update_project(c: App<'_>, id: String, input: Value) -> Reply<Project> {
    let result: Project =
        take(c.db.project(Some(&id), &input, &c.settings.lock().default_approval_mode)?)?;
    if input.get("systemPrompt").is_some() {
        c.project_prompt_changed(&id);
    }
    c.emit_state_changed(StateChangeScope::Projects, Some(id));
    Ok(result)
}
#[tauri::command]
pub async fn delete_project(c: App<'_>, id: String) -> Reply<DeleteCascadeResult> {
    let result: DeleteCascadeResult = c.delete_project(&id).await?;
    c.emit_state_changed(StateChangeScope::Projects, Some(id));
    Ok(result)
}
#[tauri::command]
pub async fn list_folders(c: App<'_>, project_id: String) -> Reply<Vec<ProjectFolder>> {
    take(json!(c.db.list(Folders, Some(&project_id))?))
}
#[tauri::command]
pub async fn add_folder(c: App<'_>, input: ProjectFolderInput) -> Reply<ProjectFolder> {
    let result: ProjectFolder = take(c.save_folder(None, &json!(input))?)?;
    c.emit_state_changed(StateChangeScope::Folders, Some(result.project_id.clone()));
    Ok(result)
}
#[tauri::command]
pub async fn update_folder(c: App<'_>, id: String, input: Value) -> Reply<ProjectFolder> {
    let result: ProjectFolder = take(c.save_folder(Some(&id), &input)?)?;
    c.emit_state_changed(StateChangeScope::Folders, Some(result.project_id.clone()));
    Ok(result)
}
#[tauri::command]
pub async fn remove_folder(c: App<'_>, id: String) -> Reply<DeleteCascadeResult> {
    let project_id = c.folder(&id).ok().map(|f| f.project_id);
    let result: DeleteCascadeResult = c.remove_folder(&id).await?;
    c.emit_state_changed(StateChangeScope::Folders, project_id.clone());
    if !result.deleted_session_ids.is_empty() {
        c.emit_state_changed(StateChangeScope::Sessions, project_id);
    }
    Ok(result)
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
    let project_id =
        c.db.get(Tasks, &task_id)
            .ok()
            .and_then(|v| v["projectId"].as_str().map(str::to_owned));
    let result: bool = c.db.delete(Tasks, &task_id)?;
    c.emit_state_changed(StateChangeScope::Tasks, project_id);
    Ok(result)
}
#[tauri::command]
pub async fn list_memory_files(
    c: App<'_>,
    project_id: String,
) -> Reply<Option<Vec<MemoryFileEntry>>> {
    c.db.get(Projects, &project_id)?;
    if !plugins::memory_enabled(&c.root) {
        return Ok(None);
    }
    Ok(Some(c.memory.list(&project_id)?))
}
#[tauri::command]
pub async fn read_memory_file(c: App<'_>, project_id: String, path: String) -> Reply<String> {
    plugins::require_memory(&c.root)?;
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
    plugins::require_memory(&c.root)?;
    c.db.get(Projects, &project_id)?;
    let e = c.memory.write(&project_id, &path, &content)?;
    c.memory_event(&project_id, &path)?;
    Ok(e)
}
#[tauri::command]
pub async fn delete_memory_file(c: App<'_>, project_id: String, path: String) -> Reply<bool> {
    plugins::require_memory(&c.root)?;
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
pub async fn set_session_archived(
    c: App<'_>,
    session_id: String,
    archived: bool,
) -> Reply<AgentSessionRecord> {
    Ok(c.set_session_archived(&session_id, archived).await?)
}
#[tauri::command]
pub async fn create_session(c: App<'_>, input: CreateSessionInput) -> Reply<AgentSessionRecord> {
    let result: AgentSessionRecord = c.create_session(&input).await?;
    c.emit_state_changed(StateChangeScope::Sessions, Some(result.project_id.clone()));
    Ok(result)
}
#[tauri::command]
pub async fn delete_session(
    c: App<'_>,
    session_id: String,
    expected_session_kind: Option<SessionKind>,
    request: JsonArgs<'_>,
) -> Reply<DeleteCascadeResult> {
    let project_id =
        c.db.get(Sessions, &session_id)
            .ok()
            .and_then(|v| v["projectId"].as_str().map(str::to_owned));
    let role = expected_role(expected_session_kind, &request)?;
    let result: DeleteCascadeResult = c.delete_session_checked(&session_id, &role).await?;
    c.emit_state_changed(StateChangeScope::Sessions, project_id);
    Ok(result)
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
    Ok(c.session_token_stats(&session_id)?)
}
#[tauri::command]
pub async fn get_global_token_stats(
    c: App<'_>,
    query: Option<GlobalTokenStatsQuery>,
) -> Reply<GlobalTokenStatsResponse> {
    Ok(c.db.global_token_stats(query.unwrap_or_default())?)
}
fn expected_role(kind: Option<SessionKind>, request: &JsonArgs<'_>) -> Reply<ExpectedRole> {
    // Tauri's Option argument deserializer would collapse an explicit null and an omitted parent.
    let args = request.0;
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
    request: JsonArgs<'_>,
) -> Reply<bool> {
    let role = expected_role(expected_session_kind, &request)?;
    let behavior = streaming_behavior.as_deref();
    let images: Vec<PromptImage> = serde_json::from_value(
        request
            .0
            .get("images")
            .cloned()
            .unwrap_or_else(|| json!([])),
    )
    .context("invalid images")?;
    validate_images(&images)?;
    Ok(
        if references.is_none() && skill.is_none() && images.is_empty() {
            c.prompt(&session_id, &text, behavior, role).await?
        } else {
            c.prompt_with_options(
                &session_id,
                &text,
                behavior,
                role,
                references.as_deref().unwrap_or_default(),
                skill.as_ref(),
                images,
            )
            .await?
        },
    )
}
#[tauri::command]
pub async fn compact_session(
    c: App<'_>,
    session_id: String,
    custom_instructions: Option<String>,
    expected_session_kind: Option<SessionKind>,
    request: JsonArgs<'_>,
) -> Reply<bool> {
    let role = expected_role(expected_session_kind, &request)?;
    Ok(
        c.compact_session(&session_id, custom_instructions.as_deref(), role)
            .await?,
    )
}
#[tauri::command]
pub async fn browser_action(c: App<'_>, session_id: String, input: Value) -> Reply<Value> {
    Ok(c.browser_action(&session_id, input).await?)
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
    request: JsonArgs<'_>,
) -> Reply<AgentSessionRecord> {
    let body = request.0;
    let mut p = json!({});
    for k in ["model", "thinkingLevel", "approvalMode"] {
        if let Some(v) = body.get(k) {
            p[k] = v.clone()
        }
    }
    let result: AgentSessionRecord = take(c.config(&session_id, p).await?)?;
    c.emit_state_changed(StateChangeScope::Sessions, Some(result.project_id.clone()));
    Ok(result)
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
pub async fn read_media_chunk(
    c: App<'_>,
    folder_id: String,
    relative_path: String,
    offset: u64,
    size_bytes: u64,
) -> Reply<String> {
    let f = c.folder(&folder_id)?;
    let r = c.remote(&f).await?;
    Ok(files::media_chunk(&f, &relative_path, offset, size_bytes, r.as_deref()).await?)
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
    Ok(c.open_terminal(crate::db::id(), &folder_id, cols, rows)
        .await?)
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
    host: State<'_, Arc<crate::web_host::WebHostManager>>,
    force: Option<bool>,
    expected_tag: Option<String>,
    expected_sha256: Option<String>,
) -> Reply<InstallUpdateResult> {
    let result = host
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
pub async fn fork_session(c: App<'_>, input: ForkSessionInput) -> Reply<AgentSessionRecord> {
    let result = c.fork_session(&input).await?;
    c.emit_state_changed(StateChangeScope::Sessions, Some(result.project_id.clone()));
    Ok(result)
}
#[tauri::command]
pub async fn create_side_chat(c: App<'_>, input: CreateSideChatInput) -> Reply<AgentSessionRecord> {
    let result: AgentSessionRecord = c.create_side_chat(&input).await?;
    c.emit_state_changed(StateChangeScope::Sessions, Some(result.project_id.clone()));
    Ok(result)
}
#[tauri::command]
pub async fn promote_side_chat(
    c: App<'_>,
    session_id: String,
    title: Option<String>,
) -> Reply<AgentSessionRecord> {
    let result: AgentSessionRecord = c.promote_side_chat(&session_id, title).await?;
    c.emit_state_changed(StateChangeScope::Sessions, Some(result.project_id.clone()));
    Ok(result)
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

#[tauri::command]
pub async fn get_web_host_status(
    host: State<'_, Arc<crate::web_host::WebHostManager>>,
) -> Reply<WebHostStatus> {
    Ok(host.status())
}

#[tauri::command]
pub async fn save_web_host_config(
    host: State<'_, Arc<crate::web_host::WebHostManager>>,
    input: UpdateWebHostConfigInput,
) -> Reply<WebHostStatus> {
    Ok(host.configure(input).await?)
}

#[tauri::command]
pub async fn read_global_agents(c: App<'_>) -> Reply<GlobalAgentsFile> {
    let path = c.global_agents_path();
    Ok(tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        Ok(GlobalAgentsFile {
            content: crate::global_agents::read(&path)?,
            path: path.to_string_lossy().into_owned(),
        })
    })
    .await
    .context("Settings task failed")??)
}

#[tauri::command]
pub async fn save_global_agents(
    c: App<'_>,
    content: String,
    expected_content: String,
) -> Reply<()> {
    Ok(c.save_global_agents(content, expected_content).await?)
}

#[tauri::command]
pub async fn get_plugins(c: App<'_>) -> Reply<PluginsOverview> {
    let root = c.root.clone();
    Ok(
        tokio::task::spawn_blocking(move || crate::plugins::overview(&root))
            .await
            .context("Plugin discovery failed")??,
    )
}

#[tauri::command]
pub async fn set_plugin_enabled(c: App<'_>, id: String, enabled: bool) -> Reply<PluginsOverview> {
    let root = c.root.clone();
    let _lock = c.plugin_channel_lock(&id).await;
    let plugin = id.clone();
    let result =
        tokio::task::spawn_blocking(move || crate::plugins::set_enabled(&root, &id, enabled))
            .await
            .context("Plugin settings task failed")??;
    if plugin == plugins::MEMORY_ID {
        c.emit_state_changed(StateChangeScope::Memory, None);
        return Ok(result);
    }
    if plugin != openviking::ID {
        if !enabled {
            c.stop_plugin_channels(&plugin);
        }
        c.emit_state_changed(StateChangeScope::Skills, None);
    }
    c.emit_state_changed(StateChangeScope::Mcp, None);
    Ok(result)
}

#[tauri::command]
pub async fn save_openviking(c: App<'_>, input: openviking::Input) -> Reply<PluginsOverview> {
    let root = c.root.clone();
    let result = tokio::task::spawn_blocking(move || openviking::save(&root, input))
        .await
        .context("OpenViking settings task failed")??;
    c.emit_state_changed(StateChangeScope::Mcp, None);
    Ok(result)
}

#[tauri::command]
pub async fn test_openviking(c: App<'_>, input: openviking::Input) -> Reply<usize> {
    let root = c.root.clone();
    let config = tokio::task::spawn_blocking(move || openviking::test_config(&root, input))
        .await
        .context("OpenViking settings task failed")??;
    let result = c.test_mcp_config(openviking::SERVER, config).await?;
    // Only return the count. A server can reflect request headers in diagnostics.
    match result.status {
        McpConnectionTestStatus::Connected => Ok(result.tools.len()),
        McpConnectionTestStatus::NeedsAuth => {
            Err(anyhow::anyhow!("请检查 OpenViking API Key").into())
        }
        McpConnectionTestStatus::Failed => {
            Err(anyhow::anyhow!("OpenViking 连接失败，请检查地址和 API Key").into())
        }
    }
}

#[tauri::command]
pub async fn get_skills_overview(c: App<'_>) -> Reply<SkillsOverview> {
    let settings = c.skills_settings.clone();
    let result = tokio::task::spawn_blocking(move || settings.get_skills_overview())
        .await
        .context("Settings task failed")??;
    Ok(result)
}

#[tauri::command]
pub async fn read_skill_content(
    c: App<'_>,
    id: String,
    relative_path: Option<String>,
) -> Reply<SkillFileContent> {
    let settings = c.skills_settings.clone();
    let result = tokio::task::spawn_blocking(move || {
        settings.read_skill_content(&id, relative_path.as_deref())
    })
    .await
    .context("Settings task failed")??;
    Ok(result)
}

#[tauri::command]
pub async fn create_skill(c: App<'_>, input: CreateSkillInput) -> Reply<ManagedSkillItem> {
    let settings = c.skills_settings.clone();
    let result = tokio::task::spawn_blocking(move || settings.create_skill(input))
        .await
        .context("Settings task failed")??;
    c.emit_state_changed(StateChangeScope::Skills, None);
    Ok(result)
}

#[tauri::command]
pub async fn update_skill(c: App<'_>, input: UpdateSkillInput) -> Reply<ManagedSkillItem> {
    let settings = c.skills_settings.clone();
    let result = tokio::task::spawn_blocking(move || settings.update_skill(input))
        .await
        .context("Settings task failed")??;
    c.emit_state_changed(StateChangeScope::Skills, None);
    Ok(result)
}

#[tauri::command]
pub async fn delete_skill(c: App<'_>, id: String) -> Reply<bool> {
    let settings = c.skills_settings.clone();
    let result = tokio::task::spawn_blocking(move || settings.delete_skill(&id))
        .await
        .context("Settings task failed")??;
    c.emit_state_changed(StateChangeScope::Skills, None);
    Ok(result)
}

#[tauri::command]
pub async fn set_skill_enabled(c: App<'_>, input: SetSkillEnabledInput) -> Reply<SkillsOverview> {
    let settings = c.skills_settings.clone();
    let result = tokio::task::spawn_blocking(move || settings.set_skill_enabled(input))
        .await
        .context("Settings task failed")??;
    c.emit_state_changed(StateChangeScope::Skills, None);
    Ok(result)
}

#[tauri::command]
pub async fn save_skill_extra_paths(
    c: App<'_>,
    input: SaveSkillPathsInput,
) -> Reply<SkillsOverview> {
    let settings = c.skills_settings.clone();
    let result = tokio::task::spawn_blocking(move || settings.save_skill_extra_paths(input))
        .await
        .context("Settings task failed")??;
    c.emit_state_changed(StateChangeScope::Skills, None);
    Ok(result)
}

#[tauri::command]
pub async fn get_mcp_settings(c: App<'_>) -> Reply<McpSettingsOverview> {
    let settings = c.mcp_settings.clone();
    let result = tokio::task::spawn_blocking(move || settings.get_mcp_settings())
        .await
        .context("Settings task failed")??;
    Ok(result)
}

#[tauri::command]
pub async fn save_mcp_server(c: App<'_>, input: SaveMcpServerInput) -> Reply<McpSettingsOverview> {
    let settings = c.mcp_settings.clone();
    let result = tokio::task::spawn_blocking(move || settings.save_mcp_server(input))
        .await
        .context("Settings task failed")??;
    c.emit_state_changed(StateChangeScope::Mcp, None);
    Ok(result)
}

#[tauri::command]
pub async fn delete_mcp_server(c: App<'_>, name: String) -> Reply<McpSettingsOverview> {
    let settings = c.mcp_settings.clone();
    let result = tokio::task::spawn_blocking(move || settings.delete_mcp_server(&name))
        .await
        .context("Settings task failed")??;
    c.emit_state_changed(StateChangeScope::Mcp, None);
    Ok(result)
}

#[tauri::command]
pub async fn set_mcp_server_enabled(
    c: App<'_>,
    input: SetMcpServerEnabledInput,
) -> Reply<McpSettingsOverview> {
    let settings = c.mcp_settings.clone();
    let result = tokio::task::spawn_blocking(move || settings.set_mcp_server_enabled(input))
        .await
        .context("Settings task failed")??;
    c.emit_state_changed(StateChangeScope::Mcp, None);
    Ok(result)
}

#[tauri::command]
pub async fn import_mcp_json(c: App<'_>, input: ImportMcpJsonInput) -> Reply<McpSettingsOverview> {
    let settings = c.mcp_settings.clone();
    let result = tokio::task::spawn_blocking(move || settings.import_mcp_json(input))
        .await
        .context("Settings task failed")??;
    c.emit_state_changed(StateChangeScope::Mcp, None);
    Ok(result)
}

#[tauri::command]
pub async fn test_mcp_server(
    c: App<'_>,
    input: TestMcpServerInput,
) -> Reply<McpConnectionTestResult> {
    Ok(c.test_mcp_server(input).await?)
}

#[tauri::command]
pub async fn manage_schedules(c: App<'_>, input: Value) -> Reply<Value> {
    Ok(c.manage_schedules(&input)?)
}

#[tauri::command]
pub async fn search_sessions(c: App<'_>, input: Value) -> Reply<Value> {
    let core = c.0.clone();
    Ok(
        tokio::task::spawn_blocking(move || core.search_sessions(&input))
            .await
            .context("search failed")??,
    )
}

#[tauri::command]
pub async fn scoped_memory(c: App<'_>, input: Value) -> Reply<Value> {
    let core = c.0.clone();
    Ok(
        tokio::task::spawn_blocking(move || core.scoped_memory(&input))
            .await
            .context("memory operation failed")??,
    )
}

#[tauri::command]
pub async fn git_operation(c: App<'_>, input: Value) -> Reply<Value> {
    Ok(Box::pin(c.git_operation(&input)).await?)
}

#[tauri::command]
pub async fn save_text_file(c: App<'_>, input: Value) -> Reply<bool> {
    Box::pin(c.save_text(&input)).await?;
    Ok(true)
}

#[tauri::command]
pub async fn write_activity(c: App<'_>, project_id: String) -> Reply<Value> {
    Ok(c.write_activity(&project_id))
}

#[tauri::command]
pub async fn manage_roles(c: App<'_>, input: Value) -> Reply<Value> {
    Ok(crate::roles::manage(&c.root, &input)?)
}

#[tauri::command]
pub async fn background_jobs(c: App<'_>, input: Value) -> Reply<Value> {
    Ok(c.jobs_action(&input, None).await?)
}

#[tauri::command]
pub async fn manage_artifacts(c: App<'_>, input: Value) -> Reply<Value> {
    let core = c.0.clone();
    Ok(tokio::task::spawn_blocking(move || core.artifacts(&input))
        .await
        .context("artifact operation failed")??)
}

#[tauri::command]
pub async fn im_channels(c: App<'_>, input: Value) -> Reply<Value> {
    Ok(c.im_channels(&input).await?)
}

#[tauri::command]
pub async fn watch_writes(c: App<'_>, input: Value) -> Reply<Value> {
    let core = c.0.clone();
    Ok(
        tokio::task::spawn_blocking(move || core.watch_writes(&input))
            .await
            .context("folder watcher failed")??,
    )
}
