// 内置代理：把 mihomo（Clash.Meta）作为**可选安装**的核心拉起，用用户的 Clash 订阅作为节点来源，
// 在本机开一个 mixed-port（HTTP+SOCKS）供应用所有请求使用。
// - 核心不随安装包分发：设置页点「安装内核」按需下载到 %APPDATA%\p-spider\mihomo。
// - 订阅由 Rust 拉取（写 ./sub.yaml），顺带读取 subscription-userinfo 头以显示剩余流量。
// - 节点选择走 mihomo 的 external-controller RESTful API（127.0.0.1）。
use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::Manager;

static CHILD: Mutex<Option<(Child, u16)>> = Mutex::new(None);
static OPERATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Windows Job Object：把 mihomo 子进程绑到本进程，父进程结束时（含被强杀）系统自动终止子进程。
#[cfg(windows)]
mod job {
  use std::sync::Mutex;
  use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
  use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  };
  use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
  };

  static JOB: Mutex<isize> = Mutex::new(0);

  fn ensure_job() -> HANDLE {
    let mut g = match JOB.lock() {
      Ok(g) => g,
      Err(_) => return 0,
    };
    if *g != 0 {
      return *g as HANDLE;
    }
    unsafe {
      let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
      if job == 0 {
        return 0;
      }
      let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
      info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      let ok = SetInformationJobObject(
        job,
        JobObjectExtendedLimitInformation,
        &info as *const _ as *const core::ffi::c_void,
        std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
      );
      if ok == 0 {
        let _ = CloseHandle(job);
        return 0;
      }
      *g = job as isize;
      job
    }
  }

  /// 把指定 PID 加入 job（失败则退回进程内 kill 兜底）
  pub fn assign(pid: u32) {
    unsafe {
      let job = ensure_job();
      if job == 0 {
        return;
      }
      let proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
      if proc != 0 {
        let _ = AssignProcessToJobObject(job, proc);
        let _ = CloseHandle(proc);
      }
    }
  }
}

/// mixed-port（应用请求走这里）
pub const DEFAULT_MIXED_PORT: u16 = 7899;
/// external-controller 端口（节点列表 / 切换）
const CONTROLLER_PORT: u16 = 19099;
/// 内置核心里程碑版本（下载固定此版本，保证可用）
const CORE_VERSION: &str = "v1.19.32";
const CORE_URL: &str = "https://github.com/MetaCubeX/mihomo/releases/download/v1.19.32/mihomo-windows-amd64-compatible-v1.19.32.zip";

#[derive(serde::Serialize, Clone)]
pub struct SubscriptionInfo {
  upload: u64,
  download: u64,
  total: u64,
  expire: i64,
}

#[derive(serde::Serialize)]
pub struct ClashStatus {
  running: bool,
  mixed_port: u16,
  controller: String,
  subscription: Option<SubscriptionInfo>,
  /// 本次启动时过滤掉的「本机不可达 IPv6」节点数
  filtered_v6: usize,
  warning: Option<String>,
}

#[derive(serde::Serialize)]
pub struct CoreStatus {
  installed: bool,
  version: String,
  path: String,
}

fn app_data() -> PathBuf {
  let base = std::env::var("APPDATA").unwrap_or_else(|_| ".".into());
  PathBuf::from(base).join("p-spider")
}
fn core_dir() -> PathBuf {
  app_data().join("mihomo")
}
fn clash_dir() -> PathBuf {
  app_data().join("clash")
}

/// 定位 mihomo：优先 appdata 已安装的核心；其次主程序同目录（旧打包/绿色版兼容）
fn mihomo_path() -> Result<PathBuf, String> {
  let installed = core_dir().join("mihomo.exe");
  if installed.exists() {
    return Ok(installed);
  }
  if let Ok(exe) = std::env::current_exe() {
    if let Some(dir) = exe.parent() {
      for name in ["mihomo.exe", "mihomo-x86_64-pc-windows-msvc.exe"] {
        let p = dir.join(name);
        if p.exists() {
          return Ok(p);
        }
      }
    }
  }
  Err("尚未安装内置代理内核，请在设置页点「安装内核」".into())
}

/// 本机端口是否已被占用
fn port_in_use(port: u16) -> bool {
  std::net::TcpListener::bind(("127.0.0.1", port)).is_err()
}

fn write_config(mixed_port: u16) -> Result<PathBuf, String> {
  let dir = clash_dir();
  std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
  let cfg = format!(
"mixed-port: {port}
allow-lan: false
bind-address: 127.0.0.1
mode: rule
log-level: warning
ipv6: true
external-controller: 127.0.0.1:{ctrl}

dns:
  enable: true
  ipv6: true
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  nameserver:
    - https://223.5.5.5/dns-query
    - https://1.1.1.1/dns-query

proxy-providers:
  sub:
    type: file
    path: ./active.yaml
    health-check:
      enable: true
      url: https://www.gstatic.com/generate_204
      interval: 300

proxy-groups:
  - name: AUTO
    type: url-test
    use:
      - sub
    url: https://www.gstatic.com/generate_204
    interval: 300
    tolerance: 50
  - name: PROXY
    type: select
    use:
      - sub
    proxies:
      - AUTO

rules:
  - MATCH,PROXY
",
    port = mixed_port,
    ctrl = CONTROLLER_PORT,
  );
  let path = dir.join("config.yaml");
  std::fs::write(&path, cfg).map_err(|e| e.to_string())?;
  Ok(path)
}

fn parse_userinfo(s: &str) -> Option<SubscriptionInfo> {
  let mut upload = 0u64;
  let mut download = 0u64;
  let mut total = 0u64;
  let mut expire = 0i64;
  let mut any = false;
  for part in s.split(';') {
    if let Some((k, v)) = part.split_once('=') {
      let val = v.trim().parse::<i64>().unwrap_or(0);
      match k.trim() {
        "upload" => {
          upload = val.max(0) as u64;
          any = true;
        }
        "download" => {
          download = val.max(0) as u64;
          any = true;
        }
        "total" => {
          total = val.max(0) as u64;
          any = true;
        }
        "expire" => {
          expire = val;
          any = true;
        }
        _ => {}
      }
    }
  }
  if any {
    Some(SubscriptionInfo {
      upload,
      download,
      total,
      expire,
    })
  } else {
    None
  }
}

/// 构造拉订阅用的 client：代理地址是本机地址或空则直连
fn sub_client(proxy_url: Option<&str>) -> Result<reqwest::Client, String> {
  let mut b = reqwest::Client::builder()
    .connect_timeout(Duration::from_secs(15))
    .timeout(Duration::from_secs(60));
  if let Some(p) = proxy_url {
    let p = p.trim();
    if !p.is_empty() && !p.contains("127.0.0.1") && !p.contains("localhost") {
      b = b.proxy(reqwest::Proxy::all(p).map_err(|e| e.to_string())?);
    }
  }
  b.build().map_err(|e| e.to_string())
}

/// 拉订阅：返回 (内容, 流量信息?)。流量来自 `subscription-userinfo` 响应头。
async fn fetch_subscription(
  url: &str,
  proxy_url: Option<&str>,
) -> Result<(String, Option<SubscriptionInfo>), String> {
  let client = sub_client(proxy_url).map_err(|_| "订阅代理地址无效")?;
  let resp = client
    .get(url)
    .timeout(Duration::from_secs(12))
    .header("User-Agent", "clash-verge/v1.6.2")
    .send()
    .await
    .map_err(|e| if e.is_timeout() { "拉取订阅超时" }
      else if e.is_builder() { "订阅链接无效" }
      else { "无法连接订阅服务器" })?;
  if !resp.status().is_success() {
    return Err(format!("拉取订阅失败：HTTP {}", resp.status().as_u16()));
  }
  let info = resp
    .headers()
    .get("subscription-userinfo")
    .and_then(|v| v.to_str().ok())
    .and_then(parse_userinfo);
  let body = resp.text().await.map_err(|_| "读取订阅内容失败")?;
  Ok((body, info))
}

/// 终止当前 mihomo 进程（若有）
pub fn kill() {
  if let Ok(mut g) = CHILD.lock() {
    if let Some((mut c, _)) = g.take() {
      let _ = c.kill();
      let _ = c.wait();
    }
  }
}

fn controller_client() -> Result<reqwest::Client, String> {
  reqwest::Client::builder()
    .no_proxy()
    .timeout(Duration::from_secs(5))
    .build()
    .map_err(|e| e.to_string())
}

// ---- 命令 ----

#[tauri::command]
pub fn clash_core_status() -> CoreStatus {
  match mihomo_path() {
    Ok(p) => CoreStatus {
      installed: true,
      version: CORE_VERSION.into(),
      path: p.to_string_lossy().to_string(),
    },
    Err(_) => CoreStatus {
      installed: false,
      version: String::new(),
      path: String::new(),
    },
  }
}

/// 下载并安装内置核心（zip 解出 mihomo.exe → %APPDATA%\p-spider\mihomo）
#[tauri::command]
pub async fn clash_core_install(
  app: tauri::AppHandle,
  proxy_url: Option<String>,
) -> Result<(), String> {
  use futures_util::StreamExt;
  use tokio::io::AsyncWriteExt;

  let client = sub_client(proxy_url.as_deref())?;
  let resp = client
    .get(CORE_URL)
    .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")
    .send()
    .await
    .map_err(|e| e.to_string())?;
  if !resp.status().is_success() {
    return Err(format!("下载内核失败：HTTP {}", resp.status().as_u16()));
  }

  std::fs::create_dir_all(core_dir()).map_err(|e| e.to_string())?;
  let tmp = std::env::temp_dir().join("p-spider-mihomo.zip");
  let total = resp.content_length().unwrap_or(0);
  let mut file = tokio::fs::File::create(&tmp)
    .await
    .map_err(|e| e.to_string())?;
  let mut downloaded: u64 = 0;
  let mut last = 0u64;
  let mut stream = resp.bytes_stream();
  while let Some(chunk) = stream.next().await {
    let c = chunk.map_err(|e| e.to_string())?;
    file.write_all(&c).await.map_err(|e| e.to_string())?;
    downloaded += c.len() as u64;
    if downloaded - last >= 262144 {
      let _ = app.emit_all(
        "clash-progress",
        serde_json::json!({ "phase": "download", "downloaded": downloaded, "total": total }),
      );
      last = downloaded;
    }
  }
  file.flush().await.map_err(|e| e.to_string())?;
  drop(file);

  let _ = app.emit_all(
    "clash-progress",
    serde_json::json!({ "phase": "extract" }),
  );
  let f = std::fs::File::open(&tmp).map_err(|e| e.to_string())?;
  let mut zip = zip::ZipArchive::new(f).map_err(|e| format!("打开内核压缩包失败：{e}"))?;
  let mut done = false;
  for i in 0..zip.len() {
    let mut zf = zip.by_index(i).map_err(|e| e.to_string())?;
    if zf.name().to_lowercase().ends_with(".exe") {
      let out = core_dir().join("mihomo.exe");
      let mut of = std::fs::File::create(&out).map_err(|e| e.to_string())?;
      std::io::copy(&mut zf, &mut of).map_err(|e| e.to_string())?;
      done = true;
      break;
    }
  }
  let _ = std::fs::remove_file(&tmp);
  if !done {
    return Err("内核压缩包里没找到 mihomo.exe".into());
  }
  let _ = app.emit_all("clash-progress", serde_json::json!({ "phase": "done" }));
  Ok(())
}

/// 显式查询主机是否有 A 记录。
/// Windows 的 getaddrinfo 在「本机没有 IPv6 且域名只有 AAAA 记录」时会直接
/// 返回 11001（不知道这样的主机），所以不能用 `ToSocketAddrs` 来判断，
/// 必须用 `GetAddrInfoW(AF_INET)` 显式查询。
#[cfg(windows)]
fn domain_has_ipv4(host: &str) -> Option<bool> {
  use std::sync::OnceLock;
  use windows_sys::Win32::Networking::WinSock::{
    FreeAddrInfoW, GetAddrInfoW, ADDRINFOW, AF_INET, SOCK_STREAM, WSAStartup, WSADATA,
  };

  static WSA: OnceLock<()> = OnceLock::new();
  WSA.get_or_init(|| unsafe {
    let mut data: WSADATA = std::mem::zeroed();
    let _ = WSAStartup(0x0202, &mut data);
  });

  let host_wide: Vec<u16> = host.encode_utf16().chain(std::iter::once(0)).collect();
  let mut hints: ADDRINFOW = unsafe { std::mem::zeroed() };
  hints.ai_family = AF_INET as i32;
  hints.ai_socktype = SOCK_STREAM as i32;
  let mut result: *mut ADDRINFOW = std::ptr::null_mut();
  let rc = unsafe { GetAddrInfoW(host_wide.as_ptr(), std::ptr::null(), &hints, &mut result) };
  if !result.is_null() {
    unsafe { FreeAddrInfoW(result) };
  }
  match rc {
    0 => Some(true),
    // 11001 WSAHOST_NOT_FOUND / 11004 WSANO_DATA：没有 A 记录
    11001 | 11004 => Some(false),
    // 临时解析失败等：无法判断，保守保留
    _ => None,
  }
}

#[cfg(not(windows))]
fn domain_has_ipv4(_host: &str) -> Option<bool> {
  None
}

/// 节点服务器是否「只能走 IPv6」：IPv6 字面量，或域名没有 A 记录（只有 AAAA）。
fn is_v6_only_server(server: &str, _port: u16, cache: &mut HashMap<String, bool>) -> bool {
  if let Some(hit) = cache.get(server) {
    return *hit;
  }
  let s = server
    .trim()
    .trim_matches('"')
    .trim_matches('\'')
    .trim_start_matches('[')
    .trim_end_matches(']');
  let v6_only = if s.parse::<Ipv6Addr>().is_ok() {
    true
  } else if s.parse::<Ipv4Addr>().is_ok() {
    false
  } else {
    // 域名：只有明确「没有 A 记录」才算 IPv6-only，查询失败保守保留
    domain_has_ipv4(s) == Some(false)
  };
  cache.insert(server.to_string(), v6_only);
  v6_only
}

/// 本机能否直接访问 IPv6。节点是直连的（不经过另一层代理），
/// 所以用两个 well-known v6 地址做一次短超时 TCP 探测。
fn ipv6_reachable() -> bool {
  const TARGETS: [&str; 2] = [
    "[2606:4700:4700::1111]:443",
    "[2001:4860:4860::8888]:443",
  ];
  TARGETS.iter().any(|t| match t.parse::<SocketAddr>() {
    Ok(addr) => TcpStream::connect_timeout(&addr, Duration::from_millis(700)).is_ok(),
    Err(_) => false,
  })
}

fn node_server_port(node: &serde_yaml::Value) -> Option<(String, u16)> {
  let map = node.as_mapping()?;
  let server = map
    .get(serde_yaml::Value::String("server".into()))?
    .as_str()?
    .to_string();
  let port = map
    .get(serde_yaml::Value::String("port".into()))
    .and_then(|v| {
      v.as_u64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
    })
    .unwrap_or(443) as u16;
  Some((server, port))
}

/// 过滤掉本机根本连不到的 IPv6-only 节点。
///
/// 很多订阅同时塞了 IPv4 和 IPv6 节点；公司网络或部分家宽没有 IPv6 时，
/// 这些节点在列表里永远是「超时」，还会被 AUTO 组反复选中重试。
/// 只有当订阅里确实存在 IPv6-only 节点、且本机探测不到 IPv6 时才过滤；
/// 有 IPv6 的机器保持原样。返回 (处理后的内容, 过滤数量)。
fn filter_unreachable_v6(body: &str) -> (String, usize) {
  let Ok(mut doc) = serde_yaml::from_str::<serde_yaml::Value>(body) else {
    return (body.to_string(), 0);
  };
  let Some(seq) = doc.get_mut("proxies").and_then(|v| v.as_sequence_mut()) else {
    return (body.to_string(), 0);
  };
  if seq.is_empty() {
    return (body.to_string(), 0);
  }

  let mut cache: HashMap<String, bool> = HashMap::new();
  let mut flags: Vec<bool> = Vec::with_capacity(seq.len());
  let mut v6_only = 0usize;
  for node in seq.iter() {
    let flag = node_server_port(node)
      .map(|(server, port)| is_v6_only_server(&server, port, &mut cache))
      .unwrap_or(false);
    if flag {
      v6_only += 1;
    }
    flags.push(flag);
  }
  if v6_only == 0 || ipv6_reachable() {
    return (body.to_string(), 0);
  }

  let before = seq.len();
  let mut i = 0usize;
  seq.retain(|_| {
    let keep = !flags[i];
    i += 1;
    keep
  });
  // 全被过滤说明判断异常，保留原样，避免把订阅变成空列表
  if seq.is_empty() {
    return (body.to_string(), 0);
  }
  let removed = before - seq.len();
  match serde_yaml::to_string(&doc) {
    Ok(text) => (text, removed),
    Err(_) => (body.to_string(), 0),
  }
}

// 新旧订阅分开识别，缓存中不重复保存带凭据的链接。
const SOURCE_PREFIX: &str = "# p-spider-source: ";

fn valid_nodes(body: &str) -> bool {
  let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(body) else { return false };
  doc.get("proxies").and_then(|v| v.as_sequence()).is_some_and(|list| {
    list.iter().any(|node| node_server_port(node).is_some()
      && node.get("name").and_then(|v| v.as_str()).is_some()
      && node.get("type").and_then(|v| v.as_str()).is_some())
  })
}

fn save_nodes(path: &std::path::Path, body: &str) -> Result<(), String> {
  let tmp = path.with_extension("yaml.tmp");
  std::fs::write(&tmp, body).and_then(|_| std::fs::rename(&tmp, path))
    .map_err(|_| "无法写入本地节点文件".to_string())
}

fn child_port() -> Option<u16> {
  let mut slot = CHILD.lock().ok()?;
  let (child, port) = slot.as_mut()?;
  match child.try_wait() {
    Ok(None) => Some(*port),
    Ok(Some(_)) => { *slot = None; None }
    Err(_) => None,
  }
}

fn listening(port: u16) -> bool {
  let addr = SocketAddr::from(([127, 0, 0, 1], port));
  TcpStream::connect_timeout(&addr, Duration::from_millis(150)).is_ok()
}

// active.yaml 是本次运行的候选配置。sub.yaml 只在新内核确认就绪后更新。
async fn launch(port: u16, body: &str) -> Result<(), String> {
  let exe = mihomo_path()?;
  let dir = clash_dir();
  std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
  let cfg = write_config(port)?;
  save_nodes(&dir.join("active.yaml"), body)?;
  kill();
  for p in [port, CONTROLLER_PORT] {
    if port_in_use(p) { return Err(format!("本地端口 {p} 已被占用")); }
  }
  let mut cmd = Command::new(&exe);
  cmd
    .arg("-d")
    .arg(&dir)
    .arg("-f")
    .arg(&cfg)
    .stdout(Stdio::null())
    .stderr(Stdio::null());
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
  }

  let child = cmd
    .spawn()
    .map_err(|e| format!("启动内置代理失败：{e}"))?;
  #[cfg(windows)]
  job::assign(child.id());
  *CHILD.lock().map_err(|_| "无法记录内核状态")? = Some((child, port));
  let ready = tokio::time::timeout(Duration::from_secs(8), async {
    loop {
      if child_port().is_none() { return false; }
      if listening(port) {
        if let Ok(group) = clash_proxies().await {
          if group.get("all").and_then(|v| v.as_array()).is_some_and(|all| {
            all.iter().filter_map(|n| n.as_str()).any(|n| !matches!(n, "AUTO" | "DIRECT" | "REJECT"))
          }) { return true; }
        }
      }
      tokio::time::sleep(Duration::from_millis(120)).await;
    }
  }).await;
  if matches!(ready, Ok(true)) { return Ok(()); }
  kill();
  Err("内核启动失败或未加载到可用节点".into())
}

async fn refresh_nodes(sub: &str, proxy: Option<&str>)
  -> Result<(String, Option<SubscriptionInfo>, usize), String>
{
  let (body, info) = fetch_subscription(sub, proxy).await?;
  if !valid_nodes(&body) { return Err("订阅未返回有效的 Clash 节点".into()); }
  // 域名检查可能被本机 DNS 阻塞，超时则保留原始节点。
  let input = body.clone();
  let filtered = tokio::time::timeout(Duration::from_secs(3),
    tokio::task::spawn_blocking(move || filter_unreachable_v6(&input))).await;
  let (body, count) = filtered.ok().and_then(Result::ok).unwrap_or((body, 0));
  Ok((body, info, count))
}

#[tauri::command]
pub async fn clash_start(
  subscription_url: String,
  mixed_port: Option<u16>,
  proxy_url: Option<String>,
  startup: Option<bool>,
) -> Result<ClashStatus, String> {
  let _guard = OPERATION.lock().await;
  let sub = subscription_url.trim();
  if sub.is_empty() { return Err("订阅链接为空".into()); }
  let port = mixed_port.unwrap_or(DEFAULT_MIXED_PORT);
  if port == CONTROLLER_PORT { return Err("本地端口与内核控制端口冲突".into()); }
  mihomo_path()?;
  let cache = clash_dir().join("sub.yaml");
  let tag = format!("{SOURCE_PREFIX}{:x}", Sha256::digest(sub.as_bytes()));
  let mut saved = std::fs::read_to_string(&cache).ok().filter(|s| valid_nodes(s));
  // 旧版只有一份未标记的 sub.yaml。仅允许随原有的启用设置启动时接管一次。
  if startup == Some(true) {
    if let Some(old) = saved.as_ref().filter(|s| !s.starts_with(SOURCE_PREFIX)) {
      let tagged = format!("{tag}\n{old}");
      save_nodes(&cache, &tagged)?;
      saved = Some(tagged);
    }
  }
  let previous = child_port().filter(|p| listening(*p));
  let mut status = ClashStatus {
    running: true, mixed_port: port, controller: format!("127.0.0.1:{CONTROLLER_PORT}"),
    subscription: None, filtered_v6: 0, warning: None,
  };
  // 拉取、校验阶段不停止运行中的代理，也不修改旧节点。
  let result = match refresh_nodes(sub, proxy_url.as_deref()).await {
    Ok((body, info, count)) => {
      let candidate = format!("{tag}\n{body}");
      if previous == Some(port) && saved.as_ref() == Some(&candidate)
        && std::fs::read_to_string(clash_dir().join("active.yaml")).ok().as_ref() == Some(&candidate) {
        status.subscription = info;
        status.filtered_v6 = count;
        return Ok(status);
      }
      match launch(port, &candidate).await {
        Ok(()) => {
          status.subscription = info;
          status.filtered_v6 = count;
          status.warning = save_nodes(&cache, &candidate).err();
          return Ok(status);
        }
        Err(error) => error,
      }
    }
    Err(error) => error,
  };
  if child_port().is_some_and(listening) {
    return Err(format!("{result}，原代理继续运行"));
  }
  if let Some(backup) = saved.filter(|s| s.lines().next() == Some(tag.as_str()) || previous.is_some()) {
    let fallback = previous.unwrap_or(port);
    launch(fallback, &backup).await.map_err(|e| format!("{result}，恢复原代理失败：{e}"))?;
    status.mixed_port = fallback;
    status.warning = Some(format!("{result}，已使用上次保存的节点"));
    return Ok(status);
  }
  Err(result)
}

#[tauri::command]
pub async fn clash_stop() -> Result<(), String> {
  let _guard = OPERATION.lock().await;
  kill();
  Ok(())
}

#[tauri::command]
pub fn clash_status() -> Result<ClashStatus, String> {
  let port = child_port();
  Ok(ClashStatus {
    running: port.is_some_and(listening),
    mixed_port: port.unwrap_or(DEFAULT_MIXED_PORT),
    controller: format!("127.0.0.1:{CONTROLLER_PORT}"),
    subscription: None,
    filtered_v6: 0,
    warning: None,
  })
}

/// PROXY 组的节点列表与当前选择（`{ all: [...], now: "..." }`）
#[tauri::command]
pub async fn clash_proxies() -> Result<serde_json::Value, String> {
  let url = format!("http://127.0.0.1:{CONTROLLER_PORT}/proxies/PROXY");
  let resp = controller_client()?
    .get(&url)
    .send()
    .await
    .map_err(|e| format!("读取节点失败：{e}"))?;
  resp
    .json::<serde_json::Value>()
    .await
    .map_err(|e| e.to_string())
}

/// 测速结果：delay=-1 表示超时/失败
#[derive(Serialize)]
pub struct NodeDelay {
  name: String,
  delay: i64,
}

/// 对指定节点测延迟，给前端节点下拉显示 ms。
/// 订阅节点来自 proxy-provider，`/proxies/<name>/delay` 对它们会 404；
/// 所以先触发 provider 健康检查，再从 history 里读各节点延迟。
#[tauri::command]
pub async fn clash_test_delays(names: Vec<String>) -> Result<Vec<NodeDelay>, String> {
  // 健康检查是同步的（节点多时可能超过普通 client 的 5 秒超时）
  let client = reqwest::Client::builder()
    .no_proxy()
    .timeout(Duration::from_secs(30))
    .build()
    .map_err(|e| e.to_string())?;
  let base = format!("http://127.0.0.1:{CONTROLLER_PORT}");
  let wanted: HashSet<String> = names.iter().cloned().collect();
  let mut delays: HashMap<String, i64> = HashMap::new();

  // 1) 触发所有 provider 的健康检查（等待完成，拿到新结果）
  let prov_url = format!("{base}/providers/proxies");
  let first: serde_json::Value = client
    .get(&prov_url)
    .send()
    .await
    .map_err(|e| format!("读取代理组失败：{e}"))?
    .json()
    .await
    .unwrap_or_default();
  if let Some(providers) = first.get("providers").and_then(|v| v.as_object()) {
    for pname in providers.keys() {
      let enc = utf8_percent_encode(pname, NON_ALPHANUMERIC).to_string();
      let hc = format!("{base}/providers/proxies/{enc}/healthcheck");
      let _ = client.get(&hc).send().await;
    }
  }

  // 2) 从 provider 的 proxies[].history 读延迟
  let second: serde_json::Value = client
    .get(&prov_url)
    .send()
    .await
    .map_err(|e| format!("读取节点延迟失败：{e}"))?
    .json()
    .await
    .unwrap_or_default();
  if let Some(providers) = second.get("providers").and_then(|v| v.as_object()) {
    for pv in providers.values() {
      let Some(list) = pv.get("proxies").and_then(|v| v.as_array()) else {
        continue;
      };
      for p in list {
        let Some(name) = p.get("name").and_then(|v| v.as_str()) else {
          continue;
        };
        if !wanted.contains(name) {
          continue;
        }
        let delay = p
          .get("history")
          .and_then(|v| v.as_array())
          .and_then(|a| a.last())
          .and_then(|h| h.get("delay"))
          .and_then(|d| d.as_i64())
          .unwrap_or(-1);
        delays.insert(name.to_string(), if delay > 0 { delay } else { -1 });
      }
    }
  }

  // 3) 其它（如 AUTO 组）退回单节点测速
  for name in &names {
    if delays.contains_key(name) {
      continue;
    }
    let enc = utf8_percent_encode(name, NON_ALPHANUMERIC).to_string();
    let url = format!("{base}/proxies/{enc}/delay");
    let delay = match client
      .get(&url)
      .query(&[
        ("timeout", "3000"),
        ("url", "https://www.gstatic.com/generate_204"),
      ])
      .send()
      .await
    {
      Ok(resp) => resp
        .json::<serde_json::Value>()
        .await
        .ok()
        .and_then(|v| v.get("delay").and_then(|d| d.as_i64()))
        .unwrap_or(-1),
      Err(_) => -1,
    };
    delays.insert(name.clone(), if delay > 0 { delay } else { -1 });
  }

  Ok(names
    .into_iter()
    .map(|name| {
      let delay = *delays.get(&name).unwrap_or(&-1);
      NodeDelay { name, delay }
    })
    .collect())
}

/// 切换 PROXY 组当前节点
#[tauri::command]
pub async fn clash_select(name: String) -> Result<(), String> {
  let url = format!("http://127.0.0.1:{CONTROLLER_PORT}/proxies/PROXY");
  controller_client()?
    .put(&url)
    .json(&serde_json::json!({ "name": name }))
    .send()
    .await
    .map_err(|e| format!("切换节点失败：{e}"))?;
  Ok(())
}

/// 清理上次异常退出残留的自家 mihomo（按 sidecar 完整路径精确匹配，不误杀外部同名进程）。
#[cfg(windows)]
pub fn kill_orphans() {
  use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
  use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
    TH32CS_SNAPPROCESS,
  };
  use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, TerminateProcess,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
  };

  let Ok(exe) = mihomo_path() else {
    return;
  };
  let target = exe.to_string_lossy().to_lowercase();

  unsafe {
    let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if snap == INVALID_HANDLE_VALUE {
      return;
    }
    let mut entry: PROCESSENTRY32W = std::mem::zeroed();
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    if Process32FirstW(snap, &mut entry) != 0 {
      loop {
        let name: String = entry
          .szExeFile
          .iter()
          .take_while(|&&c| c != 0)
          .map(|&c| c as u8 as char)
          .collect();
        if name.eq_ignore_ascii_case("mihomo.exe") {
          let proc = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
            0,
            entry.th32ProcessID,
          );
          if proc != 0 {
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            if QueryFullProcessImageNameW(proc, 0, buf.as_mut_ptr(), &mut len) != 0 {
              let path = String::from_utf16_lossy(&buf[..len as usize]).to_lowercase();
              if path == target {
                let _ = TerminateProcess(proc, 0);
              }
            }
            let _ = CloseHandle(proc);
          }
        }
        if Process32NextW(snap, &mut entry) == 0 {
          break;
        }
      }
    }
    let _ = CloseHandle(snap);
  }
}

/// 清理上次异常退出（崩溃/强杀）遗留的 aria2c 子进程。
///
/// aria2 是前端通过 sidecar 启动的，但没有「父进程退出就自杀」的约束。
/// 崩溃后会残留一个 aria2 继续占着 RPC 端口，下次启动的 aria2 绑定失败，
/// 任务 GID 也会全部对不上（表现为无限 `GID not found` 轮询）。
/// 只杀与应用同目录的 aria2c.exe，避免误伤用户自己的 aria2。
#[cfg(windows)]
pub fn kill_aria2_orphans() {
  use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
  use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
    TH32CS_SNAPPROCESS,
  };
  use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, TerminateProcess,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
  };

  let Ok(exe) = std::env::current_exe() else {
    return;
  };
  let Some(dir) = exe.parent() else {
    return;
  };
  let target = dir.join("aria2c.exe").to_string_lossy().to_lowercase();

  unsafe {
    let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if snap == INVALID_HANDLE_VALUE {
      return;
    }
    let mut entry: PROCESSENTRY32W = std::mem::zeroed();
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    if Process32FirstW(snap, &mut entry) != 0 {
      loop {
        let name: String = entry
          .szExeFile
          .iter()
          .take_while(|&&c| c != 0)
          .map(|&c| c as u8 as char)
          .collect();
        if name.eq_ignore_ascii_case("aria2c.exe") {
          let proc = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
            0,
            entry.th32ProcessID,
          );
          if proc != 0 {
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            if QueryFullProcessImageNameW(proc, 0, buf.as_mut_ptr(), &mut len) != 0 {
              let path = String::from_utf16_lossy(&buf[..len as usize]).to_lowercase();
              if path == target {
                let _ = TerminateProcess(proc, 0);
              }
            }
            let _ = CloseHandle(proc);
          }
        }
        if Process32NextW(snap, &mut entry) == 0 {
          break;
        }
      }
    }
    let _ = CloseHandle(snap);
  }
}

#[cfg(not(windows))]
pub fn kill_aria2_orphans() {}
