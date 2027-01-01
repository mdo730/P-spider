use super::{norm, open_database, Result, OPERATIONS};
use crate::agent_library::author_folder_name;
use rusqlite::{params, types::ToSql, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};

pub const ARCHIVE_NAME: &str = "library-merge-maps.json";
mod undo;
use undo::Alias;
pub(crate) use undo::undo_batch;

#[derive(Default, Deserialize, Serialize)]
pub struct Backup {
    // Local download receipts are intentionally installation-specific.
    files: Vec<(String, PathBuf)>,
    folders: Vec<(String, String)>,
    directories: Vec<(String, PathBuf)>,
    accounts: Vec<(String, String, String, String, String)>,
    #[serde(default)]
    scopes: Vec<(String, String)>,
}

fn has_platform_scopes(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='folder_route_platform')",
        [], |row| row.get(0),
    )
}

pub(crate) fn relative_to_root(root: &str, path: &str) -> Option<PathBuf> {
    if root.is_empty() {
        return None;
    }
    let prefix = format!("{}\\", norm(root));
    if !norm(path).starts_with(&prefix) {
        return None;
    }
    Some(
        Path::new(path)
            .components()
            .skip(Path::new(root).components().count())
            .collect(),
    )
}

pub fn read(data: &Path, root: &str) -> Result<Option<Vec<u8>>> {
    let database = data.join("library-merges.db");
    if !database.is_file() || !Path::new(root).is_absolute() {
        return Ok(None);
    }
    let _lock = OPERATIONS.lock().map_err(|e| e.to_string())?;
    let conn = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let root_key = norm(root);
    let run = || -> rusqlite::Result<Backup> {
        let mut backup = Backup::default();
        let mut files = conn.prepare(
            "SELECT old_norm,new_path FROM file_alias WHERE new_norm>=?1 AND new_norm<?2 ORDER BY old_norm",
        )?;
        for row in files.query_map(
            params![format!("{root_key}\\"), format!("{root_key}]")],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )? {
            let (old, new) = row?;
            if let Some(relative) = relative_to_root(root, &new) {
                backup.files.push((old, relative));
            }
        }
        let mut folders = conn
            .prepare("SELECT old_name,target FROM folder_alias WHERE root=?1 ORDER BY old_name")?;
        backup.folders = folders
            .query_map([&root_key], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut directories = conn.prepare(
            "SELECT old_path,target_path FROM directory_alias WHERE root=?1 ORDER BY old_path",
        )?;
        backup.directories = directories
            .query_map([&root_key], |row| {
                Ok((row.get(0)?, PathBuf::from(row.get::<_, String>(1)?)))
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut accounts = conn.prepare(
            "SELECT platform,kind,value,user_id,target FROM account_alias WHERE root=?1 ORDER BY platform,kind,value",
        )?;
        backup.accounts = accounts
            .query_map([&root_key], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })?
            .collect::<rusqlite::Result<_>>()?;
        if has_platform_scopes(&conn)? {
            let mut scopes = conn.prepare(
                "SELECT old_name,platform FROM folder_route_platform WHERE root=?1 ORDER BY old_name",
            )?;
            backup.scopes = scopes
                .query_map([&root_key], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?;
        }
        Ok(backup)
    };
    let backup = run().map_err(|e| e.to_string())?;
    if backup.files.is_empty()
        && backup.folders.is_empty()
        && backup.directories.is_empty()
        && backup.accounts.is_empty()
        && backup.scopes.is_empty()
    {
        return Ok(None);
    }
    serde_json::to_vec(&backup)
        .map(Some)
        .map_err(|e| e.to_string())
}

fn valid_author(name: &str) -> bool {
    author_folder_name(name) && !name.eq_ignore_ascii_case("hpoi")
}

fn valid_relative(path: &Path) -> bool {
    let mut parts = path.components();
    matches!(parts.next(), Some(Component::Normal(name)) if name.to_str().is_some_and(valid_author))
        && parts.all(|part| matches!(part, Component::Normal(name) if name.to_str().is_some_and(|name| {
            !name.ends_with([' ', '.']) && !name.chars().any(|ch| ch.is_control() || "/\\:*?\"<>|".contains(ch))
        })))
}

pub fn import(
    data: &Path,
    legacy_root: &str,
    current_root: &str,
    backup: &Backup,
    dry_run: bool,
) -> Result<(usize, usize)> {
    import_batch(data, legacy_root, current_root, backup, dry_run, None)
}

// 与映射在同一事务内提交，避免进程在 SQLite 提交后、文件日志清理前退出时误回退。
pub(crate) fn batch_committed(data: &Path, token: &str) -> Result<bool> {
    let db = data.join("library-merges.db");
    if !db.try_exists().map_err(|e| e.to_string())? {
        return Ok(false);
    }
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|e| e.to_string())?;
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='import_receipt')",
        [], |row| row.get(0),
    ).map_err(|e| e.to_string())?;
    if !exists {
        return Ok(false);
    }
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM import_receipt WHERE slot=1 AND token=?1)",
        [token], |row| row.get(0),
    ).map_err(|e| e.to_string())
}

pub(crate) fn import_batch(
    data: &Path,
    legacy_root: &str,
    current_root: &str,
    backup: &Backup,
    dry_run: bool,
    token: Option<&str>,
) -> Result<(usize, usize)> {
    let total = backup.files.len()
        + backup.folders.len()
        + backup.directories.len()
        + backup.accounts.len()
        + backup.scopes.len();
    if total == 0 || !Path::new(current_root).is_absolute() {
        return Ok((0, total));
    }
    let _lock = OPERATIONS.lock().map_err(|e| e.to_string())?;
    let database = data.join("library-merges.db");
    let preview = if dry_run {
        database
            .is_file()
            .then(|| Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY))
            .transpose()
            .map_err(|e| e.to_string())?
    } else {
        None
    };
    let mut writer = (!dry_run).then(|| open_database(&database)).transpose()?;
    let preview_has_scopes = preview
        .as_ref()
        .map(has_platform_scopes)
        .transpose()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let transaction = writer
        .as_mut()
        .map(Connection::transaction)
        .transpose()
        .map_err(|e| e.to_string())?;
    let mut added = 0;
    let mut inserted = Vec::new();
    let mut merge = |kind: Alias, insert: &str,
                     exists: &str,
                     values: &[&dyn ToSql],
                     key_count: usize|
     -> rusqlite::Result<()> {
        if let Some(tx) = &transaction {
            let changed = tx.prepare_cached(insert)?.execute(values)?;
            added += changed;
            if changed > 0 && token.is_some() {
                inserted.push(undo::record(tx, kind)?);
            }
        } else if let Some(conn) = &preview {
            let found: bool = conn
                .prepare_cached(exists)?
                .query_row(&values[..key_count], |row| row.get(0))?;
            added += usize::from(!found);
        } else {
            added += 1;
        }
        Ok(())
    };
    let root = Path::new(current_root);
    let root_key = norm(current_root);
    let mut run = || -> rusqlite::Result<()> {
        for (old, target) in &backup.files {
            if !Path::new(old).is_absolute()
                || !valid_relative(target)
                || target.components().count() < 2
            {
                continue;
            }
            let old = relative_to_root(legacy_root, old)
                .filter(|p| valid_relative(p))
                .map(|p| norm(&root.join(p).to_string_lossy()))
                .unwrap_or_else(|| norm(old));
            let new_path = root.join(target);
            let new_path = new_path.to_string_lossy();
            let new_norm = norm(&new_path);
            let file_name = target.file_name().unwrap_or_default().to_string_lossy();
            if old == new_norm || Path::new(&old).is_file() {
                continue;
            }
            merge(
                Alias::File,
                "INSERT OR IGNORE INTO file_alias VALUES(?1,?2,?3,?4)",
                "SELECT EXISTS(SELECT 1 FROM file_alias WHERE old_norm=?1)",
                params![old, new_path, new_norm, file_name],
                1,
            )?;
        }
        for (old, target) in &backup.folders {
            if !valid_author(old)
                || !valid_author(target)
                || norm(old) == norm(target)
                || root.join(old).exists()
            {
                continue;
            }
            merge(
                Alias::Folder,
                "INSERT OR IGNORE INTO folder_alias VALUES(?1,?2,?3)",
                "SELECT EXISTS(SELECT 1 FROM folder_alias WHERE root=?1 AND old_name=?2)",
                params![root_key, norm(old), target],
                2,
            )?;
        }
        for (old, target) in &backup.directories {
            if !valid_relative(Path::new(old))
                || !valid_relative(target)
                || Path::new(old).components().count() < 2
                || target.components().count() < 2
                || root.join(old).exists()
            {
                continue;
            }
            let path = target.to_string_lossy();
            merge(
                Alias::Directory,
                "INSERT OR IGNORE INTO directory_alias VALUES(?1,?2,?3,?4)",
                "SELECT EXISTS(SELECT 1 FROM directory_alias WHERE root=?1 AND old_path=?2)",
                params![root_key, norm(old), path, norm(&path)],
                2,
            )?;
        }
        for (platform, kind, value, id, target) in &backup.accounts {
            if !valid_author(target)
                || platform.is_empty()
                || id.is_empty()
                || value.is_empty()
                || (kind != "un" && (kind != "id" || !value.eq_ignore_ascii_case(id)))
            {
                continue;
            }
            merge(
                Alias::Account,
                "INSERT OR IGNORE INTO account_alias VALUES(?1,?2,?3,?4,?5,?6)",
                "SELECT EXISTS(SELECT 1 FROM account_alias WHERE root=?1 AND platform=?2 AND kind=?3 AND value=?4)",
                params![root_key, platform, kind, value.to_lowercase(), id, target], 4,
            )?;
        }
        for (old, platform) in &backup.scopes {
            if !valid_author(old) || platform.is_empty() || root.join(old).exists() {
                continue;
            }
            let key = norm(old);
            if let Some(conn) = transaction.as_deref().or(preview.as_ref()) {
                use rusqlite::OptionalExtension;
                let existing: Option<String> = conn
                    .query_row(
                        "SELECT target FROM folder_alias WHERE root=?1 AND old_name=?2",
                        params![root_key, key],
                        |row| row.get(0),
                    )
                    .optional()?;
                if existing.as_ref().is_some_and(|target| {
                    !backup
                        .folders
                        .iter()
                        .any(|(name, to)| name == old && to == target)
                }) {
                    continue;
                }
            }
            merge(
                Alias::Scope,
                "INSERT OR IGNORE INTO folder_route_platform VALUES(?1,?2,?3)",
                if preview_has_scopes {
                    "SELECT EXISTS(SELECT 1 FROM folder_route_platform WHERE root=?1 AND old_name=?2)"
                } else {
                    "SELECT 0 WHERE ?1 IS NOT NULL AND ?2 IS NOT NULL"
                },
                params![root_key, key, platform],
                2,
            )?;
        }
        Ok(())
    };
    run().map_err(|e| e.to_string())?;
    if let Some(tx) = transaction {
        if added > 0 && !backup.files.is_empty() {
            super::bump_visual_alias_version(&tx).map_err(|e| e.to_string())?;
        }
        if let Some(token) = token {
            undo::save(&tx, token, &inserted)?;
            tx.execute_batch("CREATE TABLE IF NOT EXISTS import_receipt(slot INTEGER PRIMARY KEY,token TEXT NOT NULL)")
                .map_err(|e| e.to_string())?;
            tx.execute("INSERT OR REPLACE INTO import_receipt VALUES(1,?1)", [token])
                .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok((added, total - added))
}
