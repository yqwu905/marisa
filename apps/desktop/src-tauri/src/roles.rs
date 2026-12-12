//! User-authored role files live on the desktop. Sessions store immutable
//! snapshots so that deleting a file cannot increase an existing agent's tools.
use crate::credentials::{atomic, component, private_dir, settings_lock};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};

const MAX_BYTES: usize = 65536;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Role {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default, deserialize_with = "names")]
    pub tools: Option<Vec<String>>,
    #[serde(default, deserialize_with = "names")]
    pub disallowed_tools: Option<Vec<String>>,
    #[serde(default)]
    pub instructions: String,
}

fn names<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<String>>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum List {
        Csv(String),
        Names(Vec<String>),
    }
    Ok(Option::<List>::deserialize(d)?.map(|v| match v {
        List::Csv(s) => s.split(',').map(str::trim).map(str::to_owned).collect(),
        List::Names(v) => v,
    }))
}

fn parse(id: &str, raw: &str) -> Result<Role> {
    ensure!(raw.len() <= MAX_BYTES, "role exceeds 64 KiB");
    let normalized = raw.replace("\r\n", "\n");
    let (header, body) = normalized
        .strip_prefix("---\n")
        .and_then(|s| s.split_once("\n---\n"))
        .context("Expected YAML frontmatter and Markdown")?;
    let mut role: Role = serde_yaml_ng::from_str(header)?;
    ensure!(
        component(&role.name)? == id,
        "name must match the file name"
    );
    ensure!(!body.trim().is_empty(), "role instructions are empty");
    ensure!(role.description.len() <= 1024, "description too long");
    for tool in role
        .tools
        .iter_mut()
        .chain(role.disallowed_tools.iter_mut())
        .flatten()
    {
        ensure!(
            !tool.is_empty()
                && tool.len() <= 256
                && tool
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c)),
            "invalid tool name"
        );
        if !tool.starts_with("mcp__") {
            tool.make_ascii_lowercase();
        }
    }
    role.instructions = body.trim().to_owned();
    Ok(role)
}

pub fn inherit(parent: Option<Role>, selected: Option<Role>) -> Option<Role> {
    let Some(mut role) = selected else {
        return parent;
    };
    if let Some(p) = parent {
        if let Some(allowed) = p.tools {
            role.tools = Some(if let Some(mut names) = role.tools {
                names.retain(|name| allowed.contains(name));
                names
            } else {
                allowed
            });
        }
        if let Some(blocked) = p.disallowed_tools {
            let denied = role.disallowed_tools.get_or_insert_default();
            denied.extend(blocked);
            denied.sort();
            denied.dedup();
        }
    }
    Some(role)
}

fn directory(root: &Path) -> Result<PathBuf> {
    let dir = root.join("agents");
    private_dir(&dir)?;
    Ok(dir)
}
fn read(dir: &Path, id: &str) -> Result<String> {
    let path = dir.join(format!("{}.md", component(id)?));
    let meta = fs::symlink_metadata(&path)?;
    ensure!(
        meta.is_file() && meta.len() <= MAX_BYTES as u64,
        "invalid role file"
    );
    Ok(fs::read_to_string(path)?)
}
pub fn load(root: &Path, id: &str) -> Result<Role> {
    parse(id, &read(&directory(root)?, id)?)
}
fn entries(root: &Path, include_source: bool) -> Result<Vec<Value>> {
    let dir = directory(root)?;
    let mut rows = vec![];
    for entry in fs::read_dir(&dir)? {
        let path = entry?.path();
        if path.extension().is_none_or(|s| s != "md") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let source = read(&dir, id);
        let parsed = match &source {
            Ok(text) => parse(id, text),
            Err(e) => Err(anyhow::anyhow!("{e}")),
        };
        if include_source {
            rows.push(json!({"name":id,"content":source.unwrap_or_default(),"role":parsed.as_ref().ok(),"error":parsed.err().map(|e|e.to_string())}));
        } else if let Ok(role) = parsed {
            rows.push(json!({"name":role.name,"description":role.description}));
        }
    }
    rows.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(rows)
}
pub fn catalog(root: &Path) -> Vec<Value> {
    entries(root, false)
        .unwrap_or_default()
        .into_iter()
        .take(100)
        .collect()
}
pub fn manage(root: &Path, input: &Value) -> Result<Value> {
    let dir = directory(root)?;
    let _lock = settings_lock(&dir.join(".lock"), true)?;
    let action = crate::db::field(input, "action")?;
    if action != "list" {
        let id = component(crate::db::field(input, "name")?)?;
        let path = dir.join(format!("{id}.md"));
        if path.try_exists()? {
            ensure!(
                read(&dir, id)? == crate::db::field(input, "expected")?,
                "role file changed"
            );
        } else {
            ensure!(input["expected"].is_null(), "role file removed");
        }
        if action == "save" {
            let content = crate::db::field(input, "content")?;
            parse(id, content)?;
            atomic(&path, content.as_bytes())?;
        } else if action == "delete" {
            fs::remove_file(path)?;
        } else {
            anyhow::bail!("invalid role action");
        }
    }
    Ok(Value::Array(entries(root, true)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshots_do_not_gain_parent_denied_tools() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let raw =
            "---\nname: review\ntools: Read, Grep, Bash\ndisallowedTools: [Bash]\n---\nReview only";
        manage(
            tmp.path(),
            &json!({"action":"save","name":"review","content":raw}),
        )?;
        let parent = load(tmp.path(), "review")?;
        let child = parse(
            "code",
            "---\nname: code\ntools: [read, bash, write]\n---\nWork",
        )?;
        let effective = inherit(Some(parent), Some(child)).unwrap();
        assert_eq!(effective.tools.unwrap(), ["read", "bash"]);
        assert_eq!(effective.disallowed_tools.unwrap(), ["bash"]);
        assert!(manage(
            tmp.path(),
            &json!({"action":"delete","name":"review","expected":"stale"})
        )
        .is_err());
        assert!(load(tmp.path(), "../review").is_err());
        assert!(parse("review", &raw.replace("tools:", "toolz:")).is_err());
        assert!(parse("review", &raw.replace("Read", "*")).is_err());
        assert_eq!(catalog(tmp.path()).len(), 1);
        manage(
            tmp.path(),
            &json!({"action":"delete","name":"review","expected":raw}),
        )?;
        assert!(catalog(tmp.path()).is_empty());
        Ok(())
    }
}
