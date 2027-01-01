//! 全量数据导出 / 增量导入（换电脑迁移用）。
//!
//! - 导出：把「非派生」的用户数据打成一个 `.pspider`（zip），包含下载历史、溯源、
//!   视觉标签、库分类/封面、订阅、启动器等；不含 Cookie、日志、缓存、history.db。
//! - 导入：只做并集，冲突以本机为准；路径按 manifest 里的旧根自动重映射到当前
//!   `saveDirBase`；可重复执行（幂等）。

use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};
pub(crate) mod portable;
mod recovery;

pub(crate) fn recover_interrupted_import() -> Result<(), String> {
    let dir = app_dir();
    if !dir.is_absolute() {
        return Err("无法确认应用数据目录，跳过自动恢复。".into());
    }
    recovery::on_startup(&dir)
}

fn app_dir() -> PathBuf {
    let base = std::env::var("APPDATA").unwrap_or_else(|_| ".".into());
    PathBuf::from(base).join("p-spider-navigation-test")
}

/// 导出/导入白名单。app-state.json 故意不含：Cookie 只留本机。
const SYNC_FILES: &[&str] = &[
    "downloads.jsonl",
    "library-visual-tags.jsonl",
    "library-trace.json",
    "library.json",
    "library-roots.json",
    "subscriptions.json",
    "user-folders.json",
    "launcher.json",
    "settings.json",
    "figmemo-tags.json",
    "figmemo-tags-user.json",
    "figmemo-state.json",
    "figmemo-favorites.json",
    "figmemo.json",
    "figmemo.jsonl",
    "figmemo-visual-tags.jsonl",
    "moeyo-tags.json",
    "moeyo-tags-user.json",
    "moeyo-state.json",
    "moeyo-favorites.json",
    "moeyo.jsonl",
    "hpoi-favorites.json",
    "pet.json",
    "timeline-feed.jsonl",
    "retweets.jsonl",
];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn read_json(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn current_root(dir: &Path) -> String {
    read_json(&dir.join("settings.json"))
        .and_then(|v| {
            v.pointer("/state/download/saveDirBase")?
                .as_str()
                .map(|s| s.to_string())
        })
        .unwrap_or_default()
}

// 只清理本次成功创建、尚未发布的文件，不能覆盖或删除已有的临时文件和备份。
struct StagedFile {
    path: PathBuf,
    published: bool,
}

impl StagedFile {
    fn write(path: PathBuf, mut data: impl Read) -> std::io::Result<Self> {
        let mut file = fs::File::create_new(&path)?;
        let staged = Self { path, published: false };
        let result = std::io::copy(&mut data, &mut file).and_then(|_| file.sync_all());
        drop(file);
        result?;
        Ok(staged)
    }
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        if !self.published {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn replace_file(dir: &Path, name: &str, from: Option<&Path>) -> Result<(), String> {
    if name == "downloads.jsonl" {
        return crate::hist_db::replace_downloads(dir, from);
    }
    let target = dir.join(name);
    match from {
        Some(path) => fs::rename(path, target),
        None => fs::remove_file(target),
    }
    .map_err(|e| format!("无法替换 {name}：{e}"))
}

fn publish_files(
    dir: &Path,
    pending: &[(String, Vec<u8>)],
    stamp: u64,
    has_maps: bool,
    finish: impl FnOnce(Option<&str>) -> Result<(), String>,
) -> Result<(), String> {
    if pending.is_empty() && !has_maps {
        return finish(None);
    }
    let token = has_maps.then(|| {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        format!("{}-{}", std::process::id(), now.as_nanos())
    });
    let journal = recovery::begin(dir, pending, stamp, token.as_deref())?;
    let result = publish_prepared(dir, pending, stamp, &journal, || {
        finish(token.as_deref())?;
        // 有映射时 SQLite 同事务回执决定提交结果。其余批次在保存撤销记录时提交。
        if !has_maps {
            recovery::commit(dir)?;
        }
        Ok(())
    });
    if let Err(error) = result {
        return match recovery::clear(dir) {
            Ok(()) => Err(error),
            Err(e) => Err(format!("{error}。{e}")),
        };
    }
    if has_maps {
        recovery::commit(dir).map_err(|e| format!("导入已提交。{e}，请重启客户端。"))?;
    }
    Ok(())
}

fn publish_prepared(
    dir: &Path,
    pending: &[(String, Vec<u8>)],
    stamp: u64,
    journal: &recovery::Journal,
    finish: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let mut staged = Vec::with_capacity(pending.len());
    for (name, bytes) in pending {
        let tmp = StagedFile::write(recovery::temp_path(dir, name, stamp), bytes.as_slice())
            .map_err(|e| format!("无法暂存 {name}，未替换原文件：{e}"))?;
        let backup = match fs::File::open(dir.join(name)) {
            Ok(original) => Some(
                StagedFile::write(dir.join(format!("{name}.bak-import-{stamp}")), original)
                    .map_err(|e| format!("无法备份 {name}，未替换原文件：{e}"))?,
            ),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(format!("无法读取 {name}，未替换原文件：{e}")),
        };
        staged.push((name.as_str(), bytes.as_slice(), tmp, backup));
    }

    // 全部文件和备份写入成功后才开始替换。索引失效不能推迟到整批导入结束。
    // 下载历史最后替换，减少失败时重建 SQLite 的机会。
    staged.sort_by_key(|(name, ..)| *name == "downloads.jsonl");
    let result = (|| {
        for (name, _, tmp, backup) in &mut staged {
            journal.verify_original(dir, name)?;
            replace_file(dir, name, Some(&tmp.path))?;
            tmp.published = true;
            if let Some(backup) = backup {
                backup.published = true;
            }
        }
        finish()
    })();
    if let Err(error) = result {
        let mut unresolved = Vec::new();
        for (name, bytes, tmp, backup) in staged.iter().rev() {
            if !tmp.published {
                continue;
            }
            // 其他任务可能已经写入新内容。此时保留现状和原备份，不覆盖并发更新。
            let original = backup.as_ref().map(|file| file.path.as_path());
            if !fs::read(dir.join(name)).is_ok_and(|current| current == *bytes)
                || replace_file(dir, name, original).is_err()
            {
                unresolved.push(*name);
            }
        }
        if !unresolved.is_empty() {
            return Err(format!("{error}。以下文件未能自动恢复：{}。请核对本机文件和 .bak-import-{stamp} 备份。", unresolved.join("、")));
        }
        return Err(error);
    }
    Ok(())
}

/// 旧根 → 新根，大小写不敏感前缀替换。
fn remap_path(path: &str, old_root: &str, new_root: &str) -> String {
    if old_root.is_empty() || new_root.is_empty() {
        return path.to_string();
    }
    if crate::library_merge::norm(path) == crate::library_merge::norm(old_root) {
        return new_root.to_owned();
    }
    if let Some(relative) = crate::library_merge::backup::relative_to_root(old_root, path) {
        return Path::new(new_root)
            .join(relative)
            .to_string_lossy()
            .into_owned();
    }
    path.to_string()
}

fn ensure_object<'a>(value: &'a mut Value, keys: &[&str]) -> &'a mut Value {
    if keys.is_empty() {
        return value;
    }
    if !value.is_object() {
        *value = Value::Object(Map::new());
    }
    let map = value.as_object_mut().expect("object");
    let entry = map
        .entry(keys[0].to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    ensure_object(entry, &keys[1..])
}

fn ensure_array<'a>(value: &'a mut Value, keys: &[&str]) -> &'a mut Vec<Value> {
    let target = ensure_object(value, keys);
    if !target.is_array() {
        *target = Value::Array(Vec::new());
    }
    target.as_array_mut().expect("array")
}

// ---------------- 导出 ----------------

#[tauri::command]
pub fn export_all_data(dest: String) -> Result<Value, String> {
    export_from(app_dir(), dest)
}

fn export_from(dir: PathBuf, dest: String) -> Result<Value, String> {
    use crate::library_merge::backup;
    recovery::check_idle(&dir)?;
    let root = current_root(&dir);

    let file = fs::File::create(&dest).map_err(|e| format!("创建导出文件失败：{e}"))?;
    let mut zip = zip::ZipWriter::new(file);
    let opts =
        zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    let mut included: Vec<Value> = Vec::new();
    for name in SYNC_FILES {
        let path = dir.join(name);
        if !path.is_file() {
            continue;
        }
        let settings = if *name == "settings.json" {
            Some(portable::settings(&fs::read(&path).map_err(|e| e.to_string())?)?.0)
        } else {
            None
        };
        zip.start_file((*name).to_string(), opts)
            .map_err(|e| e.to_string())?;
        let size = if let Some(data) = settings {
            zip.write_all(&data).map_err(|e| e.to_string())?;
            data.len() as u64
        } else {
            let mut f = fs::File::open(&path).map_err(|e| e.to_string())?;
            std::io::copy(&mut f, &mut zip).map_err(|e| format!("写入 {name} 失败：{e}"))?
        };
        included.push(json!({ "name": name, "size": size }));
    }
    if let Some(maps) = backup::read(&dir, &root)? {
        zip.start_file(backup::ARCHIVE_NAME, opts)
            .map_err(|e| e.to_string())?;
        zip.write_all(&maps).map_err(|e| e.to_string())?;
        included.push(json!({ "name": backup::ARCHIVE_NAME, "size": maps.len() }));
    }

    if included.is_empty() {
        return Err("没有可导出的数据文件".into());
    }

    let meta = json!({
        "format": 1,
        "kind": "p-spider-fulldata",
        "portableSettings": 1,
        "exportedAt": now_ms(),
        "root": root,
        "files": included,
    });
    zip.start_file("manifest.json".to_string(), opts)
        .map_err(|e| e.to_string())?;
    zip.write_all(meta.to_string().as_bytes())
        .map_err(|e| e.to_string())?;
    zip.finish().map_err(|e| e.to_string())?;

    Ok(json!({ "dest": dest, "root": root, "files": included }))
}

// ---------------- 导入 ----------------

struct MergeStat {
    name: String,
    added: usize,
    skipped: usize,
    changed: bool,
}

fn line_key(v: &Value, fields: &[&str]) -> Option<String> {
    for f in fields {
        if let Some(s) = v.get(*f).and_then(|x| x.as_str()) {
            return Some(s.to_lowercase());
        }
    }
    None
}

fn merge_jsonl(
    existing: &str,
    incoming: &str,
    key_fields: &[&str],
    path_field: Option<&str>,
    old_root: &str,
    new_root: &str,
) -> (String, usize, usize) {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for line in existing.split('\n').filter(|l| !l.trim().is_empty()) {
        out.push(line.to_string());
        if let Ok(v) = serde_json::from_str::<Value>(line) {
            if let Some(k) = line_key(&v, key_fields) {
                seen.insert(k);
            }
        }
    }
    let mut added = 0usize;
    let mut skipped = 0usize;
    // Visual JSONL is append-only. Keep the last incoming revision of a file,
    // while records already present on this machine retain priority.
    let visual = path_field == Some("postId");
    let lines = incoming.split('\n').filter(|l| !l.trim().is_empty());
    let mut additions = Vec::new();
    let ordered: Box<dyn Iterator<Item = &str>> = if visual {
        Box::new(lines.rev())
    } else {
        Box::new(lines)
    };
    for line in ordered {
        let Ok(mut v) = serde_json::from_str::<Value>(line) else {
            skipped += 1;
            continue;
        };
        if let Some(f) = path_field {
            if let Some(p) = v.get(f).and_then(|x| x.as_str()) {
                let mapped = remap_path(p, old_root, new_root);
                v[f] = Value::String(mapped);
            }
        }
        match line_key(&v, key_fields) {
            Some(k) if seen.contains(&k) => skipped += 1,
            Some(k) => {
                seen.insert(k);
                additions.push(v.to_string());
                added += 1;
            }
            None => skipped += 1,
        }
    }
    if visual { additions.reverse(); }
    out.extend(additions);
    (out.join("\n") + "\n", added, skipped)
}

fn deep_merge(dst: &mut Value, src: &Value) {
    if let (Value::Object(d), Value::Object(s)) = (dst, src) {
        for (k, sv) in s {
            match d.get_mut(k) {
                Some(dv) => deep_merge(dv, sv),
                None => {
                    d.insert(k.clone(), sv.clone());
                }
            }
        }
    }
}

fn merge_trace(
    existing: &str,
    incoming: &str,
    old_root: &str,
    new_root: &str,
) -> (Value, usize, usize) {
    let mut dst: Map<String, Value> = serde_json::from_str::<Value>(existing)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let src: Map<String, Value> = serde_json::from_str::<Value>(incoming)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let mut added = 0usize;
    let mut skipped = 0usize;
    for (k, v) in src {
        let nk = remap_path(&k, old_root, new_root).to_lowercase();
        if dst.contains_key(&nk) {
            skipped += 1;
        } else {
            dst.insert(nk, v);
            added += 1;
        }
    }
    (Value::Object(dst), added, skipped)
}

fn dir_exists(new_root: &str, folder: &str) -> bool {
    if new_root.is_empty() {
        return true;
    }
    Path::new(new_root).join(folder).is_dir()
}

/// 空库首次导入：把封面路径重映射，并丢掉文件不存在的封面。
fn remap_library(value: &mut Value, old_root: &str, new_root: &str) -> usize {
    let mut count = 0usize;
    if let Some(roots) = value
        .pointer_mut("/state/coversByRoot")
        .and_then(|v| v.as_object_mut())
    {
        for covers in roots.values_mut() {
            let Some(map) = covers.as_object_mut() else {
                continue;
            };
            let keys: Vec<String> = map.keys().cloned().collect();
            for k in keys {
                let p = map
                    .get(&k)
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let mapped = remap_path(&p, old_root, new_root);
                if Path::new(&mapped).is_file() {
                    map.insert(k, Value::String(mapped));
                    count += 1;
                } else {
                    map.remove(&k);
                }
            }
        }
    }
    count
}

fn merge_library(dst: &mut Value, src: &Value, old_root: &str, new_root: &str) -> (usize, usize) {
    let mut added = 0usize;
    let mut skipped = 0usize;

    let covers_dst = ensure_object(dst, &["state", "coversByRoot"]);
    if let Some(src_covers) = src
        .pointer("/state/coversByRoot")
        .and_then(|v| v.as_object())
    {
        let dst_map = covers_dst.as_object_mut().expect("object");
        for (root_id, covers) in src_covers {
            let Some(src_map) = covers.as_object() else {
                continue;
            };
            let entry = dst_map
                .entry(root_id.clone())
                .or_insert_with(|| Value::Object(Map::new()));
            if !entry.is_object() {
                *entry = Value::Object(Map::new());
            }
            let dst_covers = entry.as_object_mut().expect("object");
            for (folder, p) in src_map {
                let Some(path) = p.as_str() else { continue };
                if dst_covers.contains_key(folder) {
                    skipped += 1;
                    continue;
                }
                let mapped = remap_path(path, old_root, new_root);
                if !Path::new(&mapped).is_file() {
                    skipped += 1;
                    continue;
                }
                dst_covers.insert(folder.clone(), Value::String(mapped));
                added += 1;
            }
        }
    }

    let cats_dst = ensure_object(dst, &["state", "categoriesByRoot"]);
    if let Some(src_cats) = src
        .pointer("/state/categoriesByRoot")
        .and_then(|v| v.as_object())
    {
        let roots = cats_dst.as_object_mut().expect("object");
        for (root_id, cats) in src_cats {
            let Some(src_arr) = cats.as_array() else {
                continue;
            };
            let entry = roots
                .entry(root_id.clone())
                .or_insert_with(|| Value::Array(Vec::new()));
            if !entry.is_array() {
                *entry = Value::Array(Vec::new());
            }
            let dst_arr = entry.as_array_mut().expect("array");
            for cat in src_arr {
                let Some(name) = cat.get("name").and_then(|v| v.as_str()) else {
                    continue;
                };
                let pos = dst_arr
                    .iter()
                    .position(|c| c.get("name").and_then(|v| v.as_str()) == Some(name));
                match pos {
                    Some(i) => {
                        let Some(src_folders) = cat.get("folders").and_then(|v| v.as_array())
                        else {
                            continue;
                        };
                        let Some(dst_folders) =
                            dst_arr[i].get_mut("folders").and_then(|v| v.as_array_mut())
                        else {
                            continue;
                        };
                        let mut present: HashSet<String> = dst_folders
                            .iter()
                            .filter_map(|v| v.as_str().map(|s| s.to_lowercase()))
                            .collect();
                        for f in src_folders {
                            let Some(folder) = f.as_str() else { continue };
                            if present.contains(&folder.to_lowercase())
                                || !dir_exists(new_root, folder)
                            {
                                skipped += 1;
                                continue;
                            }
                            present.insert(folder.to_lowercase());
                            dst_folders.push(Value::String(folder.to_string()));
                            added += 1;
                        }
                    }
                    None => {
                        dst_arr.push(cat.clone());
                        added += 1;
                    }
                }
            }
        }
    }
    (added, skipped)
}

fn merge_subscriptions(dst: &mut Value, src: &Value) -> (usize, usize) {
    let Some(src_arr) = src
        .pointer("/state/subscriptions")
        .and_then(|v| v.as_array())
    else {
        return (0, 0);
    };
    let dst_arr = ensure_array(dst, &["state", "subscriptions"]);
    let mut seen: HashSet<String> = dst_arr
        .iter()
        .map(|s| {
            let source = s.get("source").and_then(|v| v.as_str()).unwrap_or("");
            let username = s.get("username").and_then(|v| v.as_str()).unwrap_or("");
            format!("{}:{}", source, username.to_lowercase())
        })
        .collect();
    let mut added = 0usize;
    let mut skipped = 0usize;
    for s in src_arr {
        let source = s.get("source").and_then(|v| v.as_str()).unwrap_or("");
        let username = s.get("username").and_then(|v| v.as_str()).unwrap_or("");
        let key = format!("{}:{}", source, username.to_lowercase());
        if seen.contains(&key) {
            skipped += 1;
        } else {
            seen.insert(key);
            dst_arr.push(s.clone());
            added += 1;
        }
    }
    (added, skipped)
}

fn merge_array_by_id(dst: &mut Value, src: &Value, keys: &[&str]) -> (usize, usize) {
    let mut cur: &Value = src;
    for k in keys {
        match cur.get(*k) {
            Some(v) => cur = v,
            None => return (0, 0),
        }
    }
    let Some(src_arr) = cur.as_array() else {
        return (0, 0);
    };
    let dst_arr = ensure_array(dst, keys);
    let mut seen: HashSet<String> = dst_arr
        .iter()
        .filter_map(|v| v.get("id").and_then(|x| x.as_str()).map(|s| s.to_string()))
        .collect();
    let mut added = 0usize;
    let mut skipped = 0usize;
    for item in src_arr {
        let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
            skipped += 1;
            continue;
        };
        if seen.contains(id) {
            skipped += 1;
        } else {
            seen.insert(id.to_string());
            dst_arr.push(item.clone());
            added += 1;
        }
    }
    (added, skipped)
}

fn merge_generic_json(existing: &str, incoming: &str) -> (Vec<u8>, usize, bool) {
    if existing.trim().is_empty() {
        return (
            incoming.as_bytes().to_vec(),
            if incoming.trim().is_empty() { 0 } else { 1 },
            !incoming.trim().is_empty(),
        );
    }
    let mut dst: Value = serde_json::from_str(existing).unwrap_or_else(|_| json!({}));
    let srcv: Value = serde_json::from_str(incoming).unwrap_or_else(|_| json!({}));
    let before = dst.to_string();
    deep_merge(&mut dst, &srcv);
    let changed = dst.to_string() != before;
    (
        serde_json::to_vec_pretty(&dst).unwrap_or_else(|_| existing.as_bytes().to_vec()),
        usize::from(changed),
        changed,
    )
}

#[tauri::command]
pub fn import_all_data(src: String, dry_run: bool) -> Result<Value, String> {
    import_into(app_dir(), src, dry_run)
}

#[tauri::command]
pub async fn preview_import_undo() -> Result<Option<recovery::UndoPreview>, String> {
    tauri::async_runtime::spawn_blocking(|| recovery::preview(&app_dir()))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn request_import_undo(batch: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::hist_db::HISTORY_WRITES.lock().map_err(|_| "下载历史写入锁失败")?;
        recovery::request(&app_dir(), &batch)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn import_startup_notice() -> Option<String> {
    recovery::startup_notice()
}

fn import_into(dir: PathBuf, src: String, dry_run: bool) -> Result<Value, String> {
    use crate::library_merge::backup;
    let _write = if dry_run {
        None
    } else {
        Some(crate::hist_db::HISTORY_WRITES.lock().map_err(|_| "下载历史写入锁失败")?)
    };
    recovery::check_idle(&dir)?;
    let new_root = current_root(&dir);
    let file = fs::File::open(&src).map_err(|e| format!("打开数据包失败：{e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("数据包不是有效 zip：{e}"))?;

    let manifest: Value = {
        let mut entry = archive
            .by_name("manifest.json")
            .map_err(|_| "数据包里缺少 manifest.json".to_string())?;
        let mut text = String::new();
        entry.read_to_string(&mut text).map_err(|e| e.to_string())?;
        serde_json::from_str(&text).map_err(|e| format!("manifest 解析失败：{e}"))?
    };
    if manifest.get("format").and_then(|v| v.as_u64()) != Some(1) {
        return Err("数据包格式版本不支持".into());
    }
    let old_root = manifest
        .get("root")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let mut local_only: Vec<&str> = archive.file_names().filter_map(|name| match name {
        "hpoi-auth.json" => Some("HPOI 登录"),
        "app-state.json" => Some("X 登录和应用状态"),
        _ => None,
    }).collect();
    let mut stats: Vec<MergeStat> = Vec::new();
    let mut pending: Vec<(String, Vec<u8>)> = Vec::new();

    for name in SYNC_FILES {
        let mut entry = match archive.by_name(name) {
            Ok(e) => e,
            Err(zip::result::ZipError::FileNotFound) => continue,
            Err(e) => return Err(format!("无法读取 {name}：{e}")),
        };
        let mut bytes = Vec::new();
        entry.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        if *name == "settings.json" {
            let (portable, filtered) = portable::settings(&bytes)?;
            if filtered {
                local_only.push("本机专用设置");
            }
            bytes = portable;
        }
        let incoming = String::from_utf8(bytes).map_err(|_| format!("数据包中的 {name} 编码无效。"))?;
        let target = dir.join(name);
        let existing = match fs::read_to_string(&target) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(format!("无法读取本机 {name}：{e}")),
        };
        let fresh = existing.trim().is_empty();
        if name.ends_with(".json") {
            serde_json::from_str::<serde::de::IgnoredAny>(&incoming)
                .map_err(|_| format!("数据包中的 {name} 无法解析，已停止导入。"))?;
            if !fresh {
                serde_json::from_str::<serde::de::IgnoredAny>(&existing)
                    .map_err(|_| format!("本机 {name} 无法解析，已停止导入。"))?;
            }
        }
        if *name == "settings.json" && !fresh {
            let local = serde_json::from_str::<Value>(&existing)
                .map_err(|_| "本机设置无法解析，未执行覆盖。".to_string())?;
            if !local.is_object() || local.get("state").is_some_and(|s| !s.is_object()) {
                return Err("本机设置格式无效，未执行覆盖。".into());
            }
        }

        let mut stat = MergeStat {
            name: (*name).to_string(),
            added: 0,
            skipped: 0,
            changed: false,
        };
        let out: Vec<u8> = if *name == "downloads.jsonl" {
            let (merged, added, skipped) = merge_jsonl(
                &existing,
                &incoming,
                &["filePath"],
                Some("filePath"),
                &old_root,
                &new_root,
            );
            stat.added = added;
            stat.skipped = skipped;
            stat.changed = added > 0;
            merged.into_bytes()
        } else if *name == "library-visual-tags.jsonl" {
            let (merged, added, skipped) = merge_jsonl(
                &existing,
                &incoming,
                &["postId"],
                Some("postId"),
                &old_root,
                &new_root,
            );
            stat.added = added;
            stat.skipped = skipped;
            stat.changed = added > 0;
            merged.into_bytes()
        } else if *name == "library-trace.json" {
            let (merged, added, skipped) = merge_trace(&existing, &incoming, &old_root, &new_root);
            stat.added = added;
            stat.skipped = skipped;
            stat.changed = added > 0;
            serde_json::to_vec_pretty(&merged).map_err(|e| e.to_string())?
        } else if *name == "library.json" {
            let mut srcv: Value = serde_json::from_str(&incoming).unwrap_or_else(|_| json!({}));
            let (added, skipped, bytes) = if fresh {
                let n = remap_library(&mut srcv, &old_root, &new_root);
                (n, 0, serde_json::to_vec_pretty(&srcv).unwrap_or_default())
            } else {
                let mut dst: Value = serde_json::from_str(&existing).unwrap_or_else(|_| json!({}));
                let (a, s) = merge_library(&mut dst, &srcv, &old_root, &new_root);
                (a, s, serde_json::to_vec_pretty(&dst).unwrap_or_default())
            };
            stat.added = added;
            stat.skipped = skipped;
            stat.changed = added > 0 || fresh;
            bytes
        } else if *name == "subscriptions.json" {
            let srcv: Value = serde_json::from_str(&incoming).unwrap_or_else(|_| json!({}));
            let (added, skipped, bytes) = if fresh {
                let n = srcv
                    .pointer("/state/subscriptions")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                (n, 0, serde_json::to_vec_pretty(&srcv).unwrap_or_default())
            } else {
                let mut dst: Value = serde_json::from_str(&existing).unwrap_or_else(|_| json!({}));
                let (a, s) = merge_subscriptions(&mut dst, &srcv);
                (a, s, serde_json::to_vec_pretty(&dst).unwrap_or_default())
            };
            stat.added = added;
            stat.skipped = skipped;
            stat.changed = added > 0 || fresh;
            bytes
        } else if *name == "library-roots.json" {
            let srcv: Value = serde_json::from_str(&incoming).unwrap_or_else(|_| json!({}));
            let (added, skipped, bytes) = if fresh {
                let n = srcv
                    .pointer("/state/roots")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                (n, 0, serde_json::to_vec_pretty(&srcv).unwrap_or_default())
            } else {
                let mut dst: Value = serde_json::from_str(&existing).unwrap_or_else(|_| json!({}));
                let (a, s) = merge_array_by_id(&mut dst, &srcv, &["state", "roots"]);
                (a, s, serde_json::to_vec_pretty(&dst).unwrap_or_default())
            };
            stat.added = added;
            stat.skipped = skipped;
            stat.changed = added > 0 || fresh;
            bytes
        } else if *name == "launcher.json" {
            let srcv: Value = serde_json::from_str(&incoming).unwrap_or_else(|_| json!({}));
            let (added, skipped, bytes) = if fresh {
                let n = srcv
                    .pointer("/state/entries")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                (n, 0, serde_json::to_vec_pretty(&srcv).unwrap_or_default())
            } else {
                let mut dst: Value = serde_json::from_str(&existing).unwrap_or_else(|_| json!({}));
                let (a1, s1) = merge_array_by_id(&mut dst, &srcv, &["state", "entries"]);
                let (a2, s2) = merge_array_by_id(&mut dst, &srcv, &["state", "libraries"]);
                (
                    a1 + a2,
                    s1 + s2,
                    serde_json::to_vec_pretty(&dst).unwrap_or_default(),
                )
            };
            stat.added = added;
            stat.skipped = skipped;
            stat.changed = added > 0 || fresh;
            bytes
        } else if name.ends_with(".jsonl") {
            let (merged, added, skipped) = merge_jsonl(
                &existing,
                &incoming,
                &["id", "postId"],
                None,
                &old_root,
                &new_root,
            );
            stat.added = added;
            stat.skipped = skipped;
            stat.changed = added > 0;
            merged.into_bytes()
        } else {
            let (bytes, added, changed) = merge_generic_json(&existing, &incoming);
            stat.added = added;
            stat.changed = changed;
            bytes
        };

        if stat.changed {
            pending.push((stat.name.clone(), out));
        }
        stats.push(stat);
    }

    let maps = match archive.by_name(backup::ARCHIVE_NAME) {
        Ok(mut entry) => {
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
            Some(
                serde_json::from_slice::<backup::Backup>(&bytes)
                    .map_err(|e| format!("合并映射解析失败：{e}"))?,
            )
        }
        Err(zip::result::ZipError::FileNotFound) => None,
        Err(e) => return Err(e.to_string()),
    };
    if let Some(maps) = &maps {
        let (added, skipped) = backup::import(&dir, &old_root, &new_root, maps, true)?;
        stats.push(MergeStat {
            name: backup::ARCHIVE_NAME.to_owned(),
            added,
            skipped,
            changed: added > 0,
        });
    }
    if !dry_run {
        let has_maps = maps.is_some() && stats.last().is_some_and(|s| s.changed);
        publish_files(&dir, &pending, now_ms(), has_maps, |token| {
            if let Some(maps) = &maps {
                let stat = stats.last_mut().expect("合并映射导入预览");
                if stat.changed {
                    let (added, skipped) = backup::import_batch(&dir, &old_root, &new_root, maps, false, token)?;
                    stat.added = added;
                    stat.skipped = skipped;
                    stat.changed = added > 0;
                }
            }
            Ok(())
        })?;
    }

    let total_added: usize = stats.iter().map(|s| s.added).sum();
    Ok(json!({
        "dryRun": dry_run,
        "oldRoot": old_root,
        "newRoot": new_root,
        "totalAdded": total_added,
        "skippedLocalOnly": local_only,
        "files": stats.iter().map(|s| json!({
            "name": s.name,
            "added": s.added,
            "skipped": s.skipped,
            "changed": s.changed,
        })).collect::<Vec<_>>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hist_db::tests::assert_history;
    include!("full_sync/acceptance.rs");

    fn fixture(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("psync-{label}-{}-{}", std::process::id(), now_ms()));
        fs::create_dir(&dir).unwrap();
        let source = dir.join("source");
        fs::create_dir(&source).unwrap();
        for (profile, id, date) in [(&dir, "local", "2025-01-01"), (&source, "new", "2025-01-02")] {
            let row = json!({
                "filePath": format!(r"E:\library\{id}.png"), "fileName": format!("{id}.png"),
                "tweetTime":date, "postId":id, "mediaType":"photo", "source":"manual", "downloadedAt":42
            });
            fs::write(profile.join("downloads.jsonl"), format!("{row}\n")).unwrap();
        }
        fs::write(dir.join("settings.json"), "{}").unwrap();
        fs::write(source.join("settings.json"), r#"{"version":10}"#).unwrap();
        fs::write(source.join("subscriptions.json"), r#"{"state":{"subscriptions":[]}}"#).unwrap();
        export_from(source, dir.join("data.pspider").to_string_lossy().into_owned()).unwrap();
        assert_history(&dir, &["local"]);
        dir
    }

    fn run_import(dir: &Path, dry_run: bool) -> Result<Value, String> {
        import_into(dir.to_owned(), dir.join("data.pspider").to_string_lossy().into_owned(), dry_run)
    }

    #[test]
    fn restart_preserves_corrupt_backup_and_blocks_another_import() {
        let dir = fixture("bad-backup");
        let pending = vec![("settings.json".into(), b"updated".to_vec())];
        recovery::begin(&dir, &pending, 11, None).unwrap();
        fs::write(dir.join("settings.json.bak-import-11"), "corrupt").unwrap();
        fs::write(dir.join("settings.json"), "updated").unwrap();
        let before = snapshot(&dir);
        assert!(recovery::recover(&dir).unwrap_err().contains("settings.json"));
        assert!(run_import(&dir, false).is_err());
        assert_eq!(snapshot(&dir), before);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn restart_preserves_partial_temp_and_resumes_interrupted_rollback() {
        let dir = fixture("partial");
        let pending = vec![
            ("subscriptions.json".into(), b"new".to_vec()),
            ("settings.json".into(), b"updated".to_vec()),
        ];
        recovery::begin(&dir, &pending, 12, None).unwrap();
        fs::write(recovery::temp_path(&dir, "settings.json", 12), "upd").unwrap();
        fs::write(dir.join("settings.json.tmp"), "another writer").unwrap();
        recovery::recover(&dir).unwrap();
        assert_eq!(fs::read(dir.join("settings.json.tmp")).unwrap(), b"another writer");
        fs::remove_file(dir.join("settings.json.tmp")).unwrap();
        assert_eq!(fs::read(dir.join("settings.json.interrupted-12")).unwrap(), b"upd");
        assert_eq!(fs::read(dir.join("settings.json")).unwrap(), b"{}");
        recovery::begin(&dir, &pending, 13, None).unwrap();
        fs::write(dir.join("subscriptions.json"), "new").unwrap();
        // settings.json 已经恢复到原始内容，下一次恢复只需撤销新增订阅。
        recovery::recover(&dir).unwrap();
        recovery::recover(&dir).unwrap();
        assert!(!dir.join("subscriptions.json").exists());
        assert_eq!(fs::read(dir.join("settings.json")).unwrap(), b"{}");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn restart_rejects_paths_outside_sync_list_before_writing() {
        let dir = fixture("bad-name");
        let path = dir.join(".p-spider-import-pending.json");
        let pending = vec![("settings.json".into(), b"updated".to_vec())];
        recovery::begin(&dir, &pending, 14, None).unwrap();
        let mut journal = read_json(&path).unwrap();
        journal["files"][0]["name"] = json!("source/settings.json");
        fs::write(path, journal.to_string()).unwrap();
        let before = snapshot(&dir);
        assert!(recovery::recover(&dir).is_err());
        assert_eq!(snapshot(&dir),before);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn restart_honors_only_the_matching_sqlite_commit() {
        use crate::library_merge::backup;
        let dir = fixture("receipt");
        let root = dir.to_string_lossy();
        let maps: backup::Backup = serde_json::from_value(json!({
            "files":[], "directories":[], "accounts":[], "folders":[["test-old", "test-new"]]
        })).unwrap();
        let pending = vec![("settings.json".into(), b"updated".to_vec())];
        recovery::begin(&dir, &pending, 15, Some("first")).unwrap();
        fs::rename(dir.join("settings.json"), dir.join("settings.json.bak-import-15")).unwrap();
        fs::write(dir.join("settings.json"), "updated").unwrap();
        assert_eq!(backup::import_batch(&dir,&root,&root,&maps,false,Some("first")).unwrap(),(1,0));
        recovery::recover(&dir).unwrap();
        assert_eq!(fs::read(dir.join("settings.json")).unwrap(), b"updated");
        assert_eq!(fs::read(dir.join("settings.json.bak-import-15")).unwrap(), b"{}");
        let second = vec![("settings.json".into(), b"uncommitted".to_vec())];
        recovery::begin(&dir, &second, 16, Some("second")).unwrap();
        fs::rename(dir.join("settings.json"), dir.join("settings.json.bak-import-16")).unwrap();
        fs::write(dir.join("settings.json"), "uncommitted").unwrap();
        recovery::recover(&dir).unwrap();
        assert_eq!(fs::read(dir.join("settings.json")).unwrap(), b"updated");
        fs::remove_dir_all(dir).unwrap();
    }

    fn snapshot(dir: &Path) -> std::collections::BTreeMap<String, Vec<u8>> {
        fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().path())
            .filter(|path| path.is_file())
            .map(|path| (path.file_name().unwrap().to_string_lossy().into_owned(), fs::read(path).unwrap()))
            .collect()
    }

    #[test]
    fn staging_failure_changes_nothing_and_retry_rebuilds_both_queries() {
        let dir = fixture("stage");
        let blocker = dir.join("settings.json.tmp");
        fs::create_dir(&blocker).unwrap();
        let before = snapshot(&dir);
        assert!(run_import(&dir, true).unwrap()["totalAdded"].as_u64().unwrap() > 0);
        assert!(run_import(&dir, false).unwrap_err().contains("settings.json"));
        assert_eq!(snapshot(&dir), before);
        fs::remove_dir(&blocker).unwrap();
        run_import(&dir, false).unwrap();
        assert_history(&dir, &["new", "local"]);
        assert_eq!(run_import(&dir, false).unwrap()["totalAdded"], 0);
        assert_history(&dir, &["new", "local"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn backup_collision_preserves_originals_and_existing_backup() {
        let dir = fixture("backup");
        fs::write(dir.join("settings.json.bak-import-1"), "prior backup").unwrap();
        let before = snapshot(&dir);
        let pending = vec![("downloads.jsonl".into(), vec![]), ("settings.json".into(), vec![])];
        assert!(publish_files(&dir, &pending, 1, false, |_| Ok(())).unwrap_err().contains("备份"));
        assert_eq!(snapshot(&dir), before);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn final_step_failure_restores_original_history_and_removes_additions() {
        let dir = fixture("finish");
        let original = fs::read(dir.join("downloads.jsonl")).unwrap();
        let pending = vec![
            ("downloads.jsonl".into(), b"changed".to_vec()),
            ("settings.json".into(), b"changed".to_vec()),
            ("subscriptions.json".into(), b"new".to_vec()),
        ];
        let result = publish_files(&dir, &pending, 2, true, |_| {
            assert!(dir.join("subscriptions.json").exists());
            assert!(!dir.join("history.db").exists());
            Err("mapping failure".into())
        });
        assert_eq!(result.unwrap_err(), "mapping failure");
        assert_eq!(fs::read(dir.join("downloads.jsonl")).unwrap(), original);
        assert_eq!(fs::read(dir.join("settings.json")).unwrap(), b"{}");
        assert!(!dir.join("subscriptions.json").exists());
        assert_history(&dir, &["local"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rollback_keeps_concurrent_edit_and_reports_backup() {
        let dir = fixture("concurrent");
        let pending = vec![("settings.json".into(), b"imported".to_vec())];
        let result = publish_files(&dir, &pending, 3, true, |_| {
            fs::write(dir.join("settings.json"), "edited").unwrap();
            Err("mapping failure".into())
        });
        let error = result.unwrap_err();
        assert!(error.contains("settings.json") && error.contains(".bak-import-3"));
        assert_eq!(fs::read(dir.join("settings.json")).unwrap(), b"edited");
        assert_eq!(fs::read(dir.join("settings.json.bak-import-3")).unwrap(), b"{}");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn locked_index_stops_before_replacing_downloads() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = fixture("index-lock");
        let before = snapshot(&dir);
        let lock = fs::OpenOptions::new().read(true).share_mode(1).open(dir.join("history.db")).unwrap();
        assert!(run_import(&dir, false).unwrap_err().contains("索引"));
        drop(lock);
        assert_eq!(snapshot(&dir), before);
        run_import(&dir, false).unwrap();
        assert_history(&dir, &["new", "local"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn late_rename_failure_undoes_new_files_and_retry_rebuilds_history() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = fixture("late");
        let before = snapshot(&dir);
        let lock = fs::OpenOptions::new().read(true).share_mode(1).open(dir.join("settings.json")).unwrap();
        assert!(run_import(&dir, false).unwrap_err().contains("替换 settings.json"));
        drop(lock);
        assert_eq!(snapshot(&dir), before);
        run_import(&dir, false).unwrap();
        assert_history(&dir, &["new", "local"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn visual_import_keeps_latest_edit_and_local_priority() {
        let existing = r#"{"postId":"a","edit":1}"#;
        let incoming = "{\"postId\":\"a\",\"edit\":2}\n{\"postId\":\"b\",\"edit\":3}\n{\"postId\":\"b\",\"edit\":4}";
        let (out, added, skipped) = merge_jsonl(existing, incoming, &["postId"], Some("postId"), "", "");
        assert_eq!((added, skipped), (1, 2));
        assert!(out.contains("\"edit\":1"));
        assert!(out.contains("\"edit\":4"));
    }

    #[test]
    fn export_import_roundtrip() {
        let root = std::env::temp_dir().join(format!("psync-test-{}", now_ms()));
        let appdata = root.join("appdata");
        let app = appdata.join("p-spider-navigation-test");
        fs::create_dir_all(&app).unwrap();

        fs::write(
            app.join("settings.json"),
            json!({"state":{"download":{"saveDirBase":"F:\\twitterdownload"}}}).to_string(),
        )
        .unwrap();
        fs::write(
            app.join("downloads.jsonl"),
            "{\"filePath\":\"F:\\\\twitterdownload\\\\a\\\\1.jpg\",\"postId\":\"1\"}\n",
        )
        .unwrap();

        let zip_path = root.join("out.pspider");
        let r = export_from(app.clone(), zip_path.to_string_lossy().to_string()).unwrap();
        assert!(zip_path.is_file(), "zip not created: {r}");

        fs::remove_dir_all(&app).unwrap();
        fs::create_dir_all(&app).unwrap();
        fs::write(
            app.join("settings.json"),
            json!({"state":{"download":{"saveDirBase":"E:\\p-spider-download"}}}).to_string(),
        )
        .unwrap();
        fs::write(
            app.join("downloads.jsonl"),
            "{\"filePath\":\"E:\\\\p-spider-download\\\\b\\\\2.jpg\",\"postId\":\"2\"}\n",
        )
        .unwrap();

        let import = |dry_run| import_into(app.clone(), zip_path.to_string_lossy().to_string(), dry_run);
        let preview = import(true).unwrap();
        assert_eq!(preview["totalAdded"], 1, "preview: {preview}");

        import(false).unwrap();
        let merged = fs::read_to_string(app.join("downloads.jsonl")).unwrap();
        assert!(
            merged.contains("E:\\\\p-spider-download\\\\a\\\\1.jpg"),
            "merged: {merged}"
        );
        assert!(
            merged.contains("E:\\\\p-spider-download\\\\b\\\\2.jpg"),
            "lost local: {merged}"
        );

        let again = import(true).unwrap();
        assert_eq!(again["totalAdded"], 0, "not idempotent: {again}");

        let _ = fs::remove_dir_all(&root);
    }
}
