//! 单实例启动后、加载用户数据之前恢复中断的增量导入。
//! 日志只含白名单文件名、校验值和批次号，不保存正文、凭据或来源路径。
use super::{replace_file, StagedFile, SYNC_FILES};
use crate::library_merge::{backup, digest};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs, io::ErrorKind, path::Path};

const JOURNAL: &str = ".p-spider-import-pending.json";
const LAST: &str = ".p-spider-import-last.json";
const REQUEST: &str = ".p-spider-import-undo-request.json";
const UNDOING: &str = ".p-spider-import-undoing.json";
static STARTUP_ERROR: std::sync::OnceLock<String> = std::sync::OnceLock::new();
static UNDONE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

pub(super) fn on_startup(dir: &Path) -> Result<(), String> {
    recover(dir)
        .and_then(|_| resume_undo(dir))
        .inspect(|done| {
            let _ = UNDONE.set(*done);
        })
        .map(|_| ())
        .inspect_err(|error| {
            let _ = STARTUP_ERROR.set(error.clone());
        })
}

#[derive(Serialize, Deserialize)]
struct Entry {
    name: String,
    before: Option<String>,
    after: String,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Journal {
    version: u8,
    stamp: u64,
    maps: Option<String>,
    files: Vec<Entry>,
}

pub(super) fn temp_path(dir: &Path, name: &str, stamp: u64) -> std::path::PathBuf {
    dir.join(format!(".{name}.import-{stamp}.tmp"))
}

impl Journal {
    pub(super) fn verify_original(&self, dir: &Path, name: &str) -> Result<(), String> {
        let entry = self
            .files
            .iter()
            .find(|entry| entry.name == name)
            .ok_or("缺少导入日志条目")?;
        if dir
            .join(format!("{name}.tmp"))
            .try_exists()
            .map_err(|e| e.to_string())?
            || checksum(&dir.join(name))? != entry.before
        {
            return Err(format!("{name} 正在写入或已变化，停止导入。"));
        }
        Ok(())
    }
}

fn checksum(path: &Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => digest(path).map(|(hash, _)| Some(hash)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub(super) fn check_idle(dir: &Path) -> Result<(), String> {
    if dir.join(REQUEST).try_exists().map_err(|e| e.to_string())?
        || dir.join(UNDOING).try_exists().map_err(|e| e.to_string())?
    {
        return Err(STARTUP_ERROR
            .get()
            .cloned()
            .unwrap_or_else(|| "正在等待撤销上次导入，请重启客户端。".into()));
    }
    if dir.join(JOURNAL).try_exists().map_err(|e| e.to_string())? {
        if let Some(error) = STARTUP_ERROR.get() {
            return Err(format!(
                "上次导入未能自动恢复。{error}。请保留原件与备份，核对后再重试。"
            ));
        }
        return Err("上次导入尚未恢复。请重启客户端并核对导入备份。".into());
    }
    Ok(())
}

pub(super) fn begin(
    dir: &Path,
    pending: &[(String, Vec<u8>)],
    stamp: u64,
    token: Option<&str>,
) -> Result<Journal, String> {
    check_idle(dir)?;
    let mut files = Vec::with_capacity(pending.len());
    for (name, bytes) in pending {
        if temp_path(dir, name, stamp)
            .try_exists()
            .map_err(|e| e.to_string())?
            || dir
                .join(format!("{name}.tmp"))
                .try_exists()
                .map_err(|e| e.to_string())?
        {
            return Err(format!("无法暂存 {name}，临时路径已被占用，未替换原文件。"));
        }
        if dir
            .join(format!("{name}.bak-import-{stamp}"))
            .try_exists()
            .map_err(|e| e.to_string())?
        {
            return Err(format!("已有同名备份，未替换 {name}。"));
        }
        files.push(Entry {
            name: name.clone(),
            before: checksum(&dir.join(name))?,
            after: format!("{:x}", Sha256::digest(bytes)),
        });
    }
    files.sort_by_key(|entry| entry.name == "downloads.jsonl");
    let journal = Journal {
        version: 2,
        stamp,
        maps: token.map(str::to_owned),
        files,
    };
    let bytes = serde_json::to_vec(&journal).map_err(|e| e.to_string())?;
    let mut tmp = StagedFile::write(dir.join(format!("{JOURNAL}.{stamp}")), bytes.as_slice())
        .map_err(|e| e.to_string())?;
    fs::rename(&tmp.path, dir.join(JOURNAL)).map_err(|e| e.to_string())?;
    tmp.published = true;
    Ok(journal)
}

pub(super) fn clear(dir: &Path) -> Result<(), String> {
    fs::remove_file(dir.join(JOURNAL)).map_err(|e| format!("未能清理导入日志：{e}"))
}

pub(super) fn commit(dir: &Path) -> Result<(), String> {
    fs::rename(dir.join(JOURNAL), dir.join(LAST)).map_err(|e| format!("未能保存撤销记录：{e}"))
}

fn read(dir: &Path, filename: &str) -> Result<Option<Journal>, String> {
    let path = dir.join(filename);
    match fs::symlink_metadata(&path) {
        Ok(meta)
            if meta.is_file() && !crate::agent_library::is_link(&meta) && meta.len() <= 65536 => {}
        Ok(_) => return Err("导入日志不是有效的本地文件，已保留全部文件。".into()),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    }
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    let journal: Journal =
        serde_json::from_slice(&bytes).map_err(|e| format!("导入日志损坏：{e}"))?;
    let mut names = HashSet::new();
    let valid_hash = |hash: &str| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit());
    if !matches!(journal.version, 1 | 2)
        || (journal.files.is_empty() && journal.maps.is_none())
        || journal.files.iter().any(|f| {
            // 兼容隔离登录信息之前的中断记录，不能将登录文件放回导入白名单。
            !(SYNC_FILES.contains(&f.name.as_str())
                || (journal.version == 1 && filename == JOURNAL && f.name == "hpoi-auth.json"))
                || !names.insert(&f.name)
                || !valid_hash(&f.after)
                || f.before.as_deref().is_some_and(|h| !valid_hash(h))
        })
    {
        return Err("导入日志不符合当前格式，已保留全部文件。".into());
    }
    Ok(Some(journal))
}

pub(super) fn recover(dir: &Path) -> Result<(), String> {
    let Some(journal) = read(dir, JOURNAL)? else {
        return Ok(());
    };
    if let Some(token) = &journal.maps {
        if backup::batch_committed(dir, token)? {
            return commit(dir);
        }
    }
    restore(dir, &journal)?;
    clear(dir)
}

fn restore(dir: &Path, journal: &Journal) -> Result<(), String> {
    // 只有目标仍是本次写入且备份与导入前一致时才回退。逐项可重入，恢复期间
    // 再次中断时，已经恢复的文件会命中 before 分支。
    let mut conflicts = Vec::new();
    for entry in journal.files.iter().rev() {
        let name = &entry.name;
        let current = checksum(&dir.join(name))?;
        let backup = dir.join(format!("{name}.bak-import-{}", journal.stamp));
        let tmp = if journal.version == 1 {
            dir.join(format!("{name}.tmp"))
        } else {
            temp_path(dir, name, journal.stamp)
        };
        let staged = checksum(&tmp)?;
        let saved = checksum(&backup)?;
        if current == entry.before {
            if saved.is_some() && saved == entry.before {
                fs::remove_file(&backup).map_err(|e| e.to_string())?;
            }
        } else if current.as_ref() == Some(&entry.after)
            && saved == entry.before
            && staged.is_none()
        {
            replace_file(dir, name, saved.as_ref().map(|_| backup.as_path()))?;
        } else {
            conflicts.push(name.as_str());
            continue;
        }
        if let Some(hash) = staged {
            if hash == entry.after {
                fs::remove_file(&tmp).map_err(|e| e.to_string())?;
            } else {
                // 中断可能发生在写临时文件的过程中。保留未核实的字节，释放暂存路径。
                let partial = dir.join(format!("{name}.interrupted-{}", journal.stamp));
                if partial.try_exists().map_err(|e| e.to_string())? {
                    return Err(format!("请核对 {name} 的中断副本。"));
                }
                fs::rename(&tmp, partial).map_err(|e| e.to_string())?;
            }
        }
    }
    if !conflicts.is_empty() {
        return Err(format!(
            "原件或备份与导入日志不符，请核对：{}",
            conflicts.join("、")
        ));
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UndoPreview {
    pub(super) batch: String,
    stamp: u64,
    pub(super) restore: Vec<String>,
    pub(super) remove: Vec<String>,
    pub(super) mappings: usize,
    pub(super) conflicts: Vec<String>,
}

fn inspect(dir: &Path, journal: &Journal) -> Result<UndoPreview, String> {
    let bytes = serde_json::to_vec(journal).map_err(|e| e.to_string())?;
    let mut result = UndoPreview {
        batch: format!("{:x}", Sha256::digest(bytes)),
        stamp: journal.stamp,
        restore: vec![],
        remove: vec![],
        mappings: 0,
        conflicts: vec![],
    };
    for entry in &journal.files {
        let name = &entry.name;
        let backup = dir.join(format!("{name}.bak-import-{}", journal.stamp));
        if entry.before.is_some() {
            result.restore.push(name.clone());
        } else {
            result.remove.push(name.clone());
        }
        if checksum(&dir.join(name))?.as_ref() != Some(&entry.after) {
            result
                .conflicts
                .push(format!("{name} 导入后已有改动或已移除"));
        }
        if checksum(&backup)? != entry.before {
            result.conflicts.push(format!("{name} 的备份缺失或已变化"));
        }
        if dir
            .join(format!("{name}.tmp"))
            .try_exists()
            .map_err(|e| e.to_string())?
        {
            result.conflicts.push(format!("{name} 正在写入"));
        }
    }
    if let Some(token) = &journal.maps {
        match backup::undo_batch(dir, token, false) {
            Ok(count) => result.mappings = count,
            Err(reason) => result.conflicts.push(reason),
        }
    }
    Ok(result)
}

pub(super) fn preview(dir: &Path) -> Result<Option<UndoPreview>, String> {
    check_idle(dir)?;
    read(dir, LAST)?
        .map(|journal| inspect(dir, &journal))
        .transpose()
}

pub(super) fn request(dir: &Path, batch: &str) -> Result<(), String> {
    let plan = preview(dir)?.ok_or("没有可撤销的导入。")?;
    if plan.batch != batch {
        return Err("导入批次已变化，请重新预览。".into());
    }
    if !plan.conflicts.is_empty() {
        return Err(format!("已停止撤销。{}", plan.conflicts.join("、")));
    }
    fs::rename(dir.join(LAST), dir.join(REQUEST)).map_err(|e| e.to_string())
}

// 在加载数据和启动订阅任务之前重查。先保留请求，再记录执行中，进程中断后可续做。
pub(super) fn resume_undo(dir: &Path) -> Result<bool, String> {
    if let Some(journal) = read(dir, REQUEST)? {
        if dir.join(UNDOING).try_exists().map_err(|e| e.to_string())?
            || dir.join(LAST).try_exists().map_err(|e| e.to_string())?
        {
            return Err("检测到多个撤销批次，已停止恢复。".into());
        }
        let plan = inspect(dir, &journal)?;
        if !plan.conflicts.is_empty() {
            fs::rename(dir.join(REQUEST), dir.join(LAST)).map_err(|e| e.to_string())?;
            return Err(format!(
                "已取消撤销，保留现有数据。{}",
                plan.conflicts.join("、")
            ));
        }
        fs::rename(dir.join(REQUEST), dir.join(UNDOING)).map_err(|e| e.to_string())?;
    }
    let Some(journal) = read(dir, UNDOING)? else {
        return Ok(false);
    };
    if let Some(token) = &journal.maps {
        backup::undo_batch(dir, token, true)?;
    }
    restore(dir, &journal)?;
    fs::remove_file(dir.join(UNDOING)).map_err(|e| e.to_string())?;
    Ok(true)
}

pub(super) fn startup_notice() -> Option<String> {
    STARTUP_ERROR.get().cloned().or_else(|| {
        UNDONE
            .get()
            .is_some_and(|v| *v)
            .then(|| "上次导入已撤销，原有数据已恢复。".into())
    })
}
