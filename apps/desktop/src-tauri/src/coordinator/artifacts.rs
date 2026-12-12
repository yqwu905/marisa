//! Versioned project artifacts. Updates and deletes compare the latest revision
//! inside the write transaction, so parallel agents can't silently clobber edits.
use super::*;
use rusqlite::{params, Row, TransactionBehavior};

const META: &str = "id,version,session,title,kind,created,length(CAST(content AS BLOB))";
fn meta(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"id":row.get::<_,String>(0)?,"version":row.get::<_,u64>(1)?,
        "sessionId":row.get::<_,Option<String>>(2)?,"title":row.get::<_,String>(3)?,
        "kind":row.get::<_,String>(4)?,"createdAt":row.get::<_,String>(5)?,"size":row.get::<_,u64>(6)?}),
    )
}

impl Core {
    pub fn artifacts(&self, p: &Value) -> Result<Value> {
        let project = field(p, "projectId")?;
        let action = field(p, "action")?;
        let session = p["sessionId"].as_str();
        let mut conn = self.db.0.lock();
        let write = matches!(action, "create" | "update" | "delete");
        let tx = conn.transaction_with_behavior(if write {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        })?;
        if let Some(sid) = session {
            ensure!(
                tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sessions WHERE project=?1 AND id=?2)",
                    params![project, sid],
                    |r| r.get::<_, bool>(0)
                )?,
                "Foreign artifact session"
            );
        }
        if matches!(action, "list" | "history") {
            let id = if action == "history" {
                Some(field(p, "id")?)
            } else {
                None
            };
            let sql = if id.is_some() {
                format!("SELECT {META} FROM artifact_versions WHERE project=?1 AND id=?2 ORDER BY version DESC")
            } else {
                format!("SELECT {META} FROM artifact_versions a WHERE project=?1 AND version=(SELECT MAX(b.version) FROM artifact_versions b WHERE b.project=?1 AND b.id=a.id) AND (?2 IS NULL OR a.id=?2) ORDER BY created DESC,id")
            };
            let rows = tx
                .prepare(&sql)?
                .query_map(params![project, id], meta)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            return Ok(json!({"items":rows}));
        }
        let id = if action == "create" {
            db::id()
        } else {
            field(p, "id")?.to_owned()
        };
        let latest = tx.query_row(
            "SELECT COALESCE(MAX(version),0) FROM artifact_versions WHERE project=?1 AND id=?2",
            params![project, id],
            |r| r.get::<_, u64>(0),
        )?;
        ensure!(action == "create" || latest != 0, "Artifact not found");
        let mut version = p["version"].as_u64().unwrap_or(latest);
        if write {
            ensure!(
                action == "create" || p["version"].as_u64() == Some(latest),
                "产物版本已变更，请刷新"
            );
            if action == "delete" {
                tx.execute(
                    "DELETE FROM artifact_versions WHERE project=?1 AND id=?2",
                    params![project, id],
                )?;
                tx.commit()?;
                return Ok(json!({"deleted":true}));
            }
            let title = field(p, "title")?.trim();
            let kind = field(p, "kind")?;
            let content = field(p, "content")?;
            ensure!(
                !title.is_empty() && title.len() <= 512 && !title.chars().any(char::is_control),
                "Invalid title"
            );
            ensure!(
                matches!(
                    kind,
                    "html" | "markdown" | "text" | "code" | "json" | "svg" | "image"
                ),
                "Invalid artifact kind"
            );
            ensure!(
                content.len() <= 2 * 1024 * 1024 && !content.contains('\0'),
                "产物超过 2 MiB 或含有空字符"
            );
            if kind == "image" {
                let (mime, data) = content
                    .strip_prefix("data:")
                    .and_then(|s| s.split_once(";base64,"))
                    .context("Expected a data URL")?;
                validate_images(&[PromptImage {
                    r#type: "image".into(),
                    mime_type: mime.into(),
                    data: data.into(),
                }])?;
            }
            version = latest + 1;
            tx.execute("INSERT INTO artifact_versions(project,id,version,session,title,kind,content,created) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                params![project,id,version,session,title,kind,content,db::now()])?;
        } else {
            ensure!(action == "read", "Invalid artifact action")
        }
        let item=tx.query_row(&format!("SELECT {META},content FROM artifact_versions WHERE project=?1 AND id=?2 AND version=?3"),params![project,id,version],|row|{
            let mut item=meta(row)?;
            item["content"]=json!(row.get::<_,String>(7)?);
            Ok(item)
        })?;
        tx.commit()?;
        Ok(json!({"item":item}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn versions_survive_reopen_preserve_sources_and_reject_lost_updates() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let create = || {
            Core::new(
                tmp.path().into(),
                tmp.path().into(),
                Arc::new(|_, _| Ok(())),
            )
        };
        let core = create()?;
        let project = core
            .db
            .project(None, &json!({"name":"demo"}), &ApprovalMode::Auto)?;
        let s = core
            .db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let mut args = json!({"projectId":project["id"],"sessionId":s["id"],"action":"create","title":"Demo","kind":"html","content":"<button>click</button>"});
        let first = core.artifacts(&args)?["item"].clone();
        assert_eq!(first["version"], 1);
        args["id"] = first["id"].clone();
        args["version"] = json!(1);
        args["action"] = json!("update");
        args["content"] = json!("<p>第二版</p>");
        assert_eq!(core.artifacts(&args)?["item"]["version"], 2);
        assert!(core.artifacts(&args).is_err());
        drop(core);
        let core = create()?;
        args["action"] = json!("read");
        assert_eq!(core.artifacts(&args)?["item"], first);
        let mut foreign = args.clone();
        foreign["projectId"] = json!("invalid");
        assert!(core.artifacts(&foreign).is_err());
        foreign["sessionId"] = Value::Null;
        assert!(core.artifacts(&foreign).is_err());
        args["action"] = json!("history");
        assert_eq!(core.artifacts(&args)?["items"].as_array().unwrap().len(), 2);
        args["action"] = json!("list");
        assert_eq!(core.artifacts(&args)?["items"][0]["version"], 2);
        args["action"] = json!("delete");
        assert!(core.artifacts(&args).is_err());
        args["version"] = json!(2);
        assert_eq!(core.artifacts(&args)?["deleted"], true);
        args["action"] = json!("list");
        assert_eq!(core.artifacts(&args)?["items"], json!([]));
        args["action"] = json!("create");
        args["kind"] = json!("image");
        args["content"] = json!("data:text/html;base64,AA==");
        assert!(core.artifacts(&args).is_err());
        Ok(())
    }
}
