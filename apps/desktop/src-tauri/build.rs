use std::{env, fs, path::Path, process::Command};

#[allow(dead_code)]
#[path = "src/binaries.rs"]
mod binaries;

// Embed a standalone waiter so neither the installed executable nor a bundled
// sidecar has to stay mapped while the Windows installer replaces them.
fn build_update_waiter() -> std::io::Result<()> {
    const SOURCE: &str = "src/updater/windows_waiter.rs";
    println!("cargo:rerun-if-changed={SOURCE}");
    let mut rustc = Command::new(env::var_os("RUSTC").unwrap());
    rustc
        .args([
            "--edition=2021",
            "-Copt-level=s",
            "-Cstrip=symbols",
            "--target",
        ])
        .arg(env::var_os("TARGET").unwrap())
        .arg(SOURCE)
        .arg("-o")
        .arg(Path::new(&env::var_os("OUT_DIR").unwrap()).join("update-waiter.exe"));
    if let Some(linker) = env::var_os("RUSTC_LINKER") {
        rustc
            .arg("-C")
            .arg(format!("linker={}", linker.to_string_lossy()));
    }
    if !rustc.status()?.success() {
        return Err(std::io::Error::other(
            "Could not build Windows update waiter",
        ));
    }
    Ok(())
}

// The UI can be built without a runtime binary. Include every available offline
// target in the bundle, keeping its architecture explicit on the installed disk.
fn main() -> std::io::Result<()> {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        build_update_waiter()?;
    }
    let source = Path::new("../../../packages/agent-runtime/bin");
    println!("cargo:rerun-if-changed={}", source.display());
    println!("cargo:rerun-if-changed=src/binaries.rs");
    let bundle = Path::new("binaries/agents");
    fs::create_dir_all(bundle)?;
    for os in ["darwin", "linux", "windows"] {
        for arch in ["arm64", "x64"] {
            let name = binaries::binary_name(os, arch);
            let named = source.join(&name);
            let target = bundle.join(&name);
            let input = if named.is_file() {
                Some(named)
            } else {
                binaries::dev_binary(os, arch)
            };
            if let Some(p) = input {
                let src = fs::metadata(&p)?;
                if !fs::metadata(&target).is_ok_and(|dst| {
                    dst.len() == src.len() && dst.modified().ok() >= src.modified().ok()
                }) {
                    fs::copy(p, target)?;
                }
            } else if target.is_file() {
                fs::remove_file(target)?;
            }
        }
    }
    tauri_build::build();
    Ok(())
}
