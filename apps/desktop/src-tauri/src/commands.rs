use crate::{
    coordinator::Core,
    db::{field, Table::*},
    files,
    models::*,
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
pub async fn get_settings(c: App<'_>) -> Reply<AppSettings> {
    Ok(c.settings.lock().clone())
}
#[tauri::command]
pub async fn update_settings(c: App<'_>, settings: Value) -> Reply<AppSettings> {
    Ok(c.update_settings(&settings)?)
}
#[tauri::command]
pub async fn list_models(c: App<'_>) -> Reply<Vec<ModelCatalogItem>> {
    Ok(c.models().await?)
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
pub async fn delete_project(c: App<'_>, id: String) -> Reply<bool> {
    for s in c.db.list(Sessions, Some(&id))? {
        c.delete_session(field(&s, "id")?).await?;
    }
    let removed = c.db.delete(Projects, &id)?;
    if removed {
        c.memory.remove_project(&id)?
    }
    Ok(removed)
}
#[tauri::command]
pub async fn list_folders(c: App<'_>, project_id: String) -> Reply<Vec<ProjectFolder>> {
    take(json!(c.db.list(Folders, Some(&project_id))?))
}
#[tauri::command]
pub async fn add_folder(c: App<'_>, input: ProjectFolderInput) -> Reply<ProjectFolder> {
    take(c.db.folder(None, &json!(input))?)
}
#[tauri::command]
pub async fn update_folder(c: App<'_>, id: String, input: Value) -> Reply<ProjectFolder> {
    take(c.db.folder(Some(&id), &input)?)
}
#[tauri::command]
pub async fn remove_folder(c: App<'_>, id: String) -> Reply<bool> {
    let Ok(f) = c.folder(&id) else {
        return Ok(false);
    };
    for s in
        c.db.list(Sessions, Some(&f.project_id))?
            .into_iter()
            .filter(|s| s["folderId"] == id)
    {
        c.delete_session(field(&s, "id")?).await?;
    }
    Ok(c.db.delete(Folders, &id)?)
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
    take(json!(c.db.list(Sessions, Some(&project_id))?))
}
#[tauri::command]
pub async fn create_session(c: App<'_>, input: CreateSessionInput) -> Reply<AgentSessionRecord> {
    let s = c.db.session(&json!(input), None)?;
    let id = field(&s, "id")?;
    if let Err(e) = c.open(id).await {
        c.delete_session(id).await?;
        return Err(e.into());
    }
    take(c.db.get(Sessions, id)?)
}
#[tauri::command]
pub async fn delete_session(c: App<'_>, session_id: String) -> Reply<bool> {
    Ok(c.delete_session(&session_id).await?)
}
#[tauri::command]
pub async fn get_session_messages(c: App<'_>, session_id: String) -> Reply<Vec<ChatMessageView>> {
    c.db.get(Sessions, &session_id)?;
    Ok(c.history.messages(&session_id)?)
}
#[tauri::command]
pub async fn send_session_prompt(
    c: App<'_>,
    session_id: String,
    text: String,
    streaming_behavior: Option<String>,
) -> Reply<bool> {
    Ok(c.prompt(&session_id, &text, streaming_behavior.as_deref())
        .await?)
}
#[tauri::command]
pub async fn abort_session(c: App<'_>, session_id: String) -> Reply<bool> {
    Ok(c.abort(&session_id).await?)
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
pub async fn open_terminal(
    c: App<'_>,
    folder_id: String,
    cols: u16,
    rows: u16,
) -> Reply<TerminalSessionInfo> {
    let f = c.folder(&folder_id)?;
    let r = c.remote(&f).await?;
    Ok(c.terminals
        .open(f, r.as_deref(), cols, rows, c.events())
        .await?)
}
#[tauri::command]
pub async fn write_terminal(c: App<'_>, terminal_id: String, data: String) -> Reply<bool> {
    Ok(c.terminals.write(&terminal_id, data).await?)
}
#[tauri::command]
pub async fn resize_terminal(c: App<'_>, terminal_id: String, cols: u16, rows: u16) -> Reply<bool> {
    Ok(c.terminals.resize(&terminal_id, cols, rows).await?)
}
#[tauri::command]
pub async fn close_terminal(c: App<'_>, terminal_id: String) -> Reply<bool> {
    Ok(c.terminals.close(&terminal_id).await?)
}
