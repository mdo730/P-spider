// 本地流式媒体代理：把远程媒体（如 video.twimg.com）经「应用代理」转发给 WebView。
// WebView 的 <video> 不走应用代理，直连常被墙；这里起一个仅监听 127.0.0.1 的小 HTTP 服务，
// 透传 Range 请求头 → 支持边下边播 / 拖动进度。
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use percent_encoding::percent_decode_str;
use tiny_http::{Header, Response, Server, StatusCode};

static PORT: OnceLock<u16> = OnceLock::new();
/// 本地文件服务的允许根目录（启动时由 main.rs 注入 %APPDATA%\p-spider）
static LOCAL_ROOT: OnceLock<PathBuf> = OnceLock::new();

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

/// 走过代理失败、改直连成功的主机：一段时间内该主机优先直连，避免同站点每张图都先等代理失败
/// （例如内置代理/Mihomo 将某站点路由到异常节点时，直连反而可用）。
static PROXY_BYPASS: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
const PROXY_BYPASS_TTL: Duration = Duration::from_secs(30 * 60);

fn url_host(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .unwrap_or_default()
}

fn is_proxy_bypassed(host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    let map = PROXY_BYPASS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.get(host)
        .map(|t| t.elapsed() < PROXY_BYPASS_TTL)
        .unwrap_or(false)
}

fn set_proxy_bypassed(host: &str, bypassed: bool) {
    if host.is_empty() {
        return;
    }
    let mut map = PROXY_BYPASS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if bypassed {
        map.insert(host.to_string(), Instant::now());
    } else {
        map.remove(host);
    }
}

fn build_media_client(proxy: &str) -> Result<reqwest::blocking::Client, String> {
    let mut cb = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60 * 60));
    if proxy.is_empty() {
        // 直连：显式 no_proxy，避免回退时又走系统/环境变量代理
        cb = cb.no_proxy();
    } else {
        let p = reqwest::Proxy::all(proxy).map_err(|e| e.to_string())?;
        cb = cb.proxy(p);
    }
    cb.build().map_err(|e| e.to_string())
}

fn send_media_request(
    target: &str,
    referer: &str,
    range: Option<&str>,
    proxy: &str,
) -> Result<reqwest::blocking::Response, String> {
    let client = build_media_client(proxy)?;
    let mut r = client
        .get(target)
        .header("User-Agent", UA)
        .header("Referer", referer)
        .header(
            "Accept",
            "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        );
    if let Some(rg) = range {
        r = r.header("Range", rg);
    }
    r.send().map_err(|e| e.to_string())
}

/// 初始化本地文件服务白名单根目录（仅允许该目录下的文件被 serve_local 读取）
pub fn init_local_root(root: PathBuf) {
    let _ = LOCAL_ROOT.set(root);
}

/// 校验 URL：仅允许 http/https 且目标非私有/回环/链路本地地址（防 SSRF）
fn validate_url(url: &str) -> Result<(), String> {
    let lower = url.trim().to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err(format!("仅允许 http/https，拒绝：{url}"));
    }
    // 解析 host，校验是否私网地址
    let after_scheme = if lower.starts_with("https://") {
        &url[8..]
    } else {
        &url[7..]
    };
    let host_port = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let host = host_port.rsplit(':').nth(1).unwrap_or(host_port);
    let host = host.trim_start_matches('[').trim_end_matches(']');
    // IPv4 私网/回环检查
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        if ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified() {
            return Err(format!("拒绝访问内网/回环地址：{host}"));
        }
    }
    // 回环域名
    let blocked_hosts = ["localhost", "metadata.google.internal"];
    if blocked_hosts.iter().any(|b| host.eq_ignore_ascii_case(b)) {
        return Err(format!("拒绝访问受保护主机：{host}"));
    }
    Ok(())
}

/// 校验本地文件路径：必须落在 LOCAL_ROOT 白名单目录内（防任意文件读）
fn validate_local_path(path: &str) -> Result<PathBuf, String> {
    let root = LOCAL_ROOT
        .get()
        .ok_or_else(|| "本地文件服务未初始化".to_string())?;
    let canonical_root = root.canonicalize().unwrap_or_else(|_| root.clone());
    let p = PathBuf::from(path);
    let canonical = p
        .canonicalize()
        .map_err(|e| format!("路径不存在或无法解析：{e}"))?;
    if !canonical.starts_with(&canonical_root) {
        return Err("路径越界：仅允许应用数据目录下的媒体文件".to_string());
    }
    Ok(canonical)
}

/// 启动本地媒体代理（幂等），返回监听端口。
#[tauri::command]
pub fn media_proxy_port() -> Result<u16, String> {
    if let Some(p) = PORT.get() {
        return Ok(*p);
    }
    let server = Server::http("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = server
        .server_addr()
        .to_ip()
        .map(|a| a.port())
        .ok_or_else(|| "无法获取代理端口".to_string())?;
    let server = Arc::new(server);
    // 少量 worker 并发处理（一个长连接流式传输会占用一个 worker；图集多图并发加载需要略多一些）
    for _ in 0..8 {
        let srv = server.clone();
        thread::spawn(move || loop {
            match srv.recv() {
                Ok(req) => {
                    let _ = handle(req);
                }
                Err(_) => break,
            }
        });
    }
    let _ = PORT.set(port);
    Ok(port)
}

fn handle(req: tiny_http::Request) -> Result<(), String> {
    let url = req.url().to_string();
    let query = url.splitn(2, '?').nth(1).unwrap_or("");
    let mut target = String::new();
    let mut proxy = String::new();
    let mut local = String::new();
    // 可选 Referer（如 pixiv 图片防盗链需 https://www.pixiv.net/）；缺省沿用 x.com
    let mut referer = String::new();
    for pair in query.split('&') {
        let mut it = pair.splitn(2, '=');
        let k = it.next().unwrap_or("");
        let v = it.next().unwrap_or("");
        let dv = percent_decode_str(v).decode_utf8_lossy().to_string();
        match k {
            "u" => target = dv,
            "p" => proxy = dv,
            "f" => local = dv,
            "r" => referer = dv,
            _ => {}
        }
    }
    if referer.is_empty() {
        referer = "https://x.com/".to_string();
    }

    // 本地文件：给 WebView 的 <video> 一个支持 Range 的 http 源
    // （Tauri asset 协议不支持 Range，导致本地视频无法解码出首帧）
    if !local.is_empty() {
        let safe_path = match validate_local_path(&local) {
            Ok(p) => p,
            Err(e) => {
                let _ = req.respond(Response::from_string(e).with_status_code(403));
                return Ok(());
            }
        };
        return serve_local(req, &safe_path.to_string_lossy());
    }

    if target.is_empty() {
        let _ = req.respond(Response::from_string("missing url").with_status_code(400));
        return Ok(());
    }

    // SSRF 防护：校验远程目标 URL
    if let Err(e) = validate_url(&target) {
        let _ = req.respond(Response::from_string(e).with_status_code(403));
        return Ok(());
    }

    let range = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("Range"))
        .map(|h| h.value.as_str().to_string());

    let host = url_host(&target);
    let has_proxy = !proxy.is_empty();
    let bypassed = has_proxy && is_proxy_bypassed(&host);
    // 尝试顺序：被标记直连的主机先直连；其余先代理，代理失败（连接/TLS 握手等）再回退直连。
    let mut attempts: Vec<(&str, bool)> = Vec::new();
    if has_proxy {
        if bypassed {
            attempts.push(("", false));
            attempts.push((proxy.as_str(), true));
        } else {
            attempts.push((proxy.as_str(), true));
            attempts.push(("", false));
        }
    } else {
        attempts.push(("", false));
    }
    let mut resp_opt = None;
    let mut errors: Vec<String> = Vec::new();
    for (addr, used_proxy) in attempts {
        match send_media_request(&target, &referer, range.as_deref(), addr) {
            Ok(resp) => {
                if has_proxy {
                    if !used_proxy {
                        // 代理失败后直连成功（或直连标记仍有效）：记住该主机改走直连
                        if !bypassed {
                            set_proxy_bypassed(&host, true);
                        }
                    } else if bypassed {
                        // 直连失败后代理恢复成功：取消直连标记
                        set_proxy_bypassed(&host, false);
                    }
                }
                resp_opt = Some(resp);
                break;
            }
            Err(e) => {
                errors.push(format!(
                    "{}失败：{e}",
                    if used_proxy { "代理" } else { "直连" }
                ));
                if has_proxy && !used_proxy && bypassed {
                    // 直连标记失效：下次重新优先代理
                    set_proxy_bypassed(&host, false);
                }
            }
        }
    }
    let resp = match resp_opt {
        Some(r) => r,
        None => {
            let msg = format!("拉取媒体失败：{}", errors.join("；"));
            let _ = req.respond(Response::from_string(msg).with_status_code(502));
            return Ok(());
        }
    };
    let code = resp.status().as_u16();

    let mut out = Response::empty(StatusCode::from(code));
    for name in [
        "Content-Type",
        "Content-Length",
        "Content-Range",
        "Accept-Ranges",
        "Last-Modified",
        "Cache-Control",
    ] {
        if let Some(v) = resp.headers().get(name) {
            if let Ok(val) = v.to_str() {
                if let Ok(h) = Header::from_bytes(name.as_bytes(), val.as_bytes()) {
                    out = out.with_header(h);
                }
            }
        }
    }
    let _ = req.respond(out.with_data(resp, None));
    Ok(())
}

/// 按扩展名猜 Content-Type（本地文件用，WebView 需要正确 mime 才肯解码）
fn mime_of(path: &str) -> &'static str {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "gif" => "image/gif",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

/// 流式返回本地文件，支持单段 Range（206）
fn serve_local(req: tiny_http::Request, path: &str) -> Result<(), String> {
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(e) => {
            let _ = req.respond(Response::from_string("open failed").with_status_code(404));
            let _ = e;
            return Ok(());
        }
    };
    let total = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mime = mime_of(path);

    let range = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("Range"))
        .map(|h| h.value.as_str().to_string());

    // 解析 "bytes=start-end"
    let mut start = 0u64;
    let mut end = total.saturating_sub(1);
    let mut ranged = false;
    if let Some(r) = range {
        if let Some(spec) = r.strip_prefix("bytes=") {
            let spec = spec.split(',').next().unwrap_or("").trim();
            let mut it = spec.splitn(2, '-');
            let a = it.next().unwrap_or("").trim().to_string();
            let b = it.next().unwrap_or("").trim().to_string();
            if !a.is_empty() {
                if let Ok(v) = a.parse::<u64>() {
                    start = v;
                }
            }
            if !b.is_empty() {
                if let Ok(v) = b.parse::<u64>() {
                    end = v;
                }
            }
            if total > 0 && start > end {
                end = total.saturating_sub(1);
            }
            ranged = true;
        }
    }
    if total > 0 && end >= total {
        end = total.saturating_sub(1);
    }
    let len = if total == 0 || end < start {
        0
    } else {
        end - start + 1
    };

    if let Err(e) = file.seek(SeekFrom::Start(start)) {
        let _ = req.respond(Response::from_string(format!("seek failed: {e}")).with_status_code(500));
        return Ok(());
    }
    let reader = file.take(len);

    let mut headers = Vec::new();
    if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], mime.as_bytes()) {
        headers.push(h);
    }
    if let Ok(h) = Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..]) {
        headers.push(h);
    }
    if let Ok(h) = Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]) {
        headers.push(h);
    }
    if ranged {
        if let Ok(h) = Header::from_bytes(
            &b"Content-Range"[..],
            format!("bytes {}-{}/{}", start, end, total).as_bytes(),
        ) {
            headers.push(h);
        }
    }

    let status = StatusCode(if ranged { 206 } else { 200 });
    let resp = Response::new(status, headers, reader, Some(len as usize), None);
    let _ = req.respond(resp);
    Ok(())
}
