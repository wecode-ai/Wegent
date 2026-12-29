// SPDX-License-Identifier: Apache-2.0
use super::{FastApiError, Update, Value, bad, boolean, invalid, json};

fn unsafe_keys(v: &Value, path: &str, out: &mut Vec<String>) {
    match v {
        Value::Object(map) => {
            for (key, val) in map {
                let path = format!("{path}.{key}");
                if matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
                    out.push(path.clone())
                }
                unsafe_keys(val, &path, out);
            }
        }
        Value::Array(list) => {
            for (i, val) in list.iter().enumerate() {
                unsafe_keys(val, &format!("{path}[{i}]"), out)
            }
        }
        _ => {}
    }
}
fn decision(spec: &Value) -> Result<(), FastApiError> {
    let fail = |msg: &str| invalid("json", msg);
    let endpoint = match spec["protocol"].as_str() {
        Some("openai") => "decisions",
        Some("systemone") => "systemone",
        _ => return Err(fail("Decision protocol must be systemone or openai")),
    };
    if !spec["apiFormat"].is_null() {
        return Err(fail("Decision models must not declare a chat apiFormat"));
    }
    let env = &spec["modelConfig"]["env"];
    if !env.is_object() {
        return Err(fail("Decision modelConfig.env is required"));
    }
    for k in ["model_id", "base_url", "api_key"] {
        if env[k].as_str().is_none_or(|s| s.trim().is_empty()) {
            return Err(fail(&format!("Decision modelConfig.env.{k} is required")));
        }
    }
    let id = env["model_id"].as_str().unwrap();
    if !wegent_resource_store::decision_model::valid_model_id(id) {
        return Err(fail("Decision model_id must be a valid model identifier"));
    }
    let headers = &env["custom_headers"];
    if !headers.is_null()
        && headers
            .as_object()
            .is_none_or(|o| o.values().any(|x| !x.is_string()))
    {
        return Err(fail("Decision custom_headers must contain string values"));
    }
    if wegent_resource_store::decision_model::validate_spec(spec).is_ok() {
        return Ok(());
    }
    let url = url::Url::parse(env["base_url"].as_str().unwrap().trim())
        .map_err(|_| fail("Decision base_url must be a valid HTTPS URL"))?;
    if url.scheme() != "https"
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(fail("Decision base_url must be a plain HTTPS URL"));
    }
    match url.path().trim_end_matches('/').rsplit('/').next() {
        Some("" | "v1") => Ok(()),
        Some(last) if last == endpoint => Ok(()),
        Some("systemone" | "decisions") => Err(fail("Decision endpoint does not match protocol")),
        _ => Err(fail(
            "Decision base_url must end in /v1 or the protocol endpoint",
        )),
    }
}
pub(crate) const SPEC_FIELDS: [&str; 23] = [
    "modelConfig",
    "isCustomConfig",
    "protocol",
    "apiFormat",
    "costIndex",
    "capability",
    "contextWindow",
    "maxOutputTokens",
    "modelType",
    "modelGroup",
    "modelSubGroup",
    "ttsConfig",
    "sttConfig",
    "embeddingConfig",
    "rerankConfig",
    "modelCapabilities",
    "videoConfig",
    "imageConfig",
    "isAdvanced",
    "isWeworkAvailable",
    "isVisible",
    "allowedUsers",
    "allowedUsersEnabled",
];

// Model.model_dump(exclude_unset=True) emits declared fields first.
fn order(value: &mut Value, fields: &[&str]) {
    let Some(map) = value.as_object_mut() else {
        return;
    };
    let mut rest = std::mem::take(map);
    for &field in fields {
        if let Some(item) = rest.shift_remove(field) {
            map.insert(field.into(), item);
        }
    }
    map.extend(rest);
}

pub(super) fn validate(doc: &mut Value) -> Result<(), FastApiError> {
    let fail = |s: &str| invalid("json", s);
    if !doc["metadata"]["name"].is_string() {
        return Err(fail("Model metadata.name is required"));
    }
    doc.as_object_mut().unwrap().retain(|key, _| {
        matches!(
            key.as_str(),
            "apiVersion" | "kind" | "metadata" | "spec" | "status"
        )
    });
    doc["metadata"].as_object_mut().unwrap().retain(|key, _| {
        matches!(
            key.as_str(),
            "name" | "namespace" | "displayName" | "labels"
        )
    });
    validate_spec(&mut doc["spec"])?;
    order(doc, &["apiVersion", "kind", "metadata", "spec", "status"]);
    order(
        &mut doc["metadata"],
        &["name", "namespace", "displayName", "labels"],
    );
    order(&mut doc["spec"], &SPEC_FIELDS);
    if let Some(status) = doc.get_mut("status") {
        order(status, &["state", "message"]);
    }
    Ok(())
}

pub(crate) fn validate_spec(spec: &mut Value) -> Result<(), FastApiError> {
    let fail = |s: &str| invalid("json", s);
    if !spec.is_object() {
        return Err(fail("Public model JSON spec must be an object"));
    }
    let mut paths = Vec::new();
    unsafe_keys(spec, "spec", &mut paths);
    if !paths.is_empty() {
        return Err(fail(&format!(
            "Model spec contains unsafe key names: {}",
            paths.join(", ")
        )));
    }
    if !spec["modelConfig"].is_object() {
        return Err(fail("Model modelConfig must be an object"));
    }
    if spec["modelType"].is_null() && !spec["modelConfig"]["modelType"].is_null() {
        spec["modelType"] = spec["modelConfig"]["modelType"].clone();
    }
    match spec.get("modelType") {
        None | Some(Value::Null) => {}
        Some(Value::String(x)) if x == "decision" => decision(spec)?,
        Some(Value::String(x))
            if matches!(
                x.as_str(),
                "llm" | "tts" | "stt" | "embedding" | "rerank" | "video" | "image"
            ) => {}
        _ => return Err(fail("Invalid model category")),
    }
    if !spec["apiFormat"].is_null()
        && !matches!(
            spec["apiFormat"].as_str(),
            Some("chat/completions" | "responses")
        )
    {
        return Err(fail("Invalid API format"));
    }
    if spec.get("isVisible").is_some_and(Value::is_null) {
        return Err(fail("Input should be a valid boolean"));
    }
    if !spec["embeddingConfig"].is_null() {
        let config = &mut spec["embeddingConfig"];
        if !config.is_object() {
            return Err(fail("Invalid embedding configuration"));
        }
        if !config["dimensions"].is_null() {
            let v = &config["dimensions"];
            let n = v
                .as_i64()
                .or_else(|| v.as_str()?.trim().parse().ok())
                .ok_or_else(|| fail("Invalid embedding dimensions"))?;
            config["dimensions"] = json!(n);
        }
    }
    let interfaces = &spec["modelConfig"]["interfaces"];
    if !interfaces.is_null() {
        for (protocol, endpoint) in interfaces
            .as_object()
            .ok_or_else(|| fail("Model interfaces must be an object"))?
        {
            if !matches!(
                protocol.as_str(),
                "openai-responses" | "openai-chat-completions" | "anthropic-messages"
            ) {
                return Err(fail("Unsupported model interface protocol"));
            }
            if endpoint.as_object().is_none_or(|o| {
                o.iter().any(|(k, v)| {
                    !matches!(k.as_str(), "base_url" | "model_id")
                        || v.as_str().is_none_or(|s| s.trim().is_empty())
                })
            }) {
                return Err(fail("Invalid model interface fields"));
            }
        }
    }
    if spec["costIndex"].is_number() {
        spec["costIndex"] = Value::String(spec["costIndex"].to_string());
    }
    for field in [
        "isVisible",
        "isAdvanced",
        "isCustomConfig",
        "isWeworkAvailable",
        "allowedUsersEnabled",
    ] {
        if let Some(value) = boolean(spec, field)? {
            spec[field] = Value::Bool(value)
        }
    }
    Ok(())
}
fn dimensions(name: &str, spec: &Value, stored: &Value) -> Result<(), FastApiError> {
    let dim = |v: &Value| {
        v["embeddingConfig"]["dimensions"]
            .as_u64()
            .filter(|n| *n > 0)
    };
    let embedding = |v: &Value| {
        v["modelType"]
            .as_str()
            .or_else(|| v["modelConfig"]["modelType"].as_str())
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("embedding"))
    };
    if !embedding(spec) && !embedding(stored) && dim(stored).is_none() {
        return Ok(());
    }
    let n=dim(spec).ok_or_else(||bad(format!("Embedding model '{name}' must declare the positive integer embeddingConfig.dimensions that matches the existing collection; the value is immutable once declared")))?;
    if let Some(old) = dim(stored).filter(|x| *x != n) {
        return Err(bad(format!(
            "Embedding model '{name}' declares immutable embeddingConfig.dimensions {old}; {n} is not allowed"
        )));
    }
    Ok(())
}
pub(super) fn merge(name: &str, old: &Value, input: Update<'_>) -> Result<Value, FastApiError> {
    let replace = input.doc.is_some();
    let mut doc = input.doc.unwrap_or_else(|| old.clone());
    if replace {
        dimensions(name, &doc["spec"], &old["spec"])?;
    }
    if replace || input.visible.is_some() || input.advanced.is_some() {
        if !doc.is_object() {
            doc = json!({})
        }
        if !doc["spec"].is_object() {
            if input.visible.is_some() && doc.get("spec").is_some() {
                return Err(FastApiError::detail(
                    brz_http_server::StatusCode::UNPROCESSABLE_ENTITY,
                    "Public model JSON spec must be an object",
                ));
            }
            doc["spec"] = json!({});
        }
        if replace || input.visible.is_some() {
            doc["spec"]["isVisible"] = Value::Bool(
                input
                    .visible
                    .or_else(|| doc["spec"]["isVisible"].as_bool())
                    .or_else(|| old["spec"]["isVisible"].as_bool())
                    .unwrap_or(true),
            );
        }
        if let Some(v) = input.advanced {
            doc["spec"]["isAdvanced"] = Value::Bool(v)
        }
    }
    Ok(doc)
}
#[cfg(test)]
mod tests {
    use super::super::{Resource, parse};
    use super::*;
    #[test]
    fn changing_category_cannot_drop_or_replace_dimensions() {
        let old = json!({"embeddingConfig":{"dimensions":32}});
        assert!(dimensions("model", &json!({"modelType":"llm"}), &old).is_err());
        assert!(dimensions("model", &json!({"embeddingConfig":{"dimensions":64}}), &old).is_err());
        assert!(dimensions("model", &old, &old).is_ok());
    }
    #[test]
    fn visibility_inherits_stored_flag_and_overrides_payload() {
        let old = json!({"spec":{"isVisible":false}});
        let mut body =
            json!({"json":{"metadata":{"name":"a"},"spec":{"modelConfig":{}}},"is_advanced":true});
        let update =
            |v: &Value| merge("a", &old, parse(Resource::Model, v, false).unwrap()).unwrap();
        assert_eq!(
            update(&body)["spec"],
            json!({"modelConfig":{},"isVisible":false,"isAdvanced":true})
        );
        body["is_visible"] = json!(true);
        assert_eq!(update(&body)["spec"]["isVisible"], true);
    }
    #[test]
    fn model_dump_orders_supplied_fields_without_inserting_defaults() {
        let mut doc = json!({"spec":{"isVisible":false,"modelConfig":{}}, "metadata":{"name":"m"},"kind":"Model"});
        validate(&mut doc).unwrap();
        assert_eq!(
            doc.to_string(),
            r#"{"kind":"Model","metadata":{"name":"m"},"spec":{"modelConfig":{},"isVisible":false}}"#
        );
    }
    #[test]
    fn rejects_unsafe_nested_config() {
        assert!(validate(&mut json!({"metadata":{"name":"m"},"spec":{"modelConfig":{"env":[{"__proto__":"x"}]}}})).is_err());
    }
}
