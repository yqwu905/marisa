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

pub async fn spawn(
    root: &Path,
    resources: &Path,
    handler: Handler,
    on_started: impl FnOnce(watch::Receiver<bool>),
) -> Result<(Peer, watch::Receiver<bool>)> {
    let runtime = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../packages/agent-runtime");
    let (os, arch) = crate::binaries::native_target();
    let name = crate::binaries::binary_name(os, arch);
    let unqualified = if os == "windows" {
        "marisa-agent.exe"
    } else {
        "marisa-agent"
    };
    let installed = std::env::var_os("MARISA_AGENT_BINARY")
        .map(PathBuf::from)
        .into_iter()
        .chain([
            root.join("cache/agents").join(&name),
            resources.join("agents").join(&name),
            resources.join(unqualified),
        ])
        .find(|p| p.is_file());
    let mut cmd = if let Some(bin) = installed {
        Command::new(bin)
    } else if runtime.join("src/cli.ts").is_file() && runtime.join("node_modules/tsx").exists() {
        let mut c = Command::new("node");
        c.current_dir(&runtime)
            .args(["--import", "tsx", "src/cli.ts"]);
        c
    } else if runtime.join("dist/cli.js").is_file() {
        let mut c = Command::new("node");
        c.arg(runtime.join("dist/cli.js"));
        c
    } else {
        Command::new(
            crate::binaries::dev_binary(os, arch)
                .context("local marisa-agent binary or development runtime missing")?,
        )
    };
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
                match tokio::time::timeout(Duration::from_secs(3), child.wait()).await {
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
        Ok(Ok(r)) if r["mode"] == "local-sidecar" && r["agentTools"] == true => None,
        Ok(Ok(r)) if r["mode"] == "local-sidecar" => Some("Update the local marisa-agent binary to a version with agentTools support and reconnect"),
        _ => Some("local sidecar failed runtime.ping"),
    };
    if let Some(error) = error {
        drop(guard);
        exited
            .wait_for(|done| *done)
            .await
            .context("Could not confirm failed sidecar exit")?;
        anyhow::bail!(error)
    }
    Ok((guard.0.take().unwrap(), exited))
}
