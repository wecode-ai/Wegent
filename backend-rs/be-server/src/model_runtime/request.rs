// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `StatelessResponseCreateRequest` (`app/schemas/model_runtime.py`).

use serde_json::Value;

use crate::http_compat::FastApiError;

/// The stateless runtime request. `model_config` is the source field's
/// `runtime_model_config` alias.
pub(super) struct CreateRequest {
    pub model: String,
    pub input: Value,
    pub instructions: Option<Value>,
    pub stream: bool,
    pub metadata: Option<Value>,
    pub model_config: Option<Value>,
    pub model_ref: Option<ModelReference>,
    pub tools: Option<Value>,
}

/// `StatelessModelReference`.
pub(super) struct ModelReference {
    pub name: String,
    pub model_type: String,
    pub namespace: String,
    pub resource_user_id: i64,
}

/// Parse and validate the request body the way the pydantic model does.
pub(super) fn parse(body: Value) -> Result<CreateRequest, FastApiError> {
    let Value::Object(object) = body else {
        return Err(validation_error(serde_json::json!([{
            "type": "model_attributes_type",
            "loc": ["body"],
            "msg": "Input should be a valid dictionary or object to extract fields from",
        }])));
    };
    let model = object
        .get("model")
        .ok_or_else(|| missing("model"))?
        .as_str()
        .ok_or_else(|| type_error("model", "string_type", "Input should be a valid string"))?
        .to_string();
    let input = object.get("input").ok_or_else(|| missing("input"))?.clone();
    validate_input(&input)?;
    let instructions = optional(&object, "instructions");
    if let Some(value) = &instructions
        && !value.is_string()
    {
        return Err(type_error(
            "instructions",
            "string_type",
            "Input should be a valid string",
        ));
    }
    let stream = match object.get("stream") {
        None => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => {
            return Err(type_error(
                "stream",
                "bool_type",
                "Input should be a valid boolean",
            ));
        }
    };
    let metadata = optional_object(&object, "metadata")?;
    let model_config = optional_object(&object, "model_config")?;
    let tools = optional_array(&object, "tools")?;
    let model_ref = parse_model_ref(object.get("model_ref"))?;
    Ok(CreateRequest {
        model,
        input,
        instructions,
        stream,
        metadata,
        model_config,
        model_ref,
        tools,
    })
}

fn validate_input(input: &Value) -> Result<(), FastApiError> {
    match input {
        Value::String(_) => Ok(()),
        Value::Array(messages) => {
            for (index, message) in messages.iter().enumerate() {
                for field in ["role", "content"] {
                    let value = message
                        .get(field)
                        .ok_or_else(|| nested_missing("input", index, field))?;
                    if !value.is_string() {
                        return Err(nested_type_error(
                            "input",
                            index,
                            field,
                            "string_type",
                            "Input should be a valid string",
                        ));
                    }
                }
            }
            Ok(())
        }
        _ => Err(validation_error(serde_json::json!([{
            "type": "union_tag_invalid",
            "loc": ["body", "input"],
            "msg": "Input should be a valid string or a list of messages",
        }]))),
    }
}

fn parse_model_ref(value: Option<&Value>) -> Result<Option<ModelReference>, FastApiError> {
    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let Value::Object(object) = value else {
        return Err(type_error(
            "model_ref",
            "model_type",
            "Input should be a valid dictionary or instance of StatelessModelReference",
        ));
    };
    let required = |field: &str| -> Result<String, FastApiError> {
        object
            .get(field)
            .ok_or_else(|| nested_missing("model_ref", 0, field))?
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| {
                nested_type_error(
                    "model_ref",
                    0,
                    field,
                    "string_type",
                    "Input should be a valid string",
                )
            })
    };
    let resource_user_id = object
        .get("resource_user_id")
        .ok_or_else(|| nested_missing("model_ref", 0, "resource_user_id"))?
        .as_i64()
        .ok_or_else(|| {
            nested_type_error(
                "model_ref",
                0,
                "resource_user_id",
                "int_type",
                "Input should be a valid integer",
            )
        })?;
    Ok(Some(ModelReference {
        name: required("name")?,
        model_type: required("type")?,
        namespace: required("namespace")?,
        resource_user_id,
    }))
}

fn optional(object: &serde_json::Map<String, Value>, key: &str) -> Option<Value> {
    object.get(key).filter(|value| !value.is_null()).cloned()
}

fn optional_object(
    object: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<Value>, FastApiError> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value @ Value::Object(_)) => Ok(Some(value.clone())),
        Some(_) => Err(type_error(
            key,
            "dict_type",
            "Input should be a valid dictionary",
        )),
    }
}

fn optional_array(
    object: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<Value>, FastApiError> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value @ Value::Array(_)) => Ok(Some(value.clone())),
        Some(_) => Err(type_error(key, "list_type", "Input should be a valid list")),
    }
}

fn validation_error(detail: Value) -> FastApiError {
    FastApiError::validation(detail)
}

fn missing(field: &str) -> FastApiError {
    validation_error(serde_json::json!([{
        "type": "missing",
        "loc": ["body", field],
        "msg": "Field required",
    }]))
}

fn nested_missing(parent: &str, index: usize, field: &str) -> FastApiError {
    validation_error(serde_json::json!([{
        "type": "missing",
        "loc": ["body", parent, index, field],
        "msg": "Field required",
    }]))
}

fn type_error(field: &str, kind: &str, message: &str) -> FastApiError {
    validation_error(serde_json::json!([{
        "type": kind,
        "loc": ["body", field],
        "msg": message,
    }]))
}

fn nested_type_error(
    parent: &str,
    index: usize,
    field: &str,
    kind: &str,
    message: &str,
) -> FastApiError {
    validation_error(serde_json::json!([{
        "type": kind,
        "loc": ["body", parent, index, field],
        "msg": message,
    }]))
}
