use base64::{engine::general_purpose::STANDARD, Engine as _};
use futures_util::future::{AbortHandle, Abortable};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::net::ToSocketAddrs;
use reqwest::Method;
use serde_json::Value;
use winreg::enums::HKEY_CURRENT_USER;
use winreg::RegKey;

#[derive(Default, serde::Serialize)]
pub struct Response {
  status: u16,
  headers: HashMap<String, Vec<String>>,
  body: Value,
}

type ImageRequestKey = (String, String);

struct ImageRequests {
  active: HashMap<ImageRequestKey, AbortHandle>,
  cancelled: VecDeque<ImageRequestKey>,
}

static IMAGE_REQUESTS: std::sync::LazyLock<Mutex<ImageRequests>> = std::sync::LazyLock::new(|| {
  Mutex::new(ImageRequests {
    active: HashMap::new(),
    cancelled: VecDeque::new(),
  })
});

const MAX_IMAGE_BYTES: usize = 12 * 1024 * 1024;

#[tauri::command]
pub fn network_cancel_image(window: tauri::Window, request_id: String) -> Result<(), String> {
  cancel_image((window.label().to_owned(), request_id))
}

fn cancel_image(key: ImageRequestKey) -> Result<(), String> {
  let mut requests = IMAGE_REQUESTS.lock().map_err(|e| e.to_string())?;
  if let Some(handle) = requests.active.get(&key) {
    handle.abort();
  } else {
    // IPC tasks can be scheduled in either order when a reader leaves immediately.
    if requests.cancelled.len() >= 256 {
      requests.cancelled.pop_front();
    }
    requests.cancelled.push_back(key);
  }
  Ok(())
}

#[tauri::command]
pub async fn network_fetch(
  window: tauri::Window,
  request_id: Option<String>,
  method: String,
  url: String,
  body: String,
  enable_proxy: bool,
  proxy_url: String,
  response_type: String,
  headers: HashMap<String, String>,
) -> Result<Response, String> {
  let key = request_id
    .filter(|_| response_type == "image")
    .map(|id| (window.label().to_owned(), id));
  let request = network_fetch_inner(method, url, body, enable_proxy, proxy_url, response_type, headers);
  let Some(key) = key else { return request.await };
  run_image_request(key, request).await
}

async fn run_image_request(
  key: ImageRequestKey,
  request: impl std::future::Future<Output = Result<Response, String>>,
) -> Result<Response, String> {
  let (handle, registration) = AbortHandle::new_pair();
  {
    let mut requests = IMAGE_REQUESTS.lock().map_err(|e| e.to_string())?;
    if let Some(index) = requests.cancelled.iter().position(|item| item == &key) {
      requests.cancelled.remove(index);
      return Err("图片请求已取消".into());
    }
    requests.active.insert(key.clone(), handle);
  }
  let result = Abortable::new(request, registration).await;
  IMAGE_REQUESTS.lock().map_err(|e| e.to_string())?.active.remove(&key);
  result.map_err(|_| "图片请求已取消".to_string())?
}

async fn network_fetch_inner(
  method: String,
  url: String,
  body: String,
  enable_proxy: bool,
  proxy_url: String,
  response_type: String,
  headers: HashMap<String, String>,
) -> Result<Response, String> {
  let map_reqwest_err = |err: reqwest::Error| err.to_string();
  // Convert method string into Method
  let method: Method = match method.to_uppercase().as_str() {
    "GET" => Ok(Method::GET),
    "POST" => Ok(Method::POST),
    "PATCH" => Ok(Method::PATCH),
    "PUT" => Ok(Method::PUT),
    "DELETE" => Ok(Method::DELETE),
    "HEAD" => Ok(Method::HEAD),
    _ => Err("Invalid method".to_string()),
  }?;

  // Build client
  let client = {
    let mut b = reqwest::Client::builder();
    if reqwest::Url::parse(&url).ok().is_some_and(|parsed| {
      parsed.host_str().is_some_and(is_pawchive_host)
    }) {
      b = b.redirect(reqwest::redirect::Policy::none());
    }
    // 网络超时：避免代理/服务器挂起时请求无限等待（会导致订阅一直卡在"检查中"）
    b = b
      .connect_timeout(std::time::Duration::from_secs(15))
      .timeout(std::time::Duration::from_secs(30));

    // 本机回环地址（应用自带的媒体代理 127.0.0.1:xxxx）：必须直连、且跳过 SSRF 拦截，
    // 否则会经外部代理转发 localhost 而 502，或直接被 SSRF 拦截。
    let is_local = reqwest::Url::parse(&url)
      .ok()
      .and_then(|u| {
        u.host_str().map(|h| {
          let h = h.trim_start_matches('[').trim_end_matches(']');
          h.eq_ignore_ascii_case("localhost")
            || h
              .parse::<std::net::IpAddr>()
              .map(|ip| ip.is_loopback())
              .unwrap_or(false)
        })
      })
      .unwrap_or(false);

    // IPv6 优先：某些网络（尤其 TUN 模式）域名 IPv4 路由不通、IPv6 正常，
    // reqwest 默认挑 IPv4 会一直等超时。这里把解析结果 IPv6 排在前面，
    // 失败再回退 IPv4（顺序尝试）。
    if let Ok(parsed) = reqwest::Url::parse(&url) {
      // SSRF 防护：非代理模式下拒绝私网/回环/链路本地地址（本机回环放行）
      if !is_local && (!enable_proxy || proxy_url.is_empty()) {
        let scheme = parsed.scheme();
        if scheme != "http" && scheme != "https" {
          return Err(format!("拒绝非 http(s) 协议：{url}"));
        }
        if let Some(host) = parsed.host_str() {
          let host = host.trim_start_matches('[').trim_end_matches(']');
          let blocked_hosts = ["localhost", "metadata.google.internal"];
          if blocked_hosts.iter().any(|b| host.eq_ignore_ascii_case(b)) {
            return Err(format!("拒绝访问受保护主机：{host}"));
          }
          if let Ok(ip) = host.parse::<std::net::IpAddr>() {
            let is_private = match ip {
              std::net::IpAddr::V4(v4) => {
                v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified()
              }
              std::net::IpAddr::V6(v6) => {
                v6.is_loopback() || v6.is_unspecified() || v6.is_multicast()
              }
            };
            if is_private {
              return Err(format!("拒绝访问内网地址：{host}"));
            }
          }
        }
      }
      if let Some(host) = parsed.host_str() {
        let port = parsed.port_or_known_default().unwrap_or(443);
        if let Ok(addrs) = (host, port).to_socket_addrs() {
          let mut v6: Vec<std::net::SocketAddr> = Vec::new();
          let mut v4: Vec<std::net::SocketAddr> = Vec::new();
          for a in addrs {
            if a.is_ipv6() {
              v6.push(a);
            } else {
              v4.push(a);
            }
          }
          if !v6.is_empty() && !v4.is_empty() {
            v6.extend(v4);
            b = b.resolve_to_addrs(host, &v6);
          }
        }
      }
    }

    // 代理设置：本机回环直连，其余按代理配置
    if is_local {
      b = b.no_proxy();
    } else if enable_proxy {
      if proxy_url.len() == 0 {
        // Use system proxy, do nothing
      } else {
        // Use custom proxy url
        let proxy_http = reqwest::Proxy::http(proxy_url.clone()).or(Err("Failed to set proxy url".to_string()))?;
        let proxy_https = reqwest::Proxy::https(proxy_url.clone()).or(Err("Failed to set proxy url".to_string()))?;
        b = b.proxy(proxy_http).proxy(proxy_https);
      }
    } else {
      // No proxy
      b = b.no_proxy();
    }

    b.build().or(Err("Failed to build reqwest client".to_string()))
  }?;

  // Build request
  let request = {
    let mut req = client.request(method.clone(), url);
    for (k, v) in headers {
      req = req.header(k, v);
    }

    if !matches!(method.clone(), Method::GET) {
      req = req.body(body);
    }

    req
  };

  // Send request
  let response = request.send().await.map_err(map_reqwest_err)?;

  // Extract some info
  let status = response.status().as_u16();
  let resp_headers = {
    let reqwest_headers = response.headers();
    let mut h: HashMap<String, Vec<String>> = HashMap::with_capacity(reqwest_headers.len());

    for (k, v) in reqwest_headers {
      let v = v.to_str();
      if let Err(_) = v {
        continue;
      }

      let v = v.unwrap().to_string();
      h.entry(k.to_string()).and_modify(|arr: &mut Vec<String>| arr.push(v.clone()))
        .or_insert_with(|| vec![v]);
    }

    h
  };

  // Load response body
  let body: Value = {
    match response_type.as_str() {
      // 直接返回原始 JSON（可能是对象或数组），前端按需取用
      "json" => {
        let bytes = response.bytes().await.map_err(map_reqwest_err)?;
        match serde_json::from_slice::<Value>(&bytes) {
          Ok(v) => Ok(v),
          Err(err) => {
            let text = String::from_utf8_lossy(&bytes).to_string();
            if status >= 400 {
              // 错误响应体常不是 JSON（如 429 "Rate limit exceeded"）：原样返回，
              // 交前端按状态码处理（限流等待/重试），而不是当解析错误整体失败。
              Ok(Value::String(text))
            } else {
              // 把状态码 + 返回体前半段带进错误，便于判断是登录页 / 404 / 被墙页
              let head: String = text.chars().take(300).collect();
              Err(format!(
                "Response is not JSON (status {status}): {err}; body[:300]={head:?}"
              ))
            }
          }
        }
      }
      "text" => response.text().await.map_err(map_reqwest_err).map(|res| Value::String(res)),
      "image" => {
        let mut response = response;
        if !(200..300).contains(&status) {
          Ok(Value::Null)
        } else if response.content_length().is_some_and(|len| len > MAX_IMAGE_BYTES as u64) {
          Err("图片超过加载上限".to_string())
        } else {
          let mut bytes = Vec::new();
          while let Some(chunk) = response.chunk().await.map_err(map_reqwest_err)? {
            if chunk.len() > MAX_IMAGE_BYTES - bytes.len() {
              return Err("图片超过加载上限".into());
            }
            bytes.extend_from_slice(&chunk);
          }
          Ok(Value::String(STANDARD.encode(&bytes)))
        }
      }
      "binary" => {
        let bytes = response.bytes().await.map_err(map_reqwest_err)?;
        serde_json::to_value(bytes.to_vec()).map_err(|err| err.to_string())
      }
      _ => Err("Unsupported response type".to_string())
    }
  }?;

  return Ok(Response {
    status,
    body,
    headers: resp_headers })
}

#[cfg(test)]
mod image_tests {
  use super::*;
  use std::io::Read;
  use std::time::Duration;

  #[test]
  fn image_cancellation_discards_active_and_early_requests() {
    tauri::async_runtime::block_on(async {
      let early = ("image-test".to_owned(), "early".to_owned());
      cancel_image(early.clone()).unwrap();
      let never = async { panic!("cancelled request must not start") };
      assert!(run_image_request(early, never).await.is_err());

      let key = ("image-test".to_owned(), "active".to_owned());
      let request = run_image_request(key.clone(), std::future::pending());
      let cancel = async move {
        tokio::time::sleep(Duration::from_millis(10)).await;
        cancel_image(key).unwrap();
      };
      let (result, ()) = futures_util::join!(
        tokio::time::timeout(Duration::from_secs(2), request),
        cancel
      );
      assert!(result.unwrap().is_err());
      assert!(IMAGE_REQUESTS.lock().unwrap().active.is_empty());
    });
  }

  #[test]
  fn image_http_body_and_limit() {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let address = server.server_addr().to_ip().unwrap();
    let responder = std::thread::spawn(move || {
      let small = server.recv_timeout(Duration::from_secs(2)).unwrap().unwrap();
      small.respond(tiny_http::Response::from_data(vec![3, 2, 1])).unwrap();
      let large = server.recv_timeout(Duration::from_secs(2)).unwrap().unwrap();
      let response = tiny_http::Response::new(
        tiny_http::StatusCode(200), vec![], std::io::repeat(7).take((MAX_IMAGE_BYTES + 1) as u64),
        Some(MAX_IMAGE_BYTES + 1), None,
      );
      let _ = large.respond(response);
    });
    let load = || network_fetch_inner(
      "GET".into(), format!("http://{address}/image"), String::new(), false,
      String::new(), "image".into(), HashMap::new(),
    );
    tauri::async_runtime::block_on(async {
      let response = load().await.unwrap();
      assert_eq!(STANDARD.decode(response.body.as_str().unwrap()).unwrap(), [3, 2, 1]);
      let error = load().await.err().unwrap();
      assert!(error.contains("超过"));
    });
    responder.join().unwrap();
  }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PawchiveProbe {
  status: u16,
  retry_after: Option<String>,
  response_date: Option<String>,
  download_policy_denied: bool,
}

pub(crate) fn is_pawchive_host(host: &str) -> bool {
  matches!(host, "pawchive.pw" | "img.pawchive.pw" | "file.pawchive.pw") ||
    host.strip_suffix(".pawchive.pw")
      .and_then(|node| node.strip_prefix('n'))
      .is_some_and(|number| !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()))
}

#[tauri::command]
pub async fn pawchive_probe_original(
  url: String,
  proxy_url: String,
  aria_version: String,
) -> Result<PawchiveProbe, &'static str> {
  let url = reqwest::Url::parse(&url).map_err(|_| "invalid_original")?;
  let allowed_host = url.host_str().is_some_and(is_pawchive_host);
  if url.scheme() != "https"
    || !allowed_host
    || url.port_or_known_default() != Some(443)
    || !url.username().is_empty()
    || url.password().is_some()
    || !url.path().starts_with("/data/")
  {
    return Err("invalid_original");
  }
  let mut builder = reqwest::Client::builder()
    .redirect(reqwest::redirect::Policy::none())
    .timeout(std::time::Duration::from_secs(5))
    .no_proxy();
  if !proxy_url.is_empty() {
    builder = builder.proxy(reqwest::Proxy::all(proxy_url).map_err(|_| "invalid_proxy")?);
  }
  let client = builder.build().map_err(|_| "client_error")?;
  if aria_version.len() > 32 || aria_version.split('.').count() != 3 ||
    !aria_version.split('.').all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
  {
    return Err("invalid_aria_version");
  }
  let mut response = client.get(url)
    .header(reqwest::header::USER_AGENT, format!("aria2/{}", aria_version))
    .header(reqwest::header::ACCEPT_ENCODING, "identity")
    .header(reqwest::header::ACCEPT, "*/*")
    .send().await.map_err(|err| {
      if err.is_timeout() { "timeout" }
      else if err.is_connect() { "connection_failed" }
      else { "request_failed" }
    })?;
  let read_header = |name| response.headers().get(name)
    .and_then(|value| value.to_str().ok())
    .filter(|value| value.len() <= 128)
    .map(str::to_owned);
  let status = response.status().as_u16();
  let retry_after = read_header(reqwest::header::RETRY_AFTER);
  let response_date = read_header(reqwest::header::DATE);
  let download_policy_denied = if status == 403 {
    // Only inspect the beginning of the error response. Never read image data.
    matches!(tokio::time::timeout(std::time::Duration::from_secs(2), response.chunk()).await,
      Ok(Ok(Some(chunk))) if {
        let head = String::from_utf8_lossy(&chunk[..chunk.len().min(2048)]).to_ascii_lowercase();
        head.contains("identifiable user agent") && head.contains("download tools")
      })
  } else {
    false
  };
  Ok(PawchiveProbe { status, retry_after, response_date, download_policy_denied })
}

static PROXY_WATCHING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
pub fn system_proxy_watch_active() -> bool {
  PROXY_WATCHING.load(std::sync::atomic::Ordering::Acquire)
}

// 只监听原本每秒读取的注册表项。没有变化时线程阻塞，不占用异步执行器。
pub fn watch_system_proxy(app: tauri::AppHandle) {
  use std::sync::atomic::Ordering;
  use tauri::Manager;
  use windows_sys::Win32::System::Registry::{RegNotifyChangeKeyValue, REG_NOTIFY_CHANGE_LAST_SET};
  let Ok(key) = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(
    r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
    winreg::enums::KEY_NOTIFY,
  ) else { return };
  let _ = std::thread::Builder::new().name("proxy-watch".into()).spawn(move || {
    PROXY_WATCHING.store(true, Ordering::Release);
    loop {
      // SAFETY: key lives for the thread lifetime. Synchronous mode takes no event handle.
      let result = unsafe {
        RegNotifyChangeKeyValue(key.raw_handle() as _, 0, REG_NOTIFY_CHANGE_LAST_SET, 0, 0)
      };
      if result != 0 {
        PROXY_WATCHING.store(false, Ordering::Release);
        let _ = app.emit_to("main", "system-proxy-changed", false);
        break;
      }
      let _ = app.emit_to("main", "system-proxy-changed", true);
    }
  });
}

#[tauri::command]
pub async fn network_get_system_proxy_url() -> Result<HashMap<String, String>, ()> {
  let mut mapped_proxies: HashMap<String, String> = HashMap::new();

  // 读取 Windows 注册表中的系统代理设置
  let hkcu = RegKey::predef(HKEY_CURRENT_USER);
  let settings = hkcu
    .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings");

  let (proxy_enable, proxy_server) = match settings {
    Ok(key) => {
      let enable: u32 = key.get_value("ProxyEnable").unwrap_or(0);
      let server: String = key.get_value("ProxyServer").unwrap_or_default();
      (enable, server)
    }
    Err(_) => (0, String::new()),
  };

  if proxy_enable == 1 && !proxy_server.is_empty() {
    // 代理服务器格式可能是 "127.0.0.1:7890" 或 "http=127.0.0.1:7890;https=127.0.0.1:7890"
    let server = proxy_server.trim().to_string();
    if server.contains('=') {
      // 按协议分开的格式
      for part in server.split(';') {
        let part = part.trim();
        if let Some(eq) = part.find('=') {
          let scheme = part[..eq].to_lowercase();
          let host = part[eq + 1..].to_string();
          mapped_proxies.insert(scheme, host);
        }
      }
    } else {
      // 单一代理地址，同时用于 http/https
      mapped_proxies.insert("http".to_string(), server.clone());
      mapped_proxies.insert("https".to_string(), server);
    }
  }

  Ok(mapped_proxies)
}

const RUN_KEY_PATH: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE_NAME: &str = "P-Spider";

/// 设置开机自启动（写入当前用户 Run 注册表键）
#[tauri::command]
pub fn set_auto_start(enabled: bool) -> Result<bool, String> {
  if cfg!(windows) { return Ok(enabled); }
  let hkcu = RegKey::predef(HKEY_CURRENT_USER);
  let run_key = hkcu
    .create_subkey(RUN_KEY_PATH)
    .map_err(|e| format!("Failed to open Run key: {e}"))?
    .0;

  if enabled {
    // 取当前 exe 路径，带引号防止路径含空格
    let exe_path = std::env::current_exe()
      .map_err(|e| format!("Failed to get current exe path: {e}"))?;
    let cmd = format!("\"{}\"", exe_path.display());
    run_key
      .set_value(RUN_VALUE_NAME, &cmd)
      .map_err(|e| format!("Failed to set autostart: {e}"))?;
  } else {
    let _ = run_key.delete_value(RUN_VALUE_NAME);
  }

  Ok(true)
}

/// 查询当前是否已设置开机自启动
#[tauri::command]
pub fn get_auto_start() -> bool {
  let hkcu = RegKey::predef(HKEY_CURRENT_USER);
  if let Ok(run_key) = hkcu.open_subkey(RUN_KEY_PATH) {
    if let Ok::<String, _>(value) = run_key.get_value(RUN_VALUE_NAME) {
      return !value.is_empty();
    }
  }
  false
}

/// 退出应用（托盘/关闭选择框用，可靠退出方式）
#[tauri::command]
pub fn quit_app(app: tauri::AppHandle) {
  crate::codex::shutdown();
  app.exit(0);
}

/// 重启应用（导入用户数据后需要重载内存中的 store 才生效）
#[tauri::command]
pub fn relaunch_app(app: tauri::AppHandle) {
  app.restart();
}
