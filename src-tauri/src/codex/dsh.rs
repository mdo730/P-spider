#[cfg(windows)]
mod job;
mod profile;

use super::{
    json, mcp, AtomicBool, Command, Duration, Instant, Ordering, Peer, Result, Value, IO, STOP,
    TIMEOUT,
};
use profile::Ark;
pub use profile::Profile;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

const START_FAILED: &str = "DSH 启动失败，请检查本机安装。";
const HANDSHAKE_FAILED: &str = "DSH ACP 握手失败，请检查本机 ACP 配置。";
const SESSION_FAILED: &str = "DSH 无法建立 ACP 会话，请检查本机配置和登录状态。";
const MODEL_MISMATCH: &str = "DSH 未选中桌面的 ARK 模型，请检查 DSH 桌面模型设置。";
const NO_REPLY: &str = "DSH 模型未返回回复，请检查本机模型设置。";

pub(super) struct Session {
    // Terminate the child tree and reap the peer before removing either temporary directory.
    #[cfg(windows)]
    _job: job::Job,
    peer: Peer,
    id: String,
    seq: u64,
    directory: Option<PathBuf>,
    _workspace: TempDir,
    ark: Option<Ark>,
}

impl Session {
    pub fn matches(&self, profile: Profile, app: Option<&Path>) -> Result<bool> {
        Ok(self.ark.is_some() == (profile == Profile::Ark)
            && self.directory == app.map(mcp::inbox).transpose()?)
    }

    pub fn connect(profile: Profile, app: Option<&Path>, stop: &AtomicBool) -> Result<Self> {
        if stop.load(Ordering::Acquire) {
            return Err(STOP);
        }
        let mut command = crate::assistant::dsh_command().ok_or("DSH 未安装或不在 PATH 中。")?;
        command.args(["--profile", "acp"]);
        let ark = match profile {
            Profile::Acp => None,
            Profile::Ark => Some(Ark::configure(&mut command)?),
        };
        Self::start(command, ark, app, stop)
    }

    fn start(
        mut command: Command,
        ark: Option<Ark>,
        app: Option<&Path>,
        stop: &AtomicBool,
    ) -> Result<Self> {
        let workspace = tempfile::Builder::new()
            .prefix("p-spider-dsh-work-")
            .tempdir()
            .map_err(|_| START_FAILED)?;
        let cwd = workspace.path();
        command
            .current_dir(cwd)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH");
        let directory = app.map(mcp::inbox).transpose()?;
        let servers = if let (Some(root), Some(dir)) = (app, &directory) {
            let node = crate::assistant::node_executable()
                .ok_or("P-Spider MCP 需要 Node.js 20 或更高版本。")?;
            vec![
                json!({"name":"p-spider","command":node,"args":[mcp::runtime(root)?,dir],"env":[]}),
            ]
        } else {
            Vec::new()
        };
        if stop.load(Ordering::Acquire) {
            return Err(STOP);
        }
        let peer = Peer::spawn(command, START_FAILED).map_err(|_| START_FAILED)?;
        #[cfg(windows)]
        let job = job::Job::attach(&peer.child).map_err(|_| START_FAILED)?;
        let mut session = Self {
            #[cfg(windows)]
            _job: job,
            peer,
            id: String::new(),
            seq: 0,
            directory,
            _workspace: workspace,
            ark,
        };

        let init = session
            .rpc(
                "initialize",
                json!({
                    "protocolVersion":1,
                    "clientCapabilities":{},
                    "clientInfo":{"name":"p-spider","version":env!("CARGO_PKG_VERSION")}
                }),
                stop,
                |_| {},
            )
            .map_err(|error| {
                stage_error(
                    error,
                    HANDSHAKE_FAILED,
                    "DSH ACP 握手超时，请检查本机安装。",
                )
            })?;
        if init["protocolVersion"] != 1 {
            return Err("DSH 不支持 ACP v1。");
        }
        let ready = session
            .rpc(
                "session/new",
                json!({"cwd":session._workspace.path(),"mcpServers":servers}),
                stop,
                |_| {},
            )
            .map_err(|error| {
                stage_error(error, SESSION_FAILED, "DSH 建立 ACP 会话超时，请稍后重试。")
            })?;
        session.id = ready["sessionId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or(SESSION_FAILED)?
            .to_owned();
        if session
            .ark
            .as_ref()
            .is_some_and(|ark| !ark.matches_model(&ready))
        {
            return Err(MODEL_MISMATCH);
        }
        Ok(session)
    }

    fn rpc(
        &mut self,
        method: &str,
        params: Value,
        stop: &AtomicBool,
        mut emit: impl FnMut(&str),
    ) -> Result<Value> {
        if stop.load(Ordering::Acquire) {
            return Err(STOP);
        }
        self.seq += 1;
        self.peer
            .write(json!({"jsonrpc":"2.0","id":self.seq,"method":method,"params":params}))?;
        let deadline =
            Instant::now() + Duration::from_secs(if method == "session/prompt" { 180 } else { 40 });
        loop {
            let msg = self.peer.read(stop, deadline)?;
            if let Some(name) = msg["method"].as_str() {
                if let Some(id) = msg.get("id") {
                    let reply = if name == "session/request_permission" {
                        json!({"jsonrpc":"2.0","id":id,"result":{"outcome":{"outcome":"cancelled"}}})
                    } else {
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unsupported request"}})
                    };
                    self.peer.write(reply)?;
                } else if name == "session/update"
                    && method == "session/prompt"
                    && msg["params"]["sessionId"] == self.id
                {
                    let update = &msg["params"]["update"];
                    if update["sessionUpdate"] == "agent_message_chunk"
                        && update["content"]["type"] == "text"
                    {
                        if let Some(text) = update["content"]["text"].as_str() {
                            emit(text);
                        }
                    }
                }
            } else if msg["id"] == self.seq {
                return msg
                    .get("result")
                    .filter(|result| result.is_object() && msg.get("error").is_none())
                    .cloned()
                    .ok_or(IO);
            }
        }
    }

    pub fn prompt(
        &mut self,
        text: &str,
        stop: &AtomicBool,
        mut emit: impl FnMut(&str),
    ) -> Result<String> {
        let failed = if self.ark.is_some() {
            "DSH ARK 模型请求失败，请检查桌面模型、凭据和网络。"
        } else {
            "DSH ACP 模型请求失败，请检查本机模型设置，或选择「桌面 ARK」。"
        };
        let mut answer = String::new();
        let mut prompt = vec![];
        if self.seq == 2 {
            let instruction = if self.directory.is_some() {
                mcp::INSTRUCTIONS
            } else {
                "仅聊天，未授权访问 P-Spider。不要请求账号凭据。"
            };
            prompt.push(json!({"type":"text","text":format!("{instruction} 图片位置仅为文字引用，不要打开或下载图片。")}));
        }
        prompt.push(json!({"type":"text","text":text}));
        let result = self
            .rpc(
                "session/prompt",
                json!({"sessionId":self.id,"prompt":prompt}),
                stop,
                |delta| {
                    answer.push_str(delta);
                    emit(delta)
                },
            )
            .map_err(|error| stage_error(error, failed, "DSH 模型回复超时，请检查网络后重试。"))?;
        match result["stopReason"].as_str() {
            Some("end_turn") if answer.trim().is_empty() => Err(NO_REPLY),
            Some("end_turn") => Ok(answer),
            Some("cancelled") => Err(STOP),
            _ => Err(failed),
        }
    }
}

fn stage_error(error: &str, failed: &'static str, timeout: &'static str) -> &'static str {
    match error {
        STOP => STOP,
        TIMEOUT => timeout,
        _ => failed,
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if !self.id.is_empty() {
            let _ = self.peer.write(
                json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":self.id}}),
            );
            let _ = self.peer.write(
                json!({"jsonrpc":"2.0","id":self.seq+1,"method":"session/close","params":{"sessionId":self.id}}),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires an installed DSH desktop with an ARK model, without a model turn"]
    fn desktop_ark_handshake() {
        let app = tempfile::tempdir().unwrap();
        std::fs::write(
            app.path().join("settings.json"),
            r#"{"state":{"assistantAccess":true}}"#,
        )
        .unwrap();
        let stop = AtomicBool::new(false);
        let session = Session::connect(Profile::Ark, Some(app.path()), &stop).unwrap();
        assert!(session.matches(Profile::Ark, Some(app.path())).unwrap());
        assert!(!session.matches(Profile::Acp, Some(app.path())).unwrap());
        assert!(!session.matches(Profile::Ark, None).unwrap());
        assert!(!session.id.is_empty());
        let workspace = session._workspace.path().to_path_buf();
        let home = session.ark.as_ref().unwrap().home().to_path_buf();
        assert!(home.is_dir());
        assert!(workspace.is_dir());
        assert!(!workspace.starts_with(&home));
        drop(session);
        assert!(!workspace.exists());
        assert!(!home.exists());
    }

    #[test]
    #[ignore = "requires installed DSH, creates an isolated ACP session without a model turn"]
    fn desktop_handshake() {
        let app = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        std::fs::write(
            app.path().join("settings.json"),
            r#"{"state":{"assistantAccess":true}}"#,
        )
        .unwrap();
        let mut command = crate::assistant::dsh_command().expect("DSH detection");
        command
            .env("DSH_HOME", home.path())
            .args(["--profile", "acp"]);
        let stop = AtomicBool::new(false);
        let session = Session::start(command, None, Some(app.path()), &stop).unwrap();
        assert!(session.matches(Profile::Acp, Some(app.path())).unwrap());
        assert!(!session.id.is_empty());
    }
    fn fake_peer(body: &str) -> Command {
        let main = r#"
const send = x => console.log(JSON.stringify({jsonrpc:'2.0', ...x}));
require('readline').createInterface({input:process.stdin}).on('line', line => {
  const {method,id,params,result,error} = JSON.parse(line);
  if (method === 'initialize') send({id,result:{protocolVersion:1}});
  if (method === 'session/new' && !params.mcpServers.length) send({id,result:{sessionId:'A'}});
"#;
        let mut cmd = Command::new(crate::assistant::node_executable().unwrap());
        cmd.args(["-e", &format!("{main}{body}\n}});")]);
        cmd
    }

    #[test]
    fn offline_acp_session() {
        let cmd = fake_peer(
            r#"
  if (method === 'session/prompt') {
    if (params.prompt.some(x => x.type !== 'text')) process.exit(2);
    for (const sessionId of ['B','A']) {
      send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:sessionId}}}});
    }
    send({id:'ask',method:'session/request_permission',params:{sessionId:'A'}});
  }
  if (id === 'ask' && result.outcome.outcome === 'cancelled') {
    send({id:'fs',method:'fs/read_text_file',params:{sessionId:'A'}});
  }
  if (id === 'fs' && error.code === -32601) send({id:3,result:{stopReason:'end_turn'}});
"#,
        );
        let stop = AtomicBool::new(false);
        let mut session = Session::start(cmd, None, None, &stop).unwrap();
        assert!(session.matches(Profile::Acp, None).unwrap());
        assert!(!session.matches(Profile::Ark, None).unwrap());
        let mut stream = String::new();
        assert_eq!(
            session
                .prompt("test", &stop, |s| stream.push_str(s))
                .unwrap(),
            "A"
        );
        assert_eq!(stream, "A");
    }

    #[test]
    fn offline_model_error_and_empty_answer_have_different_messages() {
        let stop = AtomicBool::new(false);
        let failed = fake_peer(
            r#"
  if (method === 'session/prompt') send({id,error:{code:-32000,message:'secret'}});
"#,
        );
        let mut session = Session::start(failed, None, None, &stop).unwrap();
        assert_eq!(
            session.prompt("test", &stop, |_| {}),
            Err("DSH ACP 模型请求失败，请检查本机模型设置，或选择「桌面 ARK」。")
        );
        let empty = fake_peer(
            r#"
  if (method === 'session/prompt') send({id,result:{stopReason:'end_turn'}});
"#,
        );
        let mut session = Session::start(empty, None, None, &stop).unwrap();
        assert_eq!(session.prompt("test", &stop, |_| {}), Err(NO_REPLY));
    }

    #[test]
    fn offline_stop_cleans_up_the_workspace() {
        let cmd = fake_peer(
            r#"
  if (method === 'session/prompt') {
    send({method:'session/update',params:{sessionId:'A',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'start'}}}});
  }
"#,
        );
        let stop = AtomicBool::new(false);
        let mut session = Session::start(cmd, None, None, &stop).unwrap();
        let root = session._workspace.path().to_path_buf();
        assert_eq!(
            session.prompt("test", &stop, |_| stop.store(true, Ordering::Release)),
            Err(STOP)
        );
        drop(session);
        assert!(!root.exists());
    }
}
