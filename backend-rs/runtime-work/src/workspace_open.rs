// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Register, select or remove a workspace on an owned Runtime without starting a turn.

use crate::{
    CallFailure, RuntimeWorkState,
    auth::SessionUser,
    http_compat::{
        FastApiError,
        validation::{Rule, optional, required, required_json, validate},
    },
    json_compat::{python_str, python_strip, python_truthy},
    runtime_work_http::services,
    runtime_work_projection::normalize_workspace_path,
};
use brz_http_server::StatusCode;
use serde_json::{Value, json};

const RUNTIMES: &[&str] = &["codex", "claude_code", "acp"];

#[derive(Clone, Copy)]
enum Operation {
    Open,
    Remove,
}

struct WorkspaceRequest {
    device: String,
    path: String,
    runtime: Option<String>,
    method: &'static str,
    payload: Value,
}

impl WorkspaceRequest {
    fn parse(mut body: Value, operation: Operation) -> Result<Self, FastApiError> {
        let field = |alias: &'static str, name: &'static str| {
            if body.get(alias).is_some() || body.get(name).is_none() {
                alias
            } else {
                name
            }
        };
        let device = field("deviceId", "device_id");
        let path = field("workspacePath", "workspace_path");
        let key = field("projectKey", "project_key");
        let device_field = required(device, Rule::Nonempty);
        let path_field = required(path, Rule::Nonempty);
        let runtime = optional("runtime", Rule::Literal(RUNTIMES));
        let (method, parameter, value) = match operation {
            Operation::Open => {
                validate(
                    &mut body,
                    &[
                        device_field,
                        path_field,
                        runtime,
                        optional("label", Rule::Text),
                        optional("action", Rule::Literal(&["create", "select"])),
                    ],
                )?;
                (
                    "runtime.workspaces.open",
                    "label",
                    body["label"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(python_strip),
                )
            }
            Operation::Remove => {
                validate(
                    &mut body,
                    &[device_field, optional(key, Rule::Text), path_field, runtime],
                )?;
                (
                    "runtime.workspaces.remove",
                    "projectKey",
                    body[key]
                        .as_str()
                        .map(python_strip)
                        .filter(|s| !s.is_empty()),
                )
            }
        };
        let path = body[path]
            .as_str()
            .and_then(|path| normalize_workspace_path(&python_strip(path)))
            .ok_or_else(FastApiError::unhandled)?;
        let mut payload = json!({"workspacePath": path});
        if let Some(value) = value {
            payload[parameter] = Value::String(value);
        }
        Ok(Self {
            device: python_strip(body[device].as_str().ok_or_else(FastApiError::unhandled)?),
            path,
            runtime: body["runtime"].as_str().map(str::to_owned),
            method,
            payload,
        })
    }

    fn response(&self, result: &Value) -> Result<Value, FastApiError> {
        let string_or = |key: &str, default: &str| {
            if python_truthy(&result[key]) {
                python_str(&result[key])
            } else {
                default.to_owned()
            }
        };
        let runtime = self
            .runtime
            .as_deref()
            .map(|requested| {
                if !python_truthy(&result["runtime"]) {
                    return Ok(requested);
                }
                result["runtime"]
                    .as_str()
                    .filter(|name| RUNTIMES.contains(name))
                    .ok_or_else(FastApiError::unhandled)
            })
            .transpose()?;
        let failed = result["success"] == false;
        let error = if failed {
            json!(string_or("error", "Runtime workspace open failed"))
        } else {
            result["error"].clone()
        };
        if (!result["threadId"].is_null() && !result["threadId"].is_string())
            || (!error.is_null() && !error.is_string())
        {
            return Err(FastApiError::unhandled());
        }
        Ok(json!({
            "accepted": !failed && result.get("accepted").is_none_or(python_truthy),
            "deviceId": string_or("deviceId", &self.device),
            "workspacePath": string_or("workspacePath", &self.path),
            "runtime": runtime,
            "threadId": result["threadId"],
            "error": error,
        }))
    }
}

#[brz_http_server::post("/api/runtime-work/workspaces/open")]
async fn open_workspace(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: &[u8],
) -> Result<Value, FastApiError> {
    dispatch(state, user, body, Operation::Open).await
}

#[brz_http_server::post("/api/runtime-work/workspaces/remove")]
async fn remove_workspace(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: &[u8],
) -> Result<Value, FastApiError> {
    dispatch(state, user, body, Operation::Remove).await
}

async fn dispatch(
    state: &RuntimeWorkState,
    user: SessionUser,
    body: &[u8],
    operation: Operation,
) -> Result<Value, FastApiError> {
    let mut request = WorkspaceRequest::parse(required_json(body)?, operation)?;
    // The RPC resolver already checks ownership, including historical device aliases.
    let result = crate::call_owned_runtime(
        &services(state),
        i64::from(user.id),
        &request.device,
        request.method,
        request.payload.take(),
        60,
        false,
        None,
    )
    .await
    .map_err(|error| match error {
        CallFailure::Rpc(e) if e.code == "device_not_found" => {
            FastApiError::detail(StatusCode::NOT_FOUND, "Device not found or access denied")
        }
        CallFailure::Rpc(e) => FastApiError::detail(StatusCode::BAD_GATEWAY, e.message),
        CallFailure::Internal => FastApiError::unhandled(),
    })?;
    request.response(&result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_forwards_only_normalized_workspace_and_label() {
        let request = WorkspaceRequest::parse(json!({
            "device_id":" dev ", "workspace_path":" \u{1c}/path///\u{1f} ", "action":"create", "label":" name "
        }), Operation::Open)
        .unwrap();
        assert_eq!(
            request.payload,
            json!({"workspacePath":"/path","label":"name"})
        );
        assert_eq!(
            request.response(&json!({"runtime":"codex"})).unwrap(),
            json!({
                "accepted":true, "deviceId":"dev", "workspacePath":"/path",
                "runtime":null, "threadId":null, "error":null,
            })
        );
    }

    #[test]
    fn remove_only_forwards_a_nonblank_project_key_and_normalized_path() {
        let mut body = json!({"device_id":" dev ", "workspacePath":"/work/", "runtime":"codex",
            "project_key":" team ", "label":"ignored", "action":"ignored"});
        let request = WorkspaceRequest::parse(body.clone(), Operation::Remove).unwrap();
        assert_eq!(request.method, "runtime.workspaces.remove");
        assert_eq!(
            request.payload,
            json!({"workspacePath":"/work","projectKey":"team"})
        );
        body["projectKey"] = json!("  ");
        assert_eq!(
            WorkspaceRequest::parse(body.clone(), Operation::Remove)
                .unwrap()
                .payload,
            json!({"workspacePath":"/work"})
        );
        body["projectKey"] = json!(false);
        assert!(WorkspaceRequest::parse(body, Operation::Remove).is_err());
    }

    #[test]
    fn failed_acknowledgment_preserves_legacy_runtime_and_thread() {
        let mut body = json!({"deviceId":"a","workspacePath":"///","runtime":"acp"});
        let request = WorkspaceRequest::parse(body.clone(), Operation::Open).unwrap();
        assert_eq!(
            request
                .response(&json!({"success":false,"accepted":true,"threadId":"t"}))
                .unwrap(),
            json!({"accepted":false,"deviceId":"a","workspacePath":"/","threadId":"t","runtime":"acp","error":"Runtime workspace open failed"})
        );
        body["action"] = json!("rename");
        assert!(WorkspaceRequest::parse(body, Operation::Open).is_err());
    }
}
