use super::{push_text, TextGenerationError};
use serde_json::{json, Value};

// Messages requires an output budget even when the model configuration omits it.
const DEFAULT_TEXT_MAX_TOKENS: u64 = 8192;

pub(super) fn build_request(
    mut responses: Value,
    schema: Option<&Value>,
) -> Result<Value, TextGenerationError> {
    if responses["max_output_tokens"].is_null() {
        responses["max_output_tokens"] = json!(DEFAULT_TEXT_MAX_TOKENS);
    }
    let (mut request, _) = super::super::anthropic::responses_to_anthropic(&responses)
        .map_err(|_| TextGenerationError::InvalidRequest)?;
    if let Some(schema) = schema {
        let mut wire_schema = schema.clone();
        normalize_wire_schema(&mut wire_schema);
        request["output_config"] =
            json!({"format": {"type": "json_schema", "schema": wire_schema}});
    }
    Ok(request)
}

pub(super) fn compile_schema(schema: &Value) -> Result<jsonschema::Validator, TextGenerationError> {
    jsonschema::options()
        .offline()
        .should_validate_formats(true)
        .build(schema)
        .map_err(|_| TextGenerationError::InvalidRequest)
}

// The Anthropic SDK removes these constraints from the grammar it sends. The
// caller's original schema is used to validate every completed response.
fn normalize_wire_schema(schema: &mut Value) {
    let Some(object) = schema.as_object_mut() else {
        return;
    };
    for keyword in [
        "minLength",
        "maxLength",
        "pattern",
        "minimum",
        "maximum",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "multipleOf",
        "maxItems",
    ] {
        object.remove(keyword);
    }
    if object
        .get("minItems")
        .and_then(Value::as_u64)
        .is_some_and(|items| items > 1)
    {
        object.remove("minItems");
    }
    for keyword in ["properties", "$defs", "definitions", "patternProperties"] {
        if let Some(children) = object.get_mut(keyword).and_then(Value::as_object_mut) {
            children.values_mut().for_each(normalize_wire_schema);
        }
    }
    for keyword in ["anyOf", "allOf", "oneOf", "prefixItems"] {
        if let Some(children) = object.get_mut(keyword).and_then(Value::as_array_mut) {
            children.iter_mut().for_each(normalize_wire_schema);
        }
    }
    if let Some(items) = object.get_mut("items") {
        normalize_wire_schema(items);
    }
}

#[derive(Default)]
pub(super) struct MessageStream {
    natural_stop: bool,
}

impl MessageStream {
    pub(super) fn apply(
        &mut self,
        event: &Value,
        name: Option<&str>,
        text: &mut String,
        on_delta: &mut impl FnMut(&str),
    ) -> Result<bool, TextGenerationError> {
        match event["type"].as_str().or(name) {
            Some("content_block_start") => {
                let block = &event["content_block"];
                match block["type"].as_str() {
                    Some("text") => self.append(block, text, on_delta)?,
                    Some("thinking" | "redacted_thinking") => (),
                    _ => return Err(TextGenerationError::InvalidOutput),
                }
            }
            Some("content_block_delta") => {
                let delta = &event["delta"];
                match delta["type"].as_str() {
                    Some("text_delta") => self.append(delta, text, on_delta)?,
                    Some("input_json_delta") => return Err(TextGenerationError::InvalidOutput),
                    _ => (),
                }
            }
            Some("message_delta") => match event["delta"]["stop_reason"].as_str() {
                Some("end_turn") => self.natural_stop = true,
                Some("refusal") => return Err(TextGenerationError::Refused),
                Some(_) => return Err(TextGenerationError::Incomplete),
                None => (),
            },
            Some("message_stop") => {
                return if self.natural_stop {
                    Ok(true)
                } else {
                    Err(TextGenerationError::Incomplete)
                };
            }
            Some("error") => return Err(TextGenerationError::Failed),
            _ => (),
        }
        Ok(false)
    }

    fn append(
        &self,
        block: &Value,
        text: &mut String,
        on_delta: &mut impl FnMut(&str),
    ) -> Result<(), TextGenerationError> {
        if self.natural_stop {
            return Err(TextGenerationError::InvalidOutput);
        }
        let delta = block["text"]
            .as_str()
            .ok_or(TextGenerationError::InvalidOutput)?;
        push_text(text, delta, on_delta)
    }
}
