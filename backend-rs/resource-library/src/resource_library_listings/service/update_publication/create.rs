// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::resource_library_listings::{models::resource_type_entry, repository::KIND_COLUMNS};

fn bad(message: &str) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, message.to_owned())
}

pub(super) fn source_query(body: &Value, user: &SessionUser) -> Result<String, FastApiError> {
    let (_, kind) = resource_type_entry(body["resource_type"].as_str().unwrap_or_default())
        .ok_or_else(|| bad("Invalid resource type"))?;
    if let Some(id) = body["source_id"].as_i64().filter(|id| *id != 0) {
        return Ok(detail::source_statement(id));
    }
    let name = body["source_name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("Source resource is required"))?;
    Ok(super::super::publication::identity_sql(
        kind,
        name,
        body["source_namespace"].as_str().unwrap_or("default"),
        i64::from(user.id),
        user.role == "admin",
    ))
}

pub(in crate::resource_library_listings::service) enum Lookup<'a> {
    Read(&'a brz_mysql::MysqlService),
    Locked(&'a mut brz_mysql::MysqlTransactionService),
}

async fn dependency(
    lookup: &mut Lookup<'_>,
    source: &KindRow,
    kind: &str,
    reference: &Value,
    namespace: &str,
) -> Result<MysqlRow, FastApiError> {
    let missing = || bad(&format!("Agent {kind} not found"));
    let name = reference["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(missing)?;
    let ns = reference["namespace"].as_str().unwrap_or(namespace);
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = {} AND kinds.name = {} AND kinds.namespace = {} AND kinds.user_id IN ({}, 0) AND kinds.is_active = true ORDER BY kinds.user_id DESC LIMIT 1",
        quote_literal(kind),
        quote_literal(name),
        quote_literal(if ns.is_empty() { "default" } else { ns }),
        source.kinds_user_id
    );
    match lookup {
        Lookup::Read(mysql) => mysql.fetch_optional(sql, ()).await,
        Lookup::Locked(tx) => tx.fetch_optional(sql, ()).await,
    }
    .map_err(internal_error)?
    .ok_or_else(missing)
}

pub(in crate::resource_library_listings::service) async fn validate_agent_dependencies(
    mut lookup: Lookup<'_>,
    source: &KindRow,
    document: &Value,
) -> Result<(), FastApiError> {
    for member in document["spec"]["members"].as_array().into_iter().flatten() {
        let bot = dependency(
            &mut lookup,
            source,
            "Bot",
            &member["botRef"],
            &source.kinds_namespace,
        )
        .await?;
        let bot_ns: String = bot
            .get_required("kinds_namespace")
            .map_err(internal_error)?;
        let Json(doc) = bot
            .get_required::<Json<Value>>("kinds_json")
            .map_err(internal_error)?;
        let spec = &doc["spec"];
        for (key, dep) in [("shellRef", "Shell"), ("modelRef", "Model")] {
            if spec[key]["name"].as_str().is_some_and(|v| !v.is_empty()) {
                dependency(&mut lookup, source, dep, &spec[key], &bot_ns).await?;
            }
        }
    }
    Ok(())
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

pub(super) fn validate(body: &Value) -> Result<(), FastApiError> {
    let mut errors = vec![];
    for (key, ty, message) in [
        (
            "status",
            "literal_error",
            "Input should be 'published' or 'archived'",
        ),
        ("version", "string_type", "Input should be a valid string"),
        ("tags", "list_type", "Input should be a valid list"),
        ("target_groups", "list_type", "Input should be a valid list"),
        (
            "example_conversations",
            "list_type",
            "Input should be a valid list",
        ),
        (
            "manifest_options",
            "dict_type",
            "Input should be a valid dictionary",
        ),
    ] {
        if body
            .get(key)
            .is_some_and(|v| v.is_null() || (key == "manifest_options" && !v.is_object()))
        {
            let mut e = json!({"type":ty,"loc":["body",key],"msg":message,"input":body[key]});
            if key == "status" {
                e["ctx"] = json!({"expected":"'published' or 'archived'"});
            }
            errors.push(e);
        }
    }
    if !errors.is_empty() {
        return Err(FastApiError::request_validation(errors));
    }
    Update::parse(body.clone()).map(|_| ())
}

fn model_description(cap: &Value) -> Value {
    json!(
        cap.as_str()
            .or_else(|| cap.get("description").and_then(Value::as_str))
    )
}

pub(super) async fn prepare(
    state: &ResourceLibraryState,
    source: &KindRow,
    document: &Value,
    body: &mut Value,
    uid: i64,
) -> Result<Value, FastApiError> {
    let kind = source.kinds_kind.as_str();
    if body["resource_type"].as_str() != resource_type_for_kind(kind) {
        return Err(bad("Resource type does not match"));
    }
    if kind == "Template" && document["spec"]["category"] != "collaboration" {
        return Err(FastApiError::not_found("Capability resource not found"));
    }
    if kind == "Team" {
        validate_agent_dependencies(Lookup::Read(&state.mysql), source, document).await?;
    }
    let name = body["display_name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("Display name is required"))?;
    body["display_name"] = json!(name.trim());
    body["version"] = json!(body["version"].as_str().unwrap_or("1.0.0").trim());
    for (key, value) in [
        ("status", json!("published")),
        ("tags", json!([])),
        ("example_conversations", json!([])),
        ("target_groups", json!([])),
    ] {
        if body[key].is_null() {
            body[key] = value;
        }
    }
    for key in ["allow_personal_install", "allow_group_install"] {
        if body[key].is_null() {
            body[key] = json!(body["manifest_options"].get(key).is_none_or(truthy));
        }
    }
    if kind == "Model" && body["description"].is_null() {
        body["description"] = model_description(&document["spec"]["capability"]);
    }
    let description = &body["description"];
    let mut cap = json!({"visibility":null,"publishStatus":null,"displayName":null,"description":description,"icon":null,"tags":[],"version":null,"publishedAt":null,"publishedBy":uid,"updatedBy":uid,"updatedAt":null,"allowPersonalInstall":null,"allowGroupInstall":null});
    if kind != "Team" {
        cap["targetGroups"] = json!([]);
    }
    cap["marketplace"] = json!({});
    Ok(cap)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn create_defaults_apply_only_to_absent_non_nullable_fields() {
        assert!(validate(&json!({})).is_ok());
        for key in [
            "version",
            "status",
            "tags",
            "target_groups",
            "example_conversations",
            "manifest_options",
        ] {
            assert!(validate(&json!({(key):null})).is_err());
        }
        assert!(validate(&json!({"allow_group_install":null})).is_ok());
    }
    #[test]
    fn manifest_flags_and_model_descriptions_follow_python_types() {
        for v in [json!(0), json!(""), Value::Null, json!([]), json!({})] {
            assert!(!truthy(&v));
        }
        assert!(truthy(&json!("false")));
        assert_eq!(model_description(&json!("old")), "old");
        assert_eq!(model_description(&json!({"description":"other"})), "other");
        assert!(model_description(&json!({"description":2})).is_null());
    }
}
