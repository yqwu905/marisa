#[cfg(target_os = "macos")]
mod macos;

use crate::{
    db::{Db, Table::Sessions},
    models::{ApprovalRequest, AskUserQuestionRequest},
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use tauri::{AppHandle, Emitter, Manager, UserAttentionType};
use tauri_plugin_notification::NotificationExt;

const CLICKED: &str = "marisa://notification-clicked";

pub type Notify = Arc<dyn Fn(DesktopNotification) + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DesktopNotificationKind {
    ApprovalRequired,
    QuestionRequired,
    SessionCompleted,
    SessionFailed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationTarget {
    pub project_id: String,
    pub session_id: String,
}

impl NotificationTarget {
    fn from_ids(project_id: &str, session_id: &str) -> Option<Self> {
        if project_id.trim().is_empty() || session_id.trim().is_empty() {
            return None;
        }
        Some(Self {
            project_id: project_id.into(),
            session_id: session_id.into(),
        })
    }

    #[cfg(any(not(target_os = "macos"), test))]
    fn from_extra(action: &str, extra: &std::collections::HashMap<String, Value>) -> Option<Self> {
        if action != "tap" {
            return None;
        }
        Self::from_ids(
            extra.get("projectId")?.as_str()?,
            extra.get("sessionId")?.as_str()?,
        )
    }

    pub fn is_current(&self, db: &Db) -> bool {
        db.get(Sessions, &self.session_id).is_ok_and(|session| {
            session["scope"] != "subagent" && session["projectId"] == self.project_id
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationClick {
    id: u64,
    #[serde(flatten)]
    pub target: NotificationTarget,
}

#[derive(Default)]
pub struct PendingNotificationClick(Mutex<Option<NotificationClick>>);

impl PendingNotificationClick {
    fn store(&self, target: NotificationTarget) -> NotificationClick {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        let mut pending = self.0.lock();
        let click = NotificationClick {
            id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
            target,
        };
        *pending = Some(click.clone());
        click
    }

    pub fn ack(&self, id: u64) -> bool {
        self.0.lock().take_if(|click| click.id <= id).is_some()
    }

    pub fn current(&self) -> Option<NotificationClick> {
        self.0.lock().clone()
    }

    #[cfg(test)]
    pub fn peek(&self, db: &Db) -> Option<NotificationClick> {
        let mut pending = self.0.lock();
        pending.take_if(|click| !click.target.is_current(db));
        pending.clone()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopNotification {
    pub kind: DesktopNotificationKind,
    pub body: String,
    pub target: NotificationTarget,
}

impl DesktopNotification {
    fn new(
        kind: DesktopNotificationKind,
        session: &Value,
        root: &str,
        detail: &str,
    ) -> Option<Self> {
        let title = compact(session["title"].as_str().unwrap_or_default(), 54);
        let title = if title.is_empty() { "对话" } else { &title };
        let body = if detail.is_empty() {
            title.to_owned()
        } else {
            format!("{title} · {detail}")
        };
        Some(Self {
            kind,
            body,
            target: NotificationTarget {
                project_id: session["projectId"].as_str()?.into(),
                session_id: root.into(),
            },
        })
    }

    pub fn approval(session: &Value, request: &ApprovalRequest) -> Option<Self> {
        let tool = compact(&request.tool_name, 32);
        let intent = compact(request.intent.as_deref().unwrap_or_default(), 100);
        let summary = if intent.is_empty() {
            compact(request.risk_summary.as_deref().unwrap_or_default(), 100)
        } else {
            intent
        };
        let detail = if summary.is_empty() || tool.is_empty() {
            format!("{tool}{summary}")
        } else {
            format!("{tool} · {summary}")
        };
        Self::new(
            DesktopNotificationKind::ApprovalRequired,
            session,
            &request.root_session_id,
            &detail,
        )
    }

    pub fn question(session: &Value, request: &AskUserQuestionRequest) -> Option<Self> {
        let detail = request
            .questions
            .first()
            .map(|question| {
                let header = compact(&question.header, 100);
                if header.is_empty() {
                    compact(&question.question, 100)
                } else {
                    header
                }
            })
            .unwrap_or_default();
        Self::new(
            DesktopNotificationKind::QuestionRequired,
            session,
            &request.root_session_id,
            &detail,
        )
    }

    pub fn settled(session: &Value, failed: bool, error: Option<&str>) -> Option<Self> {
        if session["scope"] == "subagent" {
            return None;
        }
        let (kind, detail) = if failed {
            (
                DesktopNotificationKind::SessionFailed,
                compact(error.unwrap_or_default(), 100),
            )
        } else {
            (DesktopNotificationKind::SessionCompleted, String::new())
        };
        Self::new(kind, session, session["id"].as_str()?, &detail)
    }

    pub fn title(&self) -> &'static str {
        match self.kind {
            DesktopNotificationKind::ApprovalRequired => "需要审批",
            DesktopNotificationKind::QuestionRequired => "需要确认",
            DesktopNotificationKind::SessionCompleted => "对话已完成",
            DesktopNotificationKind::SessionFailed => "对话出错",
        }
    }
}

pub fn compact(text: &str, limit: usize) -> String {
    let mut chars = text
        .split_whitespace()
        .enumerate()
        .flat_map(|(index, word)| (index > 0).then_some(' ').into_iter().chain(word.chars()));
    let mut output: String = chars.by_ref().take(limit).collect();
    if limit > 0 && chars.next().is_some() {
        output.pop();
        output.truncate(output.trim_end().len());
        output.push('…');
    }
    output
}

fn needs_attention(focused: bool, minimized: bool, visible: bool) -> bool {
    !focused || minimized || !visible
}

fn warn_result<T, E: std::fmt::Display>(result: Result<T, E>, operation: &str) {
    if let Err(error) = result {
        log::warn!("Could not {operation}: {error}");
    }
}

fn unfocused_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    let Some(window) = app.get_webview_window("main") else {
        log::warn!("Could not show notification: main window missing");
        return None;
    };
    let query = |result: tauri::Result<bool>, fallback, operation| {
        result.unwrap_or_else(|error| {
            warn_result(Err::<(), _>(error), operation);
            fallback
        })
    };
    needs_attention(
        query(window.is_focused(), false, "read main window focus"),
        query(
            window.is_minimized(),
            false,
            "read main window minimized state",
        ),
        query(window.is_visible(), true, "read main window visibility"),
    )
    .then_some(window)
}

pub fn desktop_notifier(app: AppHandle) -> Notify {
    Arc::new(move |notification| {
        let handle = app.clone();
        warn_result(
            app.run_on_main_thread(move || {
                if let Some(window) = unfocused_window(&handle) {
                    warn_result(
                        window.request_user_attention(Some(UserAttentionType::Informational)),
                        "request user attention",
                    );
                    show(handle, notification);
                }
            }),
            "dispatch desktop notification",
        );
    })
}

fn show_plugin_notification(app: &AppHandle, notification: &DesktopNotification) {
    warn_result(
        app.notification()
            .builder()
            .title(notification.title())
            .body(&notification.body)
            .extra("projectId", &notification.target.project_id)
            .extra("sessionId", &notification.target.session_id)
            .show(),
        "show desktop notification",
    );
}

#[cfg(not(target_os = "macos"))]
fn show(app: AppHandle, notification: DesktopNotification) {
    show_plugin_notification(&app, &notification);
}

#[cfg(target_os = "macos")]
fn show(app: AppHandle, notification: DesktopNotification) {
    if app
        .try_state::<objc2::rc::Retained<macos::NotificationDelegate>>()
        .is_some()
    {
        macos::show(app, notification);
    } else {
        // The native notification center requires a bundle. Use the plugin's
        // fire-and-forget path for unbundled development builds.
        show_plugin_notification(&app, &notification);
    }
}

#[cfg(target_os = "macos")]
pub fn register_clicks(app: &AppHandle) {
    macos::register_clicks(app);
}

#[cfg(not(target_os = "macos"))]
pub fn register_clicks(app: &AppHandle) {
    let handle = app.clone();
    warn_result(
        app.notification().on_action(move |action| {
            let target = action
                .notification()
                .and_then(|data| NotificationTarget::from_extra(action.action_id(), data.extra()));
            if let Some(target) = target {
                dispatch_click(&handle, target);
            }
        }),
        "register notification click handler",
    );
}

fn dispatch_click(app: &AppHandle, target: NotificationTarget) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if !handle
            .state::<crate::daemon::Client>()
            .valid_target(&target)
            .await
            .unwrap_or(false)
        {
            return;
        }
        let app = handle.clone();
        warn_result(
            handle.run_on_main_thread(move || {
                if let Some(window) = app.get_webview_window("main") {
                    warn_result(window.unminimize(), "unminimize main window");
                    warn_result(window.show(), "show main window");
                    warn_result(window.set_focus(), "focus main window");
                }
                let click = app.state::<PendingNotificationClick>().store(target);
                warn_result(app.emit(CLICKED, click), "emit notification click");
            }),
            "dispatch notification click",
        );
    });
}

pub fn clear_attention(window: &tauri::Window) {
    warn_result(window.request_user_attention(None), "clear user attention");
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashMap;

    #[test]
    fn acknowledging_a_click_preserves_newer_clicks() {
        let pending = PendingNotificationClick::default();
        let target = NotificationTarget::from_ids("project", "session").unwrap();
        let first = pending.store(target.clone());
        assert!(pending.ack(first.id));
        assert!(!pending.ack(first.id));
        let next = pending.store(target);
        assert!(!pending.ack(first.id));
        assert!(pending.ack(next.id + 1));
        assert!(!pending.ack(next.id));
    }

    #[test]
    fn gates_attention_on_main_window_state() {
        assert!(!needs_attention(true, false, true));
        assert!(needs_attention(false, false, true));
        assert!(needs_attention(true, true, true));
        assert!(needs_attention(true, false, false));
    }

    #[test]
    fn compacts_and_truncates_at_unicode_boundaries() {
        assert_eq!(compact(" \t审批　🙂 \r\n请求  ", 12), "审批 🙂 请求");
        assert_eq!(compact("审批🙂请求", 4), "审批🙂…");
        assert_eq!(compact("审批　请求", 4), "审批…");
        assert_eq!(compact("审批", 2), "审批");
        assert_eq!(compact("审批", 1), "…");
        assert_eq!(compact("审批", 0), "");
        assert_eq!(compact(" \n 　", 5), "");
    }

    #[test]
    fn extracts_only_valid_tap_payloads() {
        let mut extra = HashMap::from([
            ("projectId".into(), json!("project")),
            ("sessionId".into(), json!("root")),
        ]);
        let target = NotificationTarget::from_extra("tap", &extra).unwrap();
        assert_eq!(
            json!(target),
            json!({"projectId":"project","sessionId":"root"})
        );
        assert!(NotificationTarget::from_extra("dismiss", &extra).is_none());
        extra.insert("projectId".into(), json!(" "));
        assert!(NotificationTarget::from_extra("tap", &extra).is_none());
        extra.insert("projectId".into(), json!("project"));
        extra.insert("sessionId".into(), json!(42));
        assert!(NotificationTarget::from_extra("tap", &extra).is_none());
        extra.remove("sessionId");
        assert!(NotificationTarget::from_extra("tap", &extra).is_none());
    }

    #[test]
    fn click_target_must_match_existing_root_in_project() -> anyhow::Result<()> {
        use crate::{db::field, models::ApprovalMode};
        let dir = tempfile::tempdir()?;
        let db = Db::open(&dir.path().join("click.db"))?;
        let project = db.project(None, &json!({"name":"测试"}), &ApprovalMode::Ask)?;
        let project_id = field(&project, "id")?;
        let root = db.session(&json!({"projectId":project_id,"scope":"project"}), None)?;
        let root_id = field(&root, "id")?;
        let folder = db.folder(
            None,
            &json!({"projectId":project_id,"alias":"work","locationType":"local","path":dir.path()}),
        )?;
        let child = db.session(
            &json!({"projectId":project_id,"scope":"subagent","folderId":folder["id"]}),
            Some(root_id),
        )?;
        let target = |project_id: &str, session_id: &str| NotificationTarget {
            project_id: project_id.into(),
            session_id: session_id.into(),
        };
        assert!(target(project_id, root_id).is_current(&db));
        assert!(!target("another-project", root_id).is_current(&db));
        assert!(!target(project_id, field(&child, "id")?).is_current(&db));
        let pending = PendingNotificationClick::default();
        let first = pending.store(target(project_id, root_id));
        let other = db.session(&json!({"projectId":project_id,"scope":"project"}), None)?;
        let other_id = field(&other, "id")?;
        let latest = pending.store(target(project_id, other_id));
        assert!(latest.id > first.id);
        assert_eq!(
            json!(latest),
            json!({"id":latest.id,"projectId":project_id,"sessionId":other_id})
        );
        assert_eq!(pending.peek(&db), Some(latest.clone()));
        assert_eq!(pending.peek(&db), Some(latest.clone()));
        assert!(pending.ack(latest.id));
        assert_eq!(pending.peek(&db), None);

        let deleted = pending.store(target(project_id, root_id));
        db.delete(Sessions, root_id)?;
        assert_eq!(pending.peek(&db), None);
        assert!(!pending.ack(deleted.id));
        assert!(!target(project_id, root_id).is_current(&db));
        Ok(())
    }
}
