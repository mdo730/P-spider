use super::{json, Command, Result, Value, START_FAILED};
use reqwest::Url;
use serde::Deserialize;
use serde_yaml::Value as Yaml;
use std::{
    env, fs,
    path::{Path, PathBuf},
};
use tempfile::TempDir;

const ARK_CONFIG: &str = "DSH 桌面 ARK 配置不可用，请在 DSH 桌面端保存并选中方舟模型。";
const ARK_CREDENTIALS: &str = "DSH 桌面 ARK 凭据文件不可用，请在 DSH 桌面端保存方舟 API 密钥。";

const PROXY_ENV: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "GLOBAL_AGENT_HTTP_PROXY",
    "GLOBAL_AGENT_HTTPS_PROXY",
    "GLOBAL_AGENT_NO_PROXY",
];

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Profile {
    #[default]
    Acp,
    Ark,
}

pub(super) struct Ark {
    _home: TempDir,
    model: String,
}

impl Ark {
    pub fn configure(command: &mut Command) -> Result<Self> {
        let desktop = env::var_os("DSH_HOME")
            .filter(|value| !value.to_string_lossy().trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| env::home_dir().map(|home| home.join(".dsh")))
            .filter(|path| crate::assistant::local_directory(path))
            .ok_or(ARK_CONFIG)?;

        let path = desktop.join("profiles/desktop/cordis.patch.yml");
        let source = fs::read_to_string(path).map_err(|_| ARK_CONFIG)?;
        let route = route(&source)?;
        let credentials = desktop.join(".credentials.yaml");
        if !credentials.is_file() {
            return Err(ARK_CREDENTIALS);
        }

        let home = tempfile::Builder::new()
            .prefix("p-spider-dsh-home-")
            .tempdir()
            .map_err(|_| START_FAILED)?;
        let profile = home.path().join("profiles/acp");
        fs::create_dir_all(&profile).map_err(|_| START_FAILED)?;
        let package = json!({
            "name": "dsh-profile-acp",
            "dsh": {"profile": {"bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-acp-app"]}}
        });
        fs::write(profile.join("package.json"), package.to_string()).map_err(|_| START_FAILED)?;
        fs::write(
            profile.join("cordis.patch.yml"),
            patch(&route, &credentials).to_string(),
        )
        .map_err(|_| START_FAILED)?;
        configure_environment(command, &desktop, home.path());
        Ok(Self {
            _home: home,
            model: route.model,
        })
    }

    #[cfg(test)]
    pub fn home(&self) -> &Path {
        self._home.path()
    }

    pub fn matches_model(&self, result: &Value) -> bool {
        matches_model(&self.model, result)
    }
}

fn matches_model(expected: &str, result: &Value) -> bool {
    let Some(options) = result["configOptions"].as_array() else {
        return false;
    };
    let mut models = options.iter().filter(|option| option["id"] == "model");
    models
        .next()
        .filter(|option| option["type"] == "select" && models.next().is_none())
        .and_then(|option| option["currentValue"].as_str())
        .and_then(|value| serde_json::from_str::<[String; 2]>(value).ok())
        .is_some_and(|[provider, model]| provider == "ark" && model == expected)
}

struct Route {
    model: String,
    provider: Value,
}

fn route(source: &str) -> Result<Route> {
    let rows: Vec<Yaml> = serde_yaml::from_str(source).map_err(|_| ARK_CONFIG)?;
    let config = |id| {
        // The installed loader uses the last patch for a given row.
        rows.iter()
            .rev()
            .find(|row| row["id"].as_str() == Some(id))
            .filter(|row| row["disabled"].is_null() || row["disabled"].as_bool() == Some(false))
            .map(|row| &row["config"])
            .ok_or(ARK_CONFIG)
    };
    let default = config("agent-default-model")?;
    let model = default["model"]
        .as_str()
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || b"._-".contains(&ch))
        })
        .ok_or(ARK_CONFIG)?;
    let ark = &config("llm-pi-ai")?["providers"]["ark"];
    if default["provider"].as_str() != Some("ark")
        || ark["api"].as_str() != Some("openai-responses")
        || ark["apiKeyEnv"].as_str() != Some("ARK_API_KEY")
    {
        return Err(ARK_CONFIG);
    }
    let endpoint = ark["baseURL"]
        .as_str()
        .filter(|url| valid_endpoint(url))
        .ok_or(ARK_CONFIG)?;
    let mut model_entries = ark["models"]
        .as_sequence()
        .ok_or(ARK_CONFIG)?
        .iter()
        .filter(|entry| entry["id"].as_str() == Some(model));
    let entry = model_entries.next().ok_or(ARK_CONFIG)?;
    if model_entries.next().is_some()
        || !entry["input"].is_null()
            && !entry["input"]
                .as_sequence()
                .is_some_and(|input| input.iter().any(|value| value.as_str() == Some("text")))
    {
        return Err(ARK_CONFIG);
    }

    let mut selected = json!({"id":model,"name":model,"input":["text"]});
    for key in ["contextWindow", "maxTokens"] {
        if let Some(value) = entry[key]
            .as_u64()
            .filter(|value| (1..=10_000_000).contains(value))
        {
            selected[key] = json!(value);
        }
    }
    let efforts = &entry["reasoningEfforts"];
    if efforts.as_bool() == Some(false) {
        selected["reasoningEfforts"] = json!(false);
    } else if let Some(efforts) = efforts.as_mapping() {
        let values = ["minimal", "low", "medium", "high", "xhigh"];
        let recognized: serde_json::Map<String, Value> = efforts
            .iter()
            .filter_map(|(key, value)| {
                let (key, value) = (key.as_str()?, value.as_str()?);
                (values.contains(&key) && values.contains(&value))
                    .then(|| (key.into(), json!(value)))
            })
            .collect();
        if !recognized.is_empty() {
            selected["reasoningEfforts"] = Value::Object(recognized);
        }
    }

    Ok(Route {
        model: model.into(),
        provider: json!({
            "displayName":"火山方舟",
            "apiKeyEnv":"ARK_API_KEY",
            "api":"openai-responses",
            "baseURL":endpoint,
            "models":[selected],
        }),
    })
}

fn valid_endpoint(raw: &str) -> bool {
    // The desktop credential may only be used against a trusted ARK endpoint.
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    let venue = url
        .host_str()
        .and_then(|host| host.strip_prefix("ark.cn-"))
        .and_then(|host| host.strip_suffix(".volces.com"));
    raw.starts_with("https://")
        && !raw.contains(['@', '\\', '%'])
        && url.scheme() == "https"
        && venue.is_some_and(|venue| {
            !venue.is_empty()
                && venue
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
        })
        && url.port().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && matches!(url.path().trim_end_matches('/'), "/api/plan/v3" | "/api/v3")
}

fn patch(route: &Route, credentials: &Path) -> Value {
    let mut rows = vec![
        json!({"id":"credentials","config":{"path":credentials,"watch":false}}),
        json!({"id":"llm-pi-ai","config":{"providers":{"ark":route.provider}}}),
        json!({"id":"acp","config":{"provider":"ark","model":route.model}}),
    ];
    for id in [
        "agent-instructions",
        "config-editor",
        "session-telemetry-otel",
        "skill-filesystem",
        "tool-agent-team",
        "tool-bash",
        "tool-fs",
        "tool-fs-search",
        "tool-goal",
        "tool-jobs",
        "tool-plugin-manager",
        "tool-pwsh",
        "tool-skill",
        "tool-subagent",
        "tool-subagent-control",
        "tool-subagent-fork",
        "tool-web",
    ] {
        rows.push(json!({"id":id,"disabled":true}));
    }
    json!(rows)
}

fn configure_environment(command: &mut Command, desktop: &Path, home: &Path) {
    // Preserve the launcher's explicit Electron setting, OS startup variables, and known proxies.
    let electron = command
        .get_envs()
        .find(|(key, _)| *key == "ELECTRON_RUN_AS_NODE")
        .and_then(|(_, value)| value.map(ToOwned::to_owned));
    command.env_clear();
    if let Some(electron) = electron {
        command.env("ELECTRON_RUN_AS_NODE", electron);
    }
    for key in [
        "PATH",
        "SystemRoot",
        "SystemDrive",
        "WINDIR",
        "ComSpec",
        "PATHEXT",
        "TEMP",
        "TMP",
        "TMPDIR",
        "APPDATA",
        "LOCALAPPDATA",
        "USERPROFILE",
        "USERNAME",
        "USERDOMAIN",
        "HOME",
        "HOMEDRIVE",
        "HOMEPATH",
        "LANG",
        "LC_ALL",
    ] {
        if let Some(value) = env::var_os(key) {
            command.env(key, value);
        }
    }

    let dotenv = fs::read_to_string(desktop.join(".env")).unwrap_or_default();
    for (key, value) in proxy_values(&dotenv) {
        command.env(key, value);
    }
    for &key in PROXY_ENV {
        if let Some(value) = env::var_os(key).or_else(|| env::var_os(key.to_ascii_lowercase())) {
            command.env(key, value);
        }
    }
    command
        .env("DSH_HOME", home)
        .env("DSH_TELEMETRY_DISABLED", "1")
        .env("DSH_PERMISSION_MODE", "read-only");
}

fn proxy_values(text: &str) -> impl Iterator<Item = (&'static str, &str)> {
    text.trim_start_matches('\u{feff}')
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            let line = line.strip_prefix("export ").unwrap_or(line);
            let (key, value) = line.split_once('=')?;
            let key = PROXY_ENV
                .iter()
                .copied()
                .find(|key_name| key_name.eq_ignore_ascii_case(key.trim()))?;
            let value = value.trim();
            let value = match value.chars().next() {
                Some(quote @ ('\'' | '"')) => value[1..].split_once(quote)?.0,
                _ => value
                    .split_once('#')
                    .map_or(value, |(before, _)| before.trim_end()),
            };
            (!value.contains('\0')).then_some((key, value))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    const DESKTOP_PATCH: &str = r#"
- id: agent-default-model
  config:
    provider: ark
    model: deepseek-fixture
- id: llm-pi-ai
  config:
    providers:
      ark:
        api: openai-responses
        baseURL: https://ark.cn-beijing.volces.com/api/plan/v3
        apiKeyEnv: ARK_API_KEY
        headers:
          Authorization: never-copy-me
        models:
        - id: unrelated
        - id: deepseek-fixture
          input: [text, image]
          reasoningEfforts: {low: low, high: high}
- id: other-plugin
  config:
    setting: !!js process.env.SECRET
"#;

    #[test]
    fn only_known_fields_and_the_selected_model_are_copied() {
        let route = route(DESKTOP_PATCH).unwrap();
        let rows = patch(&route, Path::new("desktop-credentials"));
        assert_eq!(rows[0]["config"]["path"], "desktop-credentials");
        assert_eq!(rows[2]["config"]["model"], "deepseek-fixture");
        let provider = &rows[1]["config"]["providers"]["ark"];
        assert_eq!(
            provider["models"],
            json!([{"id":"deepseek-fixture","name":"deepseek-fixture","input":["text"],
                "reasoningEfforts":{"low":"low","high":"high"}}])
        );
        assert!(provider.get("headers").is_none());
        assert!(!rows.to_string().contains("never-copy-me"));
        assert!(rows
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == "tool-web" && row["disabled"] == true));
    }

    #[test]
    fn rejects_unavailable_model_protocol_credential_and_untrusted_endpoint() {
        for (from, to) in [
            ("model: deepseek-fixture", "model: missing-fixture"),
            ("provider: ark", "provider: other"),
            ("openai-responses", "other-protocol"),
            ("ARK_API_KEY", "OTHER_SERVICE_KEY"),
            (
                "ark.cn-beijing.volces.com",
                "ark.cn-beijing.volces.com.other.test",
            ),
            (
                "ark.cn-beijing.volces.com",
                "user@ark.cn-beijing.volces.com",
            ),
            (
                "ark.cn-beijing.volces.com",
                "ark.cn-beijing.volces.com:8044",
            ),
            (
                "ark.cn-beijing.volces.com",
                "ark.cn-beijing.extra.volces.com",
            ),
            ("https:", "http:"),
            ("/api/plan/v3", "/api/plan/v3?extra"),
            ("[text, image]", "[image]"),
        ] {
            assert_eq!(
                route(&DESKTOP_PATCH.replace(from, to)).err(),
                Some(ARK_CONFIG),
                "{to}"
            );
        }
    }

    #[test]
    fn matches_only_the_confirmed_acp_model_value() {
        let ready = |value: Value| {
            json!({"configOptions":[
                {"id":"reasoning_effort","type":"select","currentValue":"high"},
                {"id":"model","type":"select","currentValue":value}
            ]})
        };
        assert!(matches_model(
            "fixture",
            &ready(json!(r#"["ark", "fixture"]"#))
        ));
        for value in [
            json!(r#"["deepseek-official", "fixture"]"#),
            json!(r#"["ark", "fallback"]"#),
            json!(r#"["ark", "fixture", "extra"]"#),
            json!(["ark", "fixture"]),
            json!("fixture"),
            Value::Null,
        ] {
            assert!(!matches_model("fixture", &ready(value)));
        }
        assert!(!matches_model("fixture", &json!({})));
    }

    #[test]
    fn only_proxy_environment_keys_are_used() {
        let dotenv = "\u{feff}export HTTPS_PROXY='http://127.0.0.1:8080' # comment\n\
            NO_PROXY=localhost # note\n\
            http_proxy=http://127.0.0.1:8081\n\
            ARK_API_KEY=secret\n\
            NODE_OPTIONS=--fixture\n\
            DSH_HOME=elsewhere\n";
        assert_eq!(
            proxy_values(dotenv).collect::<Vec<_>>(),
            vec![
                ("HTTPS_PROXY", "http://127.0.0.1:8080"),
                ("NO_PROXY", "localhost"),
                ("HTTP_PROXY", "http://127.0.0.1:8081"),
            ]
        );
    }
}
