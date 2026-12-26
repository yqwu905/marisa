use crate::rpc_peer::{Handler, Peer};
use anyhow::{Context, Result};
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{process::Command, sync::watch};
struct CloseOnDrop(Option<Peer>);

impl Drop for CloseOnDrop {
    fn drop(&mut self) {
        if let Some(peer) = self.0.take() {
            peer.close();
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct SidecarCapabilities {
    pub session_title: bool,
    pub context_usage: bool,
    pub experiments: bool,
}

pub async fn spawn(
    root: &Path,
    resources: &Path,
    handler: Handler,
    on_started: impl FnMut(watch::Receiver<bool>),
) -> Result<(Peer, watch::Receiver<bool>, SidecarCapabilities)> {
    spawn_candidates(
        root,
        resources,
        std::env::var_os("MARISA_AGENT_BINARY").map(PathBuf::from),
        handler,
        on_started,
    )
    .await
}

async fn spawn_candidates(
    root: &Path,
    resources: &Path,
    override_bin: Option<PathBuf>,
    handler: Handler,
    mut on_started: impl FnMut(watch::Receiver<bool>),
) -> Result<(Peer, watch::Receiver<bool>, SidecarCapabilities)> {
    let experiments = crate::plugins::experiments_enabled(root);
    if let Some(bin) = override_bin {
        return start(Command::new(&bin), handler, experiments, &mut on_started)
            .await
            .map_err(|error| {
                anyhow::anyhow!(
                    "Could not start MARISA_AGENT_BINARY {}: {error:#}",
                    bin.display()
                )
            });
    }
    let runtime = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../packages/agent-runtime");
    let (os, arch) = crate::binaries::native_target();
    let name = crate::binaries::binary_name(os, arch);
    let unqualified = if os == "windows" {
        "marisa-agent.exe"
    } else {
        "marisa-agent"
    };
    let [first, second] = crate::binaries::agent_dirs(root, resources);
    let mut commands: Vec<_> = [
        first.join(&name),
        second.join(&name),
        resources.join(unqualified),
    ]
    .into_iter()
    .filter(|p| p.is_file())
    .map(Command::new)
    .collect();
    if runtime.join("src/cli.ts").is_file() && runtime.join("node_modules/tsx").exists() {
        let mut c = Command::new("node");
        c.current_dir(&runtime)
            .args(["--import", "tsx", "src/cli.ts"]);
        commands.push(c);
    }
    if runtime.join("dist/cli.js").is_file() {
        let mut c = Command::new("node");
        c.arg(runtime.join("dist/cli.js"));
        commands.push(c);
    }
    if let Some(bin) = crate::binaries::dev_binary(os, arch) {
        commands.push(Command::new(bin));
    }

    let mut failures = Vec::new();
    for cmd in commands {
        let name = format!("{:?}", cmd.as_std());
        match start(cmd, handler.clone(), experiments, &mut on_started).await {
            Ok(node) => return Ok(node),
            Err(error) => failures.push(format!("{name}: {error:#}")),
        }
    }
    anyhow::bail!(
        "Install an updated local marisa-agent with agentTools, teamMail, turnIds, approvalRecheck, codexLogin, serverBash, mcp, skillsConfig, modelProxy, networkSettings, marisaDocs, pluginMcp, memoryPlugin, openVikingMemory, sideChatTools, sideChatHistory, desktopMcp and historyChunks support. Attempts: {}",
        failures.join(", ")
    )
}

async fn start(
    mut cmd: Command,
    handler: Handler,
    require_experiments: bool,
    on_started: &mut impl FnMut(watch::Receiver<bool>),
) -> Result<(Peer, watch::Receiver<bool>, SidecarCapabilities)> {
    #[cfg(windows)]
    {
        // The sidecar uses stdio pipes for RPC and needs no Windows console.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .args(["--mode", "local-sidecar"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .context("starting local marisa-agent")?;
    let peer = Peer::spawn(
        child.stdout.take().unwrap(),
        child.stdin.take().unwrap(),
        handler,
    );
    let stop = peer.closed();
    let (exited_tx, mut exited) = watch::channel(false);
    tokio::spawn(async move {
        let status = tokio::select! {
            result = child.wait() => result,
            () = stop.cancelled() => {
                match tokio::time::timeout(Duration::from_secs(6), child.wait()).await {
                    Ok(result) => result,
                    Err(_) => {
                        let _ = child.start_kill();
                        child.wait().await
                    }
                }
            }
        };
        stop.cancel();
        match status {
            Ok(_) => {
                exited_tx.send_replace(true);
            }
            Err(error) => log::error!("Could not reap the local sidecar: {error}"),
        }
    });
    on_started(exited.clone());
    let mut guard = CloseOnDrop(Some(peer));
    let health = tokio::time::timeout(
        Duration::from_secs(25),
        guard.0.as_ref().unwrap().request("runtime.ping", json!({})),
    )
    .await;
    let error = match health {
        Ok(Ok(r)) if require_experiments && r["experimentsPlugin"] != true => {
            "The enabled Experiments plugin requires a marisa-agent with experimentsPlugin support"
        }
        Ok(Ok(r)) if r["mode"] == "local-sidecar" => {
            if r["agentTools"] == true
                && r["teamMail"] == true
                && r["turnIds"] == true
                && r["codexLogin"] == true
                && r["approvalRecheck"] == true
                && r["mcp"] == true
                && r["skillsConfig"] == true
                && r["serverBash"] == true
                && r["modelProxy"] == true
                && r["networkSettings"] == true
                && r["marisaDocs"] == true
                && r["pluginMcp"] == true
                && r["memoryPlugin"] == true
                && r["openVikingMemory"] == true
                && r["sideChatTools"] == true
                && r["sideChatHistory"] == true
                && r["desktopMcp"] == true
                && r["historyChunks"] == true
            {
                let capabilities = SidecarCapabilities {
                    session_title: r["sessionTitle"] == true,
                    context_usage: r["contextUsage"] == true,
                    experiments: r["experimentsPlugin"] == true,
                };
                return Ok((guard.0.take().unwrap(), exited, capabilities));
            }
            "Update the local marisa-agent binary to a version with agentTools, teamMail, turnIds, approvalRecheck, codexLogin, serverBash, mcp, skillsConfig, modelProxy, networkSettings, marisaDocs, pluginMcp, memoryPlugin, openVikingMemory, sideChatTools, sideChatHistory, desktopMcp and historyChunks support and reconnect"
        }
        _ => "local sidecar failed runtime.ping",
    };
    drop(guard);
    exited
        .wait_for(|done| *done)
        .await
        .context("Could not confirm failed sidecar exit")?;
    anyhow::bail!(error)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn old_cache_is_reaped_before_packaged_fallback_and_override_is_exclusive() -> Result<()>
    {
        let root = tempfile::tempdir()?;
        let (os, arch) = crate::binaries::native_target();
        let name = crate::binaries::binary_name(os, arch);
        let cached = root.path().join("cache/agents").join(&name);
        let packaged = root.path().join("agents").join(&name);
        let missing_login = root.path().join("missing-login");
        let missing_recheck = root.path().join("missing-recheck");
        let missing_skills = root.path().join("missing-skills");
        let missing_memory = root.path().join("missing-memory-plugin");
        let missing_experiments = root.path().join("missing-experiments-plugin");
        let missing_viking = root.path().join("missing-openviking-memory");
        let missing_chunks = root.path().join("missing-history-chunks");
        let missing_side_chat = root.path().join("missing-side-chat-tools");
        for (path, server_bash, codex_login, recheck) in [
            (&cached, true, true, true),
            (&missing_memory, true, true, true),
            (&missing_experiments, true, true, true),
            (&missing_viking, true, true, true),
            (&missing_chunks, true, true, true),
            (&missing_side_chat, true, true, true),
            (&missing_skills, true, true, true),
            (&packaged, true, true, true),
            (&missing_login, true, false, true),
            (&missing_recheck, true, true, false),
        ] {
            std::fs::create_dir_all(path.parent().unwrap())?;
            let mut reply = json!({"jsonrpc":"2.0","id":"host-1","result":{"mode":"local-sidecar","agentTools":true,"teamMail":true,"turnIds":true,"codexLogin":codex_login,"serverBash":server_bash,"approvalRecheck":recheck,"networkSettings":true,"marisaDocs":true,"pluginMcp":true}});
            if path != &cached {
                reply["result"]["modelProxy"] = json!(true);
                reply["result"]["mcp"] = json!(true);
            }
            if path != &missing_memory {
                reply["result"]["memoryPlugin"] = json!(true);
            }
            if path != &missing_experiments {
                reply["result"]["experimentsPlugin"] = json!(true);
            }
            if path != &missing_viking {
                reply["result"]["openVikingMemory"] = json!(true);
            }
            if path != &missing_chunks {
                reply["result"]["desktopMcp"] = json!(true);
                reply["result"]["historyChunks"] = json!(true);
            }
            if path != &missing_side_chat {
                reply["result"]["sideChatTools"] = json!(true);
                reply["result"]["sideChatHistory"] = json!(true);
            }
            if path != &missing_skills {
                reply["result"]["skillsConfig"] = json!(true);
            }
            std::fs::write(
                path,
                format!("#!/bin/sh\nread -r ping\necho '{reply}'\ncat >/dev/null\n"),
            )?;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
        }
        let handler: Handler =
            std::sync::Arc::new(|_, _| async { anyhow::bail!("unexpected callback") }.boxed());
        let mut exits = Vec::new();
        let (peer, mut exited, _) =
            spawn_candidates(root.path(), root.path(), None, handler.clone(), |exit| {
                exits.push(exit)
            })
            .await?;
        assert_eq!(exits.len(), 2);
        assert!(*exits[0].borrow() && peer.alive());
        peer.close();
        exited.wait_for(|done| *done).await?;
        let (legacy, mut exited, caps) = spawn_candidates(
            root.path(),
            root.path(),
            Some(missing_experiments.clone()),
            handler.clone(),
            |_| {},
        )
        .await?;
        assert!(!caps.experiments);
        legacy.close();
        exited.wait_for(|done| *done).await?;
        crate::plugins::set_enabled(root.path(), crate::plugins::EXPERIMENTS_ID, true)?;
        for (bin, expected_processes) in [
            (cached, 1),
            (missing_login, 1),
            (missing_skills, 1),
            (missing_side_chat, 1),
            (missing_memory, 1),
            (missing_experiments, 1),
            (missing_viking, 1),
            (missing_chunks, 1),
            (missing_recheck, 1),
            (root.path().join("missing"), 0),
        ] {
            let mut starts = 0;
            let err =
                spawn_candidates(root.path(), root.path(), Some(bin), handler.clone(), |_| {
                    starts += 1
                })
                .await
                .err()
                .unwrap();
            assert!(err.to_string().contains("MARISA_AGENT_BINARY"));
            assert_eq!(starts, expected_processes);
        }
        Ok(())
    }
}
