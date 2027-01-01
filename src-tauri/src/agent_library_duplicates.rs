use crate::agent_library::{author_folder_name, is_link, recycle, root_path, OPERATIONS};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{BufReader, Read},
    path::{Path, PathBuf},
};
use tauri::AppHandle;

const MAX_ENTRIES: usize = 10_000;
const MAX_HASH_BYTES: u64 = 8 * 1024 * 1024 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CopyInfo {
    name: String,
    has_history: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    directory: Vec<String>,
    bytes: u64,
    sha256: String,
    files: Vec<CopyInfo>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scan {
    files_scanned: usize,
    groups: Vec<Group>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    directory: Vec<String>,
    bytes: u64,
    sha256: String,
    keep: String,
    copies: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecycleReport {
    recycled: Vec<Vec<String>>,
    failed: Option<Vec<String>>,
    remaining: Vec<Vec<String>>,
}

fn valid_name(name: &str) -> bool {
    name.len() <= 1024 && author_folder_name(name)
}

fn scope(root: &str, author: &str) -> Result<PathBuf, String> {
    if !valid_name(author) {
        return Err("无效的作者目录。".into());
    }
    descend(&root_path(root)?, &[author.to_owned()])
}

fn descend(start: &Path, segments: &[String]) -> Result<PathBuf, String> {
    if segments.len() > 16 {
        return Err("目录层级过深。".into());
    }
    let mut current = start.to_path_buf();
    for segment in segments {
        if !valid_name(segment) {
            return Err("发现不受支持的路径组件。".into());
        }
        current.push(segment);
        let metadata = fs::symlink_metadata(&current).map_err(|_| "目录已移动或不可访问。")?;
        if !metadata.is_dir() || is_link(&metadata) {
            return Err("目录必须是普通目录。".into());
        }
    }
    if current.canonicalize().map_err(|_| "无法核对目录路径。")? != current {
        return Err("目录路径已发生变化。".into());
    }
    Ok(current)
}

fn media_name(name: &str) -> bool {
    valid_name(name) && Path::new(name).extension().and_then(|s| s.to_str()).is_some_and(|ext| {
        matches!(ext.to_ascii_lowercase().as_str(),
            "jpg" | "jpeg" | "png" | "gif" | "webp" | "avif" | "bmp" | "tif" | "tiff" |
            "apng" | "jxl" | "heic" | "mp4" | "webm" | "mkv" | "mov" | "avi" | "m4v")
    })
}

fn plain_file(path: &Path) -> Result<fs::Metadata, String> {
    let meta = fs::symlink_metadata(path).map_err(|_| "文件已移动或不可访问。")?;
    if !meta.is_file() || is_link(&meta) || meta.len() == 0 {
        return Err("文件为空、不是普通文件或指向其他位置。".into());
    }
    let mut sidecar = path.as_os_str().to_owned();
    sidecar.push(".aria2");
    match fs::symlink_metadata(Path::new(&sidecar)) {
        Ok(_) => return Err("文件旁有下载断点记录。".into()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => (),
        Err(_) => return Err("无法核验下载断点记录。".into()),
    }
    Ok(meta)
}

fn hash(path: &Path, expected: u64, budget: &mut u64) -> Result<String, String> {
    let before = plain_file(path)?;
    if before.len() != expected || expected > *budget {
        return Err("文件大小已变化或达到扫描上限，请缩小范围后重新预览。".into());
    }
    *budget -= expected;
    let mut reader = BufReader::new(fs::File::open(path).map_err(|_| "无法读取文件。")?);
    let mut hasher = Sha256::new();
    let count = std::io::copy(&mut reader.by_ref().take(expected + 1), &mut hasher)
        .map_err(|_| "读取文件时出错。")?;
    let after = plain_file(path)?;
    if count != expected || after.len() != expected ||
        before.modified().map_err(|_| "无法核对文件时间。")? != after.modified().map_err(|_| "无法核对文件时间。")? {
        return Err("文件在读取期间发生变化，请重新预览。".into());
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn scan_tree(base: &Path, first: Vec<String>, recursive: bool) -> Result<Scan, String> {
    let mut todo = vec![first];
    let mut groups = Vec::new();
    let mut files_scanned = 0;
    let mut entries = 0;
    let mut budget = MAX_HASH_BYTES;
    while let Some(directory) = todo.pop() {
        let here = descend(base, &directory)?;
        let mut buckets: BTreeMap<u64, Vec<String>> = BTreeMap::new();
        for entry in fs::read_dir(&here).map_err(|_| "无法列出帖子目录。")? {
            let entry = entry.map_err(|_| "目录内容已变化。")?;
            entries += 1;
            if entries > MAX_ENTRIES {
                return Err("目录条目过多，请逐个帖子扫描。".into());
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else { continue };
            let metadata = fs::symlink_metadata(entry.path()).map_err(|_| "目录内容已变化。")?;
            if is_link(&metadata) || !valid_name(&name) { continue; }
            if recursive && metadata.is_dir() {
                let mut child = directory.clone();
                child.push(name);
                todo.push(child);
            } else if metadata.is_file() && media_name(&name) {
                if let Ok(meta) = plain_file(&entry.path()) {
                    files_scanned += 1;
                    buckets.entry(meta.len()).or_default().push(name);
                }
            }
        }
        for (bytes, names) in buckets.into_iter().filter(|(_, names)| names.len() > 1) {
            let mut by_hash: BTreeMap<String, Vec<CopyInfo>> = BTreeMap::new();
            for name in names {
                let digest = hash(&here.join(&name), bytes, &mut budget)?;
                by_hash.entry(digest).or_default().push(CopyInfo { name, has_history: false });
            }
            for (sha256, mut files) in by_hash.into_iter().filter(|(_, files)| files.len() > 1) {
                files.sort_by(|a,b| a.name.cmp(&b.name));
                groups.push(Group { directory: directory.clone(), bytes, sha256, files });
            }
        }
    }
    groups.sort_by(|a,b| a.directory.cmp(&b.directory).then_with(|| a.files[0].name.cmp(&b.files[0].name)));
    Ok(Scan { files_scanned, groups })
}

fn display_path(path: &str) -> String {
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{}", unc);
    }
    path.trim_start_matches(r"\\?\").to_owned()
}

fn normalized(path: &str) -> String {
    display_path(path).replace('/', "\\").to_lowercase()
}

fn history_paths(app: &AppHandle, paths: &[PathBuf]) -> Result<BTreeSet<String>, String> {
    let mut linked = BTreeSet::new();
    for paths in paths.chunks(200) {
        let values: Vec<_> = paths.iter().map(|p| {
            let value = p.to_string_lossy();
            display_path(&value)
        }).collect();
        for entry in crate::hist_db::history_by_paths(app, &values)? {
            linked.insert(normalized(&entry.file_path));
        }
    }
    Ok(linked)
}

fn paths_with_aliases(base: &Path, logical: &Path, paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut candidates = paths.to_vec();
    if base != logical {
        candidates.extend(paths.iter().filter_map(|p| p.strip_prefix(base).ok().map(|rel| logical.join(rel))));
    }
    candidates
}

#[tauri::command]
pub async fn agent_library_scan_duplicate_files(
    app: AppHandle, root: String, folder_name: String, post_folder: Option<String>,
) -> Result<Scan, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = scope(&root, &folder_name)?;
        let recursive = post_folder.is_none();
        let mut scan = scan_tree(&base, post_folder.into_iter().collect(), recursive)?;
        let paths: Vec<_> = scan.groups.iter().flat_map(|group| {
            let dir = group.directory.iter().fold(base.clone(), |p, name| p.join(name));
            group.files.iter().map(move |file| dir.join(&file.name))
        }).collect();
        let logical = Path::new(&root).join(&folder_name);
        let linked = history_paths(&app, &paths_with_aliases(&base, &logical, &paths))?;
        for group in &mut scan.groups {
            let dir = group.directory.iter().fold(base.clone(), |p, name| p.join(name));
            for file in &mut group.files {
                let actual = dir.join(&file.name);
                file.has_history = paths_with_aliases(&base, &logical, &[actual]).iter()
                    .any(|path| linked.contains(&normalized(&path.to_string_lossy())));
            }
        }
        Ok(scan)
    }).await.map_err(|_| "扫描任务中断。")?
}

type RecyclePair = (PathBuf, PathBuf, Vec<String>, u64, String);

fn verify_selection(base: &Path, selections: Vec<Selection>) -> Result<Vec<RecyclePair>, String> {
    if selections.is_empty() || selections.len() > 5 ||
        selections.iter().map(|s| s.copies.len()).sum::<usize>() > 20 {
        return Err("本次最多选择 5 组和 20 个副本。".into());
    }
    let mut paths = BTreeSet::new();
    let mut plan = Vec::new();
    let mut budget = MAX_HASH_BYTES;
    for selection in selections {
        if selection.copies.is_empty() || !media_name(&selection.keep) {
            return Err("缺少有效的保留文件或待回收文件。".into());
        }
        let dir = descend(base, &selection.directory)?;
        let keep = dir.join(&selection.keep);
        if !paths.insert(normalized(&keep.to_string_lossy())) ||
            hash(&keep, selection.bytes, &mut budget)? != selection.sha256 {
            return Err("保留文件已变化，请重新预览。".into());
        }
        for name in selection.copies {
            if !media_name(&name) {
                return Err("待回收文件名不合法。".into());
            }
            let copy = dir.join(&name);
            if !paths.insert(normalized(&copy.to_string_lossy())) ||
                hash(&copy, selection.bytes, &mut budget)? != selection.sha256 {
                return Err("待回收文件已变化，请重新预览。".into());
            }
            let mut relative = selection.directory.clone();
            relative.push(name);
            plan.push((keep.clone(), copy, relative, selection.bytes, selection.sha256.clone()));
        }
    }
    Ok(plan)
}

#[tauri::command]
pub async fn agent_library_recycle_duplicate_files(
    app: AppHandle, root: String, folder_name: String, selections: Vec<Selection>,
) -> Result<RecycleReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = OPERATIONS.lock().map_err(|_| "本地库正在执行操作。")?;
        let base = scope(&root, &folder_name)?;
        let plan = verify_selection(&base, selections)?;
        let logical = Path::new(&root).join(&folder_name);
        let copies: Vec<_> = plan.iter().map(|(_, path, _, _, _)| path.clone()).collect();
        let linked = history_paths(&app, &paths_with_aliases(&base, &logical, &copies))?;
        if !linked.is_empty() {
            return Err("待回收文件出现下载历史引用，请重新预览。".into());
        }
        let mut recycled = Vec::new();
        let mut budget = MAX_HASH_BYTES;
        for (index, (keep, copy, name, bytes, digest)) in plan.iter().enumerate() {
            let dirs = &name[..name.len() - 1];
            let safe_folder = descend(&base, dirs).ok().as_deref() == copy.parent();
            if !safe_folder ||
                hash(keep, *bytes, &mut budget).as_ref().ok() != Some(digest) ||
                hash(copy, *bytes, &mut budget).as_ref().ok() != Some(digest) ||
                recycle(copy).is_err() {
                return Ok(RecycleReport {
                    recycled,
                    failed: Some(name.clone()),
                    remaining: plan.iter().skip(index).map(|(_, _, name, _, _)| name.clone()).collect(),
                });
            }
            recycled.push(name.clone());
        }
        Ok(RecycleReport { recycled, failed: None, remaining: Vec::new() })
    }).await.map_err(|_| "回收任务中断，请核对队列后再操作。")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn file_duplicates_use_content_and_scope_and_reject_stale_plans() {
        let root = std::env::temp_dir().join(format!("p-spider-duplicate-test-{}-{}", std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        let post = root.join("post");
        let other = root.join("other");
        fs::create_dir_all(&post).unwrap();
        fs::create_dir(&other).unwrap();
        let root = root.canonicalize().unwrap();
        for name in ["01_post.jpg", "cover.jpg"] { fs::write(post.join(name), b"test bytes").unwrap(); }
        fs::write(post.join("different.jpg"), b"diff bytes").unwrap();
        fs::write(other.join("cover.jpg"), b"test bytes").unwrap();
        fs::write(post.join("partial.jpg"), b"test bytes").unwrap();
        fs::write(post.join("partial.jpg.aria2"), b"sidecar").unwrap();
        let scan = scan_tree(&root, vec![], true).unwrap();
        assert_eq!(scan.files_scanned, 4);
        assert_eq!(scan.groups.len(), 1);
        let group = &scan.groups[0];
        assert_eq!(group.directory, vec!["post"]);
        assert_eq!(group.files.len(), 2);
        let selection = || Selection {
            directory: group.directory.clone(), bytes: group.bytes, sha256: group.sha256.clone(),
            keep: "01_post.jpg".into(), copies: vec!["cover.jpg".into()],
        };
        assert!(verify_selection(&root, vec![selection()]).is_ok());
        fs::write(post.join("cover.jpg"), b"diff bytes").unwrap();
        assert!(verify_selection(&root, vec![selection()]).is_err());
        assert!(post.join("cover.jpg").exists());
        assert!(descend(&root, &["..".into()]).is_err());
        for name in ["01_post.jpg", "cover.jpg", "different.jpg", "partial.jpg", "partial.jpg.aria2"] {
            fs::remove_file(post.join(name)).unwrap();
        }
        fs::remove_file(other.join("cover.jpg")).unwrap();
        fs::remove_dir(post).unwrap();
        fs::remove_dir(other).unwrap();
        fs::remove_dir(root).unwrap();
    }
}
