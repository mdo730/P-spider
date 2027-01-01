//! 换机只传递明确支持的偏好。导入旧包和导出新包使用同一套规则。
use serde_json::{json, Map, Value};

const FIELDS: &[(&str, &[&str])] = &[
    (
        "download",
        &[
            "dirTemplate",
            "fileNameTemplate",
            "pawchiveFileNameTemplate",
            "sameFileSkip",
            "gifToRealGif",
            "autoRetryFailed",
        ],
    ),
    (
        "app",
        &["theme", "closeAction", "rememberCloseChoice", "spectator"],
    ),
    ("split", &["direction", "parts", "appendSourceInfo"]),
    (
        "timeline",
        &["maxTextLen", "maxImages", "moeyoCategoryIds", "rangeDays"],
    ),
    ("guide", &["onboardingDone"]),
    ("subscription", &["viewMode"]),
    (
        "sidebar",
        &["hidden", "order", "iconOnly", "subscriptionPinned"],
    ),
    ("imageSearch", &["engine"]),
    ("vision", &["imagesPerPost"]),
];

pub(crate) fn settings(bytes: &[u8]) -> Result<(Vec<u8>, bool), String> {
    let source: Value = serde_json::from_slice(bytes)
        .map_err(|_| "无法解析 settings.json，已停止迁移。".to_string())?;
    if !source.is_object() || source.get("state").is_some_and(|s| !s.is_object()) {
        return Err("settings.json 的配置格式无效。".into());
    }
    let state = &source["state"];
    let mut output = Map::new();
    for &(section, fields) in FIELDS {
        let mut group = Map::new();
        for &key in fields {
            if let Some(value) = state[section].get(key) {
                let valid = match key {
                    "hidden" | "order" => value
                        .as_array()
                        .is_some_and(|items| items.iter().all(Value::is_string)),
                    "moeyoCategoryIds" => value
                        .as_array()
                        .is_some_and(|items| items.iter().all(Value::is_u64)),
                    _ => value.is_string() || value.is_number() || value.is_boolean(),
                };
                if valid {
                    group.insert(key.to_owned(), value.clone());
                }
            }
        }
        if !group.is_empty() {
            output.insert(section.to_owned(), Value::Object(group));
        }
    }
    let mut result = json!({});
    if state.is_object() {
        result["state"] = Value::Object(output);
    }
    if let Some(version) = source["version"].as_u64() {
        result["version"] = json!(version);
    }
    let filtered = result != source;
    Ok((
        serde_json::to_vec_pretty(&result).map_err(|e| e.to_string())?,
        filtered,
    ))
}

// 普通 ZIP 备份是覆盖恢复。只覆盖可移植偏好，保留当前机器的登录、权限和路径。
pub(crate) fn backup_data(
    name: &str,
    bytes: &[u8],
    local: Option<&[u8]>,
) -> Result<Vec<u8>, String> {
    let mut incoming: Value = match name {
        "settings.json" => {
            serde_json::from_slice(&settings(bytes)?.0).map_err(|e| e.to_string())?
        }
        "app-state.json" => {
            let source: Value =
                serde_json::from_slice(bytes).map_err(|_| "应用状态无效。".to_string())?;
            let state = source
                .get("state")
                .and_then(Value::as_object)
                .ok_or("应用状态无效。")?;
            let mut portable = json!({"version": 1, "state": {}});
            if let Some(history) = state.get("searchHistory").and_then(Value::as_array) {
                if history.iter().all(Value::is_string) {
                    portable["state"]["searchHistory"] = Value::Array(history.clone());
                }
            }
            for key in ["petUnlocked", "petEnabled"] {
                if let Some(value) = state.get(key).and_then(Value::as_bool) {
                    portable["state"][key] = json!(value);
                }
            }
            portable
        }
        _ => return Err("不支持的设置文件。".into()),
    };
    if let Some(bytes) = local {
        let mut current: Value = serde_json::from_slice(bytes)
            .map_err(|_| "本机配置无法读取，已停止恢复。".to_string())?;
        if !current["state"].is_object() || !incoming["state"].is_object() {
            return Err("配置格式有误，已停止恢复。".into());
        }
        // 备份中的可移植字段优先，未列入备份的字段只能来自本机。
        super::deep_merge(&mut incoming["state"], &current["state"]);
        current["state"] = incoming["state"].take();
        incoming = current;
    }
    serde_json::to_vec_pretty(&incoming).map_err(|e| e.to_string())
}
