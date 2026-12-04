use crate::rpc_peer::{Handler, Peer};
use anyhow::{Context, Result};
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::process::Command;
pub async fn spawn(root: &Path, resources: &Path, handler: Handler) -> Result<Peer> {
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
    tokio::spawn(async move {
        tokio::select! {
            _=child.wait()=>stop.cancel(),
            _=stop.cancelled()=>{
                if tokio::time::timeout(Duration::from_secs(3),child.wait()).await.is_err(){let _=child.kill().await;}
            }
        }
    });
    let health = tokio::time::timeout(
        Duration::from_secs(25),
        peer.request("runtime.ping", json!({})),
    )
    .await;
    if !matches!(health,Ok(Ok(ref r)) if r["mode"]=="local-sidecar") {
        peer.close();
        anyhow::bail!("local sidecar failed runtime.ping")
    }
    Ok(peer)
}
