// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Trusted rerank model metadata, fingerprints, and endpoint approval views.

use super::{ApprovedRecord, KindRow, ModelRef, ModelRefView};
use crate::pydantic_datetime;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use url::Url;

pub(super) fn spec_of(kind: &KindRow) -> Option<&Map<String, Value>> {
    kind.json.0.get("spec").and_then(Value::as_object)
}

pub(super) fn model_category(spec: &Map<String, Value>) -> String {
    let raw = spec
        .get("modelType")
        .filter(|value| !value.is_null())
        .or_else(|| {
            spec.get("modelConfig")
                .and_then(Value::as_object)
                .and_then(|config| config.get("modelType"))
                .filter(|value| !value.is_null())
        });
    let value = match raw {
        Some(Value::String(text)) => text.trim().to_ascii_lowercase(),
        Some(other) => other.to_string().trim().to_ascii_lowercase(),
        None => String::new(),
    };
    if value.is_empty() {
        "llm".to_string()
    } else {
        value
    }
}

pub(super) fn display_name(kind: &KindRow) -> Option<String> {
    kind.json
        .0
        .get("metadata")
        .and_then(Value::as_object)
        .and_then(|metadata| metadata.get("displayName"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

pub(super) fn is_public_visible(json: &Value) -> bool {
    json.get("spec")
        .and_then(Value::as_object)
        .and_then(|spec| spec.get("isVisible"))
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

pub(super) fn is_public_allowed_for_user(json: &Value, user_name: &str) -> bool {
    let Some(spec) = json.get("spec").and_then(Value::as_object) else {
        return true;
    };
    if spec.get("allowedUsersEnabled").and_then(Value::as_bool) != Some(true) {
        return true;
    }
    spec.get("allowedUsers")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            !user_name.is_empty()
                && items
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|name| name.trim() == user_name)
        })
}

pub(super) fn canonical_json(value: &Value) -> String {
    fn render(value: &Value, out: &mut String) {
        match value {
            Value::Null => out.push_str("null"),
            Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
            Value::Number(number) => out.push_str(&number.to_string()),
            Value::String(text) => {
                out.push_str(&serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into()))
            }
            Value::Array(items) => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    render(item, out);
                }
                out.push(']');
            }
            Value::Object(object) => {
                out.push('{');
                let sorted: BTreeMap<&String, &Value> = object.iter().collect();
                for (index, (key, item)) in sorted.into_iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(key).unwrap_or_else(|_| "\"\"".into()));
                    out.push(':');
                    render(item, out);
                }
                out.push('}');
            }
        }
    }
    let mut output = String::new();
    render(value, &mut output);
    output
}

pub(super) fn model_fingerprint(kind: &KindRow) -> String {
    let spec = kind.json.0.get("spec").cloned().unwrap_or(Value::Null);
    let spec_object = spec.as_object();
    let model_config = spec_object
        .and_then(|spec| spec.get("modelConfig"))
        .and_then(Value::as_object);
    let env = model_config
        .and_then(|config| config.get("env"))
        .and_then(Value::as_object);
    let category = spec_object
        .map(model_category)
        .unwrap_or_else(|| "llm".to_string());
    let snapshot = json!({
        "id": kind.id,
        "kind": kind.kind.clone(),
        "name": kind.name.clone(),
        "namespace": kind.namespace.clone(),
        "user_id": kind.user_id,
        "updated_at": kind.updated_at.map(pydantic_datetime),
        "model_type": category,
        "protocol": spec_object.and_then(|spec| spec.get("protocol")).cloned().unwrap_or(Value::Null),
        "api_format": spec_object.and_then(|spec| spec.get("apiFormat")).cloned().unwrap_or(Value::Null),
        "base_url": env.and_then(|env| env.get("base_url")).cloned().unwrap_or(Value::Null),
        "model_id": env.and_then(|env| env.get("model_id")).cloned().unwrap_or(Value::Null),
        "provider": env.and_then(|env| env.get("model")).cloned().unwrap_or(Value::Null),
        "rerank_config": spec_object.and_then(|spec| spec.get("rerankConfig")).cloned().unwrap_or(Value::Null),
    });
    let canonical = canonical_json(&snapshot);
    let mut hasher = Sha256::new();
    hasher.update(canonical.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{:02x}", *byte))
        .collect()
}

pub(super) fn origin_key(url: &Url) -> (String, String, u16) {
    let host = match url.host() {
        Some(url::Host::Domain(domain)) => domain.to_ascii_lowercase(),
        Some(url::Host::Ipv4(address)) => address.to_string(),
        Some(url::Host::Ipv6(address)) => address.to_string(),
        None => String::new(),
    };
    (
        url.scheme().to_ascii_lowercase(),
        host,
        url.port_or_known_default().unwrap_or(0),
    )
}

pub(super) fn allowed_origins_from<I: IntoIterator<Item = String>>(
    entries: I,
) -> Vec<(String, String, u16)> {
    entries
        .into_iter()
        .filter_map(|entry| {
            if entry
                .chars()
                .any(|ch| ch.is_control() || ch.is_whitespace())
            {
                return None;
            }
            let parsed = Url::parse(&entry).ok()?;
            if !matches!(parsed.scheme(), "http" | "https")
                || parsed.host_str().is_none()
                || !parsed.username().is_empty()
                || parsed.password().is_some()
                || !matches!(parsed.path(), "" | "/")
                || parsed.query().is_some()
                || parsed.fragment().is_some()
            {
                return None;
            }
            Some(origin_key(&parsed))
        })
        .collect()
}

pub(super) fn allowed_origins() -> Vec<(String, String, u16)> {
    let raw = wegent_backend_config::env_or_dotenv("KNOWLEDGE_RERANK_ALLOWED_TARGETS")
        .unwrap_or_default();
    let entries: Vec<String> = if raw.trim().starts_with('[') {
        serde_json::from_str::<Vec<Value>>(raw.trim())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|value| value.as_str().map(str::to_owned))
            .collect()
    } else {
        raw.split(',')
            .map(str::trim)
            .filter(|item| !item.is_empty())
            .map(str::to_owned)
            .collect()
    };
    allowed_origins_from(entries)
}

pub(super) fn endpoint_url_reason(base_url: &Value) -> Option<&'static str> {
    let Some(raw) = base_url.as_str() else {
        return Some("invalid_endpoint");
    };
    if raw.is_empty()
        || raw.trim() != raw
        || raw
            .chars()
            .any(|ch| matches!(ch, '\r' | '\n' | '\t' | ' ' | '{' | '}' | '\\'))
    {
        return Some("invalid_endpoint");
    }
    let Ok(parsed) = Url::parse(raw) else {
        return Some("invalid_endpoint");
    };
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Some("invalid_endpoint");
    }
    if !allowed_origins().contains(&origin_key(&parsed)) {
        return Some("target_not_allowed");
    }
    None
}

pub(super) fn endpoint_validation_reason(kind: &KindRow, _fingerprint: &str) -> Option<String> {
    let Some(spec) = spec_of(kind) else {
        return Some("invalid_model".to_string());
    };
    if !is_public_visible(&kind.json.0) {
        return Some("hidden".to_string());
    }
    let model_config = spec.get("modelConfig").and_then(Value::as_object);
    let env = model_config
        .and_then(|config| config.get("env"))
        .and_then(Value::as_object);
    let Some(env) = env else {
        return Some("invalid_endpoint".to_string());
    };
    let model_id = env.get("model_id").and_then(Value::as_str);
    if model_id.is_none_or(|model| {
        model.trim().is_empty() || model.chars().any(|ch| matches!(ch, '\r' | '\n' | '\t'))
    }) {
        return Some("invalid_endpoint".to_string());
    }
    endpoint_url_reason(env.get("base_url").unwrap_or(&Value::Null)).map(str::to_owned)
}

pub(super) fn approval_status(
    kind: Option<&KindRow>,
    record: &ApprovedRecord,
) -> (bool, Option<String>) {
    let Some(kind) = kind else {
        return (false, Some("missing".into()));
    };
    if kind.name != record.name || kind.namespace != record.namespace || kind.user_id != 0 {
        return (false, Some("identity_changed".into()));
    }
    let Some(spec) = spec_of(kind) else {
        return (false, Some("not_rerank".into()));
    };
    if model_category(spec) != "rerank" {
        return (false, Some("not_rerank".into()));
    }
    let current = model_fingerprint(kind);
    if current != record.fingerprint {
        return (false, Some("changed".into()));
    }
    let reason = endpoint_validation_reason(kind, &current);
    (reason.is_none(), reason)
}

pub(super) fn ref_view(reference: &ModelRef, kind: Option<&KindRow>) -> ModelRefView {
    ModelRefView {
        id: reference.id,
        name: reference.name.clone(),
        namespace: reference.namespace.clone(),
        display_name: kind.and_then(display_name),
    }
}

pub(super) fn model_ref_view(kind: &KindRow) -> ModelRefView {
    ModelRefView {
        id: kind.id,
        name: kind.name.clone(),
        namespace: kind.namespace.clone(),
        display_name: display_name(kind),
    }
}
