use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

// Keep the installed manual available to every agent, including SSH sessions and Side Chats.
pub fn read(topic: Option<&Value>) -> Result<Value> {
    let topic = match topic {
        None => "index",
        Some(value) => value
            .as_str()
            .context("Expected a Marisa documentation topic")?,
    };
    let content = match topic {
        "index" => include_str!("../../../../docs/agent/index.md"),
        "workbench" => include_str!("../../../../docs/agent/workbench.md"),
        "configuration" => include_str!("../../../../docs/agent/configuration.md"),
        "plugins" => include_str!("../../../../docs/agent/plugins.md"),
        "skills" => include_str!("../../../../docs/agent/skills.md"),
        "mcp" => include_str!("../../../../docs/agent/mcp.md"),
        _ => bail!("Unknown Marisa documentation topic. Read the index to list topics."),
    };
    Ok(json!({ "topic": topic, "content": content }))
}
