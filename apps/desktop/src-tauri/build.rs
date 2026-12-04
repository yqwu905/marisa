use std::{fs, path::Path};

#[allow(dead_code)]
#[path = "src/binaries.rs"]
mod binaries;

// The UI can be built without a runtime binary. Include every available offline
// target in the bundle, keeping its architecture explicit on the installed disk.
fn main() -> std::io::Result<()> {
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
