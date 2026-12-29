// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{env, path::PathBuf, sync::Arc};

use serde_json::{json, Value};

use crate::local::session::{
    LocalSessionHandler, SessionResult, SessionStartRequest, SessionType, UnixSessionPtyManager,
    APP_SIDECAR_SESSION_PUBLIC_BASE_URL, DEFAULT_SESSION_PUBLIC_BASE_URL,
};

pub(super) fn default_session_handler(
    configured_workspace_root: Option<PathBuf>,
) -> LocalSessionHandler {
    configured_session_handler(
        configured_workspace_root,
        true,
        DEFAULT_SESSION_PUBLIC_BASE_URL,
    )
}

pub(super) fn app_sidecar_session_handler(
    configured_workspace_root: Option<PathBuf>,
) -> LocalSessionHandler {
    configured_session_handler(
        configured_workspace_root,
        false,
        APP_SIDECAR_SESSION_PUBLIC_BASE_URL,
    )
}

fn configured_session_handler(
    configured_workspace_root: Option<PathBuf>,
    gateway_enabled_default: bool,
    public_base_url: &str,
) -> LocalSessionHandler {
    let gateway_enabled = env_bool("DEVICE_SESSION_GATEWAY_ENABLED", gateway_enabled_default);
    let code_server_enabled = gateway_enabled && env_bool("DEVICE_CODE_SERVER_ENABLED", true);
    let terminal_enabled = env_bool("DEVICE_TERMINAL_ENABLED", true);
    let code_server_port = env::var("DEVICE_CODE_SERVER_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(18080);
    let workspace_root = configured_workspace_root.unwrap_or_else(default_workspace_root);
    LocalSessionHandler::new(
        public_base_url,
        gateway_enabled,
        code_server_port,
        workspace_root,
        Arc::new(UnixSessionPtyManager),
    )
    .with_interactive_sessions(code_server_enabled, terminal_enabled)
}

fn default_workspace_root() -> PathBuf {
    crate::workspace_paths::local_workspace_root()
}

pub(super) fn session_start_request(
    payload: Value,
    session_type: SessionType,
) -> Result<SessionStartRequest, String> {
    Ok(SessionStartRequest {
        session_type,
        session_id: value_string(payload.get("session_id"))
            .ok_or_else(|| "session_id is required".to_owned())?,
        project_id: value_u64(payload.get("project_id"))
            .ok_or_else(|| "project_id is required".to_owned())?,
        path: session_path(payload.get("path"), session_type)?,
        access_token: value_string(payload.get("access_token"))
            .ok_or_else(|| "access_token is required".to_owned())?,
        rows: value_u16(payload.get("rows")),
        cols: value_u16(payload.get("cols")),
        create_if_missing: payload
            .get("create_if_missing")
            .or_else(|| payload.get("createIfMissing"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        ttl_seconds: value_u64(
            payload
                .get("ttl_seconds")
                .or_else(|| payload.get("ttlSeconds")),
        ),
    })
}

fn session_path(value: Option<&Value>, session_type: SessionType) -> Result<String, String> {
    match value {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(value)) => {
            let trimmed = value.trim();
            // The bookmark identifies an exact directory, including trailing spaces.
            if session_type == SessionType::CodeServer && !trimmed.is_empty() {
                Ok(value.clone())
            } else {
                Ok(trimmed.to_owned())
            }
        }
        Some(_) => Err("path must be a string".to_owned()),
    }
}

pub(super) fn session_result_payload(result: SessionResult) -> Value {
    let mut payload = json!({
        "success": result.success,
    });
    if let Some(error) = result.error {
        payload["error"] = json!(error);
    }
    if let Some(session_id) = result.session_id {
        payload["session_id"] = json!(session_id);
    }
    if let Some(project_id) = result.project_id {
        payload["project_id"] = json!(project_id);
    }
    if let Some(session_type) = result.session_type {
        payload["type"] = json!(match session_type {
            SessionType::Terminal => "terminal",
            SessionType::CodeServer => "code_server",
        });
    }
    if let Some(path) = result.path {
        payload["path"] = json!(path.display().to_string());
    }
    if !result.url.is_empty() {
        payload["url"] = json!(result.url);
    }
    if let Some(transport) = result.transport {
        payload["transport"] = json!(transport);
    }
    payload
}

pub(super) fn value_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

pub(super) fn value_u16(value: Option<&Value>) -> Option<u16> {
    value_u64(value).and_then(|value| u16::try_from(value).ok())
}

fn value_u64(value: Option<&Value>) -> Option<u64> {
    value.and_then(|value| {
        value
            .as_u64()
            .or_else(|| value.as_i64().and_then(|number| u64::try_from(number).ok()))
            .or_else(|| value.as_str().and_then(|raw| raw.trim().parse().ok()))
    })
}

fn env_bool(name: &str, default: bool) -> bool {
    env::var(name)
        .ok()
        .map(|value| {
            !matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "" | "0" | "false" | "no" | "off"
            )
        })
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_rpc_preserves_ide_folder_without_changing_terminal_or_blank_paths() {
        let decode = |session_type, path: &str| {
            session_start_request(
                json!({
                    "session_id": "test",
                    "project_id": 0,
                    "access_token": "test",
                    "path": path,
                }),
                session_type,
            )
            .unwrap()
            .path
        };
        let folder = "/workspace/repo ";
        assert_eq!(decode(SessionType::CodeServer, folder), folder);
        assert_eq!(decode(SessionType::CodeServer, "  "), "");
        assert_eq!(decode(SessionType::Terminal, folder), "/workspace/repo");
    }
}
