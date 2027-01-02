// SPDX-License-Identifier: Apache-2.0
//! Shared JSON Schema form projection and typed responses for MCP and ACP.
use serde_json::{json, Value};
use wegent_protocol::JsonFields;

use std::collections::{HashMap, HashSet};

type Fields = serde_json::Map<String, Value>;

fn choices(field: &Value) -> Vec<(String, &str)> {
    let options = raw_choices(field);
    let mut seen = HashSet::new();
    let ambiguous = options.iter().any(|(label, _)| !seen.insert(label.trim()));
    options
        .into_iter()
        .enumerate()
        .map(|(index, (label, value))| {
            let label = label.trim();
            let title = if ambiguous {
                format!("{}. {label}", index + 1)
            } else {
                label.to_owned()
            };
            (title, value)
        })
        .collect()
}

fn raw_choices(field: &Value) -> Vec<(&str, &str)> {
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
fn other_fields<'a>(required: &HashSet<&str>, fields: &'a Fields) -> HashMap<&'a str, &'a str> {
    fields
        .iter()
        .filter_map(|(id, field)| {
            let base = id.strip_suffix("_other")?;
            (field["type"] == "string"
                && !required.contains(id.as_str())
                && !required.contains(base)
                && !raw_choices(fields.get(base)?).is_empty())
            .then_some((base, id.as_str()))
        })
        .collect()
}

struct Field {
    kind: String,
    options: HashMap<String, String>,
    other: Option<String>,
    required: bool,
}

#[derive(Default)]
pub(crate) struct Form {
    fields: HashMap<String, Field>,
    required: usize,
}

impl Form {
    pub(crate) fn new(schema: &Value, mut questions: Option<&mut Vec<Value>>) -> Self {
        let Some(fields) = schema.get_object("properties") else {
            return Self::default();
        };
        let required = schema
            .get_array("required")
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<HashSet<_>>();
        let others = other_fields(&required, fields);
        let mut form = Self {
            fields: HashMap::with_capacity(fields.len()),
            required: required.len(),
        };
        for (id, field) in fields {
            if id
                .strip_suffix("_other")
                .is_some_and(|base| others.contains_key(base))
            {
                continue;
            }
            let options = choices(field);
            let other = others.get(id.as_str()).copied();
            if let Some(output) = questions.as_mut() {
                output.push(question(id, field, &options, other.is_some()));
            }
            form.fields.insert(
                id.clone(),
                Field {
                    kind: field.get_str("type").unwrap_or("string").to_owned(),
                    options: options
                        .into_iter()
                        .map(|(label, value)| (label, value.to_owned()))
                        .collect(),
                    other: other.map(str::to_owned),
                    required: required.contains(id.as_str()),
                },
            );
        }
        form
    }

    pub(crate) fn content(&self, answers: &Value) -> Option<Value> {
        let mut content = Fields::new();
        let mut required = self.required;
        for (id, answer) in answers.as_object()? {
            let field = self.fields.get(id)?;
            let values = answer.get_array("answers")?;
            if let (Some(other), [text]) = (&field.other, values.as_slice()) {
                let text = text.as_str()?;
                if !field.options.contains_key(text) && !text.is_empty() {
                    content.insert(other.clone(), json!(text));
                    continue;
                }
            }
            let mut mapped = values.iter().map(|value| {
                let text = value.as_str()?;
                if field.options.is_empty() {
                    Some(text)
                } else {
                    field.options.get(text).map(String::as_str)
                }
            });
            let value = if field.kind == "array" {
                json!(mapped.collect::<Option<Vec<_>>>()?)
            } else if values.len() == 1 {
                let value = mapped.next()??;
                if value.is_empty() && field.kind != "string" {
                    continue;
                }
                scalar(&field.kind, value)?
            } else if values.is_empty() {
                continue;
            } else {
                return None;
            };
            required -= usize::from(field.required);
            content.insert(id.clone(), value);
        }
        (required == 0).then_some(Value::Object(content))
    }
}

fn question(id: &str, field: &Value, options: &[(String, &str)], other: bool) -> Value {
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
        options
            .iter()
            .map(|(label, value)| json!({"label":label,"description":value}))
            .collect()
    };
    if !options.is_empty() {
        question["options"] = Value::Array(options);
        if field["type"] == "array" {
            question["multi_select"] = json!(true);
        }
        if other {
            question["is_other"] = json!(true);
        }
    }
    question
}

fn scalar(kind: &str, value: &str) -> Option<Value> {
    match kind {
        "boolean" => value.parse::<bool>().ok().map(Value::Bool),
        "integer" => value
            .parse::<i64>()
            .ok()
            .map(|value| Value::Number(value.into())),
        "number" => serde_json::Number::from_f64(value.parse::<f64>().ok()?).map(Value::Number),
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
    let mut fields = Vec::new();
    let form = Form::new(&schema, Some(&mut fields));
    assert_eq!(fields.len(), 2);
    assert!(fields
        .iter()
        .any(|field| field["id"] == "colors" && field["multi_select"] == true));
    let answers = json!({"drink":{"answers":["Coffee"]},"colors":{"answers":["Blue","Red"]}});
    assert_eq!(
        form.content(&answers).unwrap(),
        json!({"drink_other":"Coffee","colors":["2","1"]})
    );
}

#[test]
fn required_choice_and_numeric_fields_survive_validation() {
    let schema = json!({"required":["drink","count"],"properties":{
        "drink":{"type":"string","oneOf":[{"title":"Same","const":"a"},{"title":"Same","const":"b"}]},
        "drink_other":{"type":"string"}, "count":{"type":"integer"}
    }});
    let mut fields = Vec::new();
    let form = Form::new(&schema, Some(&mut fields));
    assert_eq!(fields.len(), 3);
    let drink = fields.iter().find(|q| q["id"] == "drink").unwrap();
    let mut answers = json!({"drink":{"answers":[drink["options"][0]["label"]]},"drink_other":{"answers":["Coffee"]}});
    assert!(form.content(&answers).is_none());
    answers["count"] = json!({"answers":["abc"]});
    assert!(form.content(&answers).is_none());
    answers["count"] = json!({"answers":["2"]});
    assert_eq!(
        form.content(&answers),
        Some(json!({"drink":"a","drink_other":"Coffee","count":2}))
    );
}
