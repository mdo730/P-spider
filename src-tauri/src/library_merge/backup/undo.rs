//! 只跟踪本批新增的映射。撤销时核对行内容，不替换整个本地库数据库。
use super::{Connection, OpenFlags, Path, Result, OPERATIONS};
use rusqlite::{params, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Serialize, Deserialize)]
pub(super) enum Alias {
    File,
    Folder,
    Directory,
    Account,
    Scope,
}

impl Alias {
    fn table(self) -> &'static str {
        match self {
            Self::File => "file_alias",
            Self::Folder => "folder_alias",
            Self::Directory => "directory_alias",
            Self::Account => "account_alias",
            Self::Scope => "folder_route_platform",
        }
    }

    fn fingerprint(self, conn: &Connection, id: i64) -> rusqlite::Result<String> {
        let sql = format!("SELECT * FROM {} WHERE rowid=?1", self.table());
        conn.prepare_cached(&sql)?.query_row([id], |row| {
            let mut hash = Sha256::new();
            for col in 0..row.as_ref().column_count() {
                let value: String = row.get(col)?;
                hash.update((value.len() as u64).to_le_bytes());
                hash.update(value.as_bytes());
            }
            Ok(format!("{:x}", hash.finalize()))
        })
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct Inserted(Alias, i64, String);

pub(super) fn record(tx: &Transaction, kind: Alias) -> rusqlite::Result<Inserted> {
    let id = tx.last_insert_rowid();
    Ok(Inserted(kind, id, kind.fingerprint(tx, id)?))
}

pub(super) fn save(tx: &Transaction, token: &str, changes: &[Inserted]) -> Result<()> {
    let payload = serde_json::to_string(changes).map_err(|e| e.to_string())?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS import_undo(
        slot INTEGER PRIMARY KEY,token TEXT NOT NULL,changes TEXT NOT NULL,undone INTEGER NOT NULL)")
        .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT OR REPLACE INTO import_undo VALUES(1,?1,?2,0)",
        params![token, payload],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn undo_batch(data: &Path, token: &str, apply: bool) -> Result<usize> {
    let _lock = OPERATIONS.lock().map_err(|e| e.to_string())?;
    let flags = if apply {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let mut db = Connection::open_with_flags(data.join("library-merges.db"), flags)
        .map_err(|_| "本地库映射数据库不可用。".to_string())?;
    let tx = db
        .transaction_with_behavior(if apply {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        })
        .map_err(|e| e.to_string())?;
    let (payload, undone): (String, bool) = tx
        .query_row(
            "SELECT changes,undone FROM import_undo WHERE slot=1 AND token=?1",
            [token],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| "找不到该批次的本地库映射记录。".to_string())?;
    if undone && apply {
        return Ok(0);
    }
    if undone {
        return Err("此批次的本地库映射已撤销。".into());
    }
    let rows: Vec<Inserted> = serde_json::from_str(&payload).map_err(|e| e.to_string())?;
    for Inserted(kind, id, original) in &rows {
        if kind.fingerprint(&tx, *id).as_ref().ok() != Some(original) {
            return Err("本次导入的本地库映射已有变化。".into());
        }
        if apply {
            let sql = format!("DELETE FROM {} WHERE rowid=?1", kind.table());
            tx.prepare_cached(&sql)
                .and_then(|mut statement| statement.execute([id]))
                .map_err(|e| e.to_string())?;
        }
    }
    if apply {
        if rows.iter().any(|row| matches!(row.0, Alias::File)) {
            super::super::bump_visual_alias_version(&tx).map_err(|e| e.to_string())?;
        }
        tx.execute(
            "UPDATE import_undo SET undone=1 WHERE slot=1 AND token=?1",
            [token],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM import_receipt WHERE slot=1 AND token=?1",
            [token],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(rows.len())
}
