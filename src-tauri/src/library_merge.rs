use crate::agent_library::{is_link, recycle, rename_new, root_path, source_folder, OPERATIONS};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File, OpenOptions},
    io::{BufReader, Read},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        OnceLock,
    },
};
use tauri::AppHandle;

pub(crate) mod backup;

type Result<T> = std::result::Result<T, String>;
static STAGING_ID: AtomicU64 = AtomicU64::new(0);
static DATABASE: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn norm(path: &str) -> String {
    path.replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

pub(crate) fn database(app: &AppHandle) -> Result<PathBuf> {
    if let Some(path) = DATABASE.get() {
        return Ok(path.clone());
    }
    let app_dir = app
        .path_resolver()
        .app_data_dir()
        .ok_or("找不到应用数据目录。")?;
    fs::create_dir_all(&app_dir).map_err(|e| e.to_string())?;
    let path = app_dir.join("library-merges.db");
    open_database(&path)?;
    let _ = DATABASE.set(path.clone());
    Ok(path)
}

fn open_database(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS file_alias(old_norm TEXT PRIMARY KEY, new_path TEXT NOT NULL,
          new_norm TEXT NOT NULL, file_name TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS file_alias_destination ON file_alias(new_norm);
         CREATE TABLE IF NOT EXISTS folder_alias(root TEXT NOT NULL, old_name TEXT NOT NULL,
          target TEXT NOT NULL, PRIMARY KEY(root, old_name));
         CREATE TABLE IF NOT EXISTS account_alias(root TEXT NOT NULL, platform TEXT NOT NULL,
          kind TEXT NOT NULL, value TEXT NOT NULL, user_id TEXT NOT NULL, target TEXT NOT NULL,
          PRIMARY KEY(root, platform, kind, value));
         CREATE TABLE IF NOT EXISTS directory_alias(root TEXT NOT NULL, old_path TEXT NOT NULL,
          target_path TEXT NOT NULL, target_norm TEXT NOT NULL, PRIMARY KEY(root, old_path));
         CREATE TABLE IF NOT EXISTS folder_route_platform(root TEXT NOT NULL, old_name TEXT NOT NULL,
          platform TEXT NOT NULL, PRIMARY KEY(root, old_name));
         CREATE TABLE IF NOT EXISTS local_use(path_norm TEXT PRIMARY KEY, at INTEGER NOT NULL);",
    )
    .map_err(|e| e.to_string())?;
    Ok(conn)
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeFolders {
    root: String,
    name: String,
    target_root: String,
    target_name: String,
}

#[derive(Deserialize)]
pub struct Account {
    platform: String,
    id: String,
    usernames: Vec<String>,
}

#[derive(Clone)]
struct Entry {
    relative: PathBuf,
    is_dir: bool,
}

fn entries(folder: &Path) -> Result<Vec<Entry>> {
    fn visit(folder: &Path, relative: &Path, out: &mut Vec<Entry>) -> Result<()> {
        let mut children = fs::read_dir(folder.join(relative))
            .map_err(|e| e.to_string())?
            .collect::<std::io::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        children.sort_by_key(|entry| entry.file_name());
        for child in children {
            let metadata = fs::symlink_metadata(child.path()).map_err(|e| e.to_string())?;
            if is_link(&metadata) || !(metadata.is_dir() || metadata.is_file()) {
                return Err("目录内含重解析点、链接或特殊文件，无法安全合并。".into());
            }
            let relative = relative.join(child.file_name());
            let file_name = relative
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("发现无法表示的文件名。")?;
            if file_name.to_ascii_lowercase().ends_with(".aria2") {
                return Err("发现未完成下载的 .aria2 文件，请先处理下载任务。".into());
            }
            let is_dir = metadata.is_dir();
            out.push(Entry {
                relative: relative.clone(),
                is_dir,
            });
            if is_dir {
                visit(folder, &relative, out)?;
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    visit(folder, Path::new(""), &mut out)?;
    Ok(out)
}

pub(crate) fn digest(file: &Path) -> Result<(String, u64)> {
    let metadata = fs::symlink_metadata(file).map_err(|e| e.to_string())?;
    if !metadata.is_file() || is_link(&metadata) {
        return Err("待核对文件已被替换。".into());
    }
    let mut reader = BufReader::new(File::open(file).map_err(|e| e.to_string())?);
    let mut bytes = [0; 64 * 1024];
    let mut hash = Sha256::new();
    let mut size = 0;
    loop {
        let len = reader.read(&mut bytes).map_err(|e| e.to_string())?;
        if len == 0 {
            return Ok((format!("{:x}", hash.finalize()), size));
        }
        size += len as u64;
        hash.update(&bytes[..len]);
    }
}

fn relative_key(path: &Path) -> String {
    norm(&path.to_string_lossy())
}

fn numbered(path: &Path, number: usize, is_dir: bool) -> Result<PathBuf> {
    let name = if is_dir {
        path.file_name()
    } else {
        path.file_stem()
    }
    .and_then(|name| name.to_str())
    .ok_or("文件名无效。")?;
    let suffix = format!(" (合并 {number})");
    let ext = if is_dir {
        None
    } else {
        path.extension().and_then(|e| e.to_str())
    };
    let ext = ext.map_or(String::new(), |e| format!(".{e}"));
    let budget =
        255usize.saturating_sub(suffix.encode_utf16().count() + ext.encode_utf16().count());
    if budget == 0 {
        return Err("文件扩展名过长，无法保留重名文件。".into());
    }
    let mut len = 0;
    let shortened: String = name
        .chars()
        .take_while(|ch| {
            len += ch.len_utf16();
            len <= budget
        })
        .collect();
    Ok(path.with_file_name(format!("{shortened}{suffix}{ext}")))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileStep {
    from: PathBuf,
    to: PathBuf,
    hash: String,
    bytes: u64,
    identical: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    directories: BTreeMap<PathBuf, PathBuf>,
    files: Vec<FileStep>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    token: String,
    file_count: usize,
    renamed_count: usize,
    identical_count: usize,
    bytes_to_copy: u64,
    examples: Vec<Example>,
}

#[derive(Serialize)]
struct Example {
    from: PathBuf,
    to: PathBuf,
    disposition: &'static str,
}

fn plan_paths(folders: &MergeFolders) -> Result<(PathBuf, PathBuf)> {
    if [&folders.name, &folders.target_name]
        .iter()
        .any(|name| name.eq_ignore_ascii_case("hpoi"))
    {
        return Err("请选择作者目录。".into());
    }
    let source = source_folder(&root_path(&folders.root)?, &folders.name, None)?;
    let target = source_folder(
        &root_path(&folders.target_root)?,
        &folders.target_name,
        None,
    )?;
    let left = relative_key(&source);
    let right = relative_key(&target);
    if left == right
        || left.starts_with(&format!("{right}\\"))
        || right.starts_with(&format!("{left}\\"))
    {
        return Err("请选择两个互不包含的作者目录。".into());
    }
    Ok((source, target))
}

fn plan(source: &Path, target: &Path) -> Result<Plan> {
    let mut occupied: HashMap<_, _> = entries(target)?
        .into_iter()
        .map(|entry| (relative_key(&entry.relative), (entry, true)))
        .collect();
    let mut directories = BTreeMap::new();
    directories.insert(PathBuf::new(), PathBuf::new());
    let mut files = Vec::new();
    for Entry {
        relative: from,
        is_dir,
    } in entries(source)?
    {
        let parent = &directories[from.parent().ok_or("文件路径无效。")?];
        let desired = parent.join(from.file_name().ok_or("文件名无效。")?);
        let hash = if is_dir {
            None
        } else {
            Some(digest(&source.join(&from))?)
        };
        for n in 0..100_000 {
            let candidate = if n == 0 {
                desired.clone()
            } else {
                numbered(&desired, n, is_dir)?
            };
            let key = relative_key(&candidate);
            let (actual, identical) = match occupied.get(&key) {
                Some((existing, on_disk)) if *on_disk && existing.is_dir == is_dir => {
                    if !is_dir && Some(digest(&target.join(&existing.relative))?) != hash {
                        continue;
                    }
                    (existing.relative.clone(), !is_dir)
                }
                Some(_) => continue,
                None => {
                    occupied.insert(
                        key,
                        (
                            Entry {
                                relative: candidate.clone(),
                                is_dir,
                            },
                            false,
                        ),
                    );
                    (candidate, false)
                }
            };
            if let Some((hash, bytes)) = hash {
                files.push(FileStep {
                    from: from.clone(),
                    to: actual,
                    hash,
                    bytes,
                    identical,
                });
            } else {
                directories.insert(from.clone(), actual);
            }
            break;
        }
        if is_dir && !directories.contains_key(&from)
            || !is_dir && files.last().map(|step| &step.from) != Some(&from)
        {
            return Err("无法为重名项目分配安全的新名称。".into());
        }
    }
    Ok(Plan { directories, files })
}

fn renamed(step: &FileStep) -> bool {
    relative_key(&step.from) != relative_key(&step.to)
}

fn summarize(plan: &Plan, source: &Path, target: &Path) -> Result<Summary> {
    let body = serde_json::to_vec(&(source, target, plan)).map_err(|e| e.to_string())?;
    Ok(Summary {
        token: format!("{:x}", Sha256::digest(body)),
        file_count: plan.files.len(),
        renamed_count: plan.files.iter().filter(|step| renamed(step)).count(),
        identical_count: plan.files.iter().filter(|step| step.identical).count(),
        bytes_to_copy: plan
            .files
            .iter()
            .filter(|step| !step.identical)
            .map(|step| step.bytes)
            .sum(),
        examples: plan
            .files
            .iter()
            .filter(|step| step.identical || renamed(step))
            .chain(
                plan.files
                    .iter()
                    .filter(|step| !(step.identical || renamed(step))),
            )
            .take(12)
            .map(|step| Example {
                from: step.from.clone(),
                to: step.to.clone(),
                disposition: if step.identical {
                    "identical"
                } else if renamed(step) {
                    "rename"
                } else {
                    "copy"
                },
            })
            .collect(),
    })
}

#[tauri::command]
pub async fn agent_library_merge_plan(folders: MergeFolders) -> Result<Summary> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = OPERATIONS.lock().map_err(|e| e.to_string())?;
        let (source, target) = plan_paths(&folders)?;
        summarize(&plan(&source, &target)?, &source, &target)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn plain_parents(root: &Path, relative: &Path) -> Result<()> {
    let mut path = root.to_owned();
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Err("目标路径不在作者目录中。".into());
        };
        path.push(name);
        let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if !metadata.is_dir() || is_link(&metadata) {
            return Err("目录已被替换或包含重解析点。".into());
        }
    }
    Ok(())
}

fn ensure_parent(root: &Path, relative: &Path) -> Result<()> {
    let parent = relative.parent().ok_or("目标路径无效。")?;
    plain_parents(
        root.parent().ok_or("库根无效。")?,
        Path::new(root.file_name().ok_or("作者目录无效。")?),
    )?;
    plain_parents(root, parent)
}

fn verify(path: &Path, step: &FileStep) -> Result<()> {
    let (hash, bytes) = digest(path)?;
    if bytes != step.bytes || hash != step.hash {
        return Err(format!("文件内容已变化：{}", step.from.display()));
    }
    Ok(())
}

fn publish(source: &Path, target: &Path, plan: &Plan) -> Result<()> {
    let staging = target.parent().ok_or("找不到目标库根。")?.join(format!(
        ".p-spider-merge-{}-{}",
        std::process::id(),
        STAGING_ID.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir(&staging).map_err(|e| e.to_string())?;
    let temporary = staging.join("copy");
    let result = (|| {
        let mut directories: Vec<_> = plan
            .directories
            .values()
            .filter(|r| !r.as_os_str().is_empty())
            .collect();
        directories.sort_by_key(|r| r.components().count());
        for relative in directories {
            ensure_parent(target, relative)?;
            let path = target.join(relative);
            if let Err(error) = fs::create_dir(&path) {
                if error.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(error.to_string());
                }
                plain_parents(target, relative)?;
            }
        }
        for step in &plan.files {
            ensure_parent(source, &step.from)?;
            ensure_parent(target, &step.to)?;
            let from = source.join(&step.from);
            let to = target.join(&step.to);
            if step.identical {
                verify(&to, step)?;
            } else {
                verify(&from, step)?;
                fs::copy(&from, &temporary).map_err(|e| e.to_string())?;
                verify(&temporary, step)?;
                let permissions = fs::metadata(&temporary)
                    .map_err(|e| e.to_string())?
                    .permissions();
                if permissions.readonly() {
                    set_staging_writable(&temporary, &permissions)?;
                }
                let flushed = OpenOptions::new()
                    .write(true)
                    .open(&temporary)
                    .and_then(|file| file.sync_all())
                    .map_err(|e| e.to_string());
                if permissions.readonly() {
                    fs::set_permissions(&temporary, permissions).map_err(|e| e.to_string())?;
                }
                flushed?;
                rename_new(&temporary, &to)?;
            }
        }
        Ok(())
    })();
    if temporary.is_file() {
        let _ = fs::remove_file(temporary);
    }
    let _ = fs::remove_dir(staging);
    result
}

#[cfg(windows)]
fn set_staging_writable(path: &Path, permissions: &fs::Permissions) -> Result<()> {
    let mut writable = permissions.clone();
    writable.set_readonly(false);
    fs::set_permissions(path, writable).map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn set_staging_writable(path: &Path, permissions: &fs::Permissions) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(permissions.mode() | 0o200))
        .map_err(|e| e.to_string())
}

fn bump_visual_alias_version(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS visual_alias_version(revision INTEGER NOT NULL);
         INSERT INTO visual_alias_version SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM visual_alias_version);
         UPDATE visual_alias_version SET revision=revision+1;"
    )
}

fn store_aliases(
    conn: &mut Connection,
    folders: &MergeFolders,
    plan: &Plan,
    accounts: &[Account],
    platform: &str,
) -> Result<()> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let run = || -> rusqlite::Result<()> {
        let download_root = norm(&folders.target_root);
        let source_root = norm(&folders.root);
        let source_name = norm(&folders.name);
        let target_name = norm(&folders.target_name);
        // Earlier names follow a subsequent merge of their former destination.
        if !platform.is_empty() {
            tx.execute(
                "UPDATE folder_alias AS f SET target=?1 WHERE f.root=?2 AND f.target=?3
                 AND COALESCE((SELECT s.platform FROM folder_route_platform s
                   WHERE s.root=f.root AND s.old_name=f.old_name),
                   (SELECT CASE WHEN count(DISTINCT a.platform)=1 THEN min(a.platform) END
                    FROM account_alias a WHERE a.root=f.root AND a.target=f.target))=?4",
                params![folders.target_name, download_root, folders.name, platform],
            )?;
            tx.execute(
                "UPDATE account_alias SET target=?1 WHERE root=?2 AND target=?3 AND platform=?4",
                params![folders.target_name, download_root, folders.name, platform],
            )?;
            tx.execute(
                "DELETE FROM folder_alias WHERE root=?1 AND old_name=?2",
                params![download_root, target_name],
            )?;
            tx.execute(
                "INSERT INTO folder_route_platform VALUES(?1,?2,?3)
                 ON CONFLICT(root,old_name) DO UPDATE SET platform=excluded.platform",
                params![download_root, source_name, platform],
            )?;
            if source_name != target_name {
                tx.execute(
                    "INSERT INTO folder_alias VALUES(?1,?2,?3) ON CONFLICT(root,old_name) DO UPDATE SET target=excluded.target",
                    params![download_root, source_name, folders.target_name],
                )?;
            }
        }
        for account in accounts
            .iter()
            .filter(|a| a.platform == platform && !platform.is_empty())
        {
            let usernames = account.usernames.iter().map(|u| ("un", u.to_lowercase()));
            for (kind, key) in std::iter::once(("id", account.id.to_lowercase())).chain(usernames) {
                tx.execute(
                    "INSERT INTO account_alias VALUES(?1,?2,?3,?4,?5,?6)
                     ON CONFLICT(root,platform,kind,value) DO UPDATE SET target=excluded.target
                     WHERE user_id=excluded.user_id",
                    params![
                        download_root,
                        account.platform,
                        kind,
                        key,
                        account.id,
                        folders.target_name
                    ],
                )?;
            }
        }
        let source_base = Path::new(&folders.root).join(&folders.name);
        let destination = Path::new(&folders.target_root).join(&folders.target_name);
        let mut follow = tx.prepare(
            "UPDATE file_alias SET new_path=?1,new_norm=?2,file_name=?3 WHERE new_norm=?4",
        )?;
        let mut insert = tx.prepare(
            "INSERT INTO file_alias VALUES(?4,?1,?2,?3) ON CONFLICT(old_norm) DO UPDATE
             SET new_path=excluded.new_path,new_norm=excluded.new_norm,file_name=excluded.file_name",
        )?;
        for step in &plan.files {
            let old = source_base.join(&step.from);
            let new = destination.join(&step.to);
            let values = params![
                new.to_string_lossy(),
                relative_key(&new),
                new.file_name().unwrap_or_default().to_string_lossy(),
                relative_key(&old)
            ];
            follow.execute(values)?;
            insert.execute(values)?;
        }
        let from_base = Path::new(&folders.name);
        let to_base = Path::new(&folders.target_name);
        for (from, to) in plan.directories.iter().filter(|_| !platform.is_empty()) {
            let original = from_base.join(from);
            let absolute_old_key = relative_key(&original);
            let resolved = to_base.join(to);
            let resolved_key = relative_key(&resolved);
            let resolved_text = resolved.to_string_lossy();
            tx.execute(
                "UPDATE directory_alias AS d SET target_path=?1,target_norm=?2 WHERE d.root=?3 AND d.target_norm=?4
                 AND NOT EXISTS(SELECT 1 FROM folder_route_platform s WHERE s.root=d.root
                   AND s.old_name=substr(d.old_path,1,instr(d.old_path,'\\')-1) AND s.platform<>?5)",
                params![resolved_text, resolved_key, download_root, absolute_old_key, platform],
            )?;
            if from != to {
                tx.execute(
                    "INSERT INTO directory_alias VALUES(?1,?2,?3,?4) ON CONFLICT(root,old_path) DO UPDATE
                     SET target_path=excluded.target_path,target_norm=excluded.target_norm",
                    params![download_root, absolute_old_key, resolved_text, resolved_key],
                )?;
            }
        }
        bump_visual_alias_version(&tx)?;
        // External source roots are not download destinations.
        if source_root != download_root && !platform.is_empty() {
            tx.execute(
                "DELETE FROM folder_alias WHERE root=?1 AND old_name=?2",
                params![source_root, source_name],
            )?;
        }
        Ok(())
    };
    run().map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    removed_source: bool,
    remaining_files: usize,
    warnings: Vec<String>,
}

fn clean_source(source: &Path, target: &Path, plan: &Plan) -> Applied {
    let mut result = Applied {
        removed_source: false,
        remaining_files: 0,
        warnings: Vec::new(),
    };
    for step in &plan.files {
        let from = source.join(&step.from);
        let cleanup = (|| {
            ensure_parent(source, &step.from)?;
            ensure_parent(target, &step.to)?;
            verify(&from, step)?;
            verify(&target.join(&step.to), step)?;
            if step.identical {
                recycle(&from)
            } else {
                fs::remove_file(&from).map_err(|e| e.to_string())
            }
        })();
        if let Err(error) = cleanup {
            result.remaining_files += 1;
            if result.warnings.len() < 12 {
                result
                    .warnings
                    .push(format!("{}：{error}", step.from.display()));
            }
        }
    }
    let mut directories: Vec<_> = plan.directories.keys().collect();
    directories.sort_by_key(|dir| std::cmp::Reverse(dir.components().count()));
    for relative in directories {
        if !relative.as_os_str().is_empty() {
            let _ = fs::remove_dir(source.join(relative));
        }
    }
    result.removed_source = fs::remove_dir(source).is_ok();
    if !result.removed_source && result.warnings.is_empty() {
        result
            .warnings
            .push("旧目录仍包含新文件、受保护的项目或正在使用，已保留。".into());
    }
    result
}

#[tauri::command]
pub async fn agent_library_merge_apply(
    app: AppHandle,
    folders: MergeFolders,
    token: String,
    accounts: Vec<Account>,
    platform: String,
) -> Result<Option<Applied>> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = OPERATIONS.lock().map_err(|e| e.to_string())?;
        let (source, target) = plan_paths(&folders)?;
        let plan = plan(&source, &target)?;
        if summarize(&plan, &source, &target)?.token != token {
            return Ok(None);
        }
        let mut connection = open_database(&database(&app)?)?;
        publish(&source, &target, &plan)
            .map_err(|e| format!("原文件已保留，目标可能已有完成的副本。请重新规划。{e}"))?;
        store_aliases(&mut connection, &folders, &plan, &accounts, &platform)
            .map_err(|e| format!("原文件已保留，映射保存失败。请重新规划。{e}"))?;
        Ok(Some(clean_source(&source, &target, &plan)))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn folder_platform(
    conn: &Connection,
    root: &str,
    old: &str,
    target: &str,
) -> Result<Option<String>> {
    // Older releases stored filename aliases without a platform. Only reuse a
    // legacy alias if its destination's stored account routes agree.
    conn.query_row(
        "SELECT COALESCE(
           (SELECT platform FROM folder_route_platform WHERE root=?1 AND old_name=?2),
           (SELECT CASE WHEN count(DISTINCT platform)=1 THEN min(platform) END
              FROM account_alias WHERE root=?1 AND target=?3))",
        params![root, old, target],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

fn download_dir(
    connection: &Connection,
    root: &str,
    dir: &str,
    platform: &str,
    id: &str,
    username: &str,
) -> Result<String> {
    let root = Path::new(root);
    let normalized_dir = dir.replace('/', "\\");
    let normalized_root = root.to_string_lossy().replace('/', "\\");
    let root_text = normalized_root.trim_end_matches('\\');
    let Some(head) = normalized_dir.get(..root_text.len()) else {
        return Ok(dir.into());
    };
    if norm(head) != norm(root_text) {
        return Ok(dir.into());
    }
    let relative = match &normalized_dir[root_text.len()..] {
        "" => "",
        remainder => {
            let Some(relative) = remainder.strip_prefix('\\') else {
                return Ok(dir.into());
            };
            relative
        }
    };
    let mut parts = Path::new(relative).components();
    let folder = match parts.next() {
        Some(Component::Normal(folder)) => Some(folder),
        None => None,
        _ => return Ok(dir.into()),
    };
    let rest = parts.as_path();
    if rest
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Ok(dir.into());
    }
    let root_key = norm(root_text);
    let old_name = folder
        .map(|folder| norm(&folder.to_string_lossy()))
        .unwrap_or_default();
    let account = |kind, value: &str| -> Result<Option<String>> {
        if value.is_empty() {
            return Ok(None);
        }
        connection
            .query_row(
                "SELECT target FROM account_alias WHERE root=?1 AND platform=?2 AND kind=?3
             AND value=?4 AND (?5='' OR user_id=?5)",
                params![root_key, platform, kind, value.to_lowercase(), id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())
    };
    let destination = match account("id", id)? {
        Some(target) => Some(target),
        None => account("un", username)?,
    };
    if destination.is_none() && !id.is_empty() && !username.is_empty() {
        let reused_handle = connection
            .query_row(
                "SELECT 1 FROM account_alias WHERE root=?1 AND platform=?2 AND kind='un'
             AND value=?3 AND user_id<>?4",
                params![root_key, platform, username.to_lowercase(), id],
                |_| Ok(()),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .is_some();
        if reused_handle {
            return Ok(dir.into());
        }
    }
    let mut subdir = Path::new(relative);
    while subdir.components().count() > 1 {
        let routed = connection
            .query_row(
                "SELECT target_path FROM directory_alias WHERE root=?1 AND old_path=?2",
                params![root_key, relative_key(subdir)],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(routed) = routed {
            let target_name = Path::new(&routed)
                .components()
                .next()
                .and_then(|part| match part {
                    Component::Normal(name) => name.to_str(),
                    _ => None,
                });
            let Some(target_name) = target_name else {
                break;
            };
            if folder_platform(connection, &root_key, &old_name, target_name)?.as_deref()
                != Some(platform)
                || destination
                    .as_ref()
                    .is_some_and(|account| norm(account) != norm(target_name))
            {
                subdir = subdir.parent().ok_or("下载路径无效。")?;
                continue;
            }
            let suffix = Path::new(relative)
                .strip_prefix(subdir)
                .map_err(|e| e.to_string())?;
            return Ok(root
                .join(routed)
                .join(suffix)
                .to_string_lossy()
                .into_owned());
        }
        subdir = subdir.parent().ok_or("下载路径无效。")?;
    }
    let destination = match destination {
        Some(target) => Some(target),
        None if folder.is_some() => {
            let target = connection
                .query_row(
                    "SELECT target FROM folder_alias WHERE root=?1 AND old_name=?2",
                    params![root_key, old_name],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            match target {
                Some(target)
                    if folder_platform(connection, &root_key, &old_name, &target)?.as_deref()
                        == Some(platform) =>
                {
                    Some(target)
                }
                _ => None,
            }
        }
        None => None,
    };
    Ok(destination.map_or_else(
        || dir.into(),
        |folder| root.join(folder).join(rest).to_string_lossy().into_owned(),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteQuery {
    folder_name: Option<String>,
    platform: Option<String>,
    account_id: Option<String>,
    username: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredRoute {
    platform: Option<String>,
    key_type: String,
    value: String,
    account_id: Option<String>,
    target_folder: String,
}

#[derive(Serialize)]
pub struct RouteSnapshot {
    routes: Vec<StoredRoute>,
    truncated: bool,
}

fn route_snapshot(conn: &Connection, root: &str, query: RouteQuery) -> Result<RouteSnapshot> {
    let root = norm(root);
    let folder = query.folder_name.as_deref().map(norm).unwrap_or_default();
    let platform = query.platform.as_deref().unwrap_or("");
    let account_id = query.account_id.as_deref().unwrap_or("");
    let username = query.username.as_deref().unwrap_or("").to_lowercase();
    let read = || -> rusqlite::Result<Vec<StoredRoute>> {
        let mut statement = conn.prepare(
            "SELECT platform,kind,value,user_id,target FROM account_alias
             WHERE root=?1 AND (?2='' OR platform=?2) AND
               ((?4<>'' AND user_id=?4) OR (?4='' AND ?5<>'' AND kind='un' AND value=?5)
                 OR (?4='' AND ?5='' AND ?3<>'' AND target=?3 COLLATE NOCASE))
             ORDER BY platform, user_id, kind, value LIMIT 51",
        )?;
        let rows = statement.query_map(
            params![
                root,
                platform,
                query.folder_name.as_deref().unwrap_or(""),
                account_id,
                username
            ],
            |row| {
                Ok(StoredRoute {
                    platform: row.get(0)?,
                    key_type: row.get(1)?,
                    value: row.get(2)?,
                    account_id: row.get(3)?,
                    target_folder: row.get(4)?,
                })
            },
        )?;
        rows.collect()
    };
    let mut routes = read().map_err(|e| e.to_string())?;
    if !folder.is_empty() {
        let mut statement = conn
            .prepare(
                "SELECT old_name,target FROM folder_alias WHERE root=?1 AND
              (old_name=?2 OR target=?3 COLLATE NOCASE) ORDER BY old_name LIMIT 51",
            )
            .map_err(|e| e.to_string())?;
        let matches = statement
            .query_map(params![root, folder, query.folder_name.as_deref()], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for row in matches {
            let (value, target_folder) = row.map_err(|e| e.to_string())?;
            let scope = folder_platform(conn, &root, &value, &target_folder)?;
            if platform.is_empty() || scope.as_deref() == Some(platform) {
                routes.push(StoredRoute {
                    platform: scope,
                    value,
                    target_folder,
                    key_type: "folder".into(),
                    account_id: None,
                });
            }
        }
    }
    let truncated = routes.len() > 50;
    routes.truncate(50);
    Ok(RouteSnapshot { routes, truncated })
}

#[tauri::command]
pub async fn agent_library_route_snapshot(
    app: AppHandle,
    root: String,
    query: RouteQuery,
) -> Result<RouteSnapshot> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = Connection::open(database(&app)?).map_err(|e| e.to_string())?;
        route_snapshot(&conn, &root, query)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn agent_library_download_dir(
    app: AppHandle,
    root: String,
    dir: String,
    platform: String,
    id: String,
    username: String,
) -> Result<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = database(&app)?;
        let conn = Connection::open(path).map_err(|e| e.to_string())?;
        download_dir(&conn, &root, &dir, &platform, &id, &username)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn agent_library_history_paths(
    app: AppHandle,
    paths: Vec<String>,
) -> Result<HashMap<String, String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = Connection::open(database(&app)?).map_err(|e| e.to_string())?;
        let mut lookup = conn
            .prepare("SELECT new_path FROM file_alias WHERE old_norm=?1")
            .map_err(|e| e.to_string())?;
        let mut mapped = HashMap::new();
        for path in paths {
            if let Some(target) = lookup
                .query_row([norm(&path)], |row| row.get(0))
                .optional()
                .map_err(|e| e.to_string())?
            {
                mapped.insert(path, target);
            }
        }
        Ok(mapped)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    static FIXTURE_ID: AtomicU64 = AtomicU64::new(0);

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let folder = std::env::temp_dir().canonicalize().unwrap().join(format!(
                "p-spider-merge-fixture-{}-{stamp}-{}",
                std::process::id(),
                FIXTURE_ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&folder).unwrap();
            Self(folder)
        }

        fn folders(&self) -> MergeFolders {
            // Match how Tauri settings store the regular Windows path.
            let root = self.0.to_string_lossy();
            let root = root.strip_prefix(r"\\?\").unwrap_or(&root).to_owned();
            let folders = MergeFolders {
                root: root.clone(),
                name: "旧作者".into(),
                target_root: root,
                target_name: "现用作者".into(),
            };
            fs::create_dir(self.0.join(&folders.name)).unwrap();
            fs::create_dir(self.0.join(&folders.target_name)).unwrap();
            folders
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            if let (Ok(folder), Ok(parent)) =
                (self.0.canonicalize(), std::env::temp_dir().canonicalize())
            {
                if folder == self.0
                    && folder.parent() == Some(parent.as_path())
                    && folder
                        .file_name()
                        .unwrap()
                        .to_string_lossy()
                        .starts_with("p-spider-merge-fixture-")
                {
                    let _ = fs::remove_dir_all(folder);
                }
            }
        }
    }

    #[test]
    fn keeps_both_conflicts_and_routes_old_account_and_paths() {
        let fixture = Fixture::new();
        let folders = fixture.folders();
        let (source, target) = plan_paths(&folders).unwrap();
        fs::write(source.join("cover.jpg"), "old cover").unwrap();
        fs::write(target.join("cover.jpg"), "current cover").unwrap();
        fs::write(source.join("duplicate.jpg"), "identical").unwrap();
        fs::write(target.join("duplicate.jpg"), "identical").unwrap();
        fs::create_dir(source.join("nested")).unwrap();
        fs::write(source.join("nested").join("photo.png"), "photo").unwrap();
        fs::write(target.join("nested"), "already a file").unwrap();
        let planned = plan(&source, &target).unwrap();
        let before = summarize(&planned, &source, &target).unwrap();
        assert_eq!(
            (
                before.file_count,
                before.renamed_count,
                before.identical_count
            ),
            (3, 2, 1)
        );
        publish(&source, &target, &planned).unwrap();
        assert_eq!(
            fs::read(target.join("cover.jpg")).unwrap(),
            b"current cover"
        );
        assert_eq!(
            fs::read(target.join("cover (合并 1).jpg")).unwrap(),
            b"old cover"
        );
        assert!(source.join("cover.jpg").is_file());
        assert!(target.join("nested (合并 1)").join("photo.png").is_file());
        let mut aliases = open_database(&fixture.0.join("aliases.db")).unwrap();
        store_aliases(
            &mut aliases,
            &folders,
            &planned,
            &[Account {
                platform: "twitter".into(),
                id: "123".into(),
                usernames: vec!["formerly".into()],
            }],
            "twitter",
        )
        .unwrap();
        let old = Path::new(&folders.root).join(&folders.name);
        let new = Path::new(&folders.root).join(&folders.target_name);
        let routed = |dir: &Path, id, handle| {
            download_dir(
                &aliases,
                &folders.root,
                &dir.to_string_lossy(),
                "twitter",
                id,
                handle,
            )
            .unwrap()
        };
        assert_eq!(norm(&routed(&old, "", "")), relative_key(&new));
        assert_eq!(norm(&routed(&old, "", "Formerly")), relative_key(&new));
        assert_eq!(norm(&routed(&old, "999", "formerly")), relative_key(&old));
        assert_eq!(
            norm(&routed(Path::new(&folders.root), "123", "")),
            relative_key(&new)
        );
        assert_eq!(
            norm(&routed(&old.join("nested").join("sub"), "123", "formerly")),
            relative_key(&new.join("nested (合并 1)").join("sub"))
        );
        let recorded: String = aliases
            .query_row(
                "SELECT new_norm FROM file_alias WHERE old_norm=?1",
                [relative_key(&old.join("cover.jpg"))],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(recorded, relative_key(&new.join("cover (合并 1).jpg")));

        // An interrupted merge can be planned again without duplicating suffixes.
        let retry = plan(&source, &target).unwrap();
        assert!(retry.files.iter().all(|item| item.identical));
        assert!(retry
            .files
            .iter()
            .any(|item| item.to == Path::new("cover (合并 1).jpg")));
    }

    #[test]
    fn detects_changed_contents_and_keeps_unplanned_files_during_cleanup() {
        let fixture = Fixture::new();
        let folders = fixture.folders();
        let (source, target) = plan_paths(&folders).unwrap();
        fs::write(source.join("work.png"), b"one").unwrap();
        let first = summarize(&plan(&source, &target).unwrap(), &source, &target).unwrap();
        fs::write(source.join("work.png"), b"two").unwrap();
        let current = plan(&source, &target).unwrap();
        assert_ne!(
            first.token,
            summarize(&current, &source, &target).unwrap().token
        );
        publish(&source, &target, &current).unwrap();
        fs::write(source.join("added-after-planning.txt"), "keep").unwrap();
        let result = clean_source(&source, &target, &current);
        assert!(!result.removed_source);
        assert_eq!(fs::read(target.join("work.png")).unwrap(), b"two");
        assert!(source.join("added-after-planning.txt").is_file());
        assert!(!source.join("work.png").exists());

        let current = plan(&source, &target).unwrap();
        publish(&source, &target, &current).unwrap();
        assert!(clean_source(&source, &target, &current).removed_source);
        assert_eq!(
            fs::read(target.join("added-after-planning.txt")).unwrap(),
            b"keep"
        );
    }

    #[test]
    fn migrates_maps_to_new_root_without_copying_local_download_receipts() {
        let fixture = Fixture::new();
        let folders = fixture.folders();
        let (source, target) = plan_paths(&folders).unwrap();
        fs::write(source.join("picture.png"), "image").unwrap();
        let planned = plan(&source, &target).unwrap();
        let old_app_data = fixture.0.join("before");
        let new_app_data = fixture.0.join("after");
        fs::create_dir(&old_app_data).unwrap();
        fs::create_dir(&new_app_data).unwrap();
        let mut database = open_database(&old_app_data.join("library-merges.db")).unwrap();
        store_aliases(
            &mut database,
            &folders,
            &planned,
            &[Account {
                platform: "twitter".into(),
                id: "123".into(),
                usernames: vec!["former".into()],
            }],
            "twitter",
        )
        .unwrap();
        database
            .execute("INSERT INTO local_use VALUES('this-installation',123)", [])
            .unwrap();
        let archive = backup::read(&old_app_data, &folders.root).unwrap().unwrap();
        let maps = serde_json::from_slice::<backup::Backup>(&archive).unwrap();
        let new_root = Path::new(&folders.root).join("download-after-migration");
        fs::create_dir(&new_root).unwrap();
        let new_root = new_root.to_string_lossy();
        assert_eq!(
            backup::import(&new_app_data, &folders.root, &new_root, &maps, true).unwrap(),
            (5, 0)
        );
        assert!(!new_app_data.join("library-merges.db").exists());
        assert_eq!(
            backup::import(&new_app_data, &folders.root, &new_root, &maps, false).unwrap(),
            (5, 0)
        );
        assert_eq!(
            backup::import(&new_app_data, &folders.root, &new_root, &maps, true).unwrap(),
            (0, 5)
        );
        let old_folder = Path::new(new_root.as_ref()).join(&folders.name);
        let new_folder = Path::new(new_root.as_ref()).join(&folders.target_name);
        let db = open_database(&new_app_data.join("library-merges.db")).unwrap();
        assert_eq!(
            norm(
                &download_dir(
                    &db,
                    &new_root,
                    &old_folder.to_string_lossy(),
                    "twitter",
                    "",
                    "former"
                )
                .unwrap()
            ),
            relative_key(&new_folder)
        );
        let restored: (String, i64) = db.query_row(
            "SELECT new_path,(SELECT count(*) FROM local_use) FROM file_alias WHERE old_norm=?1",
            [relative_key(&old_folder.join("picture.png"))],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(
            restored,
            (
                new_folder
                    .join("picture.png")
                    .to_string_lossy()
                    .into_owned(),
                0
            )
        );
    }

    #[test]
    fn keeps_routes_from_multiple_merges_and_separates_download_platforms() {
        let fixture = Fixture::new();
        let mut folders = fixture.folders();
        let mut conn = open_database(&fixture.0.join("routes.db")).unwrap();
        let account = |id: &str, username: &str| Account {
            platform: "twitter".into(),
            id: id.into(),
            usernames: vec![username.into()],
        };
        let (_, target) = plan_paths(&folders).unwrap();
        for (index, name, current) in [
            (1, folders.name.clone(), account("101", "fixture_alternate")),
            (2, "Example Author @ Archive".into(), account("102", "fixture_legacy")),
        ] {
            folders.name = name;
            let source = target.parent().unwrap().join(&folders.name);
            if !source.exists() {
                fs::create_dir(&source).unwrap();
            }
            fs::write(source.join(format!("{index}.jpg")), [index]).unwrap();
            let planned = plan(&source, &target).unwrap();
            publish(&source, &target, &planned).unwrap();
            store_aliases(
                &mut conn,
                &folders,
                &planned,
                &[current, account("103", "fixture_current")],
                "twitter",
            )
            .unwrap();
            assert!(clean_source(&source, &target, &planned).removed_source);
        }
        let old = Path::new(&folders.root).join(&folders.name).join("post");
        let expected = Path::new(&folders.root)
            .join(&folders.target_name)
            .join("post");
        let resolve = |platform, id, handle| {
            download_dir(
                &conn,
                &folders.root,
                &old.to_string_lossy(),
                platform,
                id,
                handle,
            )
            .unwrap()
        };
        for (id, handle) in [
            ("101", "fixture_alternate"),
            ("102", "fixture_legacy"),
            ("103", "fixture_current"),
        ] {
            assert_eq!(
                norm(&resolve("twitter", id, handle)),
                relative_key(&expected)
            );
            assert_eq!(norm(&resolve("pawchive", id, handle)), relative_key(&old));
        }
        assert_eq!(norm(&resolve("twitter", "", "")), relative_key(&expected));
        assert_eq!(norm(&resolve("pawchive", "", "")), relative_key(&old));
        let saved = route_snapshot(
            &conn,
            &folders.root,
            RouteQuery {
                folder_name: Some(folders.target_name.clone()),
                platform: Some("twitter".into()),
                account_id: None,
                username: None,
            },
        )
        .unwrap();
        let accounts: Vec<_> = saved
            .routes
            .iter()
            .filter(|row| row.key_type == "id")
            .map(|row| row.value.as_str())
            .collect();
        assert_eq!(accounts, ["101", "102", "103"]);

        // Earlier app builds had no explicit platform column for folder aliases.
        conn.execute("DELETE FROM folder_route_platform", [])
            .unwrap();
        assert_eq!(norm(&resolve("twitter", "", "")), relative_key(&expected));
        assert_eq!(norm(&resolve("pawchive", "", "")), relative_key(&old));
    }
}
