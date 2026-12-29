// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Register or select a workspace on an owned Runtime without starting a turn.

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

struct OpenRequest {
    device: String,
    path: String,
    runtime: Option<String>,
    label: Option<String>,
}

impl OpenRequest {
    fn parse(mut body: Value) -> Result<Self, FastApiError> {
        let field = |alias: &'static str, name: &'static str| {
            if body.get(alias).is_some() || body.get(name).is_none() {
                alias
            } else {
                name
            }
        };
        let device = field("deviceId", "device_id");
        let path = field("workspacePath", "workspace_path");
        validate(
            &mut body,
            &[
                required(device, Rule::Nonempty),
                required(path, Rule::Nonempty),
                optional("runtime", Rule::Literal(RUNTIMES)),
                optional("label", Rule::Text),
                optional("action", Rule::Literal(&["create", "select"])),
            ],
        )?;
        Ok(Self {
            device: python_strip(body[device].as_str().ok_or_else(FastApiError::unhandled)?),
            path: body[path]
                .as_str()
                .and_then(|path| normalize_workspace_path(&python_strip(path)))
                .ok_or_else(FastApiError::unhandled)?,
            runtime: body["runtime"].as_str().map(str::to_owned),
            label: body["label"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(python_strip),
        })
    }

    fn payload(&self) -> Value {
        // The legacy runtime and action fields are never forwarded to the device.
        let mut payload = json!({"workspacePath": self.path});
        if let Some(label) = &self.label {
            payload["label"] = json!(label);
        }
        payload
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
    let request = OpenRequest::parse(required_json(body)?)?;
    // The RPC resolver already checks ownership, including historical device aliases.
    let result = crate::call_owned_runtime(
        &services(state),
        i64::from(user.id),
        &request.device,
        "runtime.workspaces.open",
        request.payload(),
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
        let request = OpenRequest::parse(json!({
            "device_id":" dev ", "workspace_path":" \u{1c}/path///\u{1f} ", "action":"create", "label":" name "
        }))
        .unwrap();
        assert_eq!(
            request.payload(),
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
    fn failed_acknowledgment_preserves_legacy_runtime_and_thread() {
        let mut body = json!({"deviceId":"a","workspacePath":"///","runtime":"acp"});
        let request = OpenRequest::parse(body.clone()).unwrap();
        assert_eq!(
            request
                .response(&json!({"success":false,"accepted":true,"threadId":"t"}))
                .unwrap(),
            json!({"accepted":false,"deviceId":"a","workspacePath":"/","threadId":"t","runtime":"acp","error":"Runtime workspace open failed"})
        );
        body["action"] = json!("rename");
        assert!(OpenRequest::parse(body).is_err());
    }
}
