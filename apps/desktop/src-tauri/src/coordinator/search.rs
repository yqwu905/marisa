use super::*;
use regex::{Regex, RegexBuilder};

fn needle(query: &str) -> Result<Regex> {
    ensure!(query.len() <= 1024, "query too long");
    Ok(RegexBuilder::new(&regex::escape(query.trim()))
        .case_insensitive(true)
        .build()?)
}

fn excerpt(text: &str, pattern: &Regex) -> Option<String> {
    let m = pattern.find(text)?;
    let start = text[..m.start()]
        .char_indices()
        .rev()
        .nth(39)
        .map_or(0, |x| x.0);
    Some(text[start..].chars().take(170).collect())
}

impl Core {
    pub fn search_sessions(&self, input: &Value) -> Result<Value> {
        let query = field(input, "query")?.trim();
        ensure!(!query.is_empty(), "empty query");
        let pattern = needle(query)?;
        let mut rows = self.db.list(Sessions, input["projectId"].as_str())?;
        rows.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
        let mut skip = input["offset"].as_u64().unwrap_or_default();
        let mut hits = Vec::new();
        for s in rows {
            let sid = field(&s, "id")?;
            let mut hit = json!({"sessionId":sid,"projectId":s["projectId"],"title":s["title"],"updatedAt":s["updatedAt"]});
            if let Some(title) = s["title"].as_str().and_then(|t| excerpt(t, &pattern)) {
                hit["snippet"] = json!(title);
            } else {
                let Ok(Some((message_id, snippet))) = self
                    .history
                    .find_message(sid, |text| excerpt(text, &pattern))
                else {
                    continue;
                };
                hit["snippet"] = json!(snippet);
                hit["messageId"] = json!(message_id);
            }
            if skip > 0 {
                skip -= 1;
                continue;
            }
            hits.push(hit);
            if hits.len() == 50 {
                break;
            }
        }
        Ok(Value::Array(hits))
    }

    pub fn scoped_memory(&self, p: &Value) -> Result<Value> {
        crate::plugins::require_memory(&self.root)?;
        let project = field(p, "projectId")?;
        self.db.get(Projects, project)?;
        let (store, id) = match p.get("serverId") {
            None | Some(Value::Null) => (&self.memory, project),
            Some(value) => {
                let server = value.as_str().context("invalid server")?;
                ensure!(
                    self.db
                        .public_servers(project)?
                        .iter()
                        .any(|s| s["id"] == server),
                    "server outside project"
                );
                (&self.server_memory, server)
            }
        };
        let path = || field(p, "path");
        let changed = |path: &str| {
            if p["serverId"].is_null() {
                self.memory_event(project, path)
            } else {
                Ok(())
            }
        };
        Ok(match field(p, "action")? {
            "search" => {
                let query = field(p, "query")?.trim();
                let pattern = needle(query)?;
                let mut hits = Vec::new();
                for entry in store.list(id)? {
                    let path = entry.path;
                    if query.is_empty() || pattern.is_match(&path) {
                        hits.push(json!({"path":path,"line":0,"snippet":""}));
                    }
                    if !query.is_empty() && hits.len() < 200 {
                        let Some(body) = store.read(id, &path)? else {
                            continue;
                        };
                        for (i, line) in body.lines().enumerate() {
                            if let Some(snippet) = excerpt(line, &pattern) {
                                hits.push(json!({"path":path,"line":i+1,"snippet":snippet}));
                                if hits.len() >= 200 {
                                    break;
                                }
                            }
                        }
                    }
                    if hits.len() >= 200 {
                        break;
                    }
                }
                json!({"hits":hits})
            }
            "list" => json!({"files":store.list(id)?}),
            "read" => json!({"path":path()?,"content":store.read(id,path()?)?}),
            "write" | "delete" if p.get("expected").is_some() => {
                let contents = if p["action"] == "write" {
                    Some(field(p, "content")?)
                } else {
                    None
                };
                store.update_checked(id, path()?, p["expected"].as_str(), contents)?;
                changed(path()?)?;
                json!({"path":path()?,"deleted":contents.is_none()})
            }
            "write" => {
                let entry = store.write(id, path()?, field(p, "content")?)?;
                changed(path()?)?;
                json!({"path":path()?,"sizeBytes":entry.size_bytes})
            }
            "edit" => {
                let (replaced, size) =
                    store.edit(id, path()?, field(p, "oldText")?, field(p, "newText")?)?;
                if replaced {
                    changed(path()?)?;
                }
                json!({"path":path()?,"sizeBytes":size,"replaced":replaced})
            }
            "delete" => {
                let deleted = store.delete(id, path()?)?;
                if deleted {
                    changed(path()?)?;
                }
                json!({"deleted":deleted})
            }
            _ => bail!("invalid memory operation"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn searches_unicode_messages_and_scoped_memory() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"Search"}), &ApprovalMode::Ask)?;
        let pid = field(&project, "id")?;
        let session = core.db.session(
            &json!({"projectId":pid,"scope":"project","title":"Notes"}),
            None,
        )?;
        core.history.append(field(&session,"id")?, &[json!({"type":"message","id":"m1","timestamp":"2026-12-01T10:00:00Z","message":{"role":"user","content":"测试 Foo[1]"}}).to_string()])?;
        for q in ["测试", "foo[1]", "NOtes"] {
            assert_eq!(
                core.search_sessions(&json!({"query":q}))?[0]["sessionId"],
                session["id"]
            );
            assert_eq!(
                core.search_sessions(&json!({"query":q,"projectId":"other"}))?,
                json!([])
            );
        }
        core.memory
            .write(pid, "topic/details.md", "line1\n测试 Foo[1]")?;
        let mut p = json!({"action":"search","query":"测试","projectId":pid});
        assert_eq!(core.scoped_memory(&p)?["hits"][0]["line"], 2);
        let write = json!({"projectId":pid,"action":"write","path":"topic/details.md","expected":null,"content":"overwritten"});
        assert!(core.scoped_memory(&write).is_err());
        assert_eq!(
            core.memory.read(pid, "topic/details.md")?.unwrap(),
            "line1\n测试 Foo[1]"
        );
        let server = db::id();
        core.db.server(&server,false,&json!({"name":"Linked","host":"test.invalid","username":"joe","authMethod":"key","defaultApprovalMode":"ask"}),false,&core.settings.lock())?;
        core.db.folder(None,&json!({"projectId":pid,"alias":"ssh","locationType":"ssh","sshServerId":server,"path":"/srv"}))?;
        let scoped = json!({"projectId":pid,"action":"write","serverId":server,"path":"topic/details.md","expected":null,"content":"server data"});
        core.scoped_memory(&scoped)?;
        assert!(core.scoped_memory(&scoped).is_err());
        p["serverId"] = json!(server);
        assert_eq!(core.scoped_memory(&p)?["hits"], json!([]));
        p["query"] = json!("server");
        assert_eq!(core.scoped_memory(&p)?["hits"][0]["line"], 1);
        p["serverId"] = json!("foreign");
        assert!(core.scoped_memory(&p).is_err());
        Ok(())
    }
}
