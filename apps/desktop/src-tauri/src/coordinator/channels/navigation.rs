//! Host-side IM commands. Each allowed contact owns a selection for this connection.
use super::*;
use rusqlite::Connection;

const HELP: &str = "/projects  项目列表
/project 编号或名称
/servers  服务器与文件夹
/server 编号或名称
/server project  项目协调器
/sessions  会话列表
/session 编号或标题
/new [标题]  新建并切换
/status  当前选择";
const PAGE: usize = 20;

#[derive(Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Route {
    pub project_id: Option<String>,
    pub folder_id: Option<String>,
    pub session_id: Option<String>,
    #[serde(skip)]
    menu: Option<Menu>,
}

#[derive(Clone)]
struct Menu {
    command: &'static str,
    ids: Vec<String>,
}

#[derive(Clone)]
struct Choice {
    id: String,
    label: String,
    names: Vec<String>,
}

pub(super) enum Outcome {
    Reply(String),
    Created { project: String, text: String },
    Mail(String),
}

pub(super) fn available(row: &Value) -> bool {
    row["parentSessionId"].is_null()
        && row["sessionKind"] != "side_chat"
        && row["status"] != "closed"
        && row["archivedAt"].is_null()
}

fn label(raw: &str) -> String {
    session_titles::normalize_session_title(raw, 60)
        .unwrap_or_default()
        .replace(char::is_control, " ")
}

fn projects(db: &Connection, limit: Option<&str>) -> Result<Vec<Choice>> {
    let mut q = db.prepare(
        "SELECT id, doc->>'name' FROM projects WHERE ?1 IS NULL OR id=?1 ORDER BY rowid",
    )?;
    let rows = q.query_map([limit], |r| {
        let name = r.get::<_, String>(1)?;
        Ok(Choice {
            id: r.get(0)?,
            label: label(&name),
            names: vec![name],
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

// A host can contain several folders. The folder is the actual session target.
fn servers(db: &Connection, project: &str) -> Result<Vec<Choice>> {
    let mut choices = vec![Choice {
        id: "project".into(),
        label: "项目协调器".into(),
        names: vec!["项目协调器".into()],
    }];
    let mut q = db.prepare(
        "SELECT f.id, f.alias, COALESCE(f.server,'local'), COALESCE(s.doc->>'name','本机')
         FROM folders f LEFT JOIN servers s ON f.server=s.id WHERE f.project=?1 ORDER BY f.rowid",
    )?;
    let rows = q.query_map([project], |r| {
        let alias = r.get::<_, String>(1)?;
        let host = r.get::<_, String>(3)?;
        Ok(Choice {
            id: r.get(0)?,
            label: format!("{} · {}", label(&host), label(&alias)),
            names: vec![alias, host, r.get(2)?],
        })
    })?;
    choices.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
    Ok(choices)
}

fn sessions(db: &Connection, project: &str, folder: Option<&str>) -> Result<Vec<Choice>> {
    let mut q = db.prepare(
        "SELECT s.id, s.doc->>'title', f.alias, COALESCE(h.doc->>'name','本机')
         FROM sessions s LEFT JOIN folders f ON s.folder=f.id LEFT JOIN servers h ON f.server=h.id
         WHERE s.project=?1 AND (?2 IS NULL OR s.folder=?2) AND s.parent IS NULL
           AND s.doc->>'sessionKind' IS NOT 'side_chat' AND s.doc->>'status' != 'closed'
           AND s.doc->>'archivedAt' IS NULL ORDER BY s.doc->>'updatedAt' DESC, s.rowid DESC",
    )?;
    let rows = q.query_map(params![project, folder], |r| {
        let title = r.get::<_, String>(1)?;
        let target = match r.get::<_, Option<String>>(2)? {
            Some(alias) => format!("{} · {}", label(&r.get::<_, String>(3)?), label(&alias)),
            None => "项目协调器".into(),
        };
        Ok(Choice {
            id: r.get(0)?,
            label: format!("{} · {target}", label(&title)),
            names: vec![title],
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

impl Route {
    // Resolve numbers against the list this contact actually saw. Sessions can
    // change order between two messages when another agent finishes a turn.
    fn choose(
        &mut self,
        command: &'static str,
        arg: &str,
        listing: bool,
        choices: Vec<Choice>,
    ) -> std::result::Result<Choice, String> {
        let mut prompt = String::new();
        if !listing && !arg.is_empty() {
            let mut matches = choices.iter().filter(|c| c.names.iter().any(|n| n == arg));
            let selected = if let Some(c) = choices.iter().find(|c| c.id == arg) {
                Some(c)
            } else if let Ok(n) = arg.parse::<usize>() {
                self.menu
                    .as_ref()
                    .filter(|m| m.command == command)
                    .and_then(|m| m.ids.get(n.checked_sub(1)?))
                    .and_then(|id| choices.iter().find(|c| &c.id == id))
            } else {
                matches.next().filter(|_| matches.next().is_none())
            };
            if let Some(c) = selected {
                self.menu = None;
                return Ok(c.clone());
            }
            prompt.push_str("请从列表中选择\n");
        }
        Err(self.show_menu(command, if listing { arg } else { "" }, choices, prompt))
    }

    fn show_menu(
        &mut self,
        command: &'static str,
        arg: &str,
        choices: Vec<Choice>,
        mut prompt: String,
    ) -> String {
        let pages = choices.len().div_ceil(PAGE);
        if pages == 0 {
            self.menu = None;
            return match command {
                "/session" => "暂无会话，发送 /new 新建会话".into(),
                _ => "暂无项目".into(),
            };
        }
        let page = arg.parse::<usize>().unwrap_or(1).clamp(1, pages);
        let items = choices.into_iter().skip((page - 1) * PAGE).take(PAGE);
        let mut ids = Vec::new();
        for (i, c) in items.enumerate() {
            ids.push(c.id);
            prompt.push_str(&format!("{}. {}\n", i + 1, c.label));
        }
        self.menu = Some(Menu { command, ids });
        prompt.push_str(&format!("{command} 编号或名称"));
        if pages > 1 {
            prompt.push_str(&format!(
                "  {page}/{pages}  {command}s {}",
                page % pages + 1
            ));
        }
        prompt
    }

    pub(super) fn handle(
        &mut self,
        db: &rusqlite::Transaction<'_>,
        limit: Option<&str>,
        body: &str,
    ) -> Result<Outcome> {
        use Outcome::*;
        let text = body.trim();
        let (cmd, arg) = text.split_once(char::is_whitespace).unwrap_or((text, ""));
        let arg = arg.trim();
        if matches!(cmd, "/help" | "/帮助") {
            return Ok(Reply(HELP.into()));
        }
        if matches!(cmd, "/project" | "/projects" | "/项目") {
            let choices = projects(db, limit)?;
            return Ok(Reply(
                match self.choose("/project", arg, cmd == "/projects", choices) {
                    Ok(c) => {
                        *self = Self {
                            project_id: Some(c.id),
                            ..Self::default()
                        };
                        format!("已选择项目 {}\n/servers · /sessions · /new", c.label)
                    }
                    Err(menu) => menu,
                },
            ));
        }
        if let Some(id) = limit {
            self.project_id = Some(id.to_owned());
        }
        let Some(project) = self.project_id.clone() else {
            let choices = projects(db, limit)?;
            return Ok(Reply(self.show_menu(
                "/project",
                "",
                choices,
                String::new(),
            )));
        };
        let Some(p) = Db::read_optional(db, Projects, &project)? else {
            *self = Self::default();
            return Ok(Reply("项目已移除，请用 /projects 重新选择".into()));
        };
        if matches!(cmd, "/server" | "/servers" | "/服务器") {
            let choices = servers(db, &project)?;
            return Ok(Reply(
                match self.choose("/server", arg, cmd == "/servers", choices) {
                    Ok(c) => {
                        self.folder_id = (c.id != "project").then_some(c.id);
                        self.session_id = None;
                        format!("已选择 {}\n/sessions · /new", c.label)
                    }
                    Err(menu) => menu,
                },
            ));
        }
        if let Some(id) = &self.folder_id {
            if Db::read_optional(db, Folders, id)?.is_none_or(|f| f["projectId"] != project) {
                self.folder_id = None;
                self.session_id = None;
                self.menu = None;
                return Ok(Reply("文件夹已移除，请用 /servers 重新选择".into()));
            }
        }
        if matches!(cmd, "/session" | "/sessions" | "/会话") {
            let choices = sessions(db, &project, self.folder_id.as_deref())?;
            let choice = match self.choose("/session", arg, cmd == "/sessions", choices) {
                Ok(c) => c,
                Err(menu) => return Ok(Reply(menu)),
            };
            let row = Db::read_optional(db, Sessions, &choice.id)?.context("会话已移除")?;
            self.folder_id = row["folderId"].as_str().map(str::to_owned);
            self.session_id = Some(choice.id);
            return Ok(Reply(format!("已切换到 {}", choice.label)));
        }
        if matches!(cmd, "/new" | "/新建" | "/新建会话") {
            let title = session_titles::normalize_session_title(arg, db::MAX_MANUAL_TITLE_CHARS);
            let input = json!({"projectId":project, "folderId":self.folder_id, "title":title,
                "scope":if self.folder_id.is_some() {"folder"} else {"project"}});
            // Persist a normal root now. The first message opens its local/SSH
            // runtime via team mail, keeping the adapter responsive while offline.
            let row = Db::session_in(db, &input, None)?;
            self.session_id = Some(field(&row, "id")?.into());
            self.menu = None;
            return Ok(Created {
                project,
                text: format!("已新建并切换到 {}", label(field(&row, "title")?)),
            });
        }
        let session = match &self.session_id {
            Some(id) => Db::read_optional(db, Sessions, id)?
                .filter(|row| available(row) && row["projectId"] == project),
            None => None,
        };
        if session.is_none() {
            self.session_id = None;
        }
        if matches!(cmd, "/status" | "/状态") {
            let target = servers(db, &project)?
                .into_iter()
                .find(|c| c.id == self.folder_id.as_deref().unwrap_or("project"))
                .context("文件夹已移除")?;
            let title = session
                .as_ref()
                .and_then(|s| s["title"].as_str())
                .unwrap_or("未选择会话");
            return Ok(Reply(format!(
                "{} · {} · {}",
                label(field(&p, "name")?),
                target.label,
                label(title)
            )));
        }
        Ok(match &self.session_id {
            Some(id) => Mail(id.clone()),
            None => Reply("发送 /sessions 选择会话，或用 /new 新建会话".into()),
        })
    }
}
