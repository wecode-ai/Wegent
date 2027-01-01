// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The schema vocabulary of Wework's own tool catalogs. Only trusted schema
//! literals and bounded field identifiers belong in a model-facing diagnostic.
//! Provider schemas and authorization remain with their respective owners.

use serde_json::Value;
use std::collections::HashSet;

pub(crate) fn call_params(request: &Value) -> Result<(&str, Value), &'static str> {
    let params = &request["params"];
    let name = params["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("tools/call requires params.name from tools/list")?;
    let arguments = match params.get("arguments") {
        None => Value::Object(Default::default()),
        Some(args) if args.is_object() => args.clone(),
        Some(_) => return Err(
            "Pass params.arguments as a JSON object matching inputSchema. Use {} for no arguments.",
        ),
    };
    Ok((name, arguments))
}

pub(crate) type Index = std::collections::BTreeMap<&'static str, &'static Value>;

pub(crate) fn index(tools: &'static [Value]) -> Index {
    tools
        .iter()
        .map(|tool| (tool["name"].as_str().expect("static tool name"), tool))
        .collect()
}

pub(crate) fn field_name(key: &str) -> &str {
    if (1..=64).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        key
    } else {
        "<unknown>"
    }
}

pub(crate) fn validate(schema: &Value, value: &Value) -> Result<(), String> {
    validate_at(schema, value, "arguments")
}

pub(crate) fn validate_at(schema: &Value, value: &Value, path: &str) -> Result<(), String> {
    Rules::Standard
        .check(schema, value)
        .map_err(|e| format!("{path}{e}"))
}

// Personal control has always required unsigned integers and nonblank names.
pub(crate) fn validate_control(schema: &Value, value: &Value) -> Result<(), String> {
    Rules::Control
        .check(schema, value)
        .map_err(|e| format!("arguments{e}"))
}

#[derive(Clone, Copy)]
enum Rules {
    Standard,
    Control,
}

impl Rules {
    fn check(self, schema: &Value, value: &Value) -> Result<(), String> {
        if let Some(expected) = schema.get("const") {
            if expected != value {
                return Err(format!(": use {expected}"));
            }
        }
        if let Some(options) = schema["enum"].as_array() {
            if !options.contains(value) {
                return Err(format!(": choose one of {}", schema["enum"]));
            }
        }
        if let Some(kind) = schema.get("type") {
            let matches = |ty: &Value| match ty.as_str() {
                Some("object") => value.is_object(),
                Some("array") => value.is_array(),
                Some("string") => value.is_string(),
                Some("boolean") => value.is_boolean(),
                Some("null") => value.is_null(),
                Some("integer") => value.is_u64() || value.is_i64(),
                Some("number") => value.is_number(),
                _ => false,
            };
            if !kind
                .as_array()
                .map_or_else(|| matches(kind), |types| types.iter().any(matches))
            {
                let hint = schema["description"]
                    .as_str()
                    .filter(|s| s.len() <= 160)
                    .unwrap_or_default();
                return Err(format!(": expected {kind}. {hint}").trim_end().to_owned());
            }
        } else if schema.get("properties").is_some() && !value.is_object() {
            return Err(": expected an object".into());
        }
        if let Some(choices) = schema["oneOf"].as_array() {
            self.variant(choices, value)?;
        }
        match value {
            Value::Object(fields) => self.object(schema, fields),
            Value::Array(items) => self.array(schema, items),
            Value::String(text) => self.string(schema, text),
            Value::Number(_) => integer_range(schema, value, self),
            _ => Ok(()),
        }
    }

    fn object(self, schema: &Value, fields: &serde_json::Map<String, Value>) -> Result<(), String> {
        let properties = &schema["properties"];
        for key in schema["required"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if !fields.contains_key(key) {
                let spec = &properties[key];
                let expected = ["const", "enum", "type"]
                    .iter()
                    .find_map(|k| spec.get(*k))
                    .map(|v| format!(", expected {v}"))
                    .unwrap_or_default();
                return Err(format!(".{key} is required{expected}"));
            }
        }
        // Opaque provider arguments need only the declared envelope checks.
        if !properties.is_object()
            && !schema["additionalProperties"].is_object()
            && schema["additionalProperties"] != false
        {
            return Ok(());
        }
        for (key, child) in fields {
            let spec = match properties.get(key) {
                Some(spec) => spec,
                None if schema["additionalProperties"].is_object() => {
                    &schema["additionalProperties"]
                }
                None if schema["additionalProperties"] == false => {
                    let allowed = properties
                        .as_object()
                        .into_iter()
                        .flat_map(|p| p.keys())
                        .take(12)
                        .map(String::as_str)
                        .collect::<Vec<_>>();
                    let hint = if allowed.is_empty() {
                        "Use {}".into()
                    } else {
                        format!(
                            "See inputSchema for allowed fields including {}",
                            allowed.join(", ")
                        )
                    };
                    return Err(format!(": Unknown field: {}. Correct or remove this key without changing the intended target. {hint}", field_name(key)));
                }
                None => continue,
            };
            self.check(spec, child)
                .map_err(|e| format!(".{}{e}", field_name(key)))?;
        }
        Ok(())
    }

    fn array(self, schema: &Value, items: &[Value]) -> Result<(), String> {
        check_length(schema, items.len(), "minItems", "maxItems", "items")?;
        let spec = schema.get("items");
        let unique = schema["uniqueItems"] == true;
        if spec.is_none() && !unique {
            return Ok(());
        }
        let mut seen = HashSet::new();
        for (index, item) in items.iter().enumerate() {
            if unique && !seen.insert(item) {
                return Err(format!("[{index}]: remove the duplicate item"));
            }
            if let Some(spec) = spec {
                self.check(spec, item)
                    .map_err(|e| format!("[{index}]{e}"))?;
            }
        }
        Ok(())
    }

    fn string(self, schema: &Value, text: &str) -> Result<(), String> {
        if schema.get("minLength").is_some() || schema.get("maxLength").is_some() {
            let limit = schema["maxLength"]
                .as_u64()
                .map(|max| max.saturating_add(1))
                .or_else(|| schema["minLength"].as_u64())
                .unwrap_or_default();
            check_length(
                schema,
                text.chars().take(limit as usize).count(),
                "minLength",
                "maxLength",
                "characters",
            )?;
            if matches!(self, Self::Control)
                && schema["minLength"].as_u64().is_some_and(|n| n > 0)
                && text.trim().is_empty()
            {
                return Err(": supply a nonblank string".into());
            }
        }
        if schema["format"] == "date-time" && chrono::DateTime::parse_from_rfc3339(text).is_err() {
            return Err(
                ": use an RFC 3339 timestamp with a time zone, e.g. 2026-01-01T00:00:00Z".into(),
            );
        }
        Ok(())
    }

    fn variant(self, choices: &[Value], value: &Value) -> Result<(), String> {
        // A shared required const selects a branch without validating unrelated
        // alternatives. Never guess a branch when several can match.
        if let Some(key) = discriminator(choices) {
            let mut matching = choices
                .iter()
                .filter(|s| value.get(key) == s["properties"][key].get("const"));
            let Some(first) = matching.next() else {
                let values = choices
                    .iter()
                    .map(|s| s["properties"][key]["const"].to_string())
                    .collect::<Vec<_>>();
                return Err(format!(".{key}: choose one of {}", values.join(", ")));
            };
            if matching.next().is_none() {
                return self.check(first, value);
            }
        }
        if choices
            .iter()
            .filter(|s| self.check(s, value).is_ok())
            .take(2)
            .count()
            == 1
        {
            return Ok(());
        }
        let alternatives = choices
            .iter()
            .map(|s| {
                if let Some(required) = s["required"].as_array().filter(|r| !r.is_empty()) {
                    return Value::Array(required.clone()).to_string();
                }
                if let Some(fields) = s["properties"].as_object() {
                    return fields.keys().cloned().collect::<Vec<_>>().join("/");
                }
                s["type"].to_string()
            })
            .collect::<Vec<_>>();
        Err(format!(
            ": use exactly one alternative from inputSchema.oneOf ({})",
            alternatives.join(" or ")
        ))
    }
}

fn discriminator(choices: &[Value]) -> Option<&str> {
    choices.first()?["required"]
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .find(|&key| {
            choices.iter().all(|s| {
                s["properties"][key].get("const").is_some()
                    && s["required"]
                        .as_array()
                        .is_some_and(|keys| keys.iter().any(|k| k == key))
            })
        })
}

fn check_length(schema: &Value, n: usize, min: &str, max: &str, unit: &str) -> Result<(), String> {
    if let Some(lower) = schema[min].as_u64().filter(|&v| (n as u64) < v) {
        return Err(format!(": supply at least {lower} {unit}"));
    }
    if let Some(upper) = schema[max].as_u64().filter(|&v| n as u64 > v) {
        return Err(format!(": supply at most {upper} {unit}"));
    }
    Ok(())
}

fn integer_range(schema: &Value, value: &Value, rules: Rules) -> Result<(), String> {
    let integer = |v: &Value| {
        v.as_i64()
            .map(i128::from)
            .or_else(|| v.as_u64().map(i128::from))
    };
    if let Some(n) = integer(value) {
        let minimum = integer(&schema["minimum"]);
        let lower = if matches!(rules, Rules::Control) && schema["type"] == "integer" {
            Some(minimum.unwrap_or(0).max(0))
        } else {
            minimum
        };
        if let Some(min) = lower.filter(|&min| n < min) {
            return Err(format!(": use an integer >= {min}"));
        }
        if let Some(max) = integer(&schema["maximum"]).filter(|&max| n > max) {
            return Err(format!(": use an integer <= {max}"));
        }
    }
    Ok(())
}
