use serde::Serialize;
use std::{
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::UNIX_EPOCH,
};

pub(crate) static OPERATIONS: Mutex<()> = Mutex::new(());
static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
const RESERVED: &[&str] = &["fig-memo", "moeyo", "p-spider-wd14"];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLibraryFolder {
    name: String,
    modified_at: Option<u64>,
}

fn plain_directory(metadata: &fs::Metadata) -> bool {
    metadata.is_dir() && !is_link(metadata)
}

pub(crate) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

pub(crate) fn author_folder_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if name.is_empty()
        || name.starts_with('.')
        || name.ends_with([' ', '.'])
        || RESERVED.contains(&lower.as_str())
        || name
            .chars()
            .any(|c| c.is_control() || "/\\:*?\"<>|".contains(c))
    {
        return false;
    }
    let mut parts = Path::new(name).components();
    matches!(parts.next(), Some(Component::Normal(_))) && parts.next().is_none()
}

pub(crate) fn root_path(root: &str) -> Result<PathBuf, String> {
    let path = Path::new(root);
    if !path.is_absolute() {
        return Err("库根必须是已配置的绝对路径。".into());
    }
    let root = path
        .canonicalize()
        .map_err(|e| format!("无法访问库根：{e}"))?;
    if !root.is_dir() {
        return Err("库根不是目录。".into());
    }
    Ok(root)
}

fn modified_at(metadata: &fs::Metadata) -> Option<u64> {
    metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

#[tauri::command]
pub async fn agent_library_folders(root: String) -> Result<Vec<AgentLibraryFolder>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = root_path(&root)?;
        let mut result = Vec::new();
        for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Ok(metadata) = fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if author_folder_name(&name) && plain_directory(&metadata) {
                result.push(AgentLibraryFolder {
                    name,
                    modified_at: modified_at(&metadata),
                });
            }
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn source_folder(
    root: &Path,
    name: &str,
    expected_modified_at: Option<u64>,
) -> Result<PathBuf, String> {
    if !author_folder_name(name) {
        return Err("请选择有效的一级作者目录名。".into());
    }
    let source = root.join(name);
    let metadata = fs::symlink_metadata(&source).map_err(|e| format!("无法读取源目录：{e}"))?;
    if !plain_directory(&metadata) {
        return Err("源目录必须是库根下的实际目录。".into());
    }
    let canonical = source.canonicalize().map_err(|e| e.to_string())?;
    if canonical.parent() != Some(root) {
        return Err("源目录超出了库根范围。".into());
    }
    if expected_modified_at.is_some() && modified_at(&metadata) != expected_modified_at {
        return Err("目录在核对后发生变化，请刷新清单。".into());
    }
    Ok(canonical)
}

fn unused_destination(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err("目标已存在，请更换目录名。".into()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("无法检查目标目录：{e}")),
    }
}

fn copy_tree(source: &Path, dest: &Path) -> Result<(), String> {
    for entry in fs::read_dir(source).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if is_link(&metadata) {
            return Err("目录内含链接或重解析点，已停止复制。".into());
        }
        let target = dest.join(entry.file_name());
        if metadata.is_dir() {
            fs::create_dir(&target).map_err(|e| e.to_string())?;
            copy_tree(&path, &target)?;
        } else if metadata.is_file() {
            fs::copy(&path, &target).map_err(|e| e.to_string())?;
        } else {
            return Err("发现无法复制的特殊文件。".into());
        }
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn rename_new(source: &Path, dest: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>()
    };
    let (src, dst) = (wide(source), wide(dest));
    // No replace or cross-volume copy flag. Existing targets are never overwritten.
    if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 0) } != 0 {
        return Ok(());
    }
    let error = std::io::Error::last_os_error();
    if error.raw_os_error() == Some(17) {
        return Err("跨卷移动请先复制，再单独回收源目录。".into());
    }
    Err(error.to_string())
}

#[cfg(not(windows))]
pub(crate) fn rename_new(_source: &Path, _dest: &Path) -> Result<(), String> {
    Err("当前平台暂未提供此库操作。".into())
}

#[cfg(windows)]
pub(crate) fn recycle(path: &Path) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{
        FileOperation, IFileOperation, IShellItem, SHCreateItemFromParsingName,
        FOFX_RECYCLEONDELETE, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT,
    };
    struct Com;
    impl Drop for Com {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }
    let path_text = path.to_string_lossy();
    // Shell parsing takes normal DOS/UNC syntax.
    let shell_path = if let Some(rest) = path_text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else {
        path_text
            .strip_prefix(r"\\?\")
            .unwrap_or(&path_text)
            .to_owned()
    };
    let wide: Vec<u16> = shell_path.encode_utf16().chain(Some(0)).collect();
    let run = || -> windows::core::Result<bool> {
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED)?;
            let _com = Com;
            let shell: IFileOperation =
                CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)?;
            shell.SetOperationFlags(
                FOFX_RECYCLEONDELETE | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT,
            )?;
            let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None)?;
            shell.DeleteItem(&item, None)?;
            shell.PerformOperations()?;
            Ok(shell.GetAnyOperationsAborted()?.as_bool())
        }
    };
    if run().map_err(|e| format!("回收站操作失败：{e}"))? || path.exists() {
        return Err("回收站未完成操作。".into());
    }
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn recycle(_path: &Path) -> Result<(), String> {
    Err("当前平台未接入回收站。".into())
}

#[tauri::command]
pub async fn agent_library_folder_action(
    operation: String,
    root: String,
    name: String,
    expected_modified_at: Option<u64>,
    destination_root: Option<String>,
    destination_name: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = OPERATIONS.lock().map_err(|e| e.to_string())?;
        let root = root_path(&root)?;
        let source = source_folder(&root, &name, expected_modified_at)?;
        if operation == "trash" {
            return recycle(&source);
        }
        if operation != "copy" && operation != "move" {
            return Err("未知的库操作。".into());
        }
        let dest_root = root_path(destination_root.as_deref().ok_or("缺少目标库根。")?)?;
        if dest_root.starts_with(&source) {
            return Err("目标库根位于源目录内部。".into());
        }
        let dest_name = destination_name.as_deref().unwrap_or(&name);
        if !author_folder_name(dest_name) {
            return Err("目标目录名不合法。".into());
        }
        let destination = dest_root.join(dest_name);
        unused_destination(&destination)?;
        if operation == "move" {
            return rename_new(&source, &destination);
        }

        // Publish a complete copy in one rename. A failed copy leaves the original untouched.
        let staging = dest_root.join(format!(
            ".p-spider-copy-{}-{}.tmp",
            std::process::id(),
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&staging).map_err(|e| e.to_string())?;
        let copied = copy_tree(&source, &staging).and_then(|_| rename_new(&staging, &destination));
        if let Err(error) = copied {
            if let Err(cleanup) = fs::remove_dir_all(&staging) {
                return Err(format!("{error}；清理临时目录失败：{cleanup}"));
            }
            return Err(error);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}
