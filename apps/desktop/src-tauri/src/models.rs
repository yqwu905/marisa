//! Wire types shared with the desktop and agent runtime.
#![allow(dead_code)]
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
// Declaration order is the approval policy's strictness order.
#[derive(Clone, Debug, Eq, Ord, PartialOrd, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalMode {
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "smart")]
    Smart,
    #[serde(rename = "ask")]
    Ask,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthMethod {
    #[serde(rename = "key")]
    Key,
    #[serde(rename = "password")]
    Password,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProxyMode {
    #[serde(rename = "direct")]
    Direct,
    #[serde(rename = "system")]
    System,
    #[serde(rename = "custom")]
    Custom,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ServerStatus {
    #[serde(rename = "disconnected")]
    Disconnected,
    #[serde(rename = "connecting")]
    Connecting,
    #[serde(rename = "deploying")]
    Deploying,
    #[serde(rename = "connected")]
    Connected,
    #[serde(rename = "error")]
    Error,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshServer {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u64,
    pub username: String,
    pub auth_method: AuthMethod,
    pub private_key_path: Option<String>,
    pub has_stored_secret: bool,
    pub os: Option<String>,
    pub arch: Option<String>,
    pub notes: String,
    pub proxy_enabled: bool,
    pub proxy_bash_enabled: bool,
    pub upstream_proxy_mode: ProxyMode,
    pub upstream_proxy_url: Option<String>,
    pub default_approval_mode: ApprovalMode,
    pub status: ServerStatus,
    pub deployed_agent_version: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshServerPublicInfo {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u64,
    pub username: String,
    pub os: Option<String>,
    pub arch: Option<String>,
    pub notes: String,
    pub proxy_enabled: bool,
    pub proxy_bash_enabled: bool,
    pub status: ServerStatus,
    pub deployed_agent_version: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshServerInput {
    pub name: String,
    pub host: String,
    pub port: u64,
    pub username: String,
    pub auth_method: AuthMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_key_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_bash_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_proxy_mode: Option<ProxyMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_proxy_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_approval_mode: Option<ApprovalMode>,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SshImportConflictStrategy {
    #[default]
    Skip,
    Overwrite,
    Rename,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHostCandidate {
    pub alias: String,
    pub host: String,
    pub port: u64,
    pub username: String,
    pub username_inferred: bool,
    pub auth_method: AuthMethod,
    pub private_key_path: Option<String>,
    pub identity_files: Vec<String>,
    pub source_file: String,
    pub proxy_jump: Option<String>,
    pub proxy_command: Option<String>,
    pub warnings: Vec<String>,
    pub existing_server_id_by_name: Option<String>,
    pub existing_server_name_by_endpoint: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigDiscoveryResult {
    pub config_path: String,
    pub exists: bool,
    pub hosts: Vec<SshConfigHostCandidate>,
    pub warnings: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshServerImportError {
    pub name: String,
    pub reason: String,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSshServersResult {
    pub created: Vec<SshServer>,
    pub updated: Vec<SshServer>,
    pub skipped: Vec<String>,
    pub errors: Vec<SshServerImportError>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshDirectoryCandidate {
    pub name: String,
    pub path: String,
    pub is_symlink: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshPathCompletionResult {
    pub server_id: String,
    pub resolved_home: String,
    pub search_dir: String,
    pub prefix: String,
    pub normalized_input: String,
    pub entries: Vec<SshDirectoryCandidate>,
    pub truncated: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FolderLocationType {
    #[serde(rename = "local")]
    Local,
    #[serde(rename = "ssh")]
    Ssh,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub system_prompt: String,
    pub id: String,
    pub name: String,
    pub description: String,
    pub default_model: Option<String>,
    pub default_approval_mode: ApprovalMode,
    pub created_at: String,
    pub updated_at: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_approval_mode: Option<ApprovalMode>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFolder {
    pub id: String,
    pub project_id: String,
    pub alias: String,
    pub location_type: FolderLocationType,
    pub ssh_server_id: Option<String>,
    pub path: String,
    pub description: String,
    pub created_at: String,
    pub updated_at: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFolderInput {
    pub project_id: String,
    pub alias: String,
    pub location_type: FolderLocationType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_server_id: Option<String>,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExperimentStatus {
    Planned,
    Running,
    Completed,
    Failed,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectExperiment {
    pub id: String,
    pub key: String,
    pub project_id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub status: ExperimentStatus,
    pub conclusion: String,
    pub machine: String,
    pub swan_lab_url: String,
    pub metrics: Map<String, Value>,
    pub created_at: String,
    pub updated_at: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskStatus {
    #[serde(rename = "todo")]
    Todo,
    #[serde(rename = "in_progress")]
    InProgress,
    #[serde(rename = "blocked")]
    Blocked,
    #[serde(rename = "in_review")]
    InReview,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "cancelled")]
    Cancelled,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskPriority {
    #[serde(rename = "low")]
    Low,
    #[serde(rename = "medium")]
    Medium,
    #[serde(rename = "high")]
    High,
    #[serde(rename = "urgent")]
    Urgent,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskNoteAuthor {
    #[serde(rename = "user")]
    User,
    #[serde(rename = "agent")]
    Agent,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskNote {
    pub id: String,
    pub task_id: String,
    pub author: TaskNoteAuthor,
    pub session_id: Option<String>,
    pub content: String,
    pub created_at: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTask {
    pub id: String,
    pub key: String,
    pub project_id: String,
    pub parent_task_id: Option<String>,
    pub title: String,
    pub description: String,
    pub status: TaskStatus,
    pub priority: TaskPriority,
    pub blocked_by: Vec<String>,
    pub folder_ids: Vec<String>,
    pub session_ids: Vec<String>,
    #[serde(default)]
    pub mentioned_session_ids: Vec<String>,
    #[serde(default)]
    pub updated_session_ids: Vec<String>,
    pub notes: Vec<TaskNote>,
    pub created_at: String,
    pub updated_at: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskInput {
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_task_id: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<TaskStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<TaskPriority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_by: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_ids: Option<Vec<String>>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskInputAppendNote {
    pub author: TaskNoteAuthor,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub content: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<TaskStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<TaskPriority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_by: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub append_note: Option<UpdateTaskInputAppendNote>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionScope {
    #[serde(rename = "project")]
    Project,
    #[serde(rename = "folder")]
    Folder,
    #[serde(rename = "subagent")]
    Subagent,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionStatus {
    #[serde(rename = "idle")]
    Idle,
    #[serde(rename = "starting")]
    Starting,
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "waiting_approval")]
    WaitingApproval,
    #[serde(rename = "waiting_input")]
    WaitingInput,
    Paused,
    #[serde(rename = "error")]
    Error,
    #[serde(rename = "closed")]
    Closed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionTitleSource {
    Default,
    Auto,
    User,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<crate::roles::Role>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_kind: Option<SessionKind>,
    pub id: String,
    pub project_id: String,
    pub scope: SessionScope,
    pub folder_id: Option<String>,
    pub parent_session_id: Option<String>,
    pub linked_task_id: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_source: Option<SessionTitleSource>,
    pub model: Option<String>,
    pub thinking_level: Option<String>,
    pub approval_mode: ApprovalMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_approval_mode: Option<ApprovalMode>,
    pub status: SessionStatus,
    pub node_host: String,
    pub created_at: String,
    pub updated_at: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CreateSessionInputScope {
    #[serde(rename = "project")]
    Project,
    #[serde(rename = "folder")]
    Folder,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteCascadeResult {
    pub deleted: bool,
    pub deleted_session_ids: Vec<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkSessionInput {
    pub source_session_id: String,
    pub message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_name: Option<String>,
    pub project_id: String,
    pub scope: CreateSessionInputScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linked_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_mode: Option<ApprovalMode>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryFileEntry {
    pub path: String,
    pub size_bytes: u64,
    pub updated_at: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalRequestSource {
    #[serde(rename = "smart_escalated")]
    SmartEscalated,
    #[serde(rename = "ask_mode")]
    AskMode,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AskUserQuestionAnswerKind {
    Option,
    Custom,
    Multi,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodoStatus {
    Pending,
    InProgress,
    Completed,
    Deleted,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodoAction {
    Create,
    Update,
    List,
    Get,
    Delete,
    Clear,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskUserQuestionOption {
    pub label: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskUserQuestionItem {
    pub question: String,
    pub header: String,
    pub options: Vec<AskUserQuestionOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multi_select: Option<bool>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskUserQuestionRequest {
    pub id: String,
    pub session_id: String,
    pub root_session_id: String,
    pub tool_call_id: String,
    pub cwd: String,
    pub node_host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_alias: Option<String>,
    pub questions: Vec<AskUserQuestionItem>,
    pub created_at: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskUserQuestionAnswer {
    pub question_index: usize,
    pub question: String,
    pub kind: AskUserQuestionAnswerKind,
    pub answer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskUserQuestionResponse {
    pub request_id: String,
    pub answers: Vec<AskUserQuestionAnswer>,
    pub cancelled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unanswered: Option<Vec<usize>>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    pub id: u64,
    pub subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_form: Option<String>,
    pub status: TodoStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_by: Option<Vec<u64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTodoState {
    pub tasks: Vec<TodoItem>,
    pub next_id: u64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentSummaryRecord {
    pub sub_session: AgentSessionRecord,
    pub folder_alias: String,
    pub depth: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_summary: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_fingerprint: Option<String>,
    pub id: String,
    pub session_id: String,
    pub root_session_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
    pub args: Map<String, Value>,
    pub cwd: String,
    pub node_host: String,
    pub source: ApprovalRequestSource,
    pub risk_summary: Option<String>,
    pub created_at: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecision {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_by_user: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recheck: Option<bool>,
    pub request_id: String,
    pub approved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChatToolCallViewStatus {
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "error")]
    Error,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatToolCallView {
    pub tool_call_id: String,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
    pub args: Map<String, Value>,
    pub status: ChatToolCallViewStatus,
    pub output: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
}
#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageCounts {
    #[serde(deserialize_with = "crate::token_usage::deserialize_count")]
    pub input_tokens: i64,
    #[serde(deserialize_with = "crate::token_usage::deserialize_count")]
    pub output_tokens: i64,
    #[serde(deserialize_with = "crate::token_usage::deserialize_count")]
    pub cache_read_tokens: i64,
    #[serde(deserialize_with = "crate::token_usage::deserialize_count")]
    pub cache_write_tokens: i64,
    #[serde(deserialize_with = "crate::token_usage::deserialize_count")]
    pub reasoning_tokens: i64,
    #[serde(deserialize_with = "crate::token_usage::deserialize_count")]
    pub total_tokens: i64,
    pub cost_usd: f64,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageTokenUsage {
    #[serde(flatten)]
    pub counts: TokenUsageCounts,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub duration_ms: Option<i64>,
    pub ttft_ms: Option<i64>,
    pub generation_duration_ms: Option<i64>,
    pub output_tokens_per_sec: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenStatsBreakdownItem {
    #[serde(flatten)]
    pub counts: TokenUsageCounts,
    pub key: String,
    pub label: String,
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_host: Option<String>,
    pub event_count: i64,
    pub session_count: i64,
    pub avg_output_tokens_per_sec: Option<f64>,
    pub share_percent: f64,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenStatsTimeBucket {
    #[serde(flatten)]
    pub counts: TokenUsageCounts,
    pub bucket_start: String,
    pub label: String,
    pub event_count: i64,
    pub avg_output_tokens_per_sec: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionContextUsage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_seq: Option<i64>,
    #[serde(default, skip_serializing)]
    pub input_signature: Option<String>,
    pub used_tokens: Option<i64>,
    pub context_window: Option<i64>,
    pub system_prompt_tokens: Option<i64>,
    pub tool_definitions_tokens: Option<i64>,
    pub conversation_tokens: Option<i64>,
    pub model: Option<String>,
    pub is_estimated: bool,
    pub updated_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTokenStats {
    pub session_id: String,
    pub direct: TokenUsageCounts,
    pub subagents: TokenUsageCounts,
    pub total: TokenUsageCounts,
    pub direct_response_count: i64,
    pub subagent_response_count: i64,
    pub total_response_count: i64,
    pub avg_output_tokens_per_sec: Option<f64>,
    pub last_output_tokens_per_sec: Option<f64>,
    pub peak_output_tokens_per_sec: Option<f64>,
    pub avg_ttft_ms: Option<f64>,
    pub total_duration_ms: i64,
    #[serde(default)]
    pub model_duration_ms: i64,
    #[serde(default)]
    pub tool_duration_ms: i64,
    #[serde(default)]
    pub context_usage: Option<SessionContextUsage>,
    pub by_model: Vec<TokenStatsBreakdownItem>,
    pub last_updated_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalTokenStatsQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub granularity: Option<TokenStatsTimeGranularity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub utc_offset_minutes: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenStatsFilterOption {
    pub value: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalTokenStatsFilterOptions {
    pub projects: Vec<TokenStatsFilterOption>,
    pub models: Vec<TokenStatsFilterOption>,
    pub folders: Vec<TokenStatsFilterOption>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalTokenStatsSummary {
    #[serde(flatten)]
    pub counts: TokenUsageCounts,
    pub event_count: i64,
    pub session_count: i64,
    pub project_count: i64,
    pub model_count: i64,
    pub folder_count: i64,
    pub avg_output_tokens_per_sec: Option<f64>,
    pub avg_ttft_ms: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalTokenStatsResponse {
    pub summary: GlobalTokenStatsSummary,
    pub granularity: TokenStatsTimeGranularity,
    pub by_project: Vec<TokenStatsBreakdownItem>,
    pub by_model: Vec<TokenStatsBreakdownItem>,
    pub by_folder: Vec<TokenStatsBreakdownItem>,
    pub timeline: Vec<TokenStatsTimeBucket>,
    pub filter_options: GlobalTokenStatsFilterOptions,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageUpdatedEvent {
    pub session_id: String,
    pub root_session_id: String,
    pub project_id: String,
    pub folder_id: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TokenStatsTimeGranularity {
    Hour,
    #[default]
    Day,
    Month,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChatMessageViewRole {
    #[serde(rename = "user")]
    User,
    #[serde(rename = "assistant")]
    Assistant,
    #[serde(rename = "system")]
    System,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageView {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<PromptImage>,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_id: Option<String>,
    pub role: ChatMessageViewRole,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ChatToolCallView>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<MessageTokenUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    pub timestamp: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionEventPayloadRole {
    #[serde(rename = "user")]
    User,
    #[serde(rename = "assistant")]
    Assistant,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnOutcome {
    Completed,
    Failed,
    Aborted,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(tag = "kind", rename_all_fields = "camelCase")]
pub enum SessionEventPayload {
    #[serde(rename = "context_updated")]
    ContextUpdated {
        #[serde(rename = "contextUsage")]
        context_usage: SessionContextUsage,
        #[serde(rename = "contextSeq", default, skip_serializing)]
        context_seq: Option<u64>,
    },
    #[serde(rename = "status_changed")]
    StatusChanged {
        status: SessionStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outcome: Option<TurnOutcome>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    #[serde(rename = "message_start")]
    MessageStart {
        message_id: String,
        role: SessionEventPayloadRole,
    },
    #[serde(rename = "text_delta")]
    TextDelta { message_id: String, delta: String },
    #[serde(rename = "thinking_delta")]
    ThinkingDelta { message_id: String, delta: String },
    #[serde(rename = "usage_progress")]
    UsageProgress {
        message_id: String,
        output_tokens: i64,
        elapsed_ms: i64,
        output_tokens_per_sec: Option<f64>,
        estimated: bool,
    },
    #[serde(rename = "message_end")]
    MessageEnd {
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<PromptImage>,
        message_id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thinking: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<MessageTokenUsage>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        entry_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        assistant_timestamp_ms: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stop_reason: Option<String>,
    },
    #[serde(rename = "message_persisted")]
    MessagePersisted {
        message_id: String,
        entry_id: String,
    },
    #[serde(rename = "tool_start")]
    ToolStart {
        tool_call_id: String,
        tool_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        intent: Option<String>,
        args: Map<String, Value>,
    },
    #[serde(rename = "tool_update")]
    ToolUpdate {
        tool_call_id: String,
        output_delta: String,
    },
    #[serde(rename = "tool_end")]
    ToolEnd {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<i64>,
        tool_call_id: String,
        tool_name: String,
        output: String,
        is_error: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diff: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        patch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        details: Option<Value>,
    },
    #[serde(rename = "subagent_spawned")]
    SubagentSpawned {
        sub_session: AgentSessionRecord,
        folder_alias: String,
        prompt: String,
    },
    #[serde(rename = "subagent_completed")]
    SubagentCompleted {
        sub_session_id: String,
        folder_alias: String,
        summary: String,
        is_error: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        paused: Option<bool>,
    },
    #[serde(rename = "subagent_updated")]
    SubagentUpdated {
        sub_session: AgentSessionRecord,
        folder_alias: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        is_error: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        steer_text: Option<String>,
    },
    #[serde(rename = "question_required")]
    QuestionRequired { request: AskUserQuestionRequest },
    #[serde(rename = "question_resolved")]
    QuestionResolved {
        request_id: String,
        cancelled: bool,
        answers: Vec<AskUserQuestionAnswer>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        global_note: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unanswered: Option<Vec<usize>>,
    },
    #[serde(rename = "todo_updated")]
    TodoUpdated {
        tasks: Vec<TodoItem>,
        next_id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        action: Option<TodoAction>,
    },
    #[serde(rename = "title_updated")]
    TitleUpdated {
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title_source: Option<SessionTitleSource>,
    },
    #[serde(rename = "approval_required")]
    ApprovalRequired { request: ApprovalRequest },
    #[serde(rename = "approval_resolved")]
    ApprovalResolved {
        request_id: String,
        approved: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    #[serde(rename = "turn_end")]
    TurnEnd {},
    #[serde(rename = "agent_end")]
    AgentEnd {},
    #[serde(rename = "error")]
    Error { message: String },
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStreamEvent {
    pub session_id: String,
    pub root_session_id: String,
    pub timestamp: String,
    pub payload: SessionEventPayload,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub modified_at: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContentPreview {
    pub path: String,
    pub content: String,
    pub truncated: bool,
    pub size_bytes: u64,
    pub is_binary: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub id: String,
    pub folder_id: String,
    pub location_type: FolderLocationType,
    pub node_host: String,
    pub cwd: String,
    pub cols: u64,
    pub rows: u64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutputEvent {
    pub terminal_id: String,
    pub data: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<i64>,
    pub provider: String,
    pub id: String,
    pub full_id: String,
    pub name: String,
    pub has_auth: bool,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeMode {
    Dark,
    Light,
    System,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SidebarProjectMode {
    Single,
    All,
}

pub fn default_theme_mode() -> ThemeMode {
    ThemeMode::Dark
}

pub fn default_sidebar_project_mode() -> SidebarProjectMode {
    SidebarProjectMode::All
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WebSearchProvider {
    You,
    Exa,
    Parallel,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default)]
    pub web_search_provider: Option<WebSearchProvider>,
    #[serde(default)]
    pub web_host_enabled: bool,
    #[serde(default = "default_web_host_listen_addr")]
    pub web_host_listen_addr: String,
    #[serde(default = "default_web_host_port")]
    pub web_host_port: u16,
    pub default_upstream_proxy_mode: ProxyMode,
    pub default_upstream_proxy_url: Option<String>,
    #[serde(default)]
    pub proxy_no_proxy: String,
    #[serde(default = "default_true")]
    pub verify_ssl: bool,
    pub default_approval_mode: ApprovalMode,
    pub smart_approval_model: Option<String>,
    pub sidecar_idle_timeout_sec: u64,
    #[serde(default = "default_auto_check_updates")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub include_prerelease_updates: bool,
    #[serde(default = "default_theme_mode")]
    pub theme_mode: ThemeMode,
    #[serde(default = "default_sidebar_project_mode")]
    pub sidebar_project_mode: SidebarProjectMode,
    #[serde(default = "default_true")]
    pub notify_on_approval: bool,
    #[serde(default = "default_true")]
    pub notify_on_completion: bool,
}
fn default_true() -> bool {
    true
}
pub fn default_auto_check_updates() -> bool {
    true
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateStatus {
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Verifying,
    Ready,
    Installing,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateInstallKind {
    WindowsNsis,
    WindowsMsi,
    MacosDmg,
    LinuxAppimage,
    LinuxDeb,
    Manual,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAssetInfo {
    pub name: String,
    pub download_url: String,
    pub size_bytes: u64,
    pub sha256: Option<String>,
    pub install_kind: UpdateInstallKind,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateReleaseInfo {
    pub tag_name: String,
    pub version: String,
    pub name: String,
    pub notes: String,
    pub html_url: String,
    pub published_at: Option<String>,
    pub prerelease: bool,
    pub asset: Option<UpdateAssetInfo>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    pub revision: u64,
    pub status: UpdateStatus,
    pub current_version: String,
    pub repository: String,
    pub last_checked_at: Option<String>,
    pub release: Option<UpdateReleaseInfo>,
    pub progress: Option<UpdateDownloadProgress>,
    pub downloaded_path: Option<String>,
    pub sha256_verified: bool,
    pub can_auto_install: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallUpdateResult {
    pub started: bool,
    pub will_restart: bool,
    pub blocked_by_active_work: bool,
    pub active_work_count: u64,
    pub blocked_by_other_instance: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    pub id: Value,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonRpcNotification {
    pub jsonrpc: String,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonRpcSuccess {
    pub jsonrpc: String,
    pub id: Value,
    pub result: Value,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonRpcErrorObject {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonRpcFailure {
    pub jsonrpc: String,
    pub id: Value,
    pub error: JsonRpcErrorObject,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProxyConfig {
    pub http_proxy_url: Option<String>,
    pub proxy_bash_enabled: bool,
    pub llm_gateway_url: Option<String>,
    pub llm_gateway_token: Option<String>,
    /// Loopback forward proxy for the runtime's own HTTP (web search, MCP servers).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetch_proxy_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available_models: Option<Vec<ModelCatalogItem>>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerBashTargetInfo {
    pub target_fingerprint: String,
    pub node_host: String,
    pub server_name: Option<String>,
    pub folder_alias: Option<String>,
    pub cwd: String,
    pub effective_approval_mode: ApprovalMode,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerBashResult {
    pub node_host: String,
    pub server_name: Option<String>,
    pub folder_alias: Option<String>,
    pub cwd: String,
    pub exit_code: Option<i64>,
    pub output: String,
    pub truncated: bool,
    pub timed_out: bool,
    pub duration_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInitContext {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servers: Option<Vec<SshServerPublicInfo>>,
    pub project: Project,
    pub folders: Vec<ProjectFolder>,
    pub current_folder: Option<ProjectFolder>,
    pub linked_task: Option<ProjectTask>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_index_content: Option<String>,
    #[serde(default)]
    pub experiments_enabled: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatusEvent {
    pub server_id: String,
    pub status: ServerStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deployed_agent_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskUpdatedEvent {
    pub project_id: String,
    pub task: ProjectTask,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryUpdatedEvent {
    pub project_id: String,
    pub path: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalClosedEvent {
    pub terminal_id: String,
    pub exit_code: Option<u64>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitFileStatus {
    Modified,
    Added,
    Deleted,
    Renamed,
    Copied,
    Untracked,
    Conflicted,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionKind {
    Standard,
    SideChat,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffFileEntry {
    pub path: String,
    pub old_path: Option<String>,
    pub status: GitFileStatus,
    pub staged: bool,
    pub unstaged: bool,
    pub additions: u64,
    pub deletions: u64,
    pub is_binary: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffSummary {
    pub folder_id: String,
    pub is_git_repo: bool,
    pub branch: Option<String>,
    pub head_short_sha: Option<String>,
    pub dirty_count: usize,
    pub total_additions: u64,
    pub total_deletions: u64,
    pub files: Vec<GitDiffFileEntry>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileDiff {
    pub folder_id: String,
    pub path: String,
    pub status: GitFileStatus,
    pub diff: String,
    pub truncated: bool,
    pub is_binary: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSideChatInput {
    pub parent_session_id: String,
    pub title: Option<String>,
    pub model: Option<String>,
    pub thinking_level: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspacePathSearchKind {
    #[default]
    All,
    File,
    Folder,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePathCandidate {
    pub folder_id: String,
    pub folder_alias: String,
    pub location_type: FolderLocationType,
    pub path: String,
    pub name: String,
    pub is_dir: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePathSearchResult {
    pub items: Vec<WorkspacePathCandidate>,
    pub truncated: bool,
    pub skipped_disconnected_folders: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkillScope {
    Folder,
    Project,
    User,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillCatalogItem {
    pub id: String,
    pub name: String,
    pub description: String,
    pub scope: SkillScope,
    pub folder_id: Option<String>,
    pub folder_alias: Option<String>,
    pub file_path: String,
    pub base_dir: String,
    pub node_host: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PromptReference {
    File {
        folder_id: String,
        folder_alias: String,
        path: String,
    },
    Folder {
        folder_id: String,
        folder_alias: String,
        path: String,
    },
    Session {
        session_id: String,
        title: String,
    },
    Task {
        task_id: String,
        key: String,
        title: String,
    },
    Experiment {
        experiment_id: String,
        key: String,
        title: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptSkillInvocation {
    pub id: Option<String>,
    pub name: String,
}

pub fn default_web_host_listen_addr() -> String {
    "127.0.0.1".into()
}
pub fn default_web_host_port() -> u16 {
    14200
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebHostStatus {
    pub enabled: bool,
    pub running: bool,
    pub listen_addr: String,
    pub port: u16,
    pub bound_addr: Option<String>,
    pub urls: Vec<String>,
    pub has_password: bool,
    pub connected_clients: usize,
    pub last_error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateWebHostConfigInput {
    pub enabled: bool,
    pub listen_addr: String,
    pub port: u16,
    #[serde(default)]
    pub password: Option<String>,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StateChangeScope {
    Projects,
    Folders,
    Sessions,
    Servers,
    Tasks,
    Experiments,
    Settings,
    Models,
    Skills,
    Mcp,
    Memory,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateChangedEvent {
    pub scope: StateChangeScope,
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillSourceKind {
    Marisa,
    Pi,
    Agents,
    Claude,
    PiSettings,
    Custom,
    Plugin,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillPathSource {
    Marisa,
    PiSettings,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpTransportType {
    Stdio,
    Http,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpExposure {
    Direct,
    Deferred,
    Codemode,
    Hidden,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpProtocolVersion {
    Auto,
    #[serde(rename = "2026-07-28")]
    V20260728,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpImportMode {
    Merge,
    Replace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpConnectionTestStatus {
    Connected,
    NeedsAuth,
    Failed,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSkillItem {
    pub id: String,
    pub name: String,
    pub description: String,
    pub source: SkillSourceKind,
    pub file_path: String,
    pub base_dir: String,
    pub enabled: bool,
    pub disable_model_invocation: bool,
    pub editable: bool,
    pub deletable: bool,
    pub supporting_files: Vec<String>,
    pub shadowed_by: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDiagnostic {
    pub file_path: String,
    pub source: SkillSourceKind,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillCustomPathEntry {
    pub path: String,
    pub resolved_path: String,
    pub exists: bool,
    pub source: SkillPathSource,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillsOverview {
    pub marisa_skills_dir: String,
    pub pi_skills_dir: Option<String>,
    pub skills: Vec<ManagedSkillItem>,
    pub extra_paths: Vec<SkillCustomPathEntry>,
    pub diagnostics: Vec<SkillDiagnostic>,
}

#[derive(Serialize)]
pub struct GlobalAgentsFile {
    pub path: String,
    pub content: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillFileContent {
    pub id: String,
    pub file_path: String,
    pub content: String,
    pub editable: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSkillInput {
    pub name: String,
    pub description: String,
    pub body: String,
    #[serde(default)]
    pub disable_model_invocation: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSkillInput {
    pub id: String,
    pub content: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSkillEnabledInput {
    pub id: String,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSkillPathsInput {
    pub extra_paths: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerEntryConfig {
    pub name: String,
    pub transport: McpTransportType,
    pub enabled: bool,
    pub exposure: McpExposure,
    pub description: Option<String>,
    pub timeout: Option<f64>,
    pub protocol: Option<McpProtocolVersion>,
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
    pub url: Option<String>,
    #[serde(default)]
    pub headers: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    #[serde(rename = "hasOAuth")]
    pub has_oauth: bool,
    pub auth_provider: Option<String>,
    #[serde(default)]
    pub tool_exposure_count: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSettingsOverview {
    pub config_path: String,
    pub exists: bool,
    pub servers: Vec<McpServerEntryConfig>,
    pub errors: Vec<String>,
    pub raw_json: String,
    pub revision: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveMcpServerInput {
    #[serde(default)]
    pub allow_cross_origin_headers: bool,
    pub original_name: Option<String>,
    pub name: String,
    pub transport: McpTransportType,
    pub enabled: bool,
    pub exposure: McpExposure,
    pub description: Option<String>,
    pub timeout: Option<f64>,
    pub protocol: Option<McpProtocolVersion>,
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
    pub url: Option<String>,
    #[serde(default)]
    pub headers: std::collections::BTreeMap<String, String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetMcpServerEnabledInput {
    pub name: String,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportMcpJsonInput {
    #[serde(default)]
    pub allow_cross_origin_headers: bool,
    #[serde(default)]
    pub expected_revision: Option<String>,
    pub json: String,
    pub mode: McpImportMode,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolSummary {
    pub name: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only_hint: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destructive_hint: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idempotent_hint: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open_world_hint: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConnectionTestResult {
    pub name: String,
    pub status: McpConnectionTestStatus,
    pub tools: Vec<McpToolSummary>,
    pub has_resources: bool,
    pub instructions: Option<String>,
    pub error: Option<String>,
    pub stderr_tail: Option<String>,
    pub duration_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestMcpServerInput {
    pub name: String,
    pub server: Option<SaveMcpServerInput>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSkillEntry {
    pub source_root: String,
    pub body: String,
    pub name: String,
    pub description: String,
    pub file_path: String,
    pub base_dir: String,
    pub disable_model_invocation: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSkillsConfig {
    pub skills: Vec<SessionSkillEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMcpSource {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin_id: Option<String>,
    pub base_dir: std::path::PathBuf,
    pub mcp_servers: serde_json::Map<String, serde_json::Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMcpConfig {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plugin_sources: Vec<PluginMcpSource>,
    pub config_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PromptImage {
    pub r#type: String,
    pub mime_type: String,
    pub data: String,
}

pub fn validate_images(images: &[PromptImage]) -> anyhow::Result<()> {
    use base64::Engine;
    anyhow::ensure!(
        images.len() <= 8 && images.iter().map(|i| i.data.len()).sum::<usize>() <= 10 * 1024 * 1024,
        "最多 8 张图片，编码后不超过 10 MiB"
    );
    for img in images {
        let bytes = base64::engine::general_purpose::STANDARD.decode(&img.data)?;
        anyhow::ensure!(
            img.r#type == "image"
                && match img.mime_type.as_str() {
                    "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                    "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
                    "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
                    "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
                    _ => false,
                },
            "invalid image"
        );
    }
    Ok(())
}

#[test]
fn image_signatures_types_and_count_are_checked() {
    let mut image = PromptImage {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: "iVBORw0KGgo=".into(),
    };
    assert!(validate_images(&[image.clone()]).is_ok());
    assert!(validate_images(&vec![image.clone(); 9]).is_err());
    image.mime_type = "image/jpeg".into();
    assert!(validate_images(&[image.clone()]).is_err());
    image.data = "bad".into();
    assert!(validate_images(&[image]).is_err());
}
