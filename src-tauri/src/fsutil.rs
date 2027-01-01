use serde::Serialize;
use std::io::{BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

// 站点清单和自动标签较大。直接接收 UTF-8 文本，避免前端展开成数百万个数字。
fn store_site_json(dir: &Path, name: &str, json: &str) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind, Write};
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    if !matches!(name, "moeyo-site" | "figmemo-site" | "moeyo-tags" | "figmemo-tags") {
        return Err(Error::new(ErrorKind::InvalidInput, "未知站点缓存"));
    }
    std::fs::create_dir_all(dir)?;
    let temp = dir.join(format!(".{name}-{}-{}.tmp", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let mut out = std::fs::File::create_new(&temp)?;
    let result = out.write_all(json.as_bytes());
    drop(out);
    let result = result.and_then(|_| std::fs::rename(&temp, dir.join(format!("{name}.json"))));
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

#[tauri::command]
pub async fn write_site_json(app: tauri::AppHandle, name: String, json: String) -> Result<(), String> {
    let dir = app.path_resolver().app_data_dir().ok_or("无法定位应用数据目录")?;
    tauri::async_runtime::spawn_blocking(move || store_site_json(&dir, &name, &json))
        .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

#[test]
fn site_json_replaces_only_derived_data() -> std::io::Result<()> {
    let dir = std::env::temp_dir().join(format!("pspider-site-test-{}-{}", std::process::id(),
        std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
    std::fs::create_dir(&dir)?;
    for name in ["moeyo-site", "figmemo-site", "moeyo-tags", "figmemo-tags"] {
        store_site_json(&dir, name, "{}")?;
        let json = r#"{"title":"测试🎨","id":"01"}"#;
        store_site_json(&dir, name, json)?;
        assert_eq!(std::fs::read_to_string(dir.join(format!("{name}.json")))?, json);
    }
    for name in ["moeyo-tags-user", "settings", "../moeyo-site"] {
        assert!(store_site_json(&dir, name, "{}").is_err());
    }
    assert_eq!(std::fs::read_dir(&dir)?.count(), 4);
    std::fs::remove_dir_all(dir)
}

/// 批量读取路径的修改时间（毫秒时间戳）；路径不存在或读取失败返回 None。
/// 用途：本地库按日期排序（文件夹取目录自身 mtime，文件取文件 mtime）。
#[tauri::command]
pub async fn get_path_mtimes(paths: Vec<String>) -> Vec<Option<u64>> {
    let len = paths.len();
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .into_iter()
            .map(|p| {
                std::fs::metadata(&p)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
            })
            .collect()
    })
    .await
    .unwrap_or_else(|_| vec![None; len])
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderStats {
    file_count: u64,
    total_bytes: u64,
}

/// 递归统计文件夹内的文件总数与总占用字节数（供「属性」展示）。
#[tauri::command]
pub async fn get_folder_stats(path: String) -> Result<FolderStats, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut file_count: u64 = 0;
        let mut total_bytes: u64 = 0;
        let mut stack = vec![PathBuf::from(&path)];
        while let Some(dir) = stack.pop() {
            let entries = std::fs::read_dir(&dir).map_err(|e| e.to_string())?;
            for entry in entries.flatten() {
                if let Ok(meta) = entry.metadata() {
                    if meta.is_dir() {
                        stack.push(entry.path());
                    } else {
                        file_count += 1;
                        total_bytes += meta.len();
                    }
                }
            }
        }
        Ok(FolderStats {
            file_count,
            total_bytes,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 生成缩略图：源图解码 → 缩放到 size×size 居中裁剪 → 存 jpg（quality 82）。
/// 在 Rust 阻塞线程池执行（不占用 Tauri 主线程与 WebView 渲染线程），
/// 多个缩略图可并行解码，避免批量生成时界面卡死/白屏/OOM。
#[tauri::command]
pub async fn generate_thumbnail(src: String, dst: String, size: u32) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || generate_thumbnail_sync(&src, &dst, size))
        .await
        .map_err(|e| e.to_string())?
}

/// 先读图片头检查尺寸，超大图直接拒绝（防解压炸弹），再解码 → 缩放裁剪 → 编码 jpg。
fn generate_thumbnail_sync(src: &str, dst: &str, size: u32) -> Result<(), String> {
    use image::ImageEncoder;

    let size = size.clamp(16, 4096);
    const MAX_SIDE: u32 = 12000;
    const MAX_PIXELS: u64 = 50_000_000; // ~50MP，超出的图不生成缩略图（回退显示原图）

    // 只打开一次文件：读头部尺寸后 seek 回开头再解码（避免同一文件 open 两次）
    let file = std::fs::File::open(src).map_err(|e| e.to_string())?;
    let mut buffered = BufReader::new(file);
    let (w, h) = image::io::Reader::new(&mut buffered)
        .with_guessed_format()
        .map_err(|e| e.to_string())?
        .into_dimensions()
        .map_err(|e| e.to_string())?;
    if w == 0 || h == 0 {
        return Err("图片尺寸为 0".into());
    }
    if w > MAX_SIDE || h > MAX_SIDE || (w as u64) * (h as u64) > MAX_PIXELS {
        return Err(format!("图片过大，跳过: {w}x{h}"));
    }
    buffered.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;

    let mut reader = image::io::Reader::new(buffered)
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let mut limits = image::io::Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    reader.limits(limits);
    let img = reader.decode().map_err(|e| e.to_string())?;

    // 缩放到覆盖 size×size 后居中裁剪（保持比例、不拉伸）
    let thumb = img.resize_to_fill(size, size, image::imageops::FilterType::Triangle);
    let rgb = thumb.to_rgb8();

    if let Some(parent) = Path::new(dst).parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let file = std::fs::File::create(dst).map_err(|e| e.to_string())?;
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(file, 82);
    encoder
        .write_image(rgb.as_raw(), rgb.width(), rgb.height(), image::ColorType::Rgb8)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 把一批本地文件（切割图）以「文件列表」写入系统剪贴板。
/// 粘贴到聊天软件/资源管理器即得到 N 个图片附件（Windows CF_HDROP）。
/// text 非空时同一会话再追加文本格式（CF_UNICODETEXT）；
/// html 非空时再追加 HTML 格式（CF_HTML，含内联图片+文本），富文本框可一次贴出「图片 + 文本」。
#[tauri::command]
pub fn copy_files_to_clipboard(
    paths: Vec<String>,
    text: Option<String>,
    html: Option<String>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use clipboard_win::{formats, raw, Clipboard};
        let _clip = Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
        raw::set_file_list(&paths).map_err(|e| e.to_string())?;
        if let Some(t) = text {
            if !t.is_empty() {
                // CF_UNICODETEXT：UTF-16LE，末尾 NUL；set_without_clear 以免清掉刚写入的文件列表
                let mut utf16: Vec<u16> = t.encode_utf16().collect();
                utf16.push(0);
                let bytes: Vec<u8> = utf16.iter().flat_map(|u| u.to_le_bytes()).collect();
                raw::set_without_clear(formats::CF_UNICODETEXT, &bytes)
                    .map_err(|e| e.to_string())?;
            }
        }
        if let Some(h) = html {
            if !h.is_empty() {
                if let Some(fmt) = raw::register_format("HTML Format") {
                    raw::set_without_clear(fmt.get(), h.as_bytes())
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        return Ok(());
    }
    #[cfg(not(windows))]
    {
        let _ = (paths, text, html);
        Err("仅支持 Windows".into())
    }
}

/// 找 ffmpeg：优先 PATH，其次常见固定位置（用户机器上实测在 C:\Windows\ffmpeg.exe）
fn ffmpeg_candidates() -> Vec<String> {
    let mut v = vec!["ffmpeg".to_string()];
    if let Ok(pf) = std::env::var("ProgramFiles") {
        v.push(format!("{pf}\\ffmpeg\\bin\\ffmpeg.exe"));
    }
    v.push("C:\\Windows\\ffmpeg.exe".to_string());
    v.push("C:\\ffmpeg\\bin\\ffmpeg.exe".to_string());
    v
}

/// 用系统 ffmpeg 抽视频首帧为 jpg 缩略图（`size`×`size` 居中裁剪）。
/// 优先取 0.5s 处（避开纯黑首帧），太短/失败则退回第 0 帧。
#[tauri::command]
pub async fn video_thumbnail(src: String, dst: String, size: u32) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || video_thumbnail_sync(&src, &dst, size))
        .await
        .map_err(|e| e.to_string())?
}

fn video_thumbnail_sync(src: &str, dst: &str, size: u32) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // 分桶缓存目录首次写入前先建好父目录
        if let Some(parent) = Path::new(dst).parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let vf = format!(
            "scale={s}:{s}:force_original_aspect_ratio=increase,crop={s}:{s}",
            s = size
        );
        let mut last_err = String::from("未找到 ffmpeg");
        for exe in ffmpeg_candidates() {
            // 先试 0.5s；没有产出再试第 0 帧
            for seek in [Some("0.5"), None] {
                let mut args: Vec<String> = vec![
                    "-y".into(),
                    "-hide_banner".into(),
                    "-loglevel".into(),
                    "error".into(),
                ];
                if let Some(t) = seek {
                    args.push("-ss".into());
                    args.push(t.into());
                }
                args.push("-i".into());
                args.push(src.to_string());
                args.push("-frames:v".into());
                args.push("1".into());
                args.push("-vf".into());
                args.push(vf.clone());
                args.push(dst.to_string());

                match std::process::Command::new(&exe)
                    .args(&args)
                    .creation_flags(CREATE_NO_WINDOW)
                    .output()
                {
                    Ok(o) => {
                        if o.status.success() && Path::new(dst).is_file() {
                            return Ok(());
                        }
                        last_err = String::from_utf8_lossy(&o.stderr).trim().to_string();
                        if last_err.is_empty() {
                            last_err = format!("ffmpeg 退出码 {:?}", o.status.code());
                        }
                    }
                    Err(e) => {
                        last_err = format!("{exe} 调用失败：{e}");
                        break; // 这个 exe 不存在，换下一个
                    }
                }
            }
        }
        return Err(last_err);
    }
    #[cfg(not(windows))]
    {
        let _ = (src, dst, size);
        Err("仅支持 Windows".into())
    }
}

// ===================== 本地库扫描 / 缩略图缓存批查（Rust 侧下沉） =====================

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootFolderSummary {
    name: String,
    path: String,
    media_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    cover_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cover_kind: Option<&'static str>,
    platform: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    mtime: Option<u64>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LibraryFileOut {
    name: String,
    path: String,
    kind: &'static str,
    ext: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    mtime: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySubFolderOut {
    name: String,
    path: String,
    media_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    cover_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cover_kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mtime: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryDirContentOut {
    files: Vec<LibraryFileOut>,
    root_files: Vec<LibraryFileOut>,
    folders: Vec<LibrarySubFolderOut>,
}

fn mtime_ms(entry: &std::fs::DirEntry) -> Option<u64> {
    entry
        .metadata()
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

fn ext_lower(name: &str) -> String {
    let base = name.rsplit(|c| c == '/' || c == '\\').next().unwrap_or(name);
    match base.rfind('.') {
        Some(i) if i > 0 => base[i + 1..].to_ascii_lowercase(),
        _ => String::new(),
    }
}

/// 仅按扩展名分类（不分配字符串）：image / video / archive
fn kind_of(name: &str) -> Option<&'static str> {
    let base = name.rsplit(|c| c == '/' || c == '\\').next().unwrap_or(name);
    let i = base.rfind('.')?;
    if i == 0 {
        return None;
    }
    let ext = &base[i + 1..];
    let eq = |s: &str| ext.eq_ignore_ascii_case(s);
    if eq("jpg")
        || eq("jpeg")
        || eq("png")
        || eq("webp")
        || eq("gif")
        || eq("bmp")
        || eq("avif")
        || eq("heic")
        || eq("jfif")
    {
        return Some("image");
    }
    if eq("mp4")
        || eq("mov")
        || eq("webm")
        || eq("mkv")
        || eq("avi")
        || eq("m4v")
        || eq("wmv")
        || eq("flv")
        || eq("ts")
        || eq("mpeg")
        || eq("mpg")
    {
        return Some("video");
    }
    if eq("zip")
        || eq("rar")
        || eq("7z")
        || eq("tar")
        || eq("gz")
        || eq("tgz")
        || eq("bz2")
        || eq("tbz")
        || eq("tbz2")
        || eq("xz")
        || eq("txz")
        || eq("zst")
        || eq("lz")
        || eq("lzma")
        || eq("cab")
        || eq("arj")
        || eq("lzh")
        || eq("ace")
        || eq("iso")
    {
        return Some("archive");
    }
    None
}

/// 递归汇总一个子树里的媒体数 + 封面（第一张图片优先，否则首个视频）
#[derive(Default)]
struct MediaAgg {
    count: u64,
    cover_image: Option<String>,
    cover_media: Option<String>,
    cover_media_kind: Option<&'static str>,
}

impl MediaAgg {
    fn consider(&mut self, kind: &'static str, path: &str) {
        self.count += 1;
        if kind == "image" && self.cover_image.is_none() {
            self.cover_image = Some(path.to_string());
        }
        if self.cover_media.is_none() {
            self.cover_media = Some(path.to_string());
            self.cover_media_kind = Some(kind);
        }
    }

    fn cover(&self) -> (Option<String>, Option<&'static str>) {
        if let Some(p) = &self.cover_image {
            return (Some(p.clone()), Some("image"));
        }
        if let Some(p) = &self.cover_media {
            return (Some(p.clone()), self.cover_media_kind);
        }
        (None, None)
    }
}

/// 仅统计媒体（不入库文件列表），供一级/子文件夹汇总
fn media_tree(dir: &Path, agg: &mut MediaAgg) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        if ft.is_dir() {
            media_tree(&path, agg);
        } else if ft.is_file() {
            if let Some(kind) = kind_of(&name) {
                if kind != "archive" {
                    agg.consider(kind, &path.to_string_lossy());
                }
            }
        }
    }
}

/// 递归收集库文件（媒体+压缩包），同时累计所属一级子树的媒体统计
fn collect_tree(dir: &Path, files: &mut Vec<LibraryFileOut>, agg: &mut MediaAgg) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        if ft.is_dir() {
            collect_tree(&path, files, agg);
        } else if ft.is_file() {
            if let Some(kind) = kind_of(&name) {
                let path_str = path.to_string_lossy().to_string();
                if kind != "archive" {
                    agg.consider(kind, &path_str);
                }
                files.push(LibraryFileOut {
                    ext: ext_lower(&name),
                    name,
                    path: path_str,
                    kind,
                    mtime: mtime_ms(&entry),
                });
            }
        }
    }
}

/// 一次遍历 saveDirBase 的一级子文件夹，返回轻量摘要（媒体数 / 封面 / mtime / 平台启发式），
/// 不再把整棵目录树的 FileEntry 跨进程序列化给 JS。
#[tauri::command]
pub async fn summarize_library_root(root_path: String) -> Result<Vec<RootFolderSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || summarize_library_root_sync(&root_path))
        .await
        .map_err(|e| e.to_string())?
}

fn summarize_library_root_sync(root_path: &str) -> Result<Vec<RootFolderSummary>, String> {
    // 与前端 scan.ts 的 EXCLUDED_ROOT_FOLDERS 保持一致
    const EXCLUDED_ROOT_FOLDERS: &[&str] = &["fig-memo", "moeyo", "p-spider-wd14"];
    let root = Path::new(root_path);
    let rd = std::fs::read_dir(root).map_err(|e| e.to_string())?;
    let mut out: Vec<RootFolderSummary> = Vec::new();
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if EXCLUDED_ROOT_FOLDERS
            .iter()
            .any(|x| name.eq_ignore_ascii_case(x))
        {
            continue;
        }
        let path = entry.path();
        let mut agg = MediaAgg::default();
        media_tree(&path, &mut agg);
        let (cover_path, cover_kind) = agg.cover();
        let has_sub = std::fs::read_dir(&path)
            .map(|r| {
                r.flatten()
                    .any(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            })
            .unwrap_or(false);
        out.push(RootFolderSummary {
            name,
            path: path.to_string_lossy().to_string(),
            media_count: agg.count,
            cover_path,
            cover_kind,
            platform: if has_sub { "pawchive" } else { "twitter" },
            mtime: mtime_ms(&entry),
        });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// 汇总单个一级文件夹（供前端渐进式刷新根目录：逐个返回、可显示进度）。
/// 增量优化：传入 `expected_mtime` 且目录自身修改时间未变时直接返回 None（跳过递归遍历），
/// 正常使用下（新增/删除文件、新增帖子子文件夹都会更新目录 mtime）绝大多数文件夹无需重扫。
#[tauri::command]
pub async fn summarize_library_folder(
    dir: String,
    expected_mtime: Option<u64>,
) -> Result<Option<RootFolderSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        summarize_library_folder_sync(&dir, expected_mtime)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryFolderCheck {
    dir: String,
    expected_mtime: Option<u64>,
}

#[derive(Serialize)]
#[serde(tag = "status", content = "folder", rename_all = "camelCase")]
pub enum LibraryFolderCheckResult {
    Unchanged,
    Scanned(RootFolderSummary),
    Unavailable,
}

#[tauri::command]
pub async fn check_library_folders(
    folders: Vec<LibraryFolderCheck>,
) -> Result<Vec<LibraryFolderCheckResult>, String> {
    if folders.len() > 32 {
        return Err("本地库检查的单批目录过多".into());
    }
    tauri::async_runtime::spawn_blocking(move || check_library_folders_sync(folders))
        .await
        .map_err(|error| error.to_string())
}

fn check_library_folders_sync(folders: Vec<LibraryFolderCheck>) -> Vec<LibraryFolderCheckResult> {
    folders.into_iter().map(|folder| {
        match summarize_library_folder_sync(&folder.dir, folder.expected_mtime) {
            Ok(Some(summary)) => LibraryFolderCheckResult::Scanned(summary),
            Ok(None) => LibraryFolderCheckResult::Unchanged,
            Err(_) => LibraryFolderCheckResult::Unavailable,
        }
    }).collect()
}

fn summarize_library_folder_sync(
    dir: &str,
    expected_mtime: Option<u64>,
) -> Result<Option<RootFolderSummary>, String> {
    let path = PathBuf::from(dir);
    if !path.is_dir() {
        return Err(format!("不是文件夹: {dir}"));
    }
    let mtime = std::fs::metadata(&path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);
    if let Some(expected) = expected_mtime {
        if mtime == Some(expected) {
            return Ok(None);
        }
    }
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| dir.to_string());
    let mut agg = MediaAgg::default();
    media_tree(&path, &mut agg);
    let (cover_path, cover_kind) = agg.cover();
    let has_sub = std::fs::read_dir(&path)
        .map(|r| {
            r.flatten()
                .any(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        })
        .unwrap_or(false);
    Ok(Some(RootFolderSummary {
        name,
        path: dir.to_string(),
        media_count: agg.count,
        cover_path,
        cover_kind,
        platform: if has_sub { "pawchive" } else { "twitter" },
        mtime,
    }))
}

#[cfg(test)]
mod root_check_tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn root_batch_detects_nested_changes_without_top_mtime_change() {
        let nonce = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("pspider-root-check-{}-{nonce}", std::process::id()));
        let author = root.join("author");
        let post = author.join("post");
        let flat = root.join("flat");
        let missing = root.join("missing");
        std::fs::create_dir_all(&post).unwrap();
        std::fs::create_dir_all(&flat).unwrap();
        std::fs::write(post.join("one.jpg"), []).unwrap();
        let first = summarize_library_folder_sync(author.to_str().unwrap(), None).unwrap().unwrap();
        let flat_mtime = summarize_library_folder_sync(flat.to_str().unwrap(), None).unwrap().unwrap().mtime;
        assert!(flat_mtime.is_some());
        std::fs::write(post.join("two.mp4"), []).unwrap();

        let scan = || check_library_folders_sync(vec![
            LibraryFolderCheck { dir: author.to_str().unwrap().into(), expected_mtime: None },
            LibraryFolderCheck { dir: flat.to_str().unwrap().into(), expected_mtime: flat_mtime },
            LibraryFolderCheck { dir: missing.to_str().unwrap().into(), expected_mtime: None },
        ]);
        let updated = scan();
        let LibraryFolderCheckResult::Scanned(updated) = &updated[0] else { panic!("nested summary missing") };
        assert_eq!(updated.mtime, first.mtime);
        assert_eq!(updated.media_count, 2);
        let results = scan();
        assert!(matches!(results[1], LibraryFolderCheckResult::Unchanged));
        assert!(matches!(results[2], LibraryFolderCheckResult::Unavailable));

        std::fs::remove_file(post.join("one.jpg")).unwrap();
        let removed = scan();
        let LibraryFolderCheckResult::Scanned(removed) = &removed[0] else { panic!("nested summary missing") };
        assert_eq!(removed.mtime, first.mtime);
        assert_eq!(removed.media_count, 1);
        assert_eq!(removed.cover_kind, Some("video"));
        std::fs::remove_file(post.join("two.mp4")).unwrap();
        std::fs::remove_dir(&post).unwrap();
        std::fs::remove_dir(&author).unwrap();
        std::fs::remove_dir(&flat).unwrap();
        std::fs::remove_dir(&root).unwrap();
    }

    #[test]
    #[ignore = "read-only benchmark, requires PSPIDER_PROBE_ROOT"]
    fn root_batch_benchmark() {
        let directory = std::env::var("PSPIDER_PROBE_ROOT").unwrap();
        let folders: Vec<_> = summarize_library_root_sync(&directory).unwrap().iter()
            .filter_map(|folder| summarize_library_folder_sync(&folder.path, None).ok().flatten())
            .collect();
        let flat = folders.iter().filter(|folder| folder.platform == "twitter").count();
        let mut old = Vec::new();
        let mut checked = Vec::new();
        let mut changed = 0;
        for _ in 0..7 {
            let start = Instant::now();
            for folder in &folders {
                if summarize_library_folder_sync(&folder.path, folder.mtime).unwrap().is_some() {
                    changed += 1;
                }
            }
            old.push(start.elapsed().as_millis());
            let start = Instant::now();
            for batch in folders.chunks(16) {
                let result = check_library_folders_sync(batch.iter().map(|folder| LibraryFolderCheck {
                    dir: folder.path.clone(),
                    expected_mtime: if folder.platform == "twitter" { folder.mtime } else { None },
                }).collect());
                for (result, folder) in result.iter().zip(batch) {
                    match result {
                        LibraryFolderCheckResult::Unchanged => assert_eq!(folder.platform, "twitter"),
                        LibraryFolderCheckResult::Scanned(updated) => changed += usize::from(updated.media_count != folder.media_count),
                        LibraryFolderCheckResult::Unavailable => panic!("benchmark directory changed or is unavailable"),
                    }
                }
            }
            checked.push(start.elapsed().as_millis());
        }
        old.sort_unstable();
        checked.sort_unstable();
        println!("folders={} flat={flat} nested={} metadata_only_ms_median={} with_nested_ms_median={} ipc_batches={} changed_during_probe={changed}",
            folders.len(), folders.len()-flat, old[3], checked[3], folders.len().div_ceil(16));
    }
}

/// 扫描文件夹：递归库文件（含 mtime）+ 根目录散落文件 + 直接子文件夹汇总（含 mtime）。
#[tauri::command]
pub async fn scan_library_dir(dir: String) -> Result<LibraryDirContentOut, String> {
    tauri::async_runtime::spawn_blocking(move || scan_library_dir_sync(&dir))
        .await
        .map_err(|e| e.to_string())?
}

fn scan_library_dir_sync(dir: &str) -> Result<LibraryDirContentOut, String> {
    let root = Path::new(dir);
    let rd = std::fs::read_dir(root).map_err(|e| e.to_string())?;
    let mut files: Vec<LibraryFileOut> = Vec::new();
    let mut root_files: Vec<LibraryFileOut> = Vec::new();
    let mut folders: Vec<LibrarySubFolderOut> = Vec::new();
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        if ft.is_dir() {
            let mut agg = MediaAgg::default();
            let mut sub_files: Vec<LibraryFileOut> = Vec::new();
            collect_tree(&path, &mut sub_files, &mut agg);
            files.extend(sub_files);
            let (cover_path, cover_kind) = agg.cover();
            folders.push(LibrarySubFolderOut {
                name,
                path: path.to_string_lossy().to_string(),
                media_count: agg.count,
                cover_path,
                cover_kind,
                mtime: mtime_ms(&entry),
            });
        } else if ft.is_file() {
            if let Some(kind) = kind_of(&name) {
                let f = LibraryFileOut {
                    ext: ext_lower(&name),
                    name,
                    path: path.to_string_lossy().to_string(),
                    kind,
                    mtime: mtime_ms(&entry),
                };
                files.push(f.clone());
                root_files.push(f);
            }
        }
    }
    Ok(LibraryDirContentOut {
        files,
        root_files,
        folders,
    })
}

/// 校验缓存文件是否像一张完整图片（魔数 + 结束标记 / 长度），
/// 用于识别历史上被 `cacheThumbFromUrl` 写进去的错误文本/HTML/截断文件，避免前端显示「无图」。
fn is_valid_cached_image(path: &Path) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() < 32 {
        return false;
    }
    let len = meta.len();
    let Ok(mut f) = std::fs::File::open(path) else {
        return false;
    };
    let mut head = [0u8; 16];
    let n = match f.read(&mut head) {
        Ok(n) => n,
        Err(_) => return false,
    };
    if n < 4 {
        return false;
    }
    let h = &head[..n];
    let mut tail = [0u8; 32];
    let tail_n = if len > 32 {
        if f.seek(SeekFrom::End(-32)).is_err() {
            return false;
        }
        f.read(&mut tail).unwrap_or(0)
    } else {
        0
    };
    let t = &tail[..tail_n];

    if h.len() >= 3 && h[0] == 0xFF && h[1] == 0xD8 && h[2] == 0xFF {
        // JPEG：必须以 EOI (FF D9) 收尾（允许尾部极少量填充）
        return t.windows(2).any(|w| w == [0xFF, 0xD9]);
    }
    if h.len() >= 8 && h[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        // PNG：以 IEND 块结尾
        return t.windows(8).any(|w| w == [0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]);
    }
    if h.len() >= 6 && (&h[..6] == b"GIF87a" || &h[..6] == b"GIF89a") {
        // GIF：以 trailer 0x3B 结尾
        return t.last().copied() == Some(0x3B);
    }
    if h.len() >= 12 && &h[..4] == b"RIFF" && &h[8..12] == b"WEBP" {
        // WebP：RIFF 块长度与文件大小一致（允许 1 字节对齐填充）
        let riff_size = u32::from_le_bytes([h[4], h[5], h[6], h[7]]) as u64;
        return riff_size + 8 <= len && len <= riff_size + 9;
    }
    if h.len() >= 6 && &h[..2] == b"BM" {
        let bmp_size = u32::from_le_bytes([h[2], h[3], h[4], h[5]]) as u64;
        return bmp_size <= len && bmp_size >= 26;
    }
    // AVIF / HEIC：ftyp box + 常见品牌
    if h.len() >= 12 && &h[4..8] == b"ftyp" {
        let brand = &h[8..12];
        return matches!(
            brand,
            b"avif" | b"avis" | b"heic" | b"heix" | b"hevc" | b"mif1" | b"msf1"
        );
    }
    false
}

/// 批量检查缩略图缓存是否命中：`entries` 每项是候选相对路径（新分桶路径优先，旧平铺路径兜底），
/// 返回等长的命中绝对路径 / None。损坏/非图片缓存会被当成未命中并顺带清理，让前端重新生成。
#[tauri::command]
pub async fn check_cached_thumbs(
    dir: String,
    entries: Vec<Vec<String>>,
) -> Result<Vec<Option<String>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = PathBuf::from(&dir);
        entries
            .into_iter()
            .map(|candidates| {
                for rel in candidates {
                    let p = rel
                        .split('/')
                        .fold(base.clone(), |acc, seg| acc.join(seg));
                    if !p.is_file() {
                        continue;
                    }
                    if is_valid_cached_image(&p) {
                        return Some(p.to_string_lossy().to_string());
                    }
                    // 历史坏缓存（如把限流文本当 jpg 写入）：删掉，继续尝试下一个候选路径
                    let _ = std::fs::remove_file(&p);
                }
                None
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

/// 用系统 ffmpeg 把视频（GIF 的 mp4）转成真实 .gif（“下载即转”用）。
/// 需要系统 PATH 中有 ffmpeg；没有则返回错误，调用方保留 mp4。
#[tauri::command]
pub async fn convert_video_to_gif(src: String, dst: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-i",
                &src,
                "-vf",
                "fps=12,scale=640:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
                "-loop",
                "0",
                &dst,
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("未能运行 ffmpeg（请确认已安装并在 PATH 中）：{e}"))?;
        if !status.success() {
            return Err(format!("ffmpeg 退出码 {:?}", status.code()));
        }
        return Ok(());
    }
    #[cfg(not(windows))]
    {
        let _ = (src, dst);
        Err("仅支持 Windows".into())
    }
}

/// 把图片复制到系统剪贴板（原生写，无需窗口聚焦、比 WebView clipboard API 快）。
/// 传 `path`（本地文件）或 `url`（远程，走代理拉取）二选一。
/// 模仿 QQ 复制图片的剪贴板布局：QQ 私有富文本 XML(filepath) + FileDrop + "GIF" + 首帧，
/// QQ 粘贴时按 filepath 加载本地文件（gif 动图 / 静态图）。
/// 传 `url`（如时间流里未下载的图）时，先把图片缓存到本地临时文件，再用该文件路径。
#[tauri::command]
pub fn copy_image_to_clipboard(
  path: Option<String>,
  url: Option<String>,
  enable_proxy: bool,
  proxy_url: String,
  headers: Option<std::collections::HashMap<String, String>>,
) -> Result<(), String> {
  #[cfg(windows)]
  {
    // 读字节；并确定用于 QQ filepath 的本地文件路径（远程图先缓存到临时文件）
    let (bytes, src_path): (Vec<u8>, Option<std::path::PathBuf>) =
      if let Some(p) = path.as_ref().filter(|p| !p.is_empty()) {
        let b = std::fs::read(p).map_err(|e| format!("读取图片失败：{e}"))?;
        (b, Some(std::path::PathBuf::from(p)))
      } else if let Some(u) = url.filter(|u| !u.is_empty()) {
        let mut b = reqwest::blocking::Client::builder()
          .connect_timeout(std::time::Duration::from_secs(15))
          .timeout(std::time::Duration::from_secs(60));
        // 本地媒体代理（127.0.0.1 / localhost）必须直连——它内部已自带上游代理（p= 参数），
        // 若再经外部代理会因代理无法转发 localhost 而报 502。
        let low = u.to_ascii_lowercase();
        let is_local = low.starts_with("http://127.0.0.1")
          || low.starts_with("http://localhost")
          || low.starts_with("http://[::1]");
        if is_local {
          b = b.no_proxy();
        } else if enable_proxy && !proxy_url.is_empty() {
          b = b.proxy(reqwest::Proxy::all(&proxy_url).map_err(|e| e.to_string())?);
        } else if !enable_proxy {
          b = b.no_proxy();
        }
        let client = b.build().map_err(|e| e.to_string())?;
        let mut req = client.get(&u);
        if let Some(hs) = headers {
          for (k, v) in hs {
            req = req.header(k, v);
          }
        }
        let resp = req.send().map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
          return Err(format!("下载图片失败：HTTP {}", resp.status().as_u16()));
        }
        let data = resp.bytes().map_err(|e| e.to_string())?.to_vec();
        // 缓存到本地临时文件，供 QQ filepath 引用（失败则退回纯位图）
        let cached = cache_clipboard_file(&data);
        (data, cached)
      } else {
        return Err("缺少图片路径或链接".into());
      };

    let is_gif = bytes.starts_with(b"GIF89a") || bytes.starts_with(b"GIF87a");

    use clipboard_win::{raw, Clipboard};
    let _clip = Clipboard::new_attempts(10).map_err(|e| format!("打开剪贴板失败：{e}"))?;

    // 有本地文件路径：模仿 QQ 剪贴板布局（QQ 粘贴按 filepath 加载本地文件）
    if let Some(local_path) = src_path.as_ref() {
      let local_str = local_path.to_string_lossy().to_string();
      // FileDrop 清空剪贴板并写入文件列表
      raw::set_file_list(&[local_str.clone()])
        .map_err(|e| format!("写入文件列表失败：{e}"))?;
      // QQ 私有富文本：XML filepath 指向本地文件
      if let Some(qq_fmt) = raw::register_format("QQ_Unicode_RichEdit_Format") {
        let esc = local_str.replace('&', "&amp;").replace('"', "&quot;");
        let xml = format!(
          "<QQRichEditFormat><Info version=\"1001\"></Info><EditElement type=\"1\" filepath=\"{esc}\" shortcut=\"\"></EditElement></QQRichEditFormat>"
        );
        let mut data = xml.into_bytes();
        data.push(0);
        let _ = raw::set_without_clear(qq_fmt.get(), &data);
      }
      // 标准 "GIF" 注册格式（Telegram / Chrome 等读它）
      if is_gif {
        if let Some(gif_fmt) = raw::register_format("GIF") {
          let _ = raw::set_without_clear(gif_fmt.get(), &bytes);
        }
      }
      // 首帧静态位图兜底（不支持动画的应用）
      if let Ok(img) = image::load_from_memory(&bytes) {
        let mut bmp: Vec<u8> = Vec::new();
        if img
          .write_to(
            &mut std::io::Cursor::new(&mut bmp),
            image::ImageOutputFormat::Bmp,
          )
          .is_ok()
        {
          let _ = raw::set_bitmap(&bmp);
        }
      }
      return Ok(());
    }

    // 无本地路径（缓存失败兜底）：写 "GIF" 格式 + 位图
    raw::empty().map_err(|e| format!("清空剪贴板失败：{e}"))?;
    if is_gif {
      if let Some(gif_fmt) = raw::register_format("GIF") {
        raw::set_without_clear(gif_fmt.get(), &bytes)
          .map_err(|e| format!("写入 GIF 失败：{e}"))?;
      }
    }
    let img = image::load_from_memory(&bytes).map_err(|e| format!("不支持的图片格式：{e}"))?;
    let mut bmp: Vec<u8> = Vec::new();
    img.write_to(
      &mut std::io::Cursor::new(&mut bmp),
      image::ImageOutputFormat::Bmp,
    )
    .map_err(|e| format!("转换为 BMP 失败：{e}"))?;
    raw::set_bitmap(&bmp).map_err(|e| format!("写入剪贴板失败：{e}"))?;
    Ok(())
  }
  #[cfg(not(windows))]
  {
    let _ = (path, url, enable_proxy, proxy_url, headers);
    Err("仅支持 Windows".into())
  }
}

/// 按字节魔数推断图片扩展名
#[cfg(windows)]
fn guess_image_ext(bytes: &[u8]) -> &'static str {
  if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
    "gif"
  } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
    "png"
  } else if bytes.starts_with(b"\xff\xd8\xff") {
    "jpg"
  } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
    "webp"
  } else if bytes.starts_with(b"BM") {
    "bmp"
  } else {
    "bin"
  }
}

/// 把图片字节缓存到本地临时文件（供 QQ filepath 引用），返回文件路径；
/// 顺带清理 3 小时前的旧缓存，避免临时目录无限增长。
#[cfg(windows)]
fn cache_clipboard_file(bytes: &[u8]) -> Option<std::path::PathBuf> {
  use std::time::{SystemTime, UNIX_EPOCH};
  let dir = std::env::temp_dir().join("p-spider-clipboard");
  std::fs::create_dir_all(&dir).ok()?;
  if let Ok(rd) = std::fs::read_dir(&dir) {
    if let Some(cutoff) =
      SystemTime::now().checked_sub(std::time::Duration::from_secs(3 * 3600))
    {
      for e in rd.flatten() {
        if let Ok(md) = e.metadata() {
          if let Ok(mtime) = md.modified() {
            if mtime < cutoff {
              let _ = std::fs::remove_file(e.path());
            }
          }
        }
      }
    }
  }
  let nanos = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_nanos())
    .unwrap_or(0);
  let path = dir.join(format!(
    "{}-{}.{}",
    std::process::id(),
    nanos,
    guess_image_ext(bytes)
  ));
  std::fs::write(&path, bytes).ok()?;
  Some(path)
}

/// 下载 pixiv ugoira 的 zip → 解压帧序列 → 用系统 ffmpeg 合成 mp4（或 gif）。
/// `frames_json`：[{"file":"000000.jpg","delay":100}]（delay 毫秒）。
/// 供 pixiv 动图下载（默认 mp4；勾选「GIF 转真 gif」时 format=gif）。
#[tauri::command]
pub async fn download_and_convert_ugoira(
    url: String,
    headers: std::collections::HashMap<String, String>,
    enable_proxy: bool,
    proxy_url: String,
    frames_json: String,
    out_path: String,
    format: String,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::io::Write;
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        // 1) 下载 zip（走应用代理；带 Referer 破防盗链）
        let mut b = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(15))
            .timeout(std::time::Duration::from_secs(120));
        if enable_proxy && !proxy_url.is_empty() {
            let ph = reqwest::Proxy::http(proxy_url.clone()).map_err(|e| e.to_string())?;
            let ps = reqwest::Proxy::https(proxy_url.clone()).map_err(|e| e.to_string())?;
            b = b.proxy(ph).proxy(ps);
        } else if !enable_proxy {
            b = b.no_proxy();
        }
        let client = b.build().map_err(|e| e.to_string())?;
        let mut req = client.get(&url);
        for (k, v) in headers {
            req = req.header(k, v);
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("下载 ugoira zip 失败：HTTP {}", resp.status().as_u16()));
        }
        let bytes = resp.bytes().await.map_err(|e| e.to_string())?;

        // 2) 临时目录
        let nanos = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp = std::env::temp_dir().join(format!(
            "p-spider-ugoira-{}-{}",
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
        let zip_path = tmp.join("ugoira.zip");
        std::fs::write(&zip_path, &bytes).map_err(|e| e.to_string())?;

        let result = (|| -> Result<(), String> {
            // 3) 解压（只取文件名，平铺到临时目录）
            let zip_file = std::fs::File::open(&zip_path).map_err(|e| e.to_string())?;
            let mut archive = zip::ZipArchive::new(zip_file).map_err(|e| e.to_string())?;
            for i in 0..archive.len() {
                let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
                let name = entry.name().to_string();
                if name.ends_with('/') {
                    continue;
                }
                let safe = name.rsplit('/').next().unwrap_or(&name).to_string();
                if safe.is_empty() {
                    continue;
                }
                let mut out = std::fs::File::create(tmp.join(&safe)).map_err(|e| e.to_string())?;
                std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
            }

            // 4) 生成 concat 清单
            #[derive(serde::Deserialize)]
            struct Frame {
                file: String,
                delay: u64,
            }
            let frames: Vec<Frame> = serde_json::from_str(&frames_json).unwrap_or_default();
            let mut seq: Vec<(String, u64)> = Vec::new();
            for f in &frames {
                let p = tmp.join(&f.file);
                if p.is_file() {
                    seq.push((p.to_string_lossy().replace('\\', "/"), f.delay.max(20)));
                }
            }
            if seq.is_empty() {
                let mut files: Vec<std::path::PathBuf> = std::fs::read_dir(&tmp)
                    .map_err(|e| e.to_string())?
                    .filter_map(|e| e.ok())
                    .map(|e| e.path())
                    .filter(|p| {
                        p.is_file()
                            && p.extension()
                                .and_then(|x| x.to_str())
                                .map(|x| !x.eq_ignore_ascii_case("zip"))
                                .unwrap_or(false)
                    })
                    .collect();
                files.sort();
                for p in files {
                    seq.push((p.to_string_lossy().replace('\\', "/"), 100));
                }
            }
            if seq.is_empty() {
                return Err("ugoira 解压后没有帧".into());
            }

            let list_path = tmp.join("frames.txt");
            {
                let mut f = std::fs::File::create(&list_path).map_err(|e| e.to_string())?;
                for (p, delay) in &seq {
                    writeln!(f, "file '{}'", p.replace('\'', "'\\''")).map_err(|e| e.to_string())?;
                    writeln!(f, "duration {:.3}", *delay as f64 / 1000.0)
                        .map_err(|e| e.to_string())?;
                }
                if let Some((p, _)) = seq.last() {
                    writeln!(f, "file '{}'", p.replace('\'', "'\\''")).map_err(|e| e.to_string())?;
                }
            }

            // 5) ffmpeg 合成
            let list_arg = list_path.to_string_lossy().replace('\\', "/");
            let scale = "scale=trunc(iw/2)*2:trunc(ih/2)*2";
            let is_gif = format.eq_ignore_ascii_case("gif");
            let mut last_err = String::from("未找到 ffmpeg");
            for exe in ffmpeg_candidates() {
                let mut cmd = std::process::Command::new(&exe);
                cmd.creation_flags(CREATE_NO_WINDOW);
                if is_gif {
                    let vf = format!(
                        "fps=12,{},split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
                        scale
                    );
                    cmd.args([
                        "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0",
                        "-i", &list_arg, "-vf", &vf, "-loop", "0", &out_path,
                    ]);
                } else {
                    cmd.args([
                        "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0",
                        "-i", &list_arg, "-vsync", "vfr", "-pix_fmt", "yuv420p", "-vf", scale,
                        &out_path,
                    ]);
                }
                match cmd.output() {
                    Ok(o) => {
                        if o.status.success() && std::path::Path::new(&out_path).is_file() {
                            return Ok(());
                        }
                        last_err = String::from_utf8_lossy(&o.stderr).trim().to_string();
                        if last_err.is_empty() {
                            last_err = format!("ffmpeg 退出码 {:?}", o.status.code());
                        }
                    }
                    Err(e) => {
                        last_err = format!("{exe} 调用失败：{e}");
                        break;
                    }
                }
            }
            Err(last_err)
        })();

        let _ = std::fs::remove_dir_all(&tmp);
        result
    }
    #[cfg(not(windows))]
    {
        let _ = (
            url,
            headers,
            enable_proxy,
            proxy_url,
            frames_json,
            out_path,
            format,
        );
        Err("仅支持 Windows".into())
    }
}

