//! Standalone Windows process, built by build.rs. No Marisa files are loaded.
#![windows_subsystem = "windows"]

use std::{
    env, fs,
    io::{self, Read, Write},
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
        process::{ChildExt, CommandExt},
    },
    process::{Command, Stdio},
};

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> RawHandle;
    fn WaitForSingleObject(handle: RawHandle, timeout: u32) -> u32;
    fn ResumeThread(thread: RawHandle) -> u32;
    fn SetHandleInformation(handle: RawHandle, mask: u32, flags: u32) -> i32;
}

const SYNCHRONIZE: u32 = 0x00100000;
const HANDLE_FLAG_INHERIT: u32 = 1;
const CREATE_SUSPENDED: u32 = 4;
const WAIT_OBJECT_0: u32 = 0;

fn run() -> io::Result<()> {
    let mut args = env::args_os().skip(1);
    let invalid = || io::Error::from(io::ErrorKind::InvalidInput);
    let pid = args
        .next()
        .and_then(|s| s.to_str()?.parse().ok())
        .ok_or_else(invalid)?;
    let parent = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
    if parent.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: OpenProcess returned a new, valid handle owned by this process.
    let parent = unsafe { OwnedHandle::from_raw_handle(parent) };
    // The desktop still holds its verified handle. Keep the package read-only
    // across exit, including the interval before msiexec opens the MSI.
    let _package = fs::File::options()
        .read(true)
        .share_mode(1) // FILE_SHARE_READ
        .open(args.next().ok_or_else(invalid)?)?;
    // Keep the installation guard (stderr) and handshake pipes private.
    // In particular, the restarted app must never inherit its own startup gate.
    for handle in [
        io::stdin().as_raw_handle(),
        io::stdout().as_raw_handle(),
        io::stderr().as_raw_handle(),
    ] {
        if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    // Check that Windows can create the installer before committing to exit.
    // No installer code runs until the desktop process has actually ended.
    let mut program = args.next().ok_or_else(invalid)?;
    if program == "msiexec" {
        // Avoid searching the writable update cache for a system executable.
        program = std::path::PathBuf::from(env::var_os("SystemRoot").ok_or_else(invalid)?)
            .join(r"System32\msiexec.exe")
            .into_os_string();
    }
    let mut installer = Command::new(program)
        .args(args)
        .creation_flags(CREATE_SUSPENDED)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let start = || -> io::Result<()> {
        writeln!(io::stdout(), "ready")?;
        let mut confirmation = [0; 2];
        io::stdin().read_exact(&mut confirmation)?;
        if &confirmation != b"go" {
            return Err(invalid());
        }
        if unsafe { WaitForSingleObject(parent.as_raw_handle(), 120_000) } != WAIT_OBJECT_0 {
            return Err(io::Error::other("Desktop did not exit within two minutes"));
        }
        if unsafe { ResumeThread(installer.main_thread_handle().as_raw_handle()) } == u32::MAX {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    };
    if let Err(error) = start() {
        let _ = installer.kill();
        let _ = installer.wait();
        return Err(error);
    }
    // Hold the guard until this installer exits, independently of its children.
    let status = installer.wait()?;
    if !status.success() {
        let _ = writeln!(io::stderr(), "Installer exited with {status}");
    }
    std::process::exit(status.code().unwrap_or(1))
}

fn main() {
    if let Err(error) = run() {
        let _ = writeln!(io::stderr(), "{error}");
        let _ = writeln!(io::stdout(), "{error}");
        std::process::exit(1);
    }
}
