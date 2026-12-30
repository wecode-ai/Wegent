// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Update existing Pet settings without replacing the rest of the Kind document.

use super::{PetLookup, dependency_error, internal_error, pet_kind_query};
use crate::http_compat::FastApiError;
use crate::sql_support::{StatementArg, render_source_text};
use brz_mysql::{Json, MysqlTransaction};
use serde_json::{Value, json};
use wegent_python_compat::py_json::python_dumps;

#[derive(brz_mysql::FromMysqlRow)]
struct StoredPet {
    #[mysql(rename = "kinds_id")]
    id: i64,
    #[mysql(rename = "kinds_json")]
    resource: Json<Value>,
}

struct PetUpdate {
    // An omitted field preserves the stored value. Explicit null is written.
    name: Option<Value>,
    visible: Option<Value>,
}

fn visibility(value: &Value) -> Option<Value> {
    match value {
        Value::Null | Value::Bool(_) => Some(value.clone()),
        Value::Number(n) if n.as_f64() == Some(1.0) => Some(Value::Bool(true)),
        Value::Number(n) if n.as_f64() == Some(0.0) => Some(Value::Bool(false)),
        Value::String(s) => match s.to_ascii_lowercase().as_str() {
            "yes" | "true" | "1" | "on" | "y" | "t" => Some(Value::Bool(true)),
            "no" | "false" | "0" | "off" | "n" | "f" => Some(Value::Bool(false)),
            _ => None,
        },
        _ => None,
    }
}

impl PetUpdate {
    fn parse(mut input: Value) -> Result<Self, FastApiError> {
        let Some(object) = input.as_object_mut() else {
            return Err(FastApiError::request_validation([json!({
                "type":"model_attributes_type","loc":["body"],
                "msg":"Input should be a valid dictionary or object to extract fields from",
                "input":input
            })]));
        };
        let mut errors = Vec::new();
        let name = object.remove("pet_name");
        let loc = ["body", "pet_name"];
        match name.as_ref() {
            None | Some(Value::Null) => {}
            Some(Value::String(text)) if text.is_empty() => errors.push(json!({
                "type":"string_too_short","loc":loc,"msg":"String should have at least 1 character",
                "input":text,"ctx":{"min_length":1}
            })),
            Some(Value::String(text)) if text.chars().count() > 50 => errors.push(json!({
                "type":"string_too_long","loc":loc,"msg":"String should have at most 50 characters",
                "input":text,"ctx":{"max_length":50}
            })),
            Some(Value::String(_)) => {}
            Some(other) => errors.push(json!({
                "type":"string_type","loc":loc,"msg":"Input should be a valid string","input":other
            })),
        }
        let visible = object.get("is_visible").and_then(|v| {
            let parsed = visibility(v);
            if parsed.is_none() {
                let (kind, msg) = if v.is_string() || v.is_number() {
                    (
                        "bool_parsing",
                        "Input should be a valid boolean, unable to interpret input",
                    )
                } else {
                    ("bool_type", "Input should be a valid boolean")
                };
                errors.push(json!({"type":kind,"loc":["body","is_visible"],"msg":msg,"input":v}));
            }
            parsed
        });
        if !errors.is_empty() {
            return Err(FastApiError::request_validation(errors));
        }
        Ok(Self { name, visible })
    }

    fn apply(self, resource: &mut Value) -> Result<bool, FastApiError> {
        let spec = resource
            .as_object_mut()
            .ok_or_else(internal_error)?
            .entry("spec")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(internal_error)?;
        if let Some(name) = self.name {
            spec.insert("petName".into(), name);
        }
        if let Some(visible) = self.visible {
            spec.insert("isVisible".into(), visible);
        }
        // PetUpdate accepts null, but PetResponse requires both values after commit.
        Ok(["petName", "isVisible"]
            .iter()
            .any(|k| spec.get(*k).is_some_and(Value::is_null)))
    }
}

pub(super) async fn write(
    tx: &mut impl MysqlTransaction,
    user_id: i32,
    input: Value,
) -> Result<PetLookup, FastApiError> {
    let update = PetUpdate::parse(input)?;
    let mut pet: StoredPet = tx
        .fetch_optional(pet_kind_query(user_id), ())
        .await
        .map_err(dependency_error)?
        .ok_or_else(|| FastApiError::not_found("Pet not found"))?;
    let invalid_settings = update.apply(&mut pet.resource.0)?;
    let updated = chrono::Local::now();
    let statement = render_source_text(
        "UPDATE kinds SET json=?, updated_at=? WHERE kinds.id = ?",
        &[
            StatementArg::Str(python_dumps(&pet.resource.0)),
            StatementArg::DateTime(updated.naive_local()),
            StatementArg::Int(pet.id),
        ],
    )
    .map_err(dependency_error)?;
    tx.execute(statement, ()).await.map_err(dependency_error)?;
    Ok(PetLookup::Refresh {
        id: pet.id,
        invalid_settings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_preserves_omitted_settings_and_handles_explicit_null() {
        let mut doc = json!({"spec":{"petName":"Pip","isVisible":false}});
        let input = PetUpdate::parse(json!({"is_visible":"YES"})).unwrap();
        assert!(!input.apply(&mut doc).unwrap());
        assert_eq!(doc["spec"], json!({"petName":"Pip","isVisible":true}));
        let input = PetUpdate::parse(json!({"pet_name":null})).unwrap();
        assert!(input.apply(&mut doc).unwrap());
        assert!(doc["spec"]["petName"].is_null());
    }

    #[test]
    fn validates_unicode_name_length_and_boolean_settings() {
        assert!(PetUpdate::parse(json!({"pet_name":"星".repeat(50)})).is_ok());
        for invalid in [
            json!({"pet_name":"星".repeat(51)}),
            json!({"pet_name":""}),
            json!({"is_visible":"invalid"}),
        ] {
            assert!(PetUpdate::parse(invalid).is_err());
        }
    }
}
