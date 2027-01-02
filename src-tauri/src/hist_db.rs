//! 下载历史（SQLite）。
//!
//! 首次使用时把 `appData/downloads.jsonl`（可能几十 MB / 14 万条）建成 `history.db`，
//! 之后本地库按路径、时间流按时间查询，**JS 不再常驻全部记录**。
//! 新下载仍追加写 jsonl（备份/导出），同时入库。

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::AppHandle;

static BUILD_LOCK: Mutex<()> = Mutex::new(());
// 合并从读旧记录到发布新文件期间，不能夹入另一次 JSONL 追加。
pub(crate) static HISTORY_WRITES: Mutex<()> = Mutex::new(());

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
  #[serde(skip_serializing_if = "Option::is_none")]
  pub file_bytes: Option<u64>,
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

fn jsonl_path(app: &AppHandle) -> Result<PathBuf, String> {
  Ok(app_dir(app)?.join("downloads.jsonl"))
}

fn norm_path(p: &str) -> String {
  p.replace('/', "\\").to_lowercase()
}

fn insert_row(conn: &Connection, r: &HistRecord) -> rusqlite::Result<()> {
  conn.execute(
    "INSERT INTO hist(post_id,tweet_time,full_text,username,display_name,avatar,media_type,media_url,video_url,file_path,path_norm,file_name,downloaded_at,source,platform,post_url,user_id,file_bytes)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    rusqlite::params![
      r.post_id, r.tweet_time, r.full_text, r.username, r.display_name, r.avatar,
      r.media_type, r.media_url, r.video_url, r.file_path, norm_path(&r.file_path),
      r.file_name, r.downloaded_at, r.source, r.platform, r.post_url, r.user_id, r.file_bytes,
    ],
  )?;
  Ok(())
}

// 先使旧索引失效，再发布新记录。即使下一步失败，也只能从磁盘上现有的记录重建。
pub(crate) fn replace_downloads(dir: &Path, staged: Option<&Path>) -> Result<(), String> {
  let _guard = BUILD_LOCK.lock().map_err(|_| "下载历史锁失败")?;
  match std::fs::remove_file(dir.join("history.db")) {
    Ok(()) => (),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
    Err(e) => return Err(format!("无法更新下载历史索引，已停止替换下载记录：{e}")),
  }
  let target = dir.join("downloads.jsonl");
  match staged {
    Some(file) => std::fs::rename(file, target),
    None => std::fs::remove_file(target), // 回退本次新增的下载记录文件
  }.map_err(|e| e.to_string())
}

const HIST_SCHEMA: &str = "CREATE TABLE hist(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id TEXT, tweet_time TEXT, full_text TEXT, username TEXT, display_name TEXT,
  avatar TEXT, media_type TEXT, media_url TEXT, video_url TEXT,
  file_path TEXT, path_norm TEXT, file_name TEXT, downloaded_at INTEGER,
  source TEXT, platform TEXT, post_url TEXT, user_id TEXT, file_bytes INTEGER);
  CREATE INDEX idx_hist_path ON hist(path_norm);
  CREATE INDEX idx_hist_time ON hist(tweet_time);";

fn build_db_from(dir: &Path, path: &Path) -> Result<(), String> {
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
  ensure_db_from(&app_dir(app)?)
}

fn ensure_db_from(dir: &Path) -> Result<Connection, String> {
  let _guard = BUILD_LOCK.lock().map_err(|_| "下载历史锁失败")?;
  let path = dir.join("history.db");
  if !path.is_file() {
    build_db_from(dir, &path)?;
  }
  let conn = Connection::open(&path).map_err(|e| e.to_string())?;
  if conn.prepare("SELECT file_bytes FROM hist LIMIT 0").is_err() {
    conn.execute("ALTER TABLE hist ADD COLUMN file_bytes INTEGER", [])
      .map_err(|e| e.to_string())?;
  }
  Ok(conn)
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
  COALESCE(a.file_name,h.file_name),h.downloaded_at,h.source,h.platform,h.post_url,h.user_id,h.file_bytes";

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
    file_bytes: r.get(16)?,
  })
}

/// 追加一条下载历史（入 SQLite + 追加写 jsonl）
#[tauri::command]
pub async fn hist_append(app: AppHandle, record: HistRecord) -> Result<(), String> {
  let _write = HISTORY_WRITES.lock().map_err(|_| "下载历史写入锁失败")?;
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

// Completed files by local download time. Never return paths or post bodies to the assistant.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MediaTotals {
  images: u64,
  videos: u64,
  gifs: u64,
  other: u64,
}

#[derive(Serialize, Default)]
pub struct ActivityTotals {
  subscription: MediaTotals,
  manual: MediaTotals,
}

fn activity_totals(conn: &Connection, start: i64, end: i64) -> Result<ActivityTotals, String> {
  // Count each destination once per origin. Older Pawchive records also mark ZIPs as "photo".
  let mut stmt = conn.prepare(
    "SELECT source,media_type,file_name FROM (
       SELECT source,media_type,file_name,
         ROW_NUMBER() OVER (PARTITION BY source,path_norm ORDER BY downloaded_at DESC,id DESC) AS n
       FROM hist WHERE downloaded_at >= ?1 AND downloaded_at < ?2 AND path_norm <> ''
     ) WHERE n=1"
  ).map_err(|e| e.to_string())?;
  let mut totals = ActivityTotals::default();
  let mut rows = stmt.query([start, end]).map_err(|e| e.to_string())?;
  while let Some(row) = rows.next().map_err(|e| e.to_string())? {
    let source: String = row.get(0).map_err(|e| e.to_string())?;
    let kind: String = row.get(1).map_err(|e| e.to_string())?;
    let file: String = row.get(2).map_err(|e| e.to_string())?;
    let counts = match source.as_str() {
      "subscription" => &mut totals.subscription,
      "manual" => &mut totals.manual,
      _ => continue,
    };
    let ext = file.rsplit_once('.').map(|(_, x)| x.to_ascii_lowercase()).unwrap_or_default();
    match (kind.as_str(), ext.as_str()) {
      ("animated_gif", _) | (_, "gif") => counts.gifs += 1,
      ("video", _) => counts.videos += 1,
      ("photo", "jpg" | "jpeg" | "png" | "webp" | "avif" | "bmp" | "heic" | "heif" |
        "jfif" | "jxl" | "tif" | "tiff") => counts.images += 1,
      _ => counts.other += 1,
    }
  }
  Ok(totals)
}

#[tauri::command]
pub async fn hist_activity_totals(app: AppHandle, start: i64, end: i64) -> Result<ActivityTotals, String> {
  if start < 0 || end <= start || end - start > 31 * 86_400_000 {
    return Err("统计日期范围无效".into());
  }
  tauri::async_runtime::spawn_blocking(move || activity_totals(&ensure_db(&app)?, start, end))
    .await.map_err(|_| "统计下载历史失败".to_string())?
}

/// 时间流：取某时间点之后的记录（ISO 字符串按字典序即时间序）
#[tauri::command]
pub async fn hist_recent(
  app: AppHandle,
  since_iso: String,
  limit: i64,
) -> Result<Vec<HistRecord>, String> {
  let conn = with_library_aliases(&app)?;
  recent_records(&conn, &since_iso, limit)
}

fn recent_records(conn: &Connection, since_iso: &str, limit: i64) -> Result<Vec<HistRecord>, String> {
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
    let mut rows = stmt.query([since_iso]).map_err(|e| e.to_string())?;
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
  history_by_paths(&app, &paths)
}

pub(crate) fn history_by_paths(app: &AppHandle, paths: &[String]) -> Result<Vec<HistRecord>, String> {
  if paths.is_empty() {
    return Ok(vec![]);
  }
  let conn = with_library_aliases(app)?;
  history_at_paths(&conn, paths)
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
pub(crate) mod tests {
  use super::*;

  #[test]
  fn counts_by_completion_not_post_time() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(HIST_SCHEMA).unwrap();
    db.execute_batch("INSERT INTO hist(source,path_norm,file_name,downloaded_at,media_type) VALUES
      ('subscription','a','a.jpg',99,'photo'),('subscription','b','b.JPG',100,'photo'),
      ('subscription','b','b.JPG',103,'photo'),('manual','c','c.png',105,'photo'),
      ('subscription','d','d.zip',110,'photo'),('subscription','e','e.mp4',111,'animated_gif'),
      ('subscription','f','f.mp4',112,'video'),('subscription','g','g.png',120,'photo');").unwrap();
    let t = activity_totals(&db, 100, 120).unwrap();
    assert_eq!(t.subscription.images, 1);
    assert_eq!(t.manual.images, 1);
    assert_eq!(t.subscription.other, 1);
    assert_eq!(t.subscription.gifs, 1);
    assert_eq!(t.subscription.videos, 1);
  }

  pub(crate) fn assert_history(dir: &Path, expected: &[&str]) {
    let conn = ensure_db_from(dir).unwrap();
    conn.execute_batch(
      "ATTACH DATABASE ':memory:' AS merges;
       CREATE TABLE merges.file_alias(old_norm TEXT PRIMARY KEY,new_path TEXT,new_norm TEXT,file_name TEXT);",
    ).unwrap();
    let rows = recent_records(&conn, "2025-01-01", 10).unwrap();
    assert_eq!(rows.iter().map(|r| r.post_id.as_str()).collect::<Vec<_>>(), expected);
    for id in expected {
      let paths = [format!(r"E:\library\{id}.png")];
      let hits = history_at_paths(&conn, &paths).unwrap();
      assert_eq!(hits.len(), 1);
      assert_eq!(hits[0].post_id, *id);
    }
  }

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
  fn classic_history_is_available_on_first_and_second_start_without_import() {
    let dir = std::env::temp_dir().join(format!("p-spider-history-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let legacy = serde_json::json!({
      "postId":"classic", "tweetTime":"2026-12-31", "mediaType":"photo",
      "filePath":r"E:\library\classic.png", "fileName":"classic.png",
      "downloadedAt":42, "source":"subscription"
    });
    let original = format!("{legacy}\n");
    let path = dir.join("downloads.jsonl");
    std::fs::write(&path, &original).unwrap();
    assert_history(&dir, &["classic"]);
    assert_history(&dir, &["classic"]);
    assert_eq!(std::fs::read_to_string(path).unwrap(), original);
    std::fs::remove_dir_all(dir).unwrap();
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
