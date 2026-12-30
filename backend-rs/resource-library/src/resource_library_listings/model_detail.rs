// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Editable model detail is restricted to the owner or namespace reporters.
use super::repository::{KIND_COLUMNS, quote_literal};
use crate::{ResourceLibraryState, auth::SessionUser, http_compat::FastApiError};
use brz_mysql::{Json, MysqlRow};
use serde_json::{Value, json};
use wegent_identity::repository_credentials::decrypt_model_api_key;

fn statement(namespace: &str, name: &str, user: i64) -> String {
    let owner = if namespace == "default" {
        format!(" AND kinds.user_id = {user}")
    } else {
        String::new()
    };
    format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'Model' AND kinds.namespace = {} AND kinds.is_active = true{owner} AND kinds.name = {} LIMIT 1",
        quote_literal(namespace),
        quote_literal(name)
    )
}

#[brz_http_server::get("/api/v1/namespaces/:namespace/models/:name")]
async fn model_detail(
    #[inject(state)] state: &ResourceLibraryState,
    namespace: &str,
    name: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    detail(state, namespace, name, user).await
}

#[brz_http_server::get("/api/v1/namespaces/:part0/:part1/models/:name")]
async fn nested_model_2(
    #[inject(state)] state: &ResourceLibraryState,
    part0: &str,
    part1: &str,
    name: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    detail(state, &[part0, part1].join("/"), name, user).await
}
#[brz_http_server::get("/api/v1/namespaces/:part0/:part1/:part2/models/:name")]
async fn nested_model_3(
    #[inject(state)] state: &ResourceLibraryState,
    part0: &str,
    part1: &str,
    part2: &str,
    name: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    detail(state, &[part0, part1, part2].join("/"), name, user).await
}
#[brz_http_server::get("/api/v1/namespaces/:part0/:part1/:part2/:part3/models/:name")]
async fn nested_model_4(
    #[inject(state)] state: &ResourceLibraryState,
    part0: &str,
    part1: &str,
    part2: &str,
    part3: &str,
    name: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    detail(state, &[part0, part1, part2, part3].join("/"), name, user).await
}
#[brz_http_server::get("/api/v1/namespaces/:part0/:part1/:part2/:part3/:part4/models/:name")]
#[allow(clippy::too_many_arguments)]
async fn nested_model_5(
    #[inject(state)] state: &ResourceLibraryState,
    part0: &str,
    part1: &str,
    part2: &str,
    part3: &str,
    part4: &str,
    name: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    detail(
        state,
        &[part0, part1, part2, part3, part4].join("/"),
        name,
        user,
    )
    .await
}
async fn detail(
    state: &ResourceLibraryState,
    namespace: &str,
    name: &str,
    user: SessionUser,
) -> Result<Value, FastApiError> {
    let uid = i64::from(user.id);
    let missing = || {
        FastApiError::detail(
            brz_http_server::StatusCode::NOT_FOUND,
            format!("Model '{name}' not found in namespace '{namespace}'"),
        )
    };
    let error = || {
        FastApiError::detail(
            brz_http_server::StatusCode::INTERNAL_SERVER_ERROR,
            "Internal Server Error",
        )
    };
    if namespace != "default" {
        let decisions = crate::permissions::check_group_permission_for_names(
            &state.mysql,
            &state.entity_resolvers,
            state.redis.as_ref(),
            uid,
            &[namespace.to_owned()],
            "Reporter",
        )
        .await
        .map_err(|_| error())?;
        if decisions.get(namespace) != Some(&true) {
            return Err(missing());
        }
    }
    let row: MysqlRow = state
        .mysql
        .fetch_optional(statement(namespace, name, uid), ())
        .await
        .map_err(|_| error())?
        .ok_or_else(missing)?;
    let Json(doc) = row
        .get_required::<Json<Value>>("kinds_json")
        .map_err(|_| error())?;
    let db_name: String = row.get_required("kinds_name").map_err(|_| error())?;
    let db_namespace: String = row.get_required("kinds_namespace").map_err(|_| error())?;
    project(doc, &db_namespace, &db_name).ok_or_else(error)
}

fn project(mut doc: Value, ns: &str, name: &str) -> Option<Value> {
    crate::admin_public_writes::model::validate_spec(doc.get_mut("spec")?).ok()?;
    let mut fields = std::mem::take(doc.get_mut("spec")?.as_object_mut()?);
    let config = fields.get_mut("modelConfig")?;
    if let Some(value) = config
        .pointer_mut("/env/api_key")
        .filter(|key| !key.is_null())
    {
        *value = json!(
            value
                .as_str()
                .and_then(|key| decrypt_model_api_key(key).ok())
                .unwrap_or_else(|| "***".into())
        );
    }
    let category = config.get("modelType").cloned().unwrap_or(json!("llm"));
    // `_adopt_legacy_model_type` adopts the nested value when the top-level
    // member is absent or null; the `llm` default applies only without both.
    match fields.get("modelType") {
        None | Some(Value::Null) => {
            fields.insert("modelType".to_owned(), category);
        }
        Some(_) => {}
    }
    for limit in ["contextWindow", "maxOutputTokens"] {
        if let Some(value) = fields.get_mut(limit)
            && !value.is_i64()
            && !value.is_u64()
        {
            // `_normalize_legacy_token_limit`: only a JSON integer is kept.
            *value = Value::Null;
        }
    }
    fields.entry("isVisible").or_insert(json!(true));
    let mut spec = serde_json::Map::new();
    for field in crate::admin_public_writes::model::SPEC_FIELDS {
        spec.insert(
            field.to_owned(),
            fields.shift_remove(field).unwrap_or_default(),
        );
    }
    spec.extend(fields);
    let status = if doc["status"].is_null() {
        Value::Null
    } else {
        json!({
            "state": doc["status"]["state"].as_str().unwrap_or("Available"),
            "message": doc["status"]["message"],
        })
    };
    Some(
        json!({"apiVersion":"agent.wecode.io/v1","kind":"Model","metadata":{"name":name,"namespace":ns,"displayName":doc["metadata"]["displayName"],"labels":doc["metadata"]["labels"]},"spec":spec,"status":status}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invalid_stored_interfaces_and_unsafe_fields_are_rejected() {
        for config in [
            json!({"interfaces":{"unknown":{}}}),
            json!({"interfaces":{"openai-responses":{"model_id":" "}}}),
            json!({"nested":[{"constructor":null}]}),
        ] {
            assert!(project(json!({"spec":{"modelConfig":config}}), "a/b", "m").is_none());
        }
    }
    #[test]
    fn private_model_queries_are_owner_scoped() {
        assert!(statement("default", "a", 42).contains("AND kinds.user_id = 42 AND kinds.name"));
        assert!(!statement("group", "a", 42).contains("AND kinds.user_id ="));
    }
    #[test]
    fn preserve_extensions_and_adopt_legacy_model_type() {
        let v = project(
            json!({"spec":{"modelConfig":{"modelType":"tts"},"additional":true}}),
            "default",
            "test",
        )
        .unwrap();
        assert_eq!(v["spec"]["modelType"], "tts");
        assert_eq!(v["spec"]["isVisible"], true);
        assert_eq!(v["spec"]["additional"], true);
        // A null top-level member still adopts the nested category.
        let v = project(
            json!({"spec":{"modelType":null,"modelConfig":{"modelType":"embedding"}}}),
            "default",
            "test",
        )
        .unwrap();
        assert_eq!(v["spec"]["modelType"], "embedding");
        // Only integer legacy token limits survive; an empty status object
        // keeps the pydantic default state.
        let v = project(
            json!({"spec":{"modelConfig":{},"contextWindow":"4096","maxOutputTokens":2048},"status":{}}),
            "default",
            "test",
        )
        .unwrap();
        assert!(v["spec"]["contextWindow"].is_null());
        assert_eq!(v["spec"]["maxOutputTokens"], 2048);
        assert_eq!(v["status"]["state"], "Available");
    }
}
