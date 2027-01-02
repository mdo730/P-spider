use std::path::{Path, PathBuf};

pub(super) fn local_directory(dir: &Path) -> bool {
    if !dir.is_absolute() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        matches!(dir.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
    }
    #[cfg(not(windows))]
    {
        !dir.as_os_str().as_encoded_bytes().starts_with(b"//")
    }
}

// A GUI launch does not inherit the Codex desktop terminal's PATH.
// Prefer the installed desktop package over wrappers. Never invoke cmd.exe.
#[cfg(windows)]
fn desktop_codex() -> Option<PathBuf> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let packages = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages").ok()?;
    packages
        .enum_keys()
        .flatten()
        .filter(|name| name.starts_with("OpenAI.Codex_") && name.ends_with("_2p2nqsd0c76g0"))
        .filter_map(|name| {
            let dir: String = packages
                .open_subkey(&name)
                .ok()?
                .get_value("PackageRootFolder")
                .ok()?;
            let path = PathBuf::from(dir);
            if !local_directory(&path) || path.file_name()? != name.as_str() {
                return None;
            }
            Some(path.join(r"app\resources\codex.exe"))
        })
        .find(|path| path.is_file())
}

pub fn codex_executable() -> Option<PathBuf> {
    #[cfg(windows)]
    if let Some(path) = desktop_codex() {
        return Some(path);
    }
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .filter(|dir| local_directory(dir))
        .map(|dir| dir.join(if cfg!(windows) { "codex.exe" } else { "codex" }))
        .find(|file| file.is_file())
}

// Follow the Desktop distribution's own resources/runtime/cli/bin/dsh.cmd
// with fixed arguments. An Electron archive entry is not a regular Windows file.
#[cfg(windows)]
fn desktop_dsh() -> Option<std::process::Command> {
    use winreg::{
        enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
        RegKey,
    };
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for key in [
            r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
            r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        ] {
            let Ok(uninstall) = RegKey::predef(hive).open_subkey(key) else {
                continue;
            };
            for name in uninstall.enum_keys().flatten() {
                let Ok(entry) = uninstall.open_subkey(name) else {
                    continue;
                };
                if entry.get_value::<String, _>("DisplayName").ok().as_deref()
                    != Some("DeepSeek Harness")
                {
                    continue;
                }
                let Ok(dir) = entry.get_value::<String, _>("InstallLocation") else {
                    continue;
                };
                let root = PathBuf::from(dir);
                if !local_directory(&root) {
                    continue;
                }
                let exe = root.join("DeepSeek Harness.exe");
                let resources = root.join("resources");
                let launcher = resources.join("runtime/cli/bin/dsh.cmd");
                if !exe.is_file() || !resources.join("app.asar").is_file() || !launcher.is_file() {
                    continue;
                }
                let mut cmd = std::process::Command::new(exe);
                cmd.env("ELECTRON_RUN_AS_NODE", "1")
                    .arg("--expose-internals")
                    .arg(resources.join(
                        r"app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js",
                    ));
                return Some(cmd);
            }
        }
    }
    None
}

// Do not run a .cmd wrapper or install anything at detection time.
pub fn dsh_command() -> Option<std::process::Command> {
    #[cfg(windows)]
    if let Some(cmd) = desktop_dsh() {
        return Some(cmd);
    }
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path).filter(|dir| local_directory(dir)) {
        let native = dir.join(if cfg!(windows) { "dsh.exe" } else { "dsh" });
        if native.is_file() {
            return Some(std::process::Command::new(native));
        }
        #[cfg(windows)]
        if dir.join("dsh.cmd").is_file() {
            let package = dir.join("node_modules/@deepseek-ai/dsh");
            let Some(bin) = npm_bin(&package) else {
                continue;
            };
            let mut cmd = std::process::Command::new(node_executable()?);
            cmd.arg(bin);
            return Some(cmd);
        }
    }
    None
}

#[cfg(any(windows, test))]
fn npm_bin(package: &Path) -> Option<PathBuf> {
    let meta: serde_json::Value =
        serde_json::from_slice(&std::fs::read(package.join("package.json")).ok()?).ok()?;
    if meta["name"] != "@deepseek-ai/dsh" {
        return None;
    }
    let bin = meta["bin"]["dsh"]
        .as_str()
        .or_else(|| meta["bin"].as_str())?;
    let file = package.join(bin).canonicalize().ok()?;
    (file.starts_with(package.canonicalize().ok()?) && file.is_file()).then_some(file)
}

pub fn node_executable() -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|dir| local_directory(dir))
        .map(|dir| dir.join(if cfg!(windows) { "node.exe" } else { "node" }))
        .find(|exe| exe.is_file())
}

#[tauri::command]
pub async fn detect_assistant_clients() -> Result<Vec<&'static str>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut found = vec![];
        if codex_executable().is_some() {
            found.push("codex");
        }
        if dsh_command().is_some() {
            found.push("dsh");
        }
        found
    })
    .await
    .map_err(|_| "无法检测本机命令".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_local_packages() {
        for path in ["", ".", "tools", "//other/share/bin"] {
            assert!(!local_directory(Path::new(path)));
        }
        let dir = std::env::temp_dir().join(format!("assistant-bin-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("entry.js"), "").unwrap();
        let meta = dir.join("package.json");
        std::fs::write(
            &meta,
            r#"{"name":"@deepseek-ai/dsh","bin":{"dsh":"entry.js"}}"#,
        )
        .unwrap();
        assert!(npm_bin(&dir).is_some());
        std::fs::write(&meta, r#"{"name":"other","bin":"entry.js"}"#).unwrap();
        assert!(npm_bin(&dir).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
