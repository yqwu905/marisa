//! The development build uses an unqualified filename, so check its target before deployment.
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};

pub fn binary_name(os: &str, arch: &str) -> String {
    if os == "windows" {
        format!("marisa-agent-{os}-{arch}.exe")
    } else {
        format!("marisa-agent-{os}-{arch}")
    }
}

pub fn dev_binary(os: &str, arch: &str) -> Option<PathBuf> {
    let filename = if os == "windows" {
        "marisa-agent.exe"
    } else {
        "marisa-agent"
    };
    let p = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../packages/agent-runtime/bin")
        .join(filename);
    let mut b = [0u8; 32];
    File::open(&p).ok()?.read_exact(&mut b).ok()?;
    let matches = match (&b[..4], os, arch) {
        (b"\x7fELF", "linux", a) if b[4] == 2 && b[5] == 1 => matches!(
            (u16::from_le_bytes([b[18], b[19]]), a),
            (183, "arm64") | (62, "x64")
        ),
        (b"\xcf\xfa\xed\xfe", "darwin", a) => matches!(
            (u32::from_le_bytes(b[4..8].try_into().ok()?), a),
            (0x0100000c, "arm64") | (0x01000007, "x64")
        ),
        ([b'M', b'Z', ..], "windows", "x64" | "arm64") => true,
        _ => false,
    };
    matches.then_some(p)
}

pub fn native_target() -> (&'static str, &'static str) {
    (
        if cfg!(target_os = "macos") {
            "darwin"
        } else {
            std::env::consts::OS
        },
        match std::env::consts::ARCH {
            "aarch64" => "arm64",
            "x86_64" => "x64",
            a => a,
        },
    )
}

// Packaged daemons pin new work to their staged release. For development
// builds preserve the existing user-cache override and fallback order.
pub fn agent_dirs(root: &Path, resources: &Path) -> [PathBuf; 2] {
    let mut dirs = [root.join("cache/agents"), resources.join("agents")];
    if resources.join("bundle.json").is_file() {
        dirs.swap(0, 1);
    }
    dirs
}
