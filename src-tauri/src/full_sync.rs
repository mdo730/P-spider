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

fn app_dir() -> PathBuf {
    let base = std::env::var("APPDATA").unwrap_or_else(|_| ".".into());
    PathBuf::from(base).join("p-spider")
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
    "hpoi-auth.json",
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

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("data");
    let tmp = path.with_file_name(format!("{name}.tmp"));
    fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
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
    use crate::library_merge::backup;
    let dir = app_dir();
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
        let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        zip.start_file((*name).to_string(), opts)
            .map_err(|e| e.to_string())?;
        let mut f = fs::File::open(&path).map_err(|e| e.to_string())?;
        std::io::copy(&mut f, &mut zip).map_err(|e| format!("写入 {name} 失败：{e}"))?;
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
    for line in incoming.split('\n').filter(|l| !l.trim().is_empty()) {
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
                out.push(v.to_string());
                added += 1;
            }
            None => skipped += 1,
        }
    }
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
    use crate::library_merge::backup;
    let dir = app_dir();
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

    let mut stats: Vec<MergeStat> = Vec::new();
    let mut pending: Vec<(String, Vec<u8>)> = Vec::new();

    for name in SYNC_FILES {
        let mut entry = match archive.by_name(name) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let mut bytes = Vec::new();
        entry.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        let incoming = String::from_utf8_lossy(&bytes).to_string();
        let target = dir.join(name);
        let existing = fs::read_to_string(&target).unwrap_or_default();
        let fresh = existing.trim().is_empty();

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
        let stamp = format!(".bak-import-{}", now_ms());
        for (name, bytes) in &pending {
            let target = dir.join(name);
            if target.is_file() {
                let _ = fs::copy(&target, dir.join(format!("{}{}", name, stamp)));
            }
            write_atomic(&target, bytes)?;
        }
        if let Some(maps) = &maps {
            let stat = stats.last_mut().expect("合并映射导入预览");
            if stat.changed {
                let (added, skipped) = backup::import(&dir, &old_root, &new_root, maps, false)?;
                stat.added = added;
                stat.skipped = skipped;
                stat.changed = added > 0;
            }
        }
        // history.db 是 downloads.jsonl 的派生索引，导入后必须重建
        if pending.iter().any(|(n, _)| n == "downloads.jsonl") {
            let _ = fs::remove_file(dir.join("history.db"));
        }
    }

    let total_added: usize = stats.iter().map(|s| s.added).sum();
    Ok(json!({
        "dryRun": dry_run,
        "oldRoot": old_root,
        "newRoot": new_root,
        "totalAdded": total_added,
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

    #[test]
    fn export_import_roundtrip() {
        let root = std::env::temp_dir().join(format!("psync-test-{}", now_ms()));
        let appdata = root.join("appdata");
        let app = appdata.join("p-spider");
        fs::create_dir_all(&app).unwrap();
        std::env::set_var("APPDATA", &appdata);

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
        let r = export_all_data(zip_path.to_string_lossy().to_string()).unwrap();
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

        let preview = import_all_data(zip_path.to_string_lossy().to_string(), true).unwrap();
        assert_eq!(preview["totalAdded"], 1, "preview: {preview}");

        import_all_data(zip_path.to_string_lossy().to_string(), false).unwrap();
        let merged = fs::read_to_string(app.join("downloads.jsonl")).unwrap();
        assert!(
            merged.contains("E:\\\\p-spider-download\\\\a\\\\1.jpg"),
            "merged: {merged}"
        );
        assert!(
            merged.contains("E:\\\\p-spider-download\\\\b\\\\2.jpg"),
            "lost local: {merged}"
        );

        let again = import_all_data(zip_path.to_string_lossy().to_string(), true).unwrap();
        assert_eq!(again["totalAdded"], 0, "not idempotent: {again}");

        let _ = fs::remove_dir_all(&root);
    }
}
