// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! FastMCP validates the generated signature before invoking the authenticated wrapper.
use serde_json::{Map, Value, json};
use std::borrow::Cow;
use wegent_mcp_transport::tools::{ParamKind, Tool};
use wegent_python_compat::json_compat::python_repr;

type Issue = (&'static str, &'static str);

pub(super) fn validate<'a>(
    tool: &Tool,
    args: &'a Map<String, Value>,
) -> Result<Cow<'a, Map<String, Value>>, String> {
    let mut checked = Cow::Borrowed(args);
    let mut issues = Vec::new();
    for param in tool.params {
        let Some(value) = args.get(param.name) else {
            if param.required {
                issues.push(issue(
                    param.name,
                    ("missing", "Field required"),
                    &Value::Object(args.clone()),
                ));
            }
            continue;
        };
        if !param.required && param.default.is_none() && value.is_null() {
            continue;
        }
        match coerce(param.kind, value) {
            Ok(Some(parsed)) => {
                checked.to_mut().insert(param.name.to_owned(), parsed);
            }
            Ok(None) => (),
            Err(reason) => issues.push(issue(param.name, reason, value)),
        }
    }
    if issues.is_empty() {
        return Ok(checked);
    }
    let count = issues.len();
    let suffix = if count == 1 { "" } else { "s" };
    Err(format!(
        "Error executing tool {0}: {count} validation error{suffix} for {0}Arguments\n{1}",
        tool.name,
        issues.join("\n")
    ))
}

fn coerce(kind: ParamKind, value: &Value) -> Result<Option<Value>, Issue> {
    match (kind, value) {
        (ParamKind::Str, Value::String(_)) | (ParamKind::Bool, Value::Bool(_)) => Ok(None),
        (ParamKind::Str, _) => Err(("string_type", "Input should be a valid string")),
        (ParamKind::Int, _) if value.is_i64() => Ok(None),
        (ParamKind::Int, Value::Bool(v)) => Ok(Some(json!(i64::from(*v)))),
        (ParamKind::Int, Value::String(raw)) => {
            let text = raw.trim();
            let integer = text
                .split_once('.')
                .filter(|(_, frac)| !frac.is_empty() && frac.bytes().all(|b| b == b'0'))
                .map_or(text, |(n, _)| n);
            integer.parse::<i64>().map(|n| Some(json!(n))).map_err(|_| {
                (
                    "int_parsing",
                    "Input should be a valid integer, unable to parse string as an integer",
                )
            })
        }
        (ParamKind::Int, Value::Number(n)) if n.is_f64() => {
            let number = n.as_f64().unwrap_or_default();
            if number.fract() != 0.0 {
                return Err((
                    "int_from_float",
                    "Input should be a valid integer, got a number with a fractional part",
                ));
            }
            number
                .to_string()
                .parse::<i64>()
                .map(|n| Some(json!(n)))
                .map_err(|_| ("int_type", "Input should be a valid integer"))
        }
        (ParamKind::Int, _) => Err(("int_type", "Input should be a valid integer")),
        (ParamKind::Bool, Value::String(_) | Value::Number(_)) => {
            let parsed = match value.as_str().map(str::to_ascii_lowercase).as_deref() {
                Some("1" | "yes" | "y" | "t" | "true" | "on") => true,
                Some("0" | "no" | "n" | "f" | "false" | "off") => false,
                None if value.as_f64() == Some(1.) => true,
                None if value.as_f64() == Some(0.) => false,
                _ => {
                    return Err((
                        "bool_parsing",
                        "Input should be a valid boolean, unable to interpret input",
                    ));
                }
            };
            Ok(Some(json!(parsed)))
        }
        (ParamKind::Bool, _) => Err(("bool_type", "Input should be a valid boolean")),
        _ => Ok(None),
    }
}

fn issue(name: &str, (kind, message): Issue, input: &Value) -> String {
    let ty = match input {
        Value::Null => "NoneType",
        Value::Bool(_) => "bool",
        Value::Number(n) if n.is_f64() => "float",
        Value::Number(_) => "int",
        Value::String(_) => "str",
        Value::Array(_) => "list",
        Value::Object(_) => "dict",
    };
    let mut repr = python_repr(input);
    let len = repr.chars().count();
    if len > 50 {
        repr = format!(
            "{}...{}",
            repr.chars().take(25).collect::<String>(),
            repr.chars().skip(len - 24).collect::<String>()
        );
    }
    format!(
        "{name}\n  {message} [type={kind}, input_value={repr}, input_type={ty}]\n    For further information visit https://errors.pydantic.dev/2.12/v/{kind}"
    )
}
