use super::*;
use std::io::Write;
use tokio::io::{AsyncBufReadExt, BufReader};
use windows_sys::Win32::System::Threading::{CREATE_NEW_PROCESS_GROUP, DETACHED_PROCESS};

const WAITER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/update-waiter.exe"));

pub(super) async fn spawn(package: &Path, guard: fs::File, installer: Command) -> Result<()> {
    #[cfg(not(test))]
    let pid = std::process::id();
    // Unit tests keep the test runner alive after the simulated desktop exits.
    #[cfg(test)]
    let mut desktop = tests::desktop_stub()?;
    #[cfg(test)]
    let pid = desktop.id().unwrap();

    let result = spawn_after_exit(package, guard, installer, pid).await;
    #[cfg(test)]
    desktop.wait().await?;
    result
}

pub(super) async fn spawn_after_exit(
    package: &Path,
    guard: fs::File,
    installer: Command,
    desktop_pid: u32,
) -> Result<()> {
    let mut waiter = prepare(package, guard, installer, desktop_pid).await?;
    // Closing stdin before confirmation tells the waiter to reap the suspended
    // installer, including when the readiness check timed out.
    let mut input = waiter.stdin.take().unwrap();
    input.write_all(b"go").await?;
    input.flush().await?;
    Ok(())
}

pub(super) async fn prepare(
    package: &Path,
    guard: fs::File,
    installer: Command,
    desktop_pid: u32,
) -> Result<tokio::process::Child> {
    let cache = package
        .parent()
        .and_then(Path::parent)
        .context("Missing update cache")?;
    let tmp = cache.join("tmp");
    private_dir(&tmp)?;
    let mut file = tempfile::Builder::new()
        .prefix("marisa-update-")
        .suffix(".exe")
        .tempfile_in(&tmp)?;
    file.write_all(WAITER)?;
    // Close the writable handle before CreateProcess. If Windows keeps the
    // running image mapped, normal stale-file cleanup will remove it later.
    let path = file.into_temp_path();
    let installer = installer.as_std();
    // The waiter owns the guard across both processes. Its stderr records
    // failures in update-install.lock even after the desktop has exited.
    let mut waiter = Command::new(&path)
        .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
        .current_dir(&tmp)
        .arg(desktop_pid.to_string())
        .arg(package)
        .arg(installer.get_program())
        .args(installer.get_args())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(guard))
        .spawn()?;
    let mut pipe = BufReader::new(waiter.stdout.take().unwrap());
    let mut reply = String::new();
    tokio::time::timeout(STARTUP_TIMEOUT, pipe.read_line(&mut reply))
        .await
        .context("Windows update waiter timed out")??;
    if reply.trim() != "ready" {
        let status = waiter.wait().await?;
        anyhow::bail!(
            "Windows update waiter exited with {status}: {}",
            reply.trim()
        );
    }
    Ok(waiter)
}
