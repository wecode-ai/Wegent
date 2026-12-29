// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Authenticated discovery of a provider's own catalogue. This endpoint
//! deliberately does not resolve stored Model credentials or templates.

#[cfg(test)]
mod tests;
mod transport;

use crate::{
    auth::SessionUser,
    http_compat::FastApiError,
    json_compat::{python_str, python_truthy},
};
use serde_json::{Value, json};
pub(crate) use transport::client;

#[brz_http_server::post("/api/models/fetch-available-models")]
async fn fetch_available_models(
    #[inject(model_discovery_http)] model_discovery_http: &brz_http::Client,
    #[auth] _user: SessionUser,
    #[header("content-type")] content_type: Option<&str>,
    body: &[u8],
) -> Result<Value, FastApiError> {
    let request = body_dict(content_type, body)?;
    Ok(discover(model_discovery_http, &request).await)
}

fn body_dict(content_type: Option<&str>, bytes: &[u8]) -> Result<Value, FastApiError> {
    let mime = content_type
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let value = if bytes.is_empty() {
        Value::Null
    } else if mime.is_empty()
        || mime == "application/json"
        || (mime.starts_with("application/") && mime.ends_with("+json"))
    {
        serde_json::from_slice(bytes).map_err(|error| {
            let text = String::from_utf8_lossy(bytes);
            let detail = crate::json_decode_error::describe(&text, &error);
            FastApiError::request_validation([json!({
                "type": "json_invalid",
                "loc": ["body", detail.position],
                "msg": "JSON decode error",
                "input": {},
                "ctx": {"error": detail.message}
            })])
        })?
    } else {
        Value::String(String::from_utf8_lossy(bytes).into_owned())
    };
    match value {
        Value::Object(_) => Ok(value),
        Value::Null => Err(FastApiError::request_validation([
            json!({"type":"missing","loc":["body"],"msg":"Field required","input":null}),
        ])),
        invalid => {
            // A malformed form body or nested array can still contain credentials.
            let input = match invalid {
                Value::String(_) => Value::String("[redacted]".into()),
                Value::Array(ref values) if !values.is_empty() => {
                    Value::String("[redacted]".into())
                }
                value => value,
            };
            Err(FastApiError::request_validation([
                json!({"type":"dict_type","loc":["body"],"msg":"Input should be a valid dictionary","input":input}),
            ]))
        }
    }
}

#[derive(Clone, Copy)]
enum Provider {
    OpenAi,
    Anthropic,
    Gemini,
}

impl Provider {
    fn parse(value: &Value) -> Result<Self, String> {
        match value.as_str() {
            Some("openai" | "custom") => Ok(Self::OpenAi),
            Some("anthropic") => Ok(Self::Anthropic),
            Some("gemini") => Ok(Self::Gemini),
            _ => Err(format!("Unsupported provider type: {}", python_str(value))),
        }
    }

    fn project(self, data: &Value) -> Result<Vec<Value>, String> {
        let key = if matches!(self, Self::Gemini) {
            "models"
        } else {
            "data"
        };
        let Some(entries) = object(data)?.get(key) else {
            return Ok(Vec::new());
        };
        let items = match entries {
            Value::Array(items) => items,
            Value::String(s) if s.is_empty() => return Ok(Vec::new()),
            Value::Object(m) if m.is_empty() => return Ok(Vec::new()),
            Value::String(_) | Value::Object(_) => {
                return Err("'str' object has no attribute 'get'".into());
            }
            other => return Err(format!("'{}' object is not iterable", python_type(other))),
        };
        let mut models = Vec::with_capacity(items.len());
        for item in items {
            object(item)?;
            let id = &item["id"];
            let model = match self {
                Self::OpenAi => {
                    json!({"id":id,"name":id,"created":item["created"],"owned_by":item["owned_by"]})
                }
                Self::Anthropic => {
                    let name = item
                        .get("display_name")
                        .filter(|v| python_truthy(v))
                        .unwrap_or(id);
                    json!({"id":id,"name":name,"created":item["created_at"]})
                }
                Self::Gemini => {
                    let name = match item.get("name") {
                        None => "",
                        Some(Value::String(name)) => name,
                        Some(other) => {
                            return Err(format!(
                                "'{}' object has no attribute 'replace'",
                                python_type(other)
                            ));
                        }
                    };
                    let id = Value::String(name.replace("models/", ""));
                    let display = item
                        .get("displayName")
                        .filter(|v| python_truthy(v))
                        .unwrap_or(&id);
                    json!({"id":id,"name":display})
                }
            };
            models.push(model);
        }
        Ok(models)
    }
}

fn object(value: &Value) -> Result<&serde_json::Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| format!("'{}' object has no attribute 'get'", python_type(value)))
}

fn python_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "NoneType",
        Value::String(_) => "str",
        Value::Array(_) => "list",
        Value::Object(_) => "dict",
        Value::Bool(_) => "bool",
        Value::Number(n) if n.is_f64() => "float",
        Value::Number(_) => "int",
    }
}

async fn discover(client: &brz_http::Client, input: &Value) -> Value {
    match models(client, input).await {
        Ok(models) => {
            let mut response = json!({"success":true});
            response["models"] = Value::Array(models);
            response
        }
        Err(message) => json!({"success":false,"message":message,"models":[]}),
    }
}

async fn models(client: &brz_http::Client, input: &Value) -> Result<Vec<Value>, String> {
    if !python_truthy(&input["provider_type"]) || !python_truthy(&input["api_key"]) {
        return Err("Missing required fields: provider_type, api_key".into());
    }
    let provider = Provider::parse(&input["provider_type"]).map_err(|message| {
        let key = python_str(&input["api_key"]);
        if python_str(&input["provider_type"]).contains(&key) {
            "Unsupported provider type: [redacted]".to_owned()
        } else {
            message
        }
    })?;
    let data = transport::fetch(client, provider, input).await?;
    provider.project(&data)
}
