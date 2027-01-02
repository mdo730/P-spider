// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assistant;
mod codex;
mod agent_library;
mod agent_library_duplicates;
mod library_merge;
mod backup;
mod full_sync;
mod fsutil;
mod hpoi_index;
mod open_url;
mod image_search;
mod media_proxy;
mod network;
mod pawchive_transfer;
mod mega;
mod wd14;
mod wd14_infer;
mod hpoi_db;
mod hist_db;
mod library_visual;
mod storage;
mod clash;
mod launcher;

use tauri::{
    AppHandle, CustomMenuItem, Manager, SystemTray, SystemTrayEvent, SystemTrayMenu, WindowEvent,
};

use std::sync::{Arc, Condvar, Mutex};
use winapi::shared::windef::POINT;
use winapi::um::winuser::GetCursorPos;

/// 桌面宠物窗的「可交互命中区」（窗口内逻辑像素矩形：x, y, w, h）。
/// 前端在布局变化时上报；后台线程据光标位置切换窗口的鼠标穿透。
#[derive(Default)]
struct PetHit {
    rects: Vec<[f64; 4]>,
    open: bool,
    generation: u64,
}

#[derive(Default)]
struct HitMonitor {
    state: Mutex<PetHit>,
    wake: Condvar,
}

impl HitMonitor {
    fn update(&self, rects: Vec<[f64; 4]>) {
        if let Ok(mut s) = self.state.lock() {
            s.rects = rects;
            if !s.open {
                s.open = true;
                self.wake.notify_one();
            }
        }
    }

    fn closed(&self) {
        if let Ok(mut s) = self.state.lock() {
            s.open = false;
            s.rects.clear();
            s.generation = s.generation.wrapping_add(1);
        }
    }

    fn wait_until_open(&self) -> Option<(Vec<[f64; 4]>, u64)> {
        let state = self.state.lock().ok()?;
        let state = self.wake.wait_while(state, |s| !s.open).ok()?;
        Some((state.rects.clone(), state.generation))
    }
}

#[tauri::command]
fn pet_set_hit_rects(state: tauri::State<'_, Arc<HitMonitor>>, rects: Vec<[f64; 4]>) {
    state.update(rects);
}

#[test]
fn hit_monitor_sleeps_until_window_reports() {
    let monitor = Arc::new(HitMonitor::default());
    for _ in 0..2 {
        let m = monitor.clone();
        let worker = std::thread::spawn(move || m.wait_until_open().unwrap());
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(!worker.is_finished());
        monitor.update(vec![[1.0; 4]]);
        assert_eq!(worker.join().unwrap().0, vec![[1.0; 4]]);
        monitor.closed();
    }
}

/// 显示并聚焦主窗口（托盘左键/双击、菜单「显示窗口」共用）
fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_window("main") {
        window.show().ok();
        window.set_focus().ok();
    }
}

/// 前端收到二次启动的「聚焦」请求时调用
#[tauri::command]
fn show_main_window_cmd(app: AppHandle) {
    show_main_window(&app);
}

/// 设置系统托盘悬停提示（桌面宠物窗用来显示宠物现状）
#[tauri::command]
fn set_tray_tooltip(app: AppHandle, text: String) {
    let _ = app.tray_handle().set_tooltip(&text);
}

#[tauri::command]
async fn verify_pawchive_file(path: String, expected_bytes: Option<u64>) -> Result<(), &'static str> {
    use tokio::io::AsyncReadExt;

    let mut file = tokio::fs::File::open(path).await.map_err(|_| "无法读取已下载文件")?;
    let info = file.metadata().await.map_err(|_| "无法读取已下载文件大小")?;
    if !info.is_file() || info.len() == 0 {
        return Err("文件为空");
    }
    if expected_bytes.is_some_and(|bytes| bytes != info.len()) {
        return Err("实际文件大小与下载记录不符");
    }
    let mut head = [0u8; 512];
    let read = file.read(&mut head).await.map_err(|_| "无法读取文件头")?;
    let text = String::from_utf8_lossy(&head[..read]);
    let text = text.trim_start_matches('﻿').trim_start().to_ascii_lowercase();
    if ["<!doctype html", "<html", "<head", "<body"].iter().any(|tag| text.starts_with(tag)) {
        return Err("收到网页而非媒体文件");
    }
    Ok(())
}

fn pawchive_publish_paths(dir: &str, staging_name: &str, file_name: &str) -> Result<(std::path::PathBuf, std::path::PathBuf), String> {
    let token = staging_name.strip_prefix(".p-spider-download-")
        .and_then(|value| value.strip_suffix(".part"))
        .filter(|value| value.len() == 21 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
    let base = std::path::Path::new(dir);
    if token.is_none() || !agent_library::author_folder_name(file_name) || !base.is_absolute() {
        return Err("下载目标或临时文件名无效。".into());
    }
    let base = base.canonicalize().map_err(|_| "无法访问下载目录。")?;
    Ok((base.join(staging_name), base.join(file_name)))
}

#[tauri::command]
async fn publish_pawchive_file(dir: String, staging_name: String, file_name: String, expected_bytes: Option<u64>) -> Result<(), String> {
    let (staging, final_path) = pawchive_publish_paths(&dir, &staging_name, &file_name)?;
    let expected = expected_bytes.filter(|bytes| *bytes > 0).ok_or("下载引擎未报告完整长度。")?;
    let original = tokio::fs::symlink_metadata(&staging).await.map_err(|_| "找不到临时文件。")?;
    if agent_library::is_link(&original) || !original.is_file() {
        return Err("临时文件不是普通文件。".into());
    }
    verify_pawchive_file(staging.to_string_lossy().into_owned(), Some(expected)).await?;
    let latest = tokio::fs::symlink_metadata(&staging).await.map_err(|_| "临时文件已变化。")?;
    if agent_library::is_link(&latest) || !latest.is_file() || latest.len() != expected ||
        original.modified().map_err(|_| "无法核验文件时间。")? != latest.modified().map_err(|_| "无法核验文件时间。")? {
        return Err("临时文件已变化。".into());
    }
    if tokio::fs::symlink_metadata(&final_path).await.is_ok() {
        return Err("目标文件已存在，原文件和临时文件均已保留。".into());
    }
    agent_library::rename_new(&staging, &final_path).map_err(|_| "无法安全发布文件，临时文件已保留。".into())
}

#[cfg(all(test, windows))]
#[test]
fn pawchive_staging_publishes_only_verified_files_without_overwrite() {
    let root = std::env::temp_dir().join(format!("p-spider-stage-{}-{}", std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
    std::fs::create_dir(&root).unwrap();
    let stage = ".p-spider-download-012345678901234567890.part";
    let target = "image.jpg";
    let publish = |size| tauri::async_runtime::block_on(publish_pawchive_file(
        root.to_string_lossy().into_owned(), stage.to_owned(), target.to_owned(), Some(size),
    ));
    assert!(pawchive_publish_paths(&root.to_string_lossy(), stage, "../outside").is_err());
    std::fs::write(root.join(stage), b"image bytes").unwrap();
    assert!(publish(3).is_err());
    assert!(root.join(stage).exists());
    assert!(!root.join(target).exists());
    std::fs::write(root.join(target), b"existing").unwrap();
    assert!(publish(11).is_err());
    assert_eq!(std::fs::read(root.join(target)).unwrap(), b"existing");
    std::fs::remove_file(root.join(target)).unwrap();
    std::fs::write(root.join(stage), b"<html>403").unwrap();
    assert!(publish(9).is_err());
    assert!(!root.join(target).exists());
    std::fs::write(root.join(stage), b"image bytes").unwrap();
    assert!(publish(11).is_ok());
    assert!(!root.join(stage).exists());
    assert_eq!(std::fs::read(root.join(target)).unwrap(), b"image bytes");
    std::fs::remove_file(root.join(target)).unwrap();
    std::fs::remove_dir(root).unwrap();
}



#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PawchiveOutputState {
    kind: &'static str,
    bytes: u64,
}

#[tauri::command]
async fn pawchive_output_state(path: String) -> Result<PawchiveOutputState, &'static str> {
    use std::io::ErrorKind;
    let target = std::path::Path::new(&path);
    let info = match tokio::fs::symlink_metadata(target).await {
        Ok(info) => info,
        Err(err) if err.kind() == ErrorKind::NotFound =>
            return Ok(PawchiveOutputState { kind: "missing", bytes: 0 }),
        Err(_) => return Err("无法检查下载目标。"),
    };
    if !info.is_file() || agent_library::is_link(&info) {
        return Ok(PawchiveOutputState { kind: "conflict", bytes: 0 });
    }
    let control = tokio::fs::symlink_metadata(path + ".aria2").await;
    match control {
        Ok(info) if info.is_file() && !agent_library::is_link(&info) =>
            Ok(PawchiveOutputState { kind: "resume", bytes: 0 }),
        Ok(_) => Ok(PawchiveOutputState { kind: "conflict", bytes: 0 }),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(PawchiveOutputState {
            kind: "file", bytes: info.len(),
        }),
        Err(_) => Err("无法检查下载断点。"),
    }
}

/// 文件大小（字节）；不存在返回 0。用于「存在但为 0 字节（下载失败）」判定。
#[tauri::command]
fn file_size(path: String) -> u64 {
    std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0)
}

/// 向系统申请一个当前空闲的本机回环端口（交给 aria2c RPC 使用）。
/// 避免固定端口被残留的旧 aria2c/其它程序占用时，新实例连到旧进程导致 RPC Unauthorized。
#[tauri::command]
fn find_free_port() -> Result<u16, String> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener
        .local_addr()
        .map_err(|e| e.to_string())?
        .port();
    drop(listener);
    Ok(port)
}

/// 用本机压缩软件解压到指定目录：优先 Bandizip 的 bz.exe。
/// 未找到 Bandizip 时返回 "BANDIZIP_NOT_FOUND"（前端回退用默认程序打开）。
#[tauri::command]
fn extract_archive(archive: String, out_dir: String) -> Result<String, String> {
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    for var in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(var) {
            candidates.push(
                std::path::Path::new(&base)
                    .join("Bandizip")
                    .join("bz.exe"),
            );
        }
    }
    candidates.push(std::path::PathBuf::from(r"C:\Program Files\Bandizip\bz.exe"));
    candidates.push(std::path::PathBuf::from(
        r"C:\Program Files (x86)\Bandizip\bz.exe",
    ));
    let Some(bz) = candidates.into_iter().find(|p| p.exists()) else {
        return Err("BANDIZIP_NOT_FOUND".into());
    };
    let output = std::process::Command::new(&bz)
        // bz.exe 要求开关在压缩包之前：switch 放前面、包名放最后
        .arg("x")
        .arg(format!("-o:{}", out_dir))
        .arg("-y")
        .arg(&archive)
        .output()
        .map_err(|e| format!("spawn failed: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        Err(format!(
            "bz.exe 退出码 {:?}: {}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        ))
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let hidden = args.iter().any(|arg| arg == "--navigation-test-hidden");
    image_search::capture_cli_args(&args);
    // 单实例：固定端口 6803 作为「主实例」凭据。
    //  - 带参数（右键以图搜图 / pixiv 回跳）：只试一次，占用即转发给已运行实例后退出。
    //  - 不带参数：多试几次，兼容 app.restart()「先起新进程、旧进程随后退出」的竞态；
    //    若仍占用，说明已有实例在跑 → 请它聚焦主窗口后退出，避免开出第二个窗口/实例。
    let has_arg =
        image_search::current_arg().is_some() || image_search::current_pixiv_arg().is_some();
    let primary = image_search::start_control_listener(if has_arg { 0 } else { 10 });
    if !primary {
        if hidden {
            return;
        }
        if let Some(u) = image_search::current_pixiv_arg() {
            image_search::forward_pixiv_arg(&u);
            std::process::exit(0);
        }
        if let Some(p) = image_search::current_arg() {
            image_search::forward_arg(&p);
            std::process::exit(0);
        }
        image_search::forward_show();
        std::process::exit(0);
    }

    // 仅主实例在打开 WebView、启动后台写入之前检查未完成的导入。
    if let Err(error) = full_sync::recover_interrupted_import() {
        eprintln!("上次导入未能自动恢复：{error}");
    }

    // 主实例：清理上次异常退出残留的自家 mihomo / aria2c（按路径精确匹配，避免误杀/占端口）
    #[cfg(windows)]
    clash::kill_orphans();
    #[cfg(windows)]
    clash::kill_aria2_orphans();

    let show_item = CustomMenuItem::new("show", "显示窗口");
    let quit_item = CustomMenuItem::new("quit", "退出");
    let tray_menu = SystemTrayMenu::new()
        .add_item(show_item)
        .add_item(quit_item);
    let tray = SystemTray::new().with_menu(tray_menu);

    let builder = tauri::Builder::default();
    let builder = if hidden { builder } else { builder.system_tray(tray) };
    builder
        .manage(Arc::new(HitMonitor::default()))
        .setup(move |app| {
            if !hidden {
                if let Some(window) = app.get_window("main") {
                    let _ = window.show();
                }
            }
            // 桌面宠物窗点击穿透：轮询光标，命中「可交互矩形」时才接收鼠标事件
            let handle = app.handle();
            image_search::attach_control_window(handle.clone());
            network::watch_system_proxy(handle.clone());
            let monitor = app.state::<Arc<HitMonitor>>().inner().clone();
            // 注入本地媒体代理的文件服务白名单根目录（%APPDATA%\p-spider）
            if let Some(data_dir) = app.path_resolver().app_data_dir() {
                let root = data_dir.join("p-spider");
                let _ = std::fs::create_dir_all(&root);
                media_proxy::init_local_root(root);
            }
            std::thread::spawn(move || {
                let mut last = None;
                while let Some((rects, generation)) = monitor.wait_until_open() {
                    std::thread::sleep(std::time::Duration::from_millis(40));
                    let Some(win) = handle.get_window("pet") else {
                        last = None;
                        continue;
                    };
                    let (Ok(scale), Ok(pos)) = (win.scale_factor(), win.outer_position())
                    else {
                        continue;
                    };
                    let mut pt = POINT { x: 0, y: 0 };
                    let ok = unsafe { GetCursorPos(&mut pt) };
                    if ok == 0 {
                        continue;
                    }
                    let lx = (pt.x - pos.x) as f64 / scale;
                    let ly = (pt.y - pos.y) as f64 / scale;
                    let inside = rects.iter().any(|r| {
                        lx >= r[0] && lx <= r[0] + r[2] && ly >= r[1] && ly <= r[1] + r[3]
                    });
                    let ignore = !inside;
                    if last != Some((generation, ignore)) && win.set_ignore_cursor_events(ignore).is_ok() {
                        last = Some((generation, ignore));
                    }
                }
            });
            Ok(())
        })
        .on_system_tray_event(|app, event| {
            match event {
                SystemTrayEvent::MenuItemClick { id, .. } => match id.as_str() {
                    "show" => show_main_window(app),
                    "quit" => {
                        codex::shutdown();
                        app.exit(0);
                    }
                    _ => {}
                },
                // 左键单击 / 双击托盘图标 → 直接显示主窗口
                SystemTrayEvent::LeftClick { .. } | SystemTrayEvent::DoubleClick { .. } => {
                    show_main_window(app);
                }
                _ => {}
            }
        })
        .on_window_event(|event| {
            if matches!(event.event(), WindowEvent::Destroyed) && event.window().label() == "pet" {
                event.window().state::<Arc<HitMonitor>>().closed();
            }
            if let WindowEvent::CloseRequested { api, .. } = event.event() {
                // 仅拦截主窗口（最小化到托盘/退出交由前端决定）；
                // 其它窗口（如本地库媒体查看器）正常关闭即可
                if event.window().label() == "main" {
                    api.prevent_close();
                    let _ = event.window().emit("close-requested", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
          assistant::detect_assistant_clients,
          codex::codex_models,
          codex::assistant_send,
          codex::assistant_close,
          agent_library::agent_library_folders,
          agent_library::agent_library_folder_action,
          agent_library_duplicates::agent_library_scan_duplicate_files,
          agent_library_duplicates::agent_library_recycle_duplicate_files,
          library_merge::agent_library_merge_plan,
          library_merge::agent_library_merge_apply,
          library_merge::agent_library_download_dir,
          library_merge::agent_library_route_snapshot,
          library_merge::agent_library_history_paths,
          hist_db::hist_author_folders,
          network::network_fetch,
          network::network_cancel_image,
          network::pawchive_probe_original,
          pawchive_transfer::pawchive_register_download,
          pawchive_transfer::pawchive_finish_download,
          network::network_get_system_proxy_url,
          network::system_proxy_watch_active,
          network::set_auto_start,
          network::get_auto_start,
          network::quit_app,
          network::relaunch_app,
          set_tray_tooltip,
          show_main_window_cmd,
          pet_set_hit_rects,
          extract_archive,
          file_size,
          verify_pawchive_file,
          pawchive_output_state,
          publish_pawchive_file,
          find_free_port,
          mega::mega_download,
          wd14::wd14_start,
          wd14::wd14_tag,
          wd14::wd14_stop,
          wd14::wd14_download,
          wd14::wd14_setup_external,
          wd14_infer::wd14_builtin_tag,
          wd14_infer::wd14_model_download,
          wd14_infer::wd14_release,
          hpoi_db::hpoi_search,
          hpoi_db::hpoi_list_by_ref,
          hpoi_db::hpoi_entity_names,
          hpoi_db::hpoi_entity_info,
          hpoi_db::hpoi_hits_by_ids,
          hpoi_db::hpoi_hobby_refs,
          hpoi_db::hpoi_hobby_refs_batch,
          hpoi_db::hpoi_counts,
          hpoi_db::hpoi_db_reset,
          library_visual::library_visual,
          hist_db::hist_append,
          hist_db::hist_recent,
          hist_db::hist_activity_totals,
          hist_db::hist_by_paths,
          hist_db::hist_rename_path,
          hist_db::hist_platform_segments,
          storage::storage_usage,
          storage::clear_storage,
          storage::cleanup_logs,
          media_proxy::media_proxy_port,
          image_search::reverse_image_search,
          image_search::take_image_search_arg,
          image_search::take_pending_image_search,
          image_search::take_pixiv_auth_arg,
          image_search::take_pending_pixiv_auth,
          image_search::take_pending_show,
          image_search::set_pixiv_auth_scheme,
          image_search::set_image_search_explorer_menu,
          backup::export_user_backup,
          backup::import_user_backup,
          full_sync::export_all_data,
          full_sync::import_all_data,
          full_sync::preview_import_undo,
          full_sync::request_import_undo,
          full_sync::import_startup_notice,
          hpoi_index::import_hpoi_index,
          hpoi_index::install_bundled_hpoi_index,
          open_url::open_url_foreground,
          fsutil::write_site_json,
          fsutil::get_path_mtimes,
          fsutil::get_folder_stats,
          fsutil::generate_thumbnail,
          fsutil::copy_files_to_clipboard,
          fsutil::convert_video_to_gif,
          fsutil::video_thumbnail,
          fsutil::check_cached_thumbs,
          fsutil::summarize_library_root,
          fsutil::summarize_library_folder,
          fsutil::check_library_folders,
          fsutil::scan_library_dir,
          fsutil::download_and_convert_ugoira,
          fsutil::copy_image_to_clipboard,
          clash::clash_core_status,
          clash::clash_core_install,
          clash::clash_start,
          clash::clash_stop,
          clash::clash_status,
    clash::clash_proxies,
    clash::clash_test_delays,
    clash::clash_select,
          launcher::launcher_open,
          launcher::launcher_icon,
          launcher::launcher_cursor_position,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            if let tauri::RunEvent::Exit = event {
                codex::shutdown();
                clash::kill();
            }
        });
}
