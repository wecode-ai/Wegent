// SPDX-License-Identifier: Apache-2.0
//! Shared JSON Schema form projection and typed responses for MCP and ACP.
use serde_json::{json, Value};
use wegent_protocol::JsonFields;

use std::collections::HashMap;

type Fields = serde_json::Map<String, Value>;

fn choices(field: &Value) -> Vec<(&str, &str)> {
    let item = field.get("items").unwrap_or(field);
    if let Some(options) = item.get_array("oneOf").or_else(|| item.get_array("anyOf")) {
        return options
            .iter()
            .filter_map(|option| {
                let value = option.get_str("const")?;
                Some((option.get_str("title").unwrap_or(value), value))
            })
            .collect();
    }
    let names = item.get_array("enumNames");
    item.get_array("enum")
        .into_iter()
        .flatten()
        .enumerate()
        .filter_map(|(index, value)| {
            let value = value.as_str()?;
            let label = names
                .and_then(|names| names.get(index))
                .and_then(Value::as_str)
                .unwrap_or(value);
            Some((label, value))
        })
        .collect()
}

// Some schemas pair a choice with a separate optional free-text field.
// Preserve both wire keys while presenting a single question.
fn other_fields<'a>(schema: &Value, fields: &'a Fields) -> HashMap<&'a str, &'a str> {
    let required = schema
        .get_array("required")
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<std::collections::HashSet<_>>();
    fields
        .iter()
        .filter_map(|(id, field)| {
            let base = id.strip_suffix("_other")?;
            (field["type"] == "string"
                && !required.contains(id.as_str())
                && !choices(fields.get(base)?).is_empty())
            .then_some((base, id.as_str()))
        })
        .collect()
}

pub(crate) fn questions(schema: &Value) -> Vec<Value> {
    let Some(fields) = schema.get_object("properties") else {
        return Vec::new();
    };
    let others = other_fields(schema, fields);
    fields
        .iter()
        .filter_map(|(id, field)| {
            if id
                .strip_suffix("_other")
                .is_some_and(|base| others.contains_key(base))
            {
                return None;
            }
            let title = field.get_str("title").unwrap_or(id);
            let text = field.get_str("description").unwrap_or(title);
            let mut question = json!({"id":id,"question":text});
            if title != text {
                question["header"] = json!(title);
            }
            let options = if field["type"] == "boolean" {
                vec![
                    json!({"label":"true","description":"Yes"}),
                    json!({"label":"false","description":"No"}),
                ]
            } else {
                choices(field)
                    .into_iter()
                    .map(|(label, value)| json!({"label":label,"description":value}))
                    .collect()
            };
            if !options.is_empty() {
                question["options"] = Value::Array(options);
                if field["type"] == "array" {
                    question["multi_select"] = json!(true);
                }
                if others.contains_key(id.as_str()) {
                    question["is_other"] = json!(true);
                }
            }
            Some(question)
        })
        .collect()
}

pub(crate) fn content(schema: &Value, answers: &Value) -> Value {
    let mut content = Fields::new();
    let Some(fields) = schema.get_object("properties") else {
        return json!({});
    };
    let others = other_fields(schema, fields);
    for (id, answer) in answers.as_object().into_iter().flatten() {
        let Some(field) = fields.get(id) else {
            continue;
        };
        let Some(values) = answer.get_array("answers") else {
            continue;
        };
        let options = choices(field).into_iter().collect::<HashMap<_, _>>();
        let mut strings = values.iter().filter_map(Value::as_str);
        if let (Some(other), Some(text)) = (others.get(id.as_str()), strings.clone().next()) {
            if !options.contains_key(text) && !text.is_empty() {
                content.insert((*other).to_owned(), json!(text));
                continue;
            }
        }
        let mut mapped = strings
            .by_ref()
            .map(|text| options.get(text).copied().unwrap_or(text));
        if field["type"] == "array" {
            content.insert(
                id.clone(),
                Value::Array(mapped.map(|value| json!(value)).collect()),
            );
        } else if let Some(value) = mapped.next().and_then(|value| scalar(field, value)) {
            content.insert(id.clone(), value);
        }
    }
    Value::Object(content)
}

fn scalar(property: &Value, value: &str) -> Option<Value> {
    match property.get_str("type") {
        Some("boolean") => value.parse::<bool>().ok().map(Value::Bool),
        Some("integer") => value
            .parse::<i64>()
            .ok()
            .map(|value| Value::Number(value.into())),
        Some("number") => {
            serde_json::Number::from_f64(value.parse::<f64>().ok()?).map(Value::Number)
        }
        _ => Some(Value::String(value.to_owned())),
    }
}

#[test]
fn question_choices_round_trip_to_typed_form_fields() {
    let schema = json!({"properties":{
        "drink":{"type":"string","title":"Drink?","oneOf":[{"title":"Tea","const":"1"}]},
        "drink_other":{"type":"string","title":"Other"},
        "colors":{"type":"array","items":{"anyOf":[{"title":"Red","const":"1"},{"title":"Blue","const":"2"}]}}
    }});
    let fields = questions(&schema);
    assert_eq!(fields.len(), 2);
    assert!(fields
        .iter()
        .any(|field| field["id"] == "colors" && field["multi_select"] == true));
    let answers = json!({"drink":{"answers":["Coffee"]},"colors":{"answers":["Blue","Red"]}});
    assert_eq!(
        content(&schema, &answers),
        json!({"drink_other":"Coffee","colors":["2","1"]})
    );
}
