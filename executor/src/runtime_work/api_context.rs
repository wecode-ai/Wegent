// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::{json, Value};

use crate::{agents::request_backend_url, protocol::ExecutionRequest};

pub(super) const CONTEXT_KEY: &str = "wework.session.current";
pub(super) const PORTABLE_HANDOFF_CONTEXT_KEY: &str = "wework.portable.handoff";
const GUIDANCE: &str = concat!(
    "Use wework_control for in-app operations when available; it does not need a personal API Key. ",
    "Current Wework HTTP API IDs (not Codex IDs); null means unavailable. ",
    "Session endpoints require api_conversation_supported=true and a separate personal API Key.",
);

pub(super) fn inject_current_session(
    request: &mut ExecutionRequest,
    device_id: &str,
    local_task_id: &str,
) {
    bind_task_identity(request, device_id, local_task_id);
    // Establish the same user-message identity sent to Codex and projected by the API.
    let message_id = request
        .extra
        .get("client_user_message_id")
        .or_else(|| request.extra.get("clientUserMessageId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    request.extra.insert(
        "client_user_message_id".to_owned(),
        Value::String(message_id),
    );
    let selection = request
        .extra
        .get("modelSelection")
        .or_else(|| request.extra.get("model_selection"));
    let context = json!({
        "api_conversation_supported": true,
        "base_url": request_backend_url(request).and_then(|url| api_base_url(&url)),
        "conversation_id": handle("conv_", &[device_id, local_task_id]),
        "execution": {"type": "wework", "device_id": device_id},
        "model": selection.and_then(api_model_id),
        "model_name": selection.and_then(|s| s.get("modelName").or_else(|| s.get("model_name")))
            .and_then(Value::as_str)
            .or_else(|| request.model_config.get("model_id").and_then(Value::as_str)),
        "model_type": selection.and_then(|s| s.get("modelType").or_else(|| s.get("model_type"))).and_then(Value::as_str),
    });
    let mut additional = request
        .extra
        .get("additionalContext")
        .or_else(|| request.extra.get("additional_context"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    additional.insert(
        CONTEXT_KEY.to_owned(),
        json!({
            "kind": "application",
            "value": format!("{GUIDANCE}\n{context}"),
        }),
    );
    request
        .extra
        .insert("additionalContext".to_owned(), Value::Object(additional));
}

pub(super) fn inject_portable_handoff_context(request: &mut ExecutionRequest, context_block: &str) {
    let mut additional = request
        .extra
        .get("additionalContext")
        .or_else(|| request.extra.get("additional_context"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    additional.insert(
        PORTABLE_HANDOFF_CONTEXT_KEY.to_owned(),
        json!({
            "kind": "application",
            "value": context_block,
        }),
    );
    request
        .extra
        .insert("additionalContext".to_owned(), Value::Object(additional));
}

pub(super) fn portable_handoff_context(extra: &serde_json::Map<String, Value>) -> Option<&str> {
    extra
        .get("additionalContext")
        .or_else(|| extra.get("additional_context"))
        .and_then(|ctx| ctx.get(PORTABLE_HANDOFF_CONTEXT_KEY))
        .and_then(|entry| entry.get("value"))
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
}

pub(super) const INTERNAL_HANDOFF_EXTRA_KEYS: &[&str] = &[
    "handoffFirstTurn",
    "handoffSegmentId",
    "handoffLaunchToken",
    crate::runtime_work::supervisor_review::SUPERVISOR_REVIEW_EXTRA_KEY,
];

pub(super) fn remove_portable_handoff_context(request: &mut serde_json::Map<String, Value>) {
    for key in ["additionalContext", "additional_context"] {
        if let Some(context) = request.get_mut(key).and_then(Value::as_object_mut) {
            context.remove(PORTABLE_HANDOFF_CONTEXT_KEY);
        }
    }
}

pub(super) fn strip_untrusted_portable_handoff_context(
    request: &mut serde_json::Map<String, Value>,
) {
    remove_portable_handoff_context(request);
    for key in INTERNAL_HANDOFF_EXTRA_KEYS {
        request.remove(*key);
    }
}

pub(super) fn strip_untrusted_portable_handoff_from_payload(payload: &mut Value) {
    if let Some(root) = payload.as_object_mut() {
        strip_untrusted_portable_handoff_context(root);
    }
    for field in ["executionRequest", "execution_request"] {
        if let Some(request) = payload.get_mut(field).and_then(Value::as_object_mut) {
            strip_untrusted_portable_handoff_context(request);
        }
    }
}

pub(super) fn has_context_beyond_current_session(request: &ExecutionRequest) -> bool {
    request.extra.get("additionalContext").is_some_and(|value| {
        !value.as_object().is_some_and(|context| {
            !context.is_empty()
                && context
                    .keys()
                    .all(|key| key == CONTEXT_KEY || key == PORTABLE_HANDOFF_CONTEXT_KEY)
        })
    })
}

pub(super) fn bind_task_identity(
    request: &mut ExecutionRequest,
    device_id: &str,
    local_task_id: &str,
) {
    request
        .extra
        .insert("runtimeDeviceId".to_owned(), json!(device_id));
    request
        .extra
        .insert("runtimeLocalTaskId".to_owned(), json!(local_task_id));
}

// Keep this wire format aligned with backend/app/services/wework_api/identity.py.
fn handle(prefix: &str, parts: &[&str]) -> String {
    format!(
        "{prefix}{}",
        URL_SAFE_NO_PAD.encode(json!(parts).to_string())
    )
}

fn api_model_id(selection: &Value) -> Option<String> {
    let model_type = selection
        .get("modelType")
        .or_else(|| selection.get("model_type"))?
        .as_str()?;
    if !matches!(model_type, "public" | "user" | "group") {
        return None;
    }
    let name = selection
        .get("modelName")
        .or_else(|| selection.get("model_name"))?
        .as_str()?;
    let options = selection.get("options")?;
    let namespace = options.get("weworkCloudModelNamespace")?.as_str()?;
    let owner = options.get("weworkCloudModelResourceUserId")?;
    let owner = owner
        .as_str()
        .map(str::to_owned)
        .or_else(|| owner.as_u64().map(|id| id.to_string()))?;
    let owner = owner.parse::<u64>().ok()?;
    if name.is_empty() || namespace.is_empty() {
        return None;
    }
    Some(format!("{model_type}:{namespace}:{owner}:{name}"))
}

fn api_base_url(backend_url: &str) -> Option<String> {
    let mut url = url::Url::parse(backend_url).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    url.set_username("").ok()?;
    url.set_password(None).ok()?;
    url.set_query(None);
    url.set_fragment(None);
    let path = url.path().trim_end_matches('/');
    let root = path
        .strip_suffix("/api/v1")
        .or_else(|| path.strip_suffix("/api"))
        .unwrap_or(path);
    url.set_path(&format!("{root}/api/v1"));
    Some(url.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_rebinding_preserves_restrictions_without_creating_a_user_message() {
        let mut request = ExecutionRequest::default();
        request
            .extra
            .insert("runtimeDeviceId".into(), json!("stale-device"));
        request
            .extra
            .insert("runtimeLocalTaskId".into(), json!("stale-task"));
        bind_task_identity(&mut request, "current-device", "current-task");
        let context = crate::workbench_control::ControlContext::from_request(&request).unwrap();
        assert_eq!(context.device_id, "current-device");
        assert_eq!(context.task_id, "current-task");
        assert!(!request.extra.contains_key("client_user_message_id"));
        assert!(!request.extra.contains_key("additionalContext"));
        for origin in [
            json!({"dispatchRole":"executor","cloudProjectId":"space","loopItemId":"issue"}),
            json!({"type":"connection_work"}),
            json!({"type":"project_coordinator"}),
        ] {
            request.extra.insert("origin".into(), origin.clone());
            bind_task_identity(&mut request, "current-device", "current-task");
            assert_eq!(request.extra["origin"], origin);
            assert!(crate::workbench_control::ControlContext::from_request(&request).is_none());
        }
        request
            .extra
            .insert("origin".into(), json!({"type":"stand_in_identity"}));
        assert!(crate::workbench_control::ControlContext::from_request(&request).is_some());
    }

    fn context(request: &ExecutionRequest) -> Value {
        let value = request.extra["additionalContext"][CONTEXT_KEY]["value"]
            .as_str()
            .unwrap();
        serde_json::from_str(value.lines().last().unwrap()).unwrap()
    }

    fn cloud_selection(name: &str) -> Value {
        json!({"modelName": name, "modelType": "public", "options": {
            "weworkCloudModelNamespace": "default",
            "weworkCloudModelResourceUserId": "0",
            "api_key": "selection-secret"
        }})
    }

    #[test]
    fn current_session_establishes_message_identity_without_inventing_api_model() {
        let _lock = crate::test_env::lock();
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "modelSelection".into(),
            json!({"modelName": "gpt-local", "modelType": "runtime"}),
        );
        inject_current_session(&mut request, "设备", "task-1");
        let value = context(&request);
        assert_eq!(value["api_conversation_supported"], true);
        let message_id = request.extra["client_user_message_id"].as_str().unwrap();
        assert!(uuid::Uuid::parse_str(message_id).is_ok());
        assert!(value.get("response_id").is_none());
        assert!(value["model"].is_null());
        assert_eq!(value["model_name"], "gpt-local");

        request
            .extra
            .insert("client_user_message_id".into(), json!("next-message"));
        inject_current_session(&mut request, "设备", "task-1");
        assert_eq!(request.extra["client_user_message_id"], "next-message");
        assert_eq!(context(&request), value);
    }

    #[test]
    fn api_context_normalizes_urls_and_excludes_credentials() {
        for path in ["", "/", "/api", "/api/", "/api/v1", "/api/v1/"] {
            assert_eq!(
                api_base_url(&format!("https://example.com{path}")),
                Some("https://example.com/api/v1".into())
            );
        }
        assert_eq!(
            api_base_url("https://user:secret@example.com/prefix/api?token=secret#secret"),
            Some("https://example.com/prefix/api/v1".into())
        );
        assert_eq!(api_base_url("invalid"), None);
        assert_eq!(api_base_url("file:///tmp"), None);
    }

    #[test]
    fn api_model_identity_requires_catalog_metadata() {
        let mut selection = cloud_selection("模型");
        selection["options"]["weworkCloudModelResourceUserId"] = json!(42);
        selection["modelType"] = json!("user");
        assert_eq!(
            api_model_id(&selection),
            Some("user:default:42:模型".into())
        );
        selection["options"]
            .as_object_mut()
            .unwrap()
            .remove("weworkCloudModelNamespace");
        assert_eq!(api_model_id(&selection), None);
    }
}
