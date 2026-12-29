// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Runtime protocol negotiation and model proxy configuration.
use super::*;

/// `FEATURE_FIELDS`: the payload field whose use requires each create feature.
const FEATURE_FIELDS: [(&str, &str); 7] = [
    ("attachments", "attachments"),
    ("goal", "initialGoal"),
    ("permissionMode", "runtimePermissionMode"),
    ("projectPlugins", "projectPlugins"),
    ("standaloneWorkspace", "standaloneChatWorkspace"),
    ("supervisor", "initialSupervisor"),
    ("workspaceInheritance", "workspaceSourceTask"),
];

pub(super) fn negotiate_create(
    method: &str,
    payload: Value,
    features: Option<&Value>,
) -> Result<Value, Vec<String>> {
    if method == CREATE_FROM_INTENT
        && (payload.get("schemaVersion").and_then(positive_int) != Some(2)
            || features
                .and_then(|f| f.pointer("/runtimeTaskCreate/features/intentCompilation"))
                .and_then(Value::as_bool)
                != Some(true))
    {
        return Err(vec!["intentCompilation".to_owned()]);
    }
    negotiate_runtime_task_create_payload(payload, features)
}

/// `negotiate_runtime_task_create_payload`: select V2 or a lossless V1
/// representation for one connected Runtime. The failure carries the
/// unsupported feature names in the source's fixed order.
pub(super) fn negotiate_runtime_task_create_payload(
    payload: Value,
    runtime_features: Option<&Value>,
) -> Result<Value, Vec<String>> {
    let requested_version = payload
        .get("schemaVersion")
        .and_then(positive_int)
        .unwrap_or(1);
    if requested_version == 1 {
        return Ok(without_schema_version(payload));
    }
    let protocol = runtime_features
        .and_then(|features| features.get("runtimeTaskCreate"))
        .filter(|value| value.is_object());
    let supported_versions = supported_versions(protocol);
    let advertised_features = advertised_features(protocol);
    let required_features = required_features(&payload);

    if supported_versions.contains(&2) {
        let unsupported: Vec<String> = required_features
            .iter()
            .filter(|feature| advertised_features.get(*feature) == Some(&Value::Bool(false)))
            .cloned()
            .collect();
        if !unsupported.is_empty() {
            return Err(unsupported);
        }
        return Ok(payload);
    }
    if !required_features.is_empty() {
        return Err(required_features);
    }
    if !supported_versions.is_empty() && !supported_versions.contains(&1) {
        return Err(vec!["schemaVersion:2".to_string()]);
    }
    Ok(without_schema_version(payload))
}

/// `_supported_versions`.
fn supported_versions(protocol: Option<&Value>) -> Vec<i64> {
    protocol
        .and_then(|protocol| protocol.get("schemaVersions"))
        .and_then(Value::as_array)
        .map(|versions| versions.iter().filter_map(positive_int).collect())
        .unwrap_or_default()
}

/// `_advertised_features`.
fn advertised_features(protocol: Option<&Value>) -> Map<String, Value> {
    protocol
        .and_then(|protocol| protocol.get("features"))
        .and_then(Value::as_object)
        .map(|features| {
            features
                .iter()
                .filter(|(_, value)| value.is_boolean())
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect()
        })
        .unwrap_or_default()
}

/// `_required_features`.
fn required_features(payload: &Value) -> Vec<String> {
    let mut required: Vec<String> = FEATURE_FIELDS
        .iter()
        .filter(|(_, field)| field_is_used(payload, field))
        .map(|(feature, _)| (*feature).to_string())
        .collect();
    if uses_skills(payload) {
        required.push("skills".to_string());
    }
    if uses_worktree(payload) {
        required.push("worktree".to_string());
    }
    required
}

/// `_field_is_used`: present and not `None`, `False`, `[]` or `{}`.
fn field_is_used(payload: &Value, field: &str) -> bool {
    match payload.get(field) {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(object)) => !object.is_empty(),
        Some(_) => true,
    }
}

/// `_uses_skills`.
fn uses_skills(payload: &Value) -> bool {
    payload
        .get("executionRequest")
        .filter(|request| request.is_object())
        .is_some_and(|request| field_is_used(request, "preload_skills"))
}

/// `_uses_worktree`.
fn uses_worktree(payload: &Value) -> bool {
    payload
        .get("execution")
        .filter(|execution| execution.is_object())
        .and_then(|execution| execution.get("workspace"))
        .filter(|workspace| workspace.is_object())
        .and_then(|workspace| workspace.get("source"))
        .and_then(Value::as_str)
        == Some("git_worktree")
}

/// `_without_schema_version`.
fn without_schema_version(payload: Value) -> Value {
    let Value::Object(mut object) = payload else {
        return payload;
    };
    object.remove("schemaVersion");
    object.remove("schema_version");
    Value::Object(object)
}

/// `_positive_int`: a non-boolean integer of at least one.
fn positive_int(value: &Value) -> Option<i64> {
    value.as_i64().filter(|value| *value >= 1)
}

/// `_enforce_remote_runtime_proxy`: cloud and remote model configurations use
/// the account proxy unless the backend owns the model gateway.
pub(super) async fn enforce_remote_runtime_proxy(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    device_type: DeviceType,
    method: &str,
    mut payload: Value,
) -> Result<Value, ()> {
    if !needs_account_runtime_proxy(device_type, method, &payload) {
        return Ok(payload);
    }
    let proxy_url = app
        .proxy
        .execution_proxy_url(app.mysql, i32::try_from(user_id).map_err(|_| ())?)
        .await
        .ok_or(())?;
    apply_runtime_proxy(method, &mut payload, &proxy_url);
    tracing::info!(
        user_id,
        method,
        configured = !proxy_url.is_empty(),
        "runtime RPC account proxy policy applied"
    );
    Ok(payload)
}

pub(super) fn needs_account_runtime_proxy(
    device_type: DeviceType,
    method: &str,
    payload: &Value,
) -> bool {
    REMOTE_RUNTIME_DEVICE_TYPES.contains(&device_type)
        && RUNTIME_MODEL_CONFIG_METHODS.contains(&method)
        && next_payload_has_model_configs(payload)
}

/// `if not model_configs`: whether any model configuration is addressable.
fn next_payload_has_model_configs(payload: &Value) -> bool {
    match payload {
        Value::Array(items) => items.iter().any(next_payload_has_model_configs),
        Value::Object(object) => object.iter().any(|(key, item)| {
            if RUNTIME_MODEL_CONFIG_KEYS.contains(&key.as_str()) && item.is_object() {
                return true;
            }
            next_payload_has_model_configs(item)
        }),
        _ => false,
    }
}

/// `_runtime_model_configs` over `_set_runtime_proxy`: apply the proxy to every
/// `model_config`/`modelConfig` object without descending into it.
pub(super) fn apply_runtime_proxy(method: &str, payload: &mut Value, proxy_url: &str) {
    if method == CREATE_FROM_INTENT
        && let Some(object) = payload.as_object_mut()
    {
        // Device-side compilation resolves profiles after this request.
        object.insert(
            "creationProxyPolicy".into(),
            json!({"url": (!proxy_url.is_empty()).then_some(proxy_url)}),
        );
    }
    walk_model_configs(payload, &mut |model_config| {
        set_runtime_proxy(model_config, proxy_url)
    });
}

fn walk_model_configs(value: &mut Value, apply: &mut impl FnMut(&mut Map<String, Value>)) {
    match value {
        Value::Array(items) => {
            for item in items {
                walk_model_configs(item, apply);
            }
        }
        Value::Object(object) => {
            for (key, item) in object.iter_mut() {
                if RUNTIME_MODEL_CONFIG_KEYS.contains(&key.as_str())
                    && let Value::Object(model_config) = item
                {
                    apply(model_config);
                    continue;
                }
                walk_model_configs(item, apply);
            }
        }
        _ => {}
    }
}

/// `_set_runtime_proxy`.
pub(super) fn set_runtime_proxy(model_config: &mut Map<String, Value>, proxy_url: &str) {
    let proxy_url = if uses_backend_model_gateway(model_config) {
        ""
    } else {
        proxy_url
    };
    model_config.remove("proxy_url");
    model_config.remove("proxyUrl");
    if proxy_url.is_empty() {
        model_config.remove("proxy");
    } else {
        model_config.insert("proxy".to_string(), json!({"url": proxy_url}));
    }

    let runtime_config = model_config
        .remove("runtimeConfig")
        .filter(Value::is_object)
        .or_else(|| {
            model_config
                .get("runtime_config")
                .filter(|v| v.is_object())
                .cloned()
        })
        .unwrap_or_else(|| json!({}));
    let mut runtime_config = runtime_config.as_object().cloned().unwrap_or_default();
    let mut codex = runtime_config
        .get("codex")
        .filter(|value| value.is_object())
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    codex.insert("use_proxy".to_string(), Value::Bool(!proxy_url.is_empty()));
    codex.insert(
        "proxy_configured".to_string(),
        Value::Bool(!proxy_url.is_empty()),
    );
    runtime_config.insert("codex".to_string(), Value::Object(codex));
    model_config.insert("runtime_config".to_string(), Value::Object(runtime_config));
}

/// `_uses_backend_model_gateway`: the backend already owns the provider
/// connection, so device traffic must not use the account proxy.
fn uses_backend_model_gateway(model_config: &Map<String, Value>) -> bool {
    let Some(headers) = model_config
        .get("default_headers")
        .filter(|v| v.is_object())
    else {
        return false;
    };
    let Some(base_url) = model_config
        .get("base_url")
        .filter(|value| python_truthy(value))
        .or_else(|| {
            model_config
                .get("baseUrl")
                .filter(|value| python_truthy(value))
        })
        .and_then(Value::as_str)
    else {
        return false;
    };
    url_path(base_url).is_some_and(|path| path == MODEL_GATEWAY_PATH)
        && headers.as_object().is_some_and(|headers| {
            headers
                .keys()
                .any(|key| key.to_lowercase() == "x-wegent-model-type")
        })
}

/// `urlsplit(base_url).path.rstrip("/")`; `None` is the source's `ValueError`.
pub(super) fn url_path(base_url: &str) -> Option<String> {
    let after_scheme = match base_url.split_once("://") {
        Some((_, rest)) => rest,
        None => base_url,
    };
    // A URL without an authority (`//host/path`) keeps the source's split.
    let path = match after_scheme.find('/') {
        Some(index) => &after_scheme[index..],
        None => return Some(String::new()),
    };
    let path = path.split(['?', '#']).next().unwrap_or(path);
    let trimmed = path.trim_end_matches('/');
    // `urlsplit` rejects a netloc that cannot be parsed; the relay only ever
    // sees absolute model base URLs, so an empty result stays the root path.
    Some(if trimmed.is_empty() {
        String::new()
    } else {
        trimmed.to_string()
    })
}
