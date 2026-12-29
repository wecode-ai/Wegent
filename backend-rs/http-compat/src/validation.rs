// SPDX-License-Identifier: Apache-2.0

//! Body validation with application-level errors and Pydantic's input coercions.
use super::FastApiError;
use serde_json::{Value, json};

fn boolean_literal(value: &str) -> Option<bool> {
    match value.to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" | "y" | "t" => Some(true),
        "false" | "0" | "no" | "off" | "n" | "f" => Some(false),
        _ => None,
    }
}

/// FastAPI boolean query parsing (Pydantic v2 accepted literals).
pub fn query_bool(name: &str, value: &str) -> Result<bool, FastApiError> {
    boolean_literal(value).ok_or_else(|| {
        FastApiError::request_validation(json!([{
            "type": "bool_parsing",
            "loc": ["query", name],
            "msg": "Input should be a valid boolean, unable to interpret input",
            "input": value,
        }]))
    })
}

/// Integer strings may contain separators between digits and a zero fraction.
/// Keep the original spelling for callers' error payloads.
pub fn lax_i64(raw: &str) -> Result<i64, std::num::ParseIntError> {
    let value = raw.trim();
    let base = match value.split_once('.') {
        Some((whole, fraction)) if !fraction.is_empty() && fraction.bytes().all(|b| b == b'0') => {
            whole
        }
        _ => value,
    };
    if !base.contains('_') {
        return base.parse();
    }
    let digits = base.strip_prefix(['+', '-']).unwrap_or(base);
    if digits
        .split('_')
        .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        return base.parse();
    }
    base.replace('_', "").parse()
}

fn decode_body(raw: &[u8], errors: &mut Vec<Value>) -> Result<Value, FastApiError> {
    let body: Value = if raw.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(raw).map_err(|error| {
            let Ok(text) = std::str::from_utf8(raw) else {
                return FastApiError::detail(
                    brz_http_server::StatusCode::BAD_REQUEST,
                    "There was an error parsing the body",
                );
            };
            let reason = wegent_python_compat::json_decode_error::describe(text, &error);
            FastApiError::request_validation([json!({
                "type": "json_invalid", "loc": ["body", reason.position],
                "msg": "JSON decode error", "input": {}, "ctx": {"error": reason.message}
            })])
        })?
    };
    if body.is_null() {
        errors.push(json!({
            "type": "missing", "loc": ["body"], "msg": "Field required", "input": null
        }));
    }
    Ok(body)
}

/// Decode a required FastAPI model before applying endpoint-specific rules.
pub fn required_json(raw: &[u8]) -> Result<Value, FastApiError> {
    let mut errors = Vec::new();
    let body = decode_body(raw, &mut errors)?;
    if errors.is_empty() {
        Ok(body)
    } else {
        Err(FastApiError::request_validation(errors))
    }
}

/// Malformed JSON preempts path validation. Otherwise report path and model
/// errors together, in the same order as FastAPI.
pub fn path_id_and_body(
    name: &str,
    raw: &str,
    body: Option<(&[u8], &[Field])>,
) -> Result<(i64, Value), FastApiError> {
    let mut errors = Vec::new();
    let id = lax_i64(raw);
    if id.is_err() {
        errors.push(json!({
            "type": "int_parsing", "loc": ["path", name],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": raw
        }));
    }
    let mut input = Value::Null;
    if let Some((bytes, fields)) = body {
        input = decode_body(bytes, &mut errors)?;
        if !input.is_null() {
            errors.extend(issues(&mut input, fields, vec![json!("body")]));
        }
    }
    match id {
        Ok(id) if errors.is_empty() => Ok((id, input)),
        _ => Err(FastApiError::request_validation(errors)),
    }
}

#[derive(Clone, Copy)]
pub struct Field {
    name: &'static str,
    rule: Rule,
    required: bool,
    nullable: bool,
}
pub const fn required(name: &'static str, rule: Rule) -> Field {
    Field {
        name,
        rule,
        required: true,
        nullable: false,
    }
}
pub const fn defaulted(name: &'static str, rule: Rule) -> Field {
    Field {
        name,
        rule,
        required: false,
        nullable: false,
    }
}
pub const fn optional(name: &'static str, rule: Rule) -> Field {
    Field {
        name,
        rule,
        required: false,
        nullable: true,
    }
}

#[derive(Clone, Copy)]
pub enum Rule {
    Text,
    Short(usize),
    Nonempty,
    Integer,
    Boolean,
    Float,
    Dict,
    Model(&'static [Field]),
    List(&'static Rule),
    Map(&'static Rule),
    Literal(&'static [&'static str]),
    Enum(&'static [&'static str]),
    Check(fn(&mut Value) -> Result<(), Issue>),
    After(&'static Rule, fn(&mut Value) -> Result<(), Issue>),
}
pub struct Issue {
    kind: &'static str,
    message: String,
    context: Option<Value>,
}
impl Issue {
    pub fn new(kind: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            context: None,
        }
    }
    pub fn context(mut self, context: Value) -> Self {
        self.context = Some(context);
        self
    }
    pub fn value(message: impl Into<String>) -> Self {
        let message = message.into();
        Self::new("value_error", format!("Value error, {message}")).context(json!({"error":{}}))
    }
    fn at(self, path: &[Value], input: &Value) -> Value {
        let mut result = json!({"type":self.kind,"loc":path,"msg":self.message,"input":input});
        if let Some(ctx) = self.context {
            result["ctx"] = ctx
        }
        result
    }
}

/// Extend a nested model with additional deployment-owned fields while
/// collecting all errors into the same HTTP response.
pub fn issues(input: &mut Value, fields: &[Field], mut path: Vec<Value>) -> Vec<Value> {
    let mut errors = vec![];
    model(input, fields, &mut path, &mut errors);
    errors
}

pub fn validate(input: &mut Value, fields: &[Field]) -> Result<(), FastApiError> {
    let errors = issues(input, fields, vec![json!("body")]);
    if errors.is_empty() {
        Ok(())
    } else {
        Err(FastApiError::request_validation(errors))
    }
}

fn model(input: &mut Value, fields: &[Field], path: &mut Vec<Value>, errors: &mut Vec<Value>) {
    let Some(object) = input.as_object_mut() else {
        errors.push(
            Issue::new(
                "model_attributes_type",
                "Input should be a valid dictionary or object to extract fields from",
            )
            .at(path, input),
        );
        return;
    };
    let original = fields
        .iter()
        .any(|f| f.required && !object.contains_key(f.name))
        .then(|| Value::Object(object.clone()));
    for field in fields {
        path.push(json!(field.name));
        match object.get_mut(field.name) {
            Some(v) if !field.nullable || !v.is_null() => visit(v, field.rule, path, errors),
            None if field.required => errors
                .push(Issue::new("missing", "Field required").at(path, original.as_ref().unwrap())),
            _ => {}
        }
        path.pop();
    }
}
fn visit(value: &mut Value, rule: Rule, path: &mut Vec<Value>, errors: &mut Vec<Value>) {
    use Rule::*;
    let issue = match rule {
        Model(fields) => return model(value, fields, path, errors),
        List(inner) if value.is_array() => {
            for (i, item) in value.as_array_mut().unwrap().iter_mut().enumerate() {
                path.push(json!(i));
                visit(item, *inner, path, errors);
                path.pop();
            }
            return;
        }
        List(_) => Issue::new("list_type", "Input should be a valid list"),
        Dict if value.is_object() => return,
        Map(inner) if value.is_object() => {
            for (name, item) in value.as_object_mut().unwrap() {
                path.push(json!(name));
                visit(item, *inner, path, errors);
                path.pop();
            }
            return;
        }
        Dict | Map(_) => Issue::new("dict_type", "Input should be a valid dictionary"),
        Literal(choices) | Enum(choices) => {
            if value.as_str().is_some_and(|s| choices.contains(&s)) {
                return;
            }
            let mut labels = choices.iter().map(|s| format!("'{s}'")).collect::<Vec<_>>();
            let last = labels.pop().unwrap_or_default();
            let expected = if labels.is_empty() {
                last
            } else {
                format!("{} or {last}", labels.join(", "))
            };
            Issue::new(
                if matches!(rule, Literal(_)) {
                    "literal_error"
                } else {
                    "enum"
                },
                format!("Input should be {expected}"),
            )
            .context(json!({"expected":expected}))
        }
        Short(max) if value.as_str().is_some_and(|s| s.chars().count() > max) => Issue::new(
            "string_too_long",
            format!("String should have at most {max} characters"),
        )
        .context(json!({"max_length":max})),
        Nonempty if value.as_str() == Some("") => Issue::new(
            "string_too_short",
            "String should have at least 1 character",
        )
        .context(json!({"min_length":1})),
        Text | Short(_) | Nonempty if value.is_string() => return,
        Text | Short(_) | Nonempty => Issue::new("string_type", "Input should be a valid string"),
        Boolean => {
            if value.is_boolean() {
                return;
            }
            let normalized = if let Some(s) = value.as_str() {
                boolean_literal(s)
            } else {
                match value.as_f64() {
                    Some(1.0) => Some(true),
                    Some(0.0) => Some(false),
                    _ => None,
                }
            };
            if let Some(b) = normalized {
                *value = Value::Bool(b);
                return;
            }
            if value.is_number() || value.is_string() {
                Issue::new(
                    "bool_parsing",
                    "Input should be a valid boolean, unable to interpret input",
                )
            } else {
                Issue::new("bool_type", "Input should be a valid boolean")
            }
        }
        Integer => {
            if value.is_i64() {
                return;
            }
            if let Some(b) = value.as_bool() {
                *value = json!(i64::from(b));
                return;
            }
            if let Some(s) = value.as_str() {
                if let Ok(n) = lax_i64(s) {
                    *value = json!(n);
                    return;
                }
                Issue::new(
                    "int_parsing",
                    "Input should be a valid integer, unable to parse string as an integer",
                )
            } else if let Some(n) = value.as_f64() {
                if n.fract() == 0.0 && n >= i64::MIN as f64 && n < -(i64::MIN as f64) {
                    *value = json!(n as i64);
                    return;
                }
                Issue::new(
                    "int_from_float",
                    "Input should be a valid integer, got a number with a fractional part",
                )
            } else {
                Issue::new("int_type", "Input should be a valid integer")
            }
        }
        Float => {
            let n = value
                .as_f64()
                .or_else(|| value.as_bool().map(|b| if b { 1.0 } else { 0.0 }))
                .or_else(|| value.as_str()?.trim().parse::<f64>().ok());
            if let Some(n) = n.filter(|n| n.is_finite()) {
                *value = json!(n);
                return;
            }
            if value.is_string() {
                Issue::new(
                    "float_parsing",
                    "Input should be a valid number, unable to parse string as a number",
                )
            } else {
                Issue::new("float_type", "Input should be a valid number")
            }
        }
        Check(check) => match check(value) {
            Ok(()) => return,
            Err(e) => e,
        },
        After(inner, check) => {
            let before = errors.len();
            let raw = value.clone();
            visit(value, *inner, path, errors);
            if before == errors.len()
                && let Err(e) = check(value)
            {
                errors.push(e.at(path, &raw));
            }
            return;
        }
    };
    errors.push(issue.at(path, value));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn malformed_json_preempts_path_errors_but_missing_body_does_not() {
        let errors = |body: &[u8]| {
            path_id_and_body("id", "bad", Some((body, &[])))
                .unwrap_err()
                .body_json()["errors"]
                .clone()
        };
        let malformed = errors(b"{");
        assert_eq!(malformed.as_array().unwrap().len(), 1);
        assert_eq!(malformed[0]["loc"], json!(["body", 1]));
        for body in [b"".as_slice(), b"null"] {
            let missing = errors(body);
            assert_eq!(missing[0]["loc"], json!(["path", "id"]));
            assert_eq!(missing[1]["loc"], json!(["body"]));
        }
    }

    #[test]
    fn lax_query_integers_require_integral_values_and_separators_between_digits() {
        for (s, n) in [("5.0", 5), (" 1_0 ", 10), ("-1_2.00", -12), ("+03", 3)] {
            assert_eq!(lax_i64(s), Ok(n))
        }
        for s in [".0", "1.", "5.2", "1__0", "1_", "_1", "1e1", "1.0_0"] {
            assert!(lax_i64(s).is_err(), "{s}")
        }
    }
}
