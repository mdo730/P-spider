//! 下载历史（SQLite）。
//!
//! 首次使用时把 `appData/downloads.jsonl`（可能几十 MB / 14 万条）建成 `history.db`，
//! 之后本地库按路径、时间流按时间查询，**JS 不再常驻全部记录**。
//! 新下载仍追加写 jsonl（备份/导出），同时入库。

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::io::BufRead;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::AppHandle;

static BUILD_LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HistRecord {
  pub post_id: String,
  pub tweet_time: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub full_text: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub username: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub display_name: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub avatar: Option<String>,
  pub media_type: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub media_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub video_url: Option<String>,
  pub file_path: String,
  pub file_name: String,
  pub downloaded_at: i64,
  pub source: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub platform: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub post_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub user_id: Option<String>,
}

#[derive(Serialize)]
pub struct SegmentPlatform {
  seg: String,
  platform: String,
}

fn app_dir(app: &AppHandle) -> Result<PathBuf, String> {
  app.path_resolver()
    .app_data_dir()
    .ok_or_else(|| "无法获取应用数据目录".to_string())
}

fn db_path(app: &AppHandle) -> Result<PathBuf, String> {
  Ok(app_dir(app)?.join("history.db"))
}
fn jsonl_path(app: &AppHandle) -> Result<PathBuf, String> {
  Ok(app_dir(app)?.join("downloads.jsonl"))
}

fn norm_path(p: &str) -> String {
  p.replace('/', "\\").to_lowercase()
}

fn insert_row(conn: &Connection, r: &HistRecord) -> rusqlite::Result<()> {
  conn.execute(
    "INSERT INTO hist(post_id,tweet_time,full_text,username,display_name,avatar,media_type,media_url,video_url,file_path,path_norm,file_name,downloaded_at,source,platform,post_url,user_id)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    rusqlite::params![
      r.post_id, r.tweet_time, r.full_text, r.username, r.display_name, r.avatar,
      r.media_type, r.media_url, r.video_url, r.file_path, norm_path(&r.file_path),
      r.file_name, r.downloaded_at, r.source, r.platform, r.post_url, r.user_id,
    ],
  )?;
  Ok(())
}

fn build_db(app: &AppHandle, path: &PathBuf) -> Result<(), String> {
  build_db_from(&app_dir(app)?, path)
}

const HIST_SCHEMA: &str = "CREATE TABLE hist(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id TEXT, tweet_time TEXT, full_text TEXT, username TEXT, display_name TEXT,
  avatar TEXT, media_type TEXT, media_url TEXT, video_url TEXT,
  file_path TEXT, path_norm TEXT, file_name TEXT, downloaded_at INTEGER,
  source TEXT, platform TEXT, post_url TEXT, user_id TEXT);
  CREATE INDEX idx_hist_path ON hist(path_norm);
  CREATE INDEX idx_hist_time ON hist(tweet_time);";

fn build_db_from(dir: &PathBuf, path: &PathBuf) -> Result<(), String> {
  let jsonl = dir.join("downloads.jsonl");
  let mut conn = Connection::open(path).map_err(|e| e.to_string())?;
  conn
    .execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF;")
    .map_err(|e| e.to_string())?;
  conn.execute_batch(HIST_SCHEMA).map_err(|e| e.to_string())?;
  if !jsonl.is_file() {
    return Ok(());
  }
  let f = std::fs::File::open(&jsonl).map_err(|e| e.to_string())?;
  let reader = std::io::BufReader::new(f);
  let tx = conn.transaction().map_err(|e| e.to_string())?;
  for line in reader.lines() {
    let line = match line {
      Ok(l) => l,
      Err(_) => continue,
    };
    let s = line.trim();
    if s.is_empty() {
      continue;
    }
    if let Ok(r) = serde_json::from_str::<HistRecord>(s) {
      if !r.post_id.is_empty() && !r.file_path.is_empty() {
        insert_row(&tx, &r).map_err(|e| e.to_string())?;
      }
    }
  }
  tx.commit().map_err(|e| e.to_string())?;
  Ok(())
}

fn ensure_db(app: &AppHandle) -> Result<Connection, String> {
  let path = db_path(app)?;
  if path.is_file() {
    return Connection::open(&path).map_err(|e| e.to_string());
  }
  let _g = BUILD_LOCK.lock().map_err(|_| "锁失败")?;
  if !path.is_file() {
    build_db(app, &path)?;
  }
  Connection::open(&path).map_err(|e| e.to_string())
}

fn with_library_aliases(app: &AppHandle) -> Result<Connection, String> {
  let conn = ensure_db(app)?;
  let path = crate::library_merge::database(app)?;
  conn.execute("ATTACH DATABASE ?1 AS merges", [path.to_string_lossy().as_ref()])
    .map_err(|e| e.to_string())?;
  Ok(conn)
}

const EFFECTIVE_COLS: &str = "h.post_id,h.tweet_time,h.full_text,h.username,h.display_name,h.avatar,
  h.media_type,h.media_url,h.video_url,COALESCE(a.new_path,h.file_path),
  COALESCE(a.file_name,h.file_name),h.downloaded_at,h.source,h.platform,h.post_url,h.user_id";

fn row_to_record(r: &rusqlite::Row) -> rusqlite::Result<HistRecord> {
  Ok(HistRecord {
    post_id: r.get(0)?,
    tweet_time: r.get(1)?,
    full_text: r.get(2)?,
    username: r.get(3)?,
    display_name: r.get(4)?,
    avatar: r.get(5)?,
    media_type: r.get(6)?,
    media_url: r.get(7)?,
    video_url: r.get(8)?,
    file_path: r.get(9)?,
    file_name: r.get(10)?,
    downloaded_at: r.get(11)?,
    source: r.get(12)?,
    platform: r.get(13)?,
    post_url: r.get(14)?,
    user_id: r.get(15)?,
  })
}

/// 追加一条下载历史（入 SQLite + 追加写 jsonl）
#[tauri::command]
pub async fn hist_append(app: AppHandle, record: HistRecord) -> Result<(), String> {
  let conn = with_library_aliases(&app)?;
  insert_row(&conn, &record).map_err(|e| e.to_string())?;
  // 同时追加 jsonl（保留原始文件，便于备份/导出）
  let jsonl = jsonl_path(&app)?;
  if let Ok(s) = serde_json::to_string(&record) {
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&jsonl) {
      let _ = writeln!(f, "{s}");
    }
  }
  // This table only records downloads appended by this installation. Imported
  // JSONL timestamps do not prove which folder this machine currently uses.
  let _ = conn.execute(
    "INSERT INTO merges.local_use VALUES(?1,?2)
     ON CONFLICT(path_norm) DO UPDATE SET at=max(at,excluded.at)",
    rusqlite::params![norm_path(&record.file_path), record.downloaded_at],
  );
  Ok(())
}

/// 时间流：取某时间点之后的记录（ISO 字符串按字典序即时间序）
#[tauri::command]
pub async fn hist_recent(
  app: AppHandle,
  since_iso: String,
  limit: i64,
) -> Result<Vec<HistRecord>, String> {
  let conn = with_library_aliases(&app)?;
  let sql = format!(
    "SELECT {EFFECTIVE_COLS} FROM hist h LEFT JOIN merges.file_alias a ON a.old_norm=h.path_norm
     WHERE h.tweet_time >= ?1 ORDER BY h.tweet_time DESC{}",
    if limit > 0 { " LIMIT ?2" } else { "" }
  );
  let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
  let mut out = Vec::new();
  if limit > 0 {
    let mut rows = stmt.query(rusqlite::params![since_iso, limit]).map_err(|e| e.to_string())?;
    while let Some(r) = rows.next().map_err(|e| e.to_string())? {
      out.push(row_to_record(r).map_err(|e| e.to_string())?);
    }
  } else {
    let mut rows = stmt.query([&since_iso]).map_err(|e| e.to_string())?;
    while let Some(r) = rows.next().map_err(|e| e.to_string())? {
      out.push(row_to_record(r).map_err(|e| e.to_string())?);
    }
  }
  Ok(out)
}

/// 本地库：按文件路径批量取记录
#[tauri::command]
pub async fn hist_by_paths(
  app: AppHandle,
  paths: Vec<String>,
) -> Result<Vec<HistRecord>, String> {
  if paths.is_empty() {
    return Ok(vec![]);
  }
  let conn = with_library_aliases(&app)?;
  history_at_paths(&conn, &paths)
}

fn history_at_paths(conn: &Connection, paths: &[String]) -> Result<Vec<HistRecord>, String> {
  let norms: Vec<String> = paths.iter().map(|p| norm_path(p)).collect();
  let ph = (0..norms.len()).map(|i| format!("?{}", i + 1)).collect::<Vec<_>>().join(",");
  let sql = format!(
    "WITH matches AS (
       SELECT id FROM hist WHERE path_norm IN ({ph})
       UNION SELECT h.id FROM merges.file_alias a JOIN hist h ON h.path_norm=a.old_norm
         WHERE a.new_norm IN ({ph})
     )
     SELECT {EFFECTIVE_COLS} FROM matches m JOIN hist h ON h.id=m.id
       LEFT JOIN merges.file_alias a ON a.old_norm=h.path_norm
     ORDER BY h.downloaded_at ASC, h.id ASC"
  );
  let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
  let params: Vec<&dyn rusqlite::ToSql> = norms.iter().map(|n| n as &dyn rusqlite::ToSql).collect();
  let mut rows = stmt.query(params.as_slice()).map_err(|e| e.to_string())?;
  let mut out = Vec::new();
  while let Some(r) = rows.next().map_err(|e| e.to_string())? {
    out.push(row_to_record(r).map_err(|e| e.to_string())?);
  }
  Ok(out)
}

/// 文件改名后同步历史记录里的路径（归档站文件名回溯用）
#[tauri::command]
pub async fn hist_rename_path(
  app: AppHandle,
  old_path: String,
  new_path: String,
) -> Result<(), String> {
  let mut conn = with_library_aliases(&app)?;
  let file_name = std::path::Path::new(&new_path)
    .file_name()
    .and_then(|s| s.to_str())
    .unwrap_or("")
    .to_string();
  let tx = conn.transaction().map_err(|e| e.to_string())?;
  tx.execute(
    "UPDATE hist SET file_path=?1, path_norm=?2, file_name=?3 WHERE path_norm=?4",
    rusqlite::params![
      new_path,
      norm_path(&new_path),
      file_name,
      norm_path(&old_path)
    ],
  )
  .map_err(|e| e.to_string())?;
  tx.execute(
    "UPDATE merges.file_alias SET new_path=?1,new_norm=?2,file_name=?3 WHERE new_norm=?4",
    rusqlite::params![new_path, norm_path(&new_path), file_name, norm_path(&old_path)],
  ).map_err(|e| e.to_string())?;
  tx.commit().map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorEvidence {
  platform: String,
  user_id: String,
  usernames: BTreeSet<String>,
  display_names: BTreeSet<String>,
  record_count: usize,
  last_local_download_at: Option<i64>,
}

#[tauri::command]
pub async fn hist_author_folders(
  app: AppHandle, root: String, names: Vec<String>, verify_files: bool,
  include_merged: Option<bool>,
) -> Result<HashMap<String, Vec<AuthorEvidence>>, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let conn = with_library_aliases(&app)?;
    let root = crate::library_merge::norm(&root);
    let prefix = format!("{root}\\");
    let bound = format!("{root}]");
    let normalized_names: HashMap<_, _> = names.into_iter().map(|n| (norm_path(&n), n)).collect();
    let mut stmt = conn.prepare(
      "SELECT h.path_norm, h.platform, h.user_id, h.username, h.display_name, l.at, h.file_path
       FROM hist h LEFT JOIN merges.local_use l ON l.path_norm=h.path_norm
       WHERE h.path_norm>=?1 AND h.path_norm<?2 AND h.platform IS NOT NULL
       AND (?3=0 OR NOT EXISTS(SELECT 1 FROM merges.file_alias a WHERE a.old_norm=h.path_norm))
       UNION ALL
       SELECT a.new_norm,h.platform,h.user_id,h.username,h.display_name,l.at,a.new_path
       FROM merges.file_alias a JOIN hist h ON h.path_norm=a.old_norm
       LEFT JOIN merges.local_use l ON l.path_norm=h.path_norm
       WHERE ?3=1 AND a.new_norm>=?1 AND a.new_norm<?2 AND h.platform IS NOT NULL",
    ).map_err(|e| e.to_string())?;
    let mut rows = stmt.query(rusqlite::params![prefix, bound, include_merged.unwrap_or_default()]).map_err(|e| e.to_string())?;
    let mut evidence: HashMap<String, HashMap<(String, String), AuthorEvidence>> = HashMap::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
      let read = || -> rusqlite::Result<_> {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?,
          row.get::<_, Option<String>>(3)?, row.get::<_, Option<String>>(4)?, row.get::<_, Option<i64>>(5)?))
      };
      let (path, platform, id, username, display_name, local_at) = read().map_err(|e| e.to_string())?;
      let Some((folder, _)) = path.strip_prefix(&prefix).and_then(|p| p.split_once('\\')) else { continue; };
      let Some(folder_name) = normalized_names.get(folder) else { continue; };
      if verify_files {
        let path: String = row.get(6).map_err(|e| e.to_string())?;
        if !std::path::Path::new(&path).is_file() {
          continue;
        }
      }
      let id = id.unwrap_or_default();
      let key = if !id.is_empty() {
        format!("id:{id}")
      } else if let Some(username) = username.as_ref().filter(|u| !u.is_empty()) {
        format!("un:{}", username.to_lowercase())
      } else {
        "platform-only".into()
      };
      let entry = evidence.entry(folder_name.clone()).or_default()
        .entry((platform.clone(), key)).or_insert_with(|| AuthorEvidence {
          platform, user_id: id, usernames: BTreeSet::new(), display_names: BTreeSet::new(),
          record_count: 0, last_local_download_at: None,
        });
      if let Some(username) = username.filter(|u| !u.is_empty()) {
        entry.usernames.insert(username);
      }
      if let Some(name) = display_name.filter(|n| !n.is_empty()) {
        entry.display_names.insert(name);
      }
      entry.record_count += 1;
      entry.last_local_download_at = entry.last_local_download_at.max(local_at);
    }
    Ok(evidence.into_iter().map(|(name, accounts)| (name, accounts.into_values().collect())).collect())
  }).await.map_err(|e| e.to_string())?
}

/// 本地库顶层文件夹：取「一级段 → 平台」（每段取第一个非空平台）
#[tauri::command]
pub async fn hist_platform_segments(
  app: AppHandle,
  prefix: String,
) -> Result<Vec<SegmentPlatform>, String> {
  let conn = with_library_aliases(&app)?;
  let root = crate::library_merge::norm(&prefix);
  let prefix_norm = format!("{root}\\");
  let upper_bound = format!("{root}]");
  let mut stmt = conn
    .prepare(
      "SELECT h.path_norm, h.platform FROM hist h WHERE h.platform IS NOT NULL
       AND h.path_norm>=?1 AND h.path_norm<?2
       UNION ALL SELECT a.new_norm,h.platform FROM merges.file_alias a JOIN hist h ON h.path_norm=a.old_norm
       WHERE h.platform IS NOT NULL AND a.new_norm>=?1 AND a.new_norm<?2",
    )
    .map_err(|e| e.to_string())?;
  let mut rows = stmt.query([&prefix_norm, &upper_bound]).map_err(|e| e.to_string())?;
  let mut seen: std::collections::HashMap<String, String> = std::collections::HashMap::new();
  while let Some(r) = rows.next().map_err(|e| e.to_string())? {
    let p: String = r.get(0).map_err(|e| e.to_string())?;
    let platform: Option<String> = r.get(1).map_err(|e| e.to_string())?;
    let platform = match platform {
      Some(p) if !p.is_empty() => p,
      _ => continue,
    };
    let rest = &p[prefix_norm.len().min(p.len())..];
    let seg = rest.trim_start_matches('\\').split('\\').next().unwrap_or("");
    if !seg.is_empty() && !seen.contains_key(seg) {
      seen.insert(seg.to_string(), platform);
    }
  }
  Ok(
    seen
      .into_iter()
      .map(|(seg, platform)| SegmentPlatform { seg, platform })
      .collect(),
  )
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn merged_path_matches_original_history_and_preserves_both_identities() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(HIST_SCHEMA).unwrap();
    conn.execute_batch(
      "ATTACH DATABASE ':memory:' AS merges;
       CREATE TABLE merges.file_alias(old_norm TEXT PRIMARY KEY,new_path TEXT,new_norm TEXT,file_name TEXT);",
    ).unwrap();
    let source = r"D:\Library\old\image.png";
    let target = r"D:\Library\current\picture.png";
    let make_record = |id, file_path, file_name| -> HistRecord {
      serde_json::from_value(serde_json::json!({
        "postId":id, "userId":id, "tweetTime":"2025-01-01", "mediaType":"photo",
        "filePath":file_path, "fileName":file_name, "downloadedAt":3,
        "source":"manual", "platform":"twitter"
      })).unwrap()
    };
    insert_row(&conn, &make_record("123", source, "image.png")).unwrap();
    insert_row(&conn, &make_record("456", target, "picture.png")).unwrap();
    conn.execute("INSERT INTO merges.file_alias VALUES(?1,?2,?3,?4)",
      rusqlite::params![norm_path(source), target, norm_path(target), "picture.png"]).unwrap();
    let records = history_at_paths(&conn, &[target.to_owned()]).unwrap();
    let authors: Vec<_> = records.iter().map(|row| row.user_id.as_deref().unwrap()).collect();
    assert_eq!(authors, vec!["123", "456"]);
    assert!(records.iter().all(|row| row.file_path == target && row.file_name == "picture.png"));
    assert_eq!(history_at_paths(&conn, &[source.to_owned()]).unwrap().len(), 1);
    let original: String = conn.query_row("SELECT file_path FROM hist WHERE user_id='123'", [], |row| row.get(0)).unwrap();
    assert_eq!(original, source);
  }

  #[test]
  fn build_hist_probe() {
    let appdata = match std::env::var("APPDATA") {
      Ok(v) => v,
      Err(_) => return,
    };
    let dir = std::path::PathBuf::from(appdata).join("p-spider");
    if !dir.join("downloads.jsonl").is_file() {
      println!("无 jsonl，跳过");
      return;
    }
    let dbp = std::env::temp_dir().join("hist-test.db");
    let _ = std::fs::remove_file(&dbp);
    build_db_from(&dir, &dbp).expect("build");
    let conn = Connection::open(&dbp).unwrap();
    let n: i64 = conn
      .query_row("SELECT COUNT(1) FROM hist", [], |r| r.get(0))
      .unwrap();
    println!("hist={}", n);
    assert!(n > 0);
  }
}
