mod dsh;
mod mcp;
pub use dsh::Profile as DshProfile;
use mcp::Bridge;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::{
    io::{BufRead, BufReader, Write},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, &'static str>;
const IO: &str = "Codex 连接已断开，请重新发送。";
const INCOMPATIBLE: &str = "当前 Codex 不支持隔离对话，请更新 Codex 桌面版。";
const LOGIN: &str = "请先在本机 Codex 登录 ChatGPT。";
const STOP: &str = "已停止";
const TIMEOUT: &str = "Codex 响应超时，请检查网络后重试。";

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Codex,
    Dsh,
}

const MODEL_UNAVAILABLE: &str = "Codex 模型或推理强度不可用，请重新选择。";

#[derive(Deserialize)]
pub struct Choice {
    model: String,
    effort: String,
}

#[derive(Serialize)]
pub struct Model {
    model: String,
    name: String,
    efforts: Vec<String>,
}

impl Model {
    fn from_entry(entry: &Value) -> Option<Self> {
        if entry["hidden"] == true {
            return None;
        }
        let id = entry["model"].as_str()?.trim();
        if id.is_empty() {
            return None;
        }
        let efforts: Vec<_> = entry["supportedReasoningEfforts"]
            .as_array()?
            .iter()
            .filter_map(|option| option["reasoningEffort"].as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        if efforts.is_empty() {
            return None;
        }
        Some(Self {
            model: id.to_owned(),
            name: entry["displayName"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(id)
                .to_owned(),
            efforts,
        })
    }

    fn supports(&self, choice: &Choice) -> bool {
        self.model == choice.model && self.efforts.contains(&choice.effort)
    }
}

struct Peer {
    child: Child,
    lines: mpsc::Receiver<String>,
}

struct Client {
    peer: Peer,
    bridge: Option<Bridge>,
    thread: String,
    seq: u64,
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.child.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn error_hint(error: &Value) -> &'static str {
    let s = error.to_string().to_lowercase();
    if s.contains("401") || s.contains("unauthorized") || s.contains("authrequired") {
        LOGIN
    } else if s.contains("limit") || s.contains("quota") || s.contains("429") {
        "Codex 额度或请求频率受限，请稍后再试。"
    } else if s.contains("network") || s.contains("connect") || s.contains("stream") {
        "Codex 网络连接失败，请检查本机网络。"
    } else {
        "Codex 未能完成回复，请重新发送。"
    }
}

impl Peer {
    fn spawn(mut command: Command, spawn_error: &'static str) -> Result<Self> {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = command.spawn().map_err(|_| spawn_error)?;
        let out = child.stdout.take().ok_or(IO)?;
        let (tx, lines) = mpsc::sync_channel(128);
        let peer = Self { child, lines };
        std::thread::Builder::new()
            .name("assistant-stdout".into())
            .spawn(move || {
                for line in BufReader::new(out)
                    .lines()
                    .map_while(std::result::Result::ok)
                {
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            })
            .map_err(|_| IO)?;
        Ok(peer)
    }

    fn write(&mut self, msg: Value) -> Result<()> {
        let pipe = self.child.stdin.as_mut().ok_or(IO)?;
        writeln!(pipe, "{msg}")
            .and_then(|_| pipe.flush())
            .map_err(|_| IO)
    }

    fn read(&self, stop: &AtomicBool, deadline: Instant) -> Result<Value> {
        loop {
            if stop.load(Ordering::Acquire) {
                return Err(STOP);
            }
            if Instant::now() >= deadline {
                return Err(TIMEOUT);
            }
            match self.lines.recv_timeout(Duration::from_millis(100)) {
                Ok(line) => {
                    if let Ok(value) = serde_json::from_str(&line) {
                        return Ok(value);
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err(IO),
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
            }
        }
    }
}

impl Client {
    fn connect(stop: &AtomicBool) -> Result<Self> {
        let exe = crate::assistant::codex_executable()
            .ok_or("未找到 Codex，请安装或更新 Codex 桌面版。")?;
        let mut command = Command::new(exe);
        command
            .args([
                "app-server",
                "--stdio",
                "-c",
                "features.apps=false",
                "-c",
                "features.plugins=false",
                "-c",
                "features.hooks=false",
                "-c",
                "features.shell_tool=false",
                "-c",
                "web_search=\"disabled\"",
            ])
            .current_dir(std::env::temp_dir());
        let mut c = Self {
            peer: Peer::spawn(command, "无法启动 Codex，请检查桌面版安装。")?,
            bridge: None,
            thread: String::new(),
            seq: 0,
        };
        c.rpc("initialize",json!({
            "clientInfo":{"name":"p_spider","title":"P-Spider","version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":true,"requestAttestation":false}
        }),stop)?;
        c.peer.write(json!({"method":"initialized","params":{}}))?;
        let account = c.rpc("account/read", json!({"refreshToken":false}), stop)?;
        if account["account"]["type"] != "chatgpt" {
            return Err(LOGIN);
        }
        Ok(c)
    }

    fn models(&mut self, stop: &AtomicBool) -> Result<Vec<Model>> {
        let mut cursor = Value::Null;
        let mut models = Vec::new();
        for _ in 0..20 {
            let result = self.rpc(
                "model/list",
                json!({"includeHidden":false,"limit":100,"cursor":cursor}),
                stop,
            )?;
            for item in result["data"].as_array().ok_or(INCOMPATIBLE)? {
                if let Some(model) = Model::from_entry(item) {
                    if !models.iter().any(|m: &Model| m.model == model.model) {
                        models.push(model);
                    }
                }
            }
            cursor = result["nextCursor"].clone();
            if cursor.is_null() {
                return if models.is_empty() {
                    Err(MODEL_UNAVAILABLE)
                } else {
                    Ok(models)
                };
            }
        }
        Err(INCOMPATIBLE)
    }

    fn prepare(&mut self, choice: &Choice, stop: &AtomicBool) -> Result<()> {
        // Never rely on the desktop default if a model disappears or the account changes.
        if !self.models(stop)?.iter().any(|m| m.supports(choice)) {
            return Err(MODEL_UNAVAILABLE);
        }
        if !self.thread.is_empty() {
            return Ok(());
        }
        let (instructions, tools) = if let Some(bridge) = &self.bridge {
            (mcp::INSTRUCTIONS, bridge.tools.clone())
        } else {
            (
                "仅聊天。没有应用访问权限。不要索取凭据，也不能操作文件、访问图片或执行命令。",
                vec![],
            )
        };
        let ready = self.rpc(
            "thread/start",
            json!({
                "model":choice.model,"allowProviderModelFallback":false,
                "ephemeral":true,"isolatedDynamicTools":true,"environments":[],
                "baseInstructions":"你是 P-Spider 应用内的助手。请用用户的语言简明回答。",
                "developerInstructions":instructions,
                "dynamicTools":tools,
            }),
            stop,
        )?;
        if ready["isolatedDynamicTools"] != true || ready["thread"]["ephemeral"] != true {
            return Err(INCOMPATIBLE);
        }
        if ready["model"] != choice.model {
            return Err(MODEL_UNAVAILABLE);
        }
        self.thread = ready["thread"]["id"].as_str().ok_or(IO)?.into();
        Ok(())
    }

    fn rpc(&mut self, method: &str, params: Value, stop: &AtomicBool) -> Result<Value> {
        self.seq += 1;
        self.peer
            .write(json!({"id":self.seq,"method":method,"params":params}))?;
        let deadline = Instant::now() + Duration::from_secs(40);
        loop {
            let msg = self.peer.read(stop, deadline)?;
            if msg.get("method").is_some() {
                self.reject(&msg)?;
            } else if msg["id"] == self.seq {
                if let Some(err) = msg.get("error") {
                    return Err(if method == "thread/start" && err["code"] == -32600 {
                        INCOMPATIBLE
                    } else {
                        error_hint(err)
                    });
                }
                return Ok(msg["result"].clone());
            }
        }
    }

    fn reject(&mut self, msg: &Value) -> Result<()> {
        if msg.get("id").is_none() {
            return Ok(());
        }
        self.peer
            .write(json!({"id":msg["id"],"error":{"code":-32601,"message":"Unsupported request"}}))
    }

    fn turn(
        &mut self,
        text: &str,
        choice: &Choice,
        stop: &AtomicBool,
        mut emit: impl FnMut(&str),
        on_tool: impl Fn(&str),
    ) -> Result<String> {
        if stop.load(Ordering::Acquire) {
            return Err(STOP);
        }
        self.prepare(choice, stop)?;
        let result = self.rpc(
            "turn/start",
            json!({"threadId":self.thread,
          "input":[{"type":"text","text":text,"text_elements":[]}],"model":choice.model,"effort":choice.effort}),
            stop,
        )?;
        let id = result["turn"]["id"].as_str().ok_or(IO)?;
        let deadline = Instant::now() + Duration::from_secs(180);
        let mut output = String::new();
        let mut last = String::new();
        loop {
            let msg = self.peer.read(stop, deadline)?;
            if msg.get("id").is_some() {
                if msg.get("method").is_some() {
                    if let Some(bridge) = self.bridge.as_mut() {
                        let reply = bridge.respond(&msg, &self.thread, id, stop, &on_tool)?;
                        self.peer.write(reply)?;
                    } else {
                        self.reject(&msg)?;
                    }
                }
                continue;
            }
            let p = &msg["params"];
            if p["threadId"] != self.thread {
                continue;
            }
            match msg["method"].as_str() {
                Some("item/agentMessage/delta") if p["turnId"] == id => {
                    let item = p["itemId"].as_str().ok_or(IO)?;
                    let delta = p["delta"].as_str().ok_or(IO)?;
                    if !last.is_empty() && item != last {
                        output.push_str("\n\n");
                        emit("\n\n");
                    }
                    last = item.to_owned();
                    output.push_str(delta);
                    emit(delta);
                }
                Some("item/completed")
                    if p["turnId"] == id
                        && p["item"]["type"] == "agentMessage"
                        && p["item"]["id"] != last =>
                {
                    if !output.is_empty() {
                        output.push_str("\n\n");
                        emit("\n\n");
                    }
                    last = p["item"]["id"].as_str().ok_or(IO)?.into();
                    let text = p["item"]["text"].as_str().ok_or(IO)?;
                    output.push_str(text);
                    emit(text);
                }
                Some("turn/completed") if p["turn"]["id"] == id => {
                    return match p["turn"]["status"].as_str() {
                        Some("completed") if !output.is_empty() => Ok(output),
                        Some("interrupted") => Err(STOP),
                        _ => Err(error_hint(&p["turn"]["error"])),
                    };
                }
                _ => {}
            }
        }
    }
}

enum Connection {
    Codex(Client),
    Dsh(dsh::Session),
}
static CLIENT: Mutex<Option<(String, Connection)>> = Mutex::new(None);
static ACTIVE: Mutex<Option<(String, Arc<AtomicBool>)>> = Mutex::new(None);

fn run(
    session: String,
    text: String,
    provider: Provider,
    choice: Option<Choice>,
    dsh_profile: DshProfile,
    app_dir: Option<PathBuf>,
    emit: impl FnMut(&str),
    on_tool: impl Fn(&str),
) -> Result<String> {
    let mut slot = CLIENT.lock().map_err(|_| IO)?;
    let stop = Arc::new(AtomicBool::new(false));
    *ACTIVE.lock().map_err(|_| IO)? = Some((session.clone(), stop.clone()));
    let result = (|| {
        let previous = slot
            .take()
            .filter(|(id, _)| id == &session)
            .map(|(_, client)| client);
        let (connection, answer) = match provider {
            Provider::Codex => {
                let choice = choice.ok_or(MODEL_UNAVAILABLE)?;
                let mut client = match previous {
                    Some(Connection::Codex(c)) if c.bridge.is_some() == app_dir.is_some() => c,
                    _ => Client::connect(&stop)?,
                };
                if let Some(dir) = app_dir {
                    if let Some(bridge) = &client.bridge {
                        bridge.check_access()?;
                    } else {
                        client.bridge = Some(Bridge::start(&dir, &stop)?);
                    }
                }
                let answer = client.turn(&text, &choice, &stop, emit, on_tool)?;
                (Connection::Codex(client), answer)
            }
            Provider::Dsh => {
                let mut client = match previous {
                    Some(Connection::Dsh(c)) if c.matches(dsh_profile, app_dir.as_deref())? => c,
                    _ => dsh::Session::connect(dsh_profile, app_dir.as_deref(), &stop)?,
                };
                let answer = client.prompt(&text, &stop, emit)?;
                (Connection::Dsh(client), answer)
            }
        };
        *slot = Some((session, connection));
        Ok(answer)
    })();
    ACTIVE.lock().map_err(|_| IO)?.take();
    result
}

#[tauri::command]
pub async fn codex_models(window: tauri::Window) -> Result<Vec<Model>> {
    if window.label() != "main" {
        return Err(INCOMPATIBLE);
    }
    tauri::async_runtime::spawn_blocking(|| {
        let stop = AtomicBool::new(false);
        Client::connect(&stop)?.models(&stop)
    })
    .await
    .map_err(|_| IO)?
}

#[tauri::command]
pub async fn assistant_send(
    app: tauri::AppHandle,
    mcp: Option<bool>,
    window: tauri::Window,
    session_id: String,
    request_id: String,
    text: String,
    provider: Provider,
    choice: Option<Choice>,
    dsh_profile: Option<DshProfile>,
) -> Result<String> {
    if window.label() != "main"
        || text.trim().is_empty()
        || text.len() > 65536
        || request_id.len() > 64
        || !request_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err("请输入不超过 64 KB 的消息。");
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dir = if mcp == Some(true) {
            Some(app.path_resolver().app_data_dir().ok_or(IO)?)
        } else {
            None
        };
        let name = format!("assistant-delta-{request_id}");
        run(
            session_id,
            text,
            provider,
            choice,
            dsh_profile.unwrap_or_default(),
            dir,
            |delta| {
                let _ = window.emit(&name, delta);
            },
            |tool| {
                let _ = window.emit(&name, json!({"tool":tool}));
            },
        )
    })
    .await
    .map_err(|_| IO)?
}

fn cancel(id: Option<&str>) {
    if let Ok(active) = ACTIVE.lock() {
        if let Some((sid, stop)) = active.as_ref() {
            if id.is_none_or(|id| id == sid) {
                stop.store(true, Ordering::Release)
            }
        }
    }
}
#[tauri::command]
pub async fn assistant_close(session_id: String) {
    cancel(Some(&session_id));
    let _ = tauri::async_runtime::spawn_blocking(move || {
        if let Ok(mut slot) = CLIENT.lock() {
            if slot.as_ref().is_some_and(|(id, _)| id == &session_id) {
                slot.take();
            }
        }
    })
    .await;
}
pub fn shutdown() {
    cancel(None);
    if let Ok(mut slot) = CLIENT.try_lock() {
        slot.take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hides_raw_errors() {
        assert_eq!(error_hint(&json!({"message":"unauthorized secret"})), LOGIN);
    }

    #[test]
    fn validate_choices() {
        let mut entry =
            json!({"model":"gpt-6.2-sol","supportedReasoningEfforts":[{"reasoningEffort":"low"}]});
        let m = Model::from_entry(&entry).unwrap();
        let mut choice = Choice {
            model: "gpt-6.2-sol".into(),
            effort: "low".into(),
        };
        assert!(m.supports(&choice));
        choice.effort = "persistent".into();
        assert!(!m.supports(&choice));
        choice.model = "gpt-6.3-astra".into();
        choice.effort = "low".into();
        assert!(!m.supports(&choice));
        entry["hidden"] = json!(true);
        assert!(Model::from_entry(&entry).is_none());
    }

    #[test]
    #[ignore = "requires local Codex login, no model turn"]
    fn live_sol_handshake() {
        let stop = AtomicBool::new(false);
        let mut client = Client::connect(&stop).unwrap();
        client
            .prepare(
                &Choice {
                    model: "gpt-6.2-sol".into(),
                    effort: "low".into(),
                },
                &stop,
            )
            .unwrap();
        assert!(!client.thread.is_empty());
    }

    #[test]
    #[ignore = "one explicitly requested live Codex turn"]
    fn live_smoke() {
        let mut streamed = String::new();
        let result = run(
            "fixture".into(),
            "只回复 P-SPIDER-OK，不要调用工具。".into(),
            Provider::Codex,
            Some(Choice {
                model: "gpt-6.2-sol".into(),
                effort: "low".into(),
            }),
            DshProfile::default(),
            None,
            |s| streamed.push_str(s),
            |_| {},
        );
        shutdown();
        let text = result.unwrap();
        assert_eq!(streamed, text);
        assert!(text.trim() == "P-SPIDER-OK", "unexpected reply");
        println!("verified streamed reply P-SPIDER-OK");
    }
}
