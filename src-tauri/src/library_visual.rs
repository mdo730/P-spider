//! library-visual-tags.jsonl is authoritative. SQLite stores effective tags and
//! byte ranges only. All access runs on the blocking pool under the same lock.
use crate::library_merge::norm;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const SOURCE: &str = "library-visual-tags.jsonl";
const DATABASE: &str = "library-visual-v1.db";
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Query {
    Version,
    Existing {
        paths: Vec<String>,
    },
    Summary {
        root: String,
    },
    Paths {
        paths: Vec<String>,
        compact: bool,
    },
    Matches {
        root: String,
        folders: HashSet<String>,
        tags: HashSet<String>,
        all: bool,
        offset: usize,
        limit: usize,
    },
    Append {
        record: Value,
        expected: String,
    },
    Clear {
        prefixes: Vec<String>,
    },
    Rename {
        pairs: Vec<(String, String)>,
    },
}

fn aliases(dir: &Path) -> Result<Option<Connection>> {
    let file = dir.join("library-merges.db");
    if !file.try_exists()? {
        return Ok(None);
    }
    Ok(Some(Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?))
}

// Avoid opening a read transaction on the live download database for every
// image. SQLite can spill this private snapshot to disk during large imports.
fn alias_snapshot(dir: &Path) -> Result<Option<Connection>> {
    let Some(conn) = aliases(dir)? else {
        return Ok(None);
    };
    conn.execute_batch(
        "PRAGMA temp_store=FILE;
        CREATE TEMP TABLE file_alias AS SELECT old_norm,new_path FROM main.file_alias;
        CREATE UNIQUE INDEX temp.by_old_path ON file_alias(old_norm);",
    )?;
    Ok(Some(conn))
}

fn stamp(dir: &Path) -> Result<String> {
    let file = dir.join(SOURCE);
    let file_version = match file.metadata() {
        Ok(meta) => format!(
            "{}:{}:{}",
            meta.len(),
            meta.modified()?.duration_since(UNIX_EPOCH)?.as_nanos(),
            meta.created()
                .ok()
                .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
                .map(|v| v.as_nanos())
                .unwrap_or_default()
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "empty".into(),
        Err(e) => return Err(e.into()),
    };
    let revision: i64 = if let Some(conn) = aliases(dir)? {
        if conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='visual_alias_version')",
            [],
            |row| row.get::<_, bool>(0),
        )? {
            conn.query_row("SELECT revision FROM visual_alias_version", [], |r| {
                r.get(0)
            })?
        } else {
            0
        }
    } else {
        -1
    };
    Ok(format!("2:{file_version}:{revision}"))
}

fn resolve(aliases: Option<&Connection>, path: &str) -> Result<Option<String>> {
    let Some(conn) = aliases else { return Ok(None) };
    let target = conn
        .prepare_cached("SELECT new_path FROM file_alias WHERE old_norm=?1")?
        .query_row([norm(path)], |row| row.get::<_, String>(0))
        .optional()?;
    Ok(target.filter(|_| !Path::new(path).is_file()))
}

fn effective(record: &Value) -> BTreeSet<String> {
    let mut keys = BTreeSet::new();
    for field in ["items", "added"] {
        for item in record[field].as_array().into_iter().flatten() {
            let (Some(cat), Some(zh)) = (item["cat"].as_str(), item["zh"].as_str()) else {
                continue;
            };
            let key = format!("{cat}|{zh}");
            if field == "items"
                && record["removed"]
                    .as_array()
                    .is_some_and(|r| r.iter().any(|v| v == &key))
            {
                continue;
            }
            keys.insert(key);
        }
    }
    keys
}

fn index_row(
    conn: &Connection,
    record: &Value,
    offset: u64,
    len: usize,
    aliases: Option<&Connection>,
) -> Result<()> {
    let Some(original) = record["postId"].as_str().filter(|p| !p.is_empty()) else {
        return Ok(());
    };
    let target = resolve(aliases, original)?;
    let path = target.as_deref().unwrap_or(original);
    // Prefer a record explicitly saved on the destination over inherited tags.
    conn.prepare_cached(
        "INSERT INTO files(path,normalized,keys,start,bytes,inherited)
        VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(path) DO UPDATE SET
        keys=excluded.keys, start=excluded.start, bytes=excluded.bytes, inherited=excluded.inherited
        WHERE excluded.inherited <= files.inherited",
    )?
    .execute(params![
        path,
        norm(path),
        serde_json::to_string(&effective(record))?,
        offset,
        len,
        target.is_some()
    ])?;
    Ok(())
}

fn open_valid(file: &Path, version: &str) -> Result<Connection> {
    let conn = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let saved: String = conn.query_row("SELECT version FROM metadata", [], |r| r.get(0))?;
    if saved != version {
        return Err("stale visual index".into());
    }
    conn.prepare("SELECT path,normalized,keys,start,bytes,inherited FROM files LIMIT 0")?;
    Ok(conn)
}

fn build(dir: &Path, stage: &Path, version: &str) -> Result<()> {
    let mut conn = Connection::open(stage)?;
    conn.execute_batch(
        "PRAGMA cache_size=-4096; PRAGMA temp_store=FILE;
        CREATE TABLE metadata(version TEXT NOT NULL);
        CREATE TABLE summaries(prefix TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
        CREATE TABLE files(path TEXT UNIQUE NOT NULL, normalized TEXT NOT NULL, keys TEXT NOT NULL,
            start INTEGER NOT NULL, bytes INTEGER NOT NULL, inherited INTEGER NOT NULL);",
    )?;
    let tx = conn.transaction()?;
    let alias_db = alias_snapshot(dir)?;
    let source = dir.join(SOURCE);
    let mut start = 0u64;
    if source.try_exists()? {
        let mut reader = BufReader::new(File::open(source)?);
        let mut line = Vec::new();
        loop {
            line.clear();
            let len = reader.read_until(b'\n', &mut line)?;
            if len == 0 {
                break;
            }
            let data = line.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&line);
            if let Ok(record) = serde_json::from_slice::<Value>(data) {
                index_row(&tx, &record, start, len, alias_db.as_ref())?;
            }
            start += len as u64;
        }
    }
    tx.execute_batch("CREATE INDEX files_by_root ON files(normalized);")?;
    let invalid: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM files WHERE start<0 OR bytes<=0 OR start+bytes>?1 OR NOT json_valid(keys))",
        [start], |r| r.get(0))?;
    if invalid || stamp(dir)? != version {
        return Err("visual source changed during build".into());
    }
    tx.execute("INSERT INTO metadata VALUES(?1)", [version])?;
    tx.commit()?;
    let check: String = conn.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
    if check != "ok" {
        return Err("visual index validation failed".into());
    }
    Ok(())
}

fn ensure(dir: &Path, version: &str) -> Result<Connection> {
    let db = dir.join(DATABASE);
    if let Ok(conn) = open_valid(&db, version) {
        return Ok(conn);
    }
    let stage = dir.join(format!("{DATABASE}.{}.building", std::process::id()));
    if stage.try_exists()? {
        fs::remove_file(&stage)?;
    }
    let result = build(dir, &stage, version).and_then(|_| {
        if stamp(dir)? != version {
            return Err("visual source changed".into());
        }
        fs::rename(&stage, &db)?;
        open_valid(&db, version)
    });
    if result.is_err() {
        let _ = fs::remove_file(stage);
    }
    result
}

fn bounds(root: &str) -> (String, String) {
    let root = norm(root);
    (format!("{root}\\"), format!("{root}]"))
}

fn summary(conn: &Connection, root: &str) -> Result<Value> {
    let (prefix, end) = bounds(root);
    if let Some(data) = conn
        .query_row(
            "SELECT data FROM summaries WHERE prefix=?1",
            [&prefix],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(serde_json::from_str(&data)?);
    }
    let mut stmt =
        conn.prepare("SELECT normalized,keys FROM files WHERE normalized>=?1 AND normalized<?2")?;
    let mut rows = stmt.query(params![prefix, end])?;
    let mut folders: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let relative = &row.get_ref(0)?.as_str()?[prefix.len()..];
        let name = relative.split('\\').next().unwrap_or_default();
        let tags = folders.entry(name.to_owned()).or_default();
        let keys: Vec<String> = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
        tags.extend(keys);
    }
    let value = serde_json::to_value(folders)?;
    // Cache at most four roots between launches. Lack of space for this
    // optional cache does not prevent returning the freshly computed result.
    if conn
        .execute(
            "INSERT OR REPLACE INTO summaries VALUES(?1,?2)",
            params![prefix, serde_json::to_string(&value)?],
        )
        .is_ok()
    {
        let _ = conn.execute(
            "DELETE FROM summaries WHERE rowid NOT IN
            (SELECT rowid FROM summaries ORDER BY rowid DESC LIMIT 4)",
            [],
        );
    }
    Ok(value)
}

fn read_paths(dir: &Path, conn: &Connection, paths: &[String], compact: bool) -> Result<Value> {
    let mut stmt =
        conn.prepare_cached("SELECT start,bytes,keys,inherited FROM files WHERE path=?1")?;
    let mut source = None;
    let mut result = Vec::new();
    let mut buffer = Vec::new();
    for path in paths {
        let mut rows = stmt.query([path])?;
        let Some(row) = rows.next()? else { continue };
        if compact {
            let keys: Value = serde_json::from_str(row.get_ref(2)?.as_str()?)?;
            result.push(json!([path, keys]));
            continue;
        }
        if source.is_none() {
            source = Some(File::open(dir.join(SOURCE))?);
        }
        let reader = source.as_mut().unwrap();
        reader.seek(SeekFrom::Start(row.get(0)?))?;
        let bytes: usize = row.get(1)?;
        if bytes as u64 > reader.metadata()?.len() {
            return Err("invalid record range".into());
        }
        buffer.resize(bytes, 0);
        reader.read_exact(&mut buffer)?;
        let mut record: Value =
            serde_json::from_slice(buffer.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&buffer))?;
        if row.get::<_, bool>(3)? {
            record["postId"] = json!(path);
        } else if record["postId"].as_str() != Some(path.as_str()) {
            return Err("visual source record changed".into());
        }
        result.push(record);
    }
    Ok(Value::Array(result))
}

#[cfg(windows)]
fn natural_cmp(a: &[u16], b: &[u16]) -> std::cmp::Ordering {
    use windows_sys::Win32::Globalization::{CompareStringEx, SORT_DIGITSASNUMBERS};
    // The buffers stay alive for the call. Explicit lengths exclude terminators.
    let result = unsafe {
        CompareStringEx(
            std::ptr::null(),
            SORT_DIGITSASNUMBERS,
            a.as_ptr(),
            a.len() as i32,
            b.as_ptr(),
            b.len() as i32,
            std::ptr::null(),
            std::ptr::null(),
            0,
        )
    };
    if result == 0 {
        a.cmp(b)
    } else {
        result.cmp(&2)
    }
}

// Keep the JSONL intact when a disk is offline or a media file is removed.
// Sparse results are cheap to check directly. Dense results watch the actual
// parent of each file, including nested and temporarily missing directories.
enum MediaState {
    Files(Vec<(PathBuf, bool)>),
    Directories(Vec<(PathBuf, Option<SystemTime>)>),
    Uncached,
}

fn directory_stamp(path: &Path) -> std::io::Result<Option<SystemTime>> {
    match path.metadata() {
        Ok(meta) => meta.modified().map(Some),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

impl MediaState {
    fn current(&self) -> bool {
        match self {
            Self::Files(files) => files.iter().all(|(p, present)| p.is_file() == *present),
            Self::Directories(dirs) => dirs
                .iter()
                .all(|(p, stamp)| directory_stamp(p).is_ok_and(|current| current == *stamp)),
            Self::Uncached => false,
        }
    }
}

fn media_presence(paths: &[String]) -> (Vec<bool>, MediaState) {
    if paths.len() <= 128 {
        let files: Vec<_> = paths
            .iter()
            .map(|p| (PathBuf::from(p), Path::new(p).is_file()))
            .collect();
        return (
            files.iter().map(|(_, present)| *present).collect(),
            MediaState::Files(files),
        );
    }
    // Walk nearby folders together on rotating disks.
    let mut groups: BTreeMap<&Path, Vec<usize>> = BTreeMap::new();
    for (i, path) in paths.iter().enumerate() {
        if let Some(parent) = Path::new(path).parent() {
            groups.entry(parent).or_default().push(i);
        }
    }
    let directory_count = groups.len();
    let mut stamps = Vec::with_capacity(directory_count);
    let mut present = vec![false; paths.len()];
    for (parent, indices) in groups {
        // Snapshot before enumeration, so concurrent changes invalidate the next read.
        if let Ok(stamp) = directory_stamp(parent) {
            stamps.push((parent.to_owned(), stamp));
            if stamp.is_none() {
                continue;
            }
        }
        // A single directory listing is cheaper than opening hundreds of images.
        // Follow symlinks separately. If enumeration fails, check each path.
        if indices.len() >= 16 {
            // Bound the lookup by candidate count even in a very large flat directory.
            let mut wanted: HashMap<_, _> = indices
                .iter()
                .filter_map(|&i| Path::new(&paths[i]).file_name().map(|name| (name, i)))
                .collect();
            if let Ok(entries) = fs::read_dir(parent) {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    if let Some(i) = wanted.remove(name.as_os_str()) {
                        present[i] = entry.file_type().is_ok_and(|kind| kind.is_file());
                        if wanted.is_empty() {
                            break;
                        }
                    }
                }
            }
        }
        for i in indices {
            // Includes symlinks, unreadable directories and Windows case differences.
            if !present[i] {
                present[i] = Path::new(&paths[i]).is_file();
            }
        }
    }
    let state = if stamps.len() == directory_count {
        MediaState::Directories(stamps)
    } else {
        MediaState::Uncached
    };
    (present, state)
}

// Retain one page sequence of SQLite rowids and its invalidation state.
struct MatchCache {
    database: String,
    version: String,
    prefix: String,
    folders: HashSet<String>,
    tags: HashSet<String>,
    all: bool,
    ids: Vec<i64>,
    media: MediaState,
}

static LAST_MATCH: Mutex<Option<MatchCache>> = Mutex::new(None);

fn matches(
    dir: &Path,
    conn: &Connection,
    root: &str,
    folders: &HashSet<String>,
    tags: &HashSet<String>,
    all: bool,
    offset: usize,
    limit: usize,
) -> Result<Value> {
    let (prefix, end) = bounds(root);
    let database = conn.path().unwrap_or_default();
    let version: String = conn.query_row("SELECT version FROM metadata", [], |row| row.get(0))?;
    let mut last = LAST_MATCH.lock().map_err(|_| "visual match lock")?;
    let cached = last.as_ref().is_some_and(|c| {
        c.database == database
            && c.version == version
            && c.prefix == prefix
            && &c.folders == folders
            && &c.tags == tags
            && c.all == all
            && c.media.current()
    });
    if !cached {
        let mut stmt = conn.prepare(
            "SELECT path,normalized,rowid FROM files WHERE normalized>=?1 AND normalized<?2
             AND (SELECT COUNT(*) FROM json_each(files.keys) WHERE value IN
                (SELECT value FROM json_each(?3))) >= ?4",
        )?;
        let mut rows = stmt.query(params![
            prefix,
            end,
            serde_json::to_string(tags)?,
            if all { tags.len() } else { 1 }
        ])?;
        let mut candidates = Vec::new();
        let mut ids = Vec::new();
        while let Some(row) = rows.next()? {
            let relative = &row.get_ref(1)?.as_str()?[prefix.len()..];
            if folders.contains(relative.split('\\').next().unwrap_or_default()) {
                candidates.push(row.get::<_, String>(0)?);
                ids.push(row.get::<_, i64>(2)?);
            }
        }
        let (present, media) = media_presence(&candidates);
        let mut paths: Vec<_> = candidates
            .into_iter()
            .zip(ids)
            .zip(present)
            .filter(|(_, live)| *live)
            .map(|((path, id), _)| (path.encode_utf16().collect::<Vec<_>>(), id))
            .collect();
        #[cfg(windows)]
        paths.sort_unstable_by(|a, b| natural_cmp(&a.0, &b.0).then_with(|| a.1.cmp(&b.1)));
        #[cfg(not(windows))]
        paths.sort_unstable();
        *last = Some(MatchCache {
            database: database.to_owned(),
            version,
            prefix,
            folders: folders.clone(),
            tags: tags.clone(),
            all,
            media,
            ids: paths.into_iter().map(|(_, id)| id).collect(),
        });
    }
    let ids = &last.as_ref().unwrap().ids;
    let total = ids.len();
    let mut by_id = conn.prepare("SELECT path FROM files WHERE rowid=?1")?;
    let page = ids
        .iter()
        .skip(offset)
        .take(limit.min(512))
        .map(|id| by_id.query_row([id], |row| row.get(0)))
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(json!({"total":total,"records":read_paths(dir,conn,&page,false)?}))
}

fn append(dir: &Path, record: Value, expected: &str) -> Result<Value> {
    if stamp(dir)? != expected {
        return Err("视觉标签已更新，请重新加载后保存".into());
    }
    if record["postId"].as_str().unwrap_or_default().is_empty() {
        return Err("缺少文件路径".into());
    }
    let mut file = OpenOptions::new()
        .read(true)
        .create(true)
        .append(true)
        .open(dir.join(SOURCE))?;
    let mut start = file.metadata()?.len();
    let mut line = Vec::new();
    if start > 0 {
        file.seek(SeekFrom::End(-1))?;
        let mut last = [0];
        file.read_exact(&mut last)?;
        if last[0] != b'\n' {
            line.push(b'\n');
            start += 1;
        }
    }
    let separator = line.len();
    serde_json::to_writer(&mut line, &record)?;
    line.push(b'\n');
    file.write_all(&line)?;
    drop(file);
    // JSONL is committed. A failed cache update must never cause another append.
    let update = || -> Result<String> {
        let version = stamp(dir)?;
        if dir.join(SOURCE).metadata()?.len() != start + (line.len() - separator) as u64 {
            return Err("visual source changed during append".into());
        }
        let mut conn = open_valid(&dir.join(DATABASE), expected)?;
        let tx = conn.transaction()?;
        index_row(
            &tx,
            &record,
            start,
            line.len() - separator,
            aliases(dir)?.as_ref(),
        )?;
        // An old path may now be an alias of a destination in another root.
        let original = record["postId"].as_str().unwrap_or_default();
        let mapped = resolve(aliases(dir)?.as_ref(), original)?;
        tx.execute(
            "DELETE FROM summaries WHERE instr(?1, prefix)=1 OR instr(?2, prefix)=1",
            params![norm(original), norm(mapped.as_deref().unwrap_or(original))],
        )?;
        tx.execute("UPDATE metadata SET version=?1", [&version])?;
        tx.commit()?;
        Ok(version)
    };
    Ok(json!(update().ok()))
}

// Stream rewrites into a sibling file. Until rename succeeds the source is untouched.
fn rewrite(dir: &Path, prefixes: &[String], pairs: Vec<(String, String)>) -> Result<Value> {
    let source = dir.join(SOURCE);
    if !source.try_exists()? {
        return Ok(json!(0));
    }
    let version = stamp(dir)?;
    let pre: Vec<_> = prefixes
        .iter()
        .map(|p| norm(p))
        .filter(|p| !p.is_empty())
        .collect();
    let names: HashMap<_, _> = pairs
        .into_iter()
        .map(|(from, to)| (norm(&from), to))
        .collect();
    let alias_db = alias_snapshot(dir)?;
    let stage = dir.join(format!("{SOURCE}.{}.rewrite", std::process::id()));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&stage)?;
    let run = || -> Result<usize> {
        let mut out = BufWriter::new(file);
        let mut reader = BufReader::new(File::open(&source)?);
        let mut count = 0;
        let mut line = Vec::new();
        loop {
            line.clear();
            if reader.read_until(b'\n', &mut line)? == 0 {
                break;
            }
            if let Ok(mut record) =
                serde_json::from_slice::<Value>(line.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&line))
            {
                if let Some(path) = record["postId"].as_str() {
                    let mapped = resolve(alias_db.as_ref(), path)?;
                    let key = norm(mapped.as_deref().unwrap_or(path));
                    if pre.iter().any(|p| {
                        key == *p || key.strip_prefix(p).is_some_and(|s| s.starts_with('\\'))
                    }) {
                        count += 1;
                        continue;
                    }
                    if let Some(new) = names.get(&key) {
                        record["postId"] = json!(new);
                        serde_json::to_writer(&mut out, &record)?;
                        out.write_all(b"\n")?;
                        count += 1;
                        continue;
                    }
                }
            }
            out.write_all(&line)?;
        }
        out.flush()?;
        out.get_ref().sync_all()?;
        drop(out);
        drop(reader);
        if stamp(dir)? != version {
            return Err("视觉标签已被外部修改".into());
        }
        if count != 0 {
            fs::rename(&stage, &source)?;
        }
        Ok(count)
    };
    let result = run();
    if result.is_err() || matches!(result, Ok(0)) {
        let _ = fs::remove_file(stage);
    }
    Ok(json!(result?))
}

fn execute(dir: &Path, query: Query) -> Result<Value> {
    if let Query::Existing { paths } = &query {
        return Ok(json!(media_presence(paths).0));
    }
    let _guard = LOCK.lock().map_err(|_| "视觉索引锁失败")?;
    fs::create_dir_all(dir)?;
    match query {
        Query::Version => return Ok(json!(stamp(dir)?)),
        Query::Append { record, expected } => return append(dir, record, &expected),
        Query::Clear { prefixes } => return rewrite(dir, &prefixes, Vec::new()),
        Query::Rename { pairs } => return rewrite(dir, &[], pairs),
        _ => {}
    }
    let version = stamp(dir)?;
    let conn = ensure(dir, &version)?;
    let data = match query {
        Query::Summary { root } => summary(&conn, &root)?,
        Query::Paths { paths, compact } => read_paths(dir, &conn, &paths, compact)?,
        Query::Matches {
            root,
            folders,
            tags,
            all,
            offset,
            limit,
        } => matches(dir, &conn, &root, &folders, &tags, all, offset, limit)?,
        _ => unreachable!(),
    };
    if stamp(dir)? != version {
        return Err("视觉标签正在更新".into());
    }
    Ok(json!({"version":version,"data":data}))
}

#[tauri::command]
pub async fn library_visual(
    app: tauri::AppHandle,
    query: Query,
) -> std::result::Result<Value, String> {
    let dir = app
        .path_resolver()
        .app_data_dir()
        .ok_or("找不到应用数据目录")?;
    tauri::async_runtime::spawn_blocking(move || execute(&dir, query).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;
    struct Fixture(std::path::PathBuf);
    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "p-spider-visual-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn rec(path: &str, tag: &str) -> Value {
        json!({"postId":path,"items":[{"cat":"分类","zh":tag}],"unknown":[],"images":1,"k":1})
    }

    #[test]
    fn visual_roundtrip() -> Result<()> {
        let fixture = Fixture::new();
        let dir = &fixture.0;
        let library = dir.join("test");
        let folder = library.join("A");
        fs::create_dir_all(&folder)?;
        let first_path = folder.join("10.jpg");
        let second_path = folder.join("2.jpg");
        fs::write(&first_path, b"10")?;
        fs::write(&second_path, b"2")?;
        let one = first_path.to_str().unwrap();
        let two = second_path.to_str().unwrap();
        let source = dir.join(SOURCE);
        let mut latest = rec(one, "red");
        latest["removed"] = json!(["分类|red"]);
        latest["added"] = json!([{"cat":"分类","zh":"blue"}]);
        fs::write(
            &source,
            format!(
                "\u{feff}{}\r\ninvalid\n{}\n{}\n{}\n{}",
                rec(one, "old"),
                latest,
                rec(two, "red"),
                rec("D:\\test-copy\\A\\1.jpg", "green"),
                json!({"postId":library.join("Empty").join("1.jpg"),"items":[]})
            ),
        )?;
        let root = || {
            execute(
                dir,
                Query::Summary {
                    root: format!("{}/", library.to_string_lossy().replace('\\', "/")),
                },
            )
        };
        let tags = root()?;
        assert_eq!(
            tags["data"],
            json!({"a":["分类|blue","分类|red"],"empty":[]})
        );
        let page = |all, offset| {
            execute(
                dir,
                Query::Matches {
                    root: library.to_string_lossy().into_owned(),
                    folders: HashSet::from(["a".into()]),
                    tags: HashSet::from(["分类|blue".into(), "分类|red".into()]),
                    all,
                    offset,
                    limit: 1,
                },
            )
        };
        assert_eq!(page(true, 0)?["data"]["total"], 0);
        let first = page(false, 0)?;
        assert_eq!(first["data"]["total"], 2);
        assert_eq!(first["data"]["records"][0]["postId"], two);
        assert_eq!(page(false, 1)?["data"]["records"][0], latest);
        let original = fs::read(&source)?;
        fs::remove_file(two)?;
        let refill = page(false, 0)?;
        assert_eq!(refill["data"]["total"], 1);
        assert_eq!(refill["data"]["records"][0], latest);
        assert_eq!(page(false, 1)?["data"]["records"], json!([]));
        fs::write(two, b"2")?;
        assert_eq!(page(false, 0)?["data"]["total"], 2);
        assert_eq!(fs::read(&source)?, original);
        let compact = execute(
            dir,
            Query::Paths {
                paths: vec![one.into(), two.into(), "missing".into()],
                compact: true,
            },
        )?;
        assert_eq!(
            compact["data"],
            json!([[one, ["分类|blue"]], [two, ["分类|red"]]])
        );
        let stamp1 = stamp(dir)?;
        let changed = rec(two, "blue");
        let result = execute(
            dir,
            Query::Append {
                record: changed.clone(),
                expected: stamp1.clone(),
            },
        )?;
        assert!(result.is_string());
        assert!(execute(
            dir,
            Query::Append {
                record: changed,
                expected: stamp1
            }
        )
        .is_err());
        assert_eq!(root()?["data"]["a"], json!(["分类|blue"]));
        assert_eq!(
            page(false, 0)?["data"]["records"][0]["items"][0]["zh"],
            "blue"
        );
        let destination = library.join("B").join("moved.png");
        let moved = destination.to_str().unwrap();
        assert_eq!(
            execute(
                dir,
                Query::Rename {
                    pairs: vec![(two.into(), moved.into())]
                }
            )?,
            2
        );
        assert_eq!(root()?["data"]["b"], json!(["分类|blue"]));
        assert_eq!(
            execute(
                dir,
                Query::Clear {
                    prefixes: vec![folder.to_string_lossy().into_owned()]
                }
            )?,
            2
        );
        assert!(root()?["data"].get("a").is_none());
        assert!(fs::read_to_string(&source)?.contains("invalid"));
        let old = stamp(dir)?;
        fs::write(&source, format!("{}\n", rec(one, "new")))?;
        assert!(build(dir, &dir.join("stale.db"), &old).is_err());
        assert!(open_valid(&dir.join("stale.db"), &old).is_err());
        fs::write(dir.join(DATABASE), b"damaged")?;
        assert_eq!(root()?["data"]["a"], json!(["分类|new"]));
        fs::remove_file(one)?;
        let conn = Connection::open(dir.join("library-merges.db"))?;
        conn.execute_batch("CREATE TABLE file_alias(old_norm TEXT PRIMARY KEY,new_path TEXT);
            CREATE TABLE visual_alias_version(revision INTEGER); INSERT INTO visual_alias_version VALUES(1)")?;
        conn.execute(
            "INSERT INTO file_alias VALUES(?1,?2)",
            params![norm(one), moved],
        )?;
        assert_eq!(root()?["data"], json!({"b":["分类|new"]}));
        let result = execute(
            dir,
            Query::Paths {
                paths: vec![moved.into()],
                compact: false,
            },
        )?;
        assert_eq!(result["data"][0]["postId"], moved);
        assert_eq!(
            execute(
                dir,
                Query::Clear {
                    prefixes: vec![library.join("B").to_string_lossy().into_owned()]
                }
            )?,
            1
        );
        assert_eq!(root()?["data"], json!({}));
        fs::remove_file(source)?;
        assert_eq!(root()?["data"], json!({}));
        Ok(())
    }

    #[test]
    fn dense_media_checks_nested_folders_and_page_boundaries() -> Result<()> {
        let fixture = Fixture::new();
        let dir = &fixture.0;
        let root = dir.join("library");
        let nested = root.join("album").join("nested");
        fs::create_dir_all(&nested)?;
        let mut source = String::new();
        for i in 0..241 {
            let file = nested.join(format!("{i:03}.png"));
            fs::write(&file, b"fixture")?;
            source.push_str(&format!("{}\n", rec(file.to_str().unwrap(), "red")));
        }
        fs::write(dir.join(SOURCE), &source)?;
        let page = |offset| {
            execute(
                dir,
                Query::Matches {
                    root: root.to_string_lossy().into_owned(),
                    folders: HashSet::from(["album".into()]),
                    tags: HashSet::from(["分类|red".into()]),
                    all: true,
                    offset,
                    limit: 120,
                },
            )
            .map(|r| r["data"].clone())
        };
        assert_eq!(page(240)?["total"], 241);
        let first = nested.join("000.png");
        fs::remove_file(&first)?;
        let second = page(120)?;
        assert_eq!(second["total"], 240);
        assert_eq!(
            second["records"][0]["postId"],
            json!(nested.join("121.png"))
        );
        assert_eq!(page(240)?["records"], json!([]));
        fs::write(&first, b"fixture")?;
        assert_eq!(page(240)?["total"], 241);
        let away = dir.join("away");
        fs::rename(&nested, &away)?;
        assert_eq!(page(0)?["total"], 0);
        fs::rename(&away, &nested)?;
        assert_eq!(page(0)?["total"], 241);
        assert_eq!(fs::read_to_string(dir.join(SOURCE))?, source);
        Ok(())
    }

    #[test]
    fn failed_build_keeps_previous_db() -> Result<()> {
        let fixture = Fixture::new();
        let dir = &fixture.0;
        let source = dir.join(SOURCE);
        let old = stamp(dir)?;
        drop(ensure(dir, &old)?);
        fs::write(&source, "bad-line\n")?;
        let blocked = dir.join(format!("{DATABASE}.{}.building", std::process::id()));
        fs::create_dir(&blocked)?;
        assert!(ensure(dir, &stamp(dir)?).is_err());
        assert!(open_valid(&dir.join(DATABASE), &old).is_ok());
        assert_eq!(fs::read_to_string(source)?, "bad-line\n");
        Ok(())
    }

    #[test]
    #[ignore = "opt-in read-only source benchmark, temporary derived index"]
    fn visual_benchmark() -> Result<()> {
        let fixture = Fixture::new();
        let root = std::env::var("PSPIDER_PROBE_ROOT")?;
        let input = std::path::PathBuf::from(std::env::var_os("APPDATA").unwrap()).join("p-spider");
        let dir = input.as_path();
        let db = fixture.0.join(DATABASE);
        let start = Instant::now();
        let version = stamp(dir)?;
        build(dir, &db, &version)?;
        let conn = open_valid(&db, &version)?;
        let build_ms = start.elapsed().as_millis();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM files", [], |row| row.get(0))?;
        let t = Instant::now();
        let data = summary(&conn, &root)?;
        let summary_ms = t.elapsed().as_millis();
        let mut warm = Vec::new();
        for _ in 0..31 {
            let t = Instant::now();
            let reopened = open_valid(&db, &stamp(dir)?)?;
            let cached = summary(&reopened, &root)?;
            warm.push(t.elapsed().as_micros());
            assert_eq!(cached, data);
        }
        warm.sort();
        println!("summary_cached_us_median={} p95={}", warm[15], warm[29]);
        let groups = data.as_object().unwrap();
        let mut counts = HashMap::new();
        for keys in groups.values() {
            for key in keys.as_array().unwrap() {
                *counts.entry(key.as_str().unwrap()).or_insert(0) += 1;
            }
        }
        let (prefix, end) = bounds(&root);
        let paths: Vec<String> = conn
            .prepare("SELECT path FROM files WHERE normalized>=?1 AND normalized<?2 LIMIT 197")?
            .query_map(params![prefix, end], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        assert_eq!(paths.len(), 197);
        let mut times = Vec::new();
        for _ in 0..31 {
            let t = Instant::now();
            let current = open_valid(&db, &stamp(dir)?)?;
            let result = read_paths(dir, &current, &paths, false)?;
            times.push(t.elapsed().as_micros());
            assert_eq!(result.as_array().unwrap().len(), 197);
        }
        times.sort();
        let most = counts.iter().max_by_key(|(_, n)| **n).unwrap().0;
        let t = Instant::now();
        let page = matches(
            dir,
            &conn,
            &root,
            &groups.keys().cloned().collect(),
            &HashSet::from([most.to_string()]),
            false,
            0,
            120,
        )?;
        let page_ms = t.elapsed().as_millis();
        {
            let last = LAST_MATCH.lock().unwrap();
            let media = &last.as_ref().unwrap().media;
            assert!(media.current(), "cache expired before first page turn");
            if let MediaState::Directories(stamps) = media {
                println!(
                    "watched={} missing_dirs={}",
                    stamps.len(),
                    stamps.iter().filter(|(_, t)| t.is_none()).count()
                );
            }
        }
        let folders = groups.keys().cloned().collect();
        let tags = HashSet::from([most.to_string()]);
        let mut more_times = Vec::new();
        for n in 1..=31 {
            let t = Instant::now();
            let next = matches(dir, &conn, &root, &folders, &tags, false, n * 120, 120)?;
            more_times.push(t.elapsed().as_micros());
            assert_eq!(next["total"], page["total"]);
        }
        more_times.sort();
        // Independently check every hit against the filesystem. Print counts only.
        let mut stmt = conn.prepare("SELECT rowid,path FROM files WHERE normalized>=?1 AND normalized<?2 AND EXISTS (SELECT 1 FROM json_each(files.keys) WHERE value=?3)")?;
        let mut rows = stmt.query(params![prefix, end, most])?;
        let mut candidates = 0;
        let mut live = HashSet::new();
        while let Some(row) = rows.next()? {
            candidates += 1;
            if Path::new(row.get_ref(1)?.as_str()?).is_file() {
                live.insert(row.get::<_, i64>(0)?);
            }
        }
        let last = LAST_MATCH.lock().unwrap();
        let ids = &last.as_ref().unwrap().ids;
        assert_eq!(ids.len(), live.len());
        assert!(ids.iter().all(|id| live.contains(id)));
        println!(
            "candidates={candidates} verified={} absent={}",
            live.len(),
            candidates - live.len()
        );
        println!("more_us_median={} p95={}", more_times[15], more_times[29]);
        println!("rows={count} folders={} tags={} build_ms={build_ms} sqlite_bytes={} summary_ms={summary_ms} summary_bytes={} detail_197_us_median={} p95={} match_ms={page_ms} hits={} returned={}",
            groups.len(),counts.len(),db.metadata()?.len(),serde_json::to_vec(&data)?.len(),
            times[15],times[29],page["total"],page["records"].as_array().unwrap().len());
        Ok(())
    }
}
