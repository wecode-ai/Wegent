// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/kinds/skills/bindings/me` handler.
//!
//! Mirrors `app.api.endpoints.kind.skills.list_my_default_skill_bindings`
//! together with `skill_binding_service.list_user_default_bindings` and
//! `to_response`: the caller's active `SkillBinding` rows whose target is the
//! user themselves, each filtered through the per-Skill access rule, projected
//! to the `SkillBindingResponse` list.
//!
//! The listing shares the batched permission query with the capability center.
mod groups;
pub(crate) use groups::{remove_group, upsert_group};
mod personal;
use super::skill_options::permitted;
use brz_http_server::{Query, Response, StatusCode};
use brz_mysql::MysqlResult;
use brz_mysql::MysqlTransaction;
use chrono::NaiveDateTime;
pub(crate) use personal::upsert_personal;
use serde::{Deserialize, Serialize};

use crate::ResourceLibraryState;
use crate::auth::SessionUser;
use crate::http_compat::FastApiError;
use crate::resource_library_listings::handler::parse_optional_positive_int;
use crate::resource_library_listings::models::{JsonScalar, KindPayload, format_datetime};
use crate::resource_library_listings::repository::{KIND_COLUMNS, KindPayloadRow, KindRow};
use crate::resource_library_listings::skill_bindings::{
    accessible_binding_for_skill, accessible_bindings,
};
use wegent_access::group_membership::ErpContext;

/// `SkillBindingResponse`.
#[derive(Debug, Serialize)]
struct BindingResponse {
    id: i64,
    target_type: String,
    target_id: String,
    skill_ref: SkillRefResponse,
    exceptions: Vec<ExceptionResponse>,
    force_preload: bool,
    created_at: String,
    updated_at: String,
}

/// `SkillBindingSkillRef`.
#[derive(Debug, Serialize)]
struct SkillRefResponse {
    skill_id: i64,
    name: String,
    namespace: String,
    is_public: bool,
}

/// `SkillBindingException`.
#[derive(Debug, Serialize, serde::Deserialize)]
struct ExceptionResponse {
    #[serde(rename = "type")]
    kind: String,
    value: String,
}

pub(crate) async fn accessible_skill(
    state: &ResourceLibraryState,
    uid: i64,
    skill_id: i64,
) -> Result<KindRow, FastApiError> {
    accessible_skill_on(None, state, uid, skill_id).await
}

pub(crate) async fn accessible_skill_on(
    mut tx: Option<&mut brz_mysql::MysqlTransactionService>,
    state: &ResourceLibraryState,
    uid: i64,
    skill_id: i64,
) -> Result<KindRow, FastApiError> {
    let query = format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = {skill_id} AND kinds.kind = 'Skill' AND kinds.is_active = true \n LIMIT 1"
    );
    let skill: KindRow = match tx.as_deref_mut() {
        Some(tx) => tx.fetch_optional(query, ()).await,
        None => state.mysql.fetch_optional(query, ()).await,
    }
    .map_err(dependency_error)?
    .ok_or_else(|| FastApiError::not_found("Skill not found"))?;
    let public = skill
        .payload()
        .and_then(|p| p.spec.capability.as_ref())
        .is_some_and(|c| {
            text_or(c.visibility.as_ref(), "") == "public"
                && text_or(c.publish_status.as_ref(), "") == "published"
        });
    if skill.kinds_user_id != 0
        && skill.kinds_user_id != uid
        && !public
        && (skill.kinds_namespace == "default"
            || !match tx {
                Some(tx) => crate::permissions::check_group_permission_on(
                    tx,
                    &state.entity_resolvers,
                    state.redis.as_ref(),
                    uid,
                    &skill.kinds_namespace,
                    "Reporter",
                )
                .await
                .map_err(dependency_error)?,
                None => permitted(state, uid, &skill.kinds_namespace, "Reporter").await?,
            })
    {
        return Err(FastApiError::not_found("Skill not found"));
    }
    Ok(skill)
}

#[brz_http_server::delete("/api/v1/kinds/skills/:skill_id/bindings/me")]
async fn remove_my_default_skill_binding(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    skill_id: i64,
) -> Result<Response, FastApiError> {
    let user_id = user.id;
    state
        .mysql
        .with_transaction(async |tx| {
            let row: Option<KindRow> = tx
                .fetch_optional(
                    format!(
                        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {user_id} \
             AND kinds.kind = 'SkillBinding' AND kinds.namespace = 'default' \
             AND kinds.name = 'user-{user_id}-skill-{skill_id}' AND kinds.is_active = true LIMIT 1"
                    ),
                    (),
                )
                .await?;
            if let Some(binding) = row {
                tx.execute(
                    format!(
                        "UPDATE kinds SET is_active=0, updated_at=now() WHERE kinds.id = {}",
                        binding.kinds_id
                    ),
                    (),
                )
                .await?;
            }
            Ok(())
        })
        .await
        .map_err(dependency_error)?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}

#[derive(Deserialize)]
struct BindingQuery {
    skill_id: Option<String>,
}

/// GET /api/v1/kinds/skills/bindings/me.
#[brz_http_server::get("/api/v1/kinds/skills/bindings/me")]
async fn list_my_default_skill_bindings(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] current_user: SessionUser,
    query: Query<BindingQuery>,
) -> Result<Vec<BindingResponse>, FastApiError> {
    let uid = i64::from(current_user.id);
    if let Some(skill_id) = parse_optional_positive_int("skill_id", query.skill_id.as_deref())? {
        let binding = accessible_binding_for_skill(state, uid, skill_id)
            .await
            .map_err(dependency_error)?;
        return Ok(binding.into_iter().filter_map(binding_response).collect());
    }
    let erp = ErpContext {
        erp: state.erp.as_ref(),
        redis: state.redis.as_ref(),
    };
    list_bindings(&state.mysql, &erp, uid)
        .await
        .map_err(dependency_error)
}

/// `list_user_default_bindings` + `to_response`.
async fn list_bindings<M, R>(
    mysql: &M,
    erp: &ErpContext<'_, R>,
    user_id: i64,
) -> MysqlResult<Vec<BindingResponse>>
where
    M: brz_mysql::Mysql,
    R: brz_redis::Redis,
{
    Ok(accessible_bindings(mysql, erp, user_id)
        .await?
        .into_iter()
        .filter_map(binding_response)
        .collect())
}

fn binding_response((binding, skill_id): (KindRow, i64)) -> Option<BindingResponse> {
    Some(to_response(
        binding.kinds_id,
        binding.kinds_created_at,
        binding.kinds_updated_at,
        binding.payload()?,
        skill_id,
    ))
}

/// `to_response`: project one accepted SkillBinding row.
fn to_response(
    id: i64,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
    payload: &KindPayload,
    skill_id: i64,
) -> BindingResponse {
    let spec = &payload.spec;
    let skill_ref = spec.skill_ref.as_ref();
    let is_public = truthy(skill_ref.and_then(|reference| reference.is_public.as_ref()))
        || truthy(skill_ref.and_then(|reference| reference.is_public_snake.as_ref()));
    BindingResponse {
        id,
        target_type: "user".to_string(),
        target_id: text_or(spec.target_id.as_ref(), ""),
        skill_ref: SkillRefResponse {
            skill_id,
            name: text_or(skill_ref.and_then(|reference| reference.name.as_ref()), ""),
            namespace: text_or(
                skill_ref.and_then(|reference| reference.namespace.as_ref()),
                "default",
            ),
            is_public,
        },
        exceptions: extract_exceptions(payload),
        force_preload: truthy(spec.force_preload.as_ref())
            || truthy(spec.legacy_force_preload.as_ref()),
        created_at: format_datetime(created_at),
        updated_at: format_datetime(updated_at),
    }
}

/// Python `str(value or default)`: falsy scalars fall back to `default`.
fn text_or(value: Option<&JsonScalar>, default: &str) -> String {
    match value {
        Some(scalar) if !scalar.is_falsy() => scalar.text(),
        _ => default.to_string(),
    }
}

/// Python truthiness for a scalar field (`bool(value or ...)`).
fn truthy(value: Option<&JsonScalar>) -> bool {
    value.is_some_and(|scalar| !scalar.is_falsy())
}

/// `_extract_exceptions` + `_normalize_exceptions`: validated, trimmed and
/// de-duplicated while preserving the stored order.
fn extract_exceptions(payload: &KindPayload) -> Vec<ExceptionResponse> {
    let Some(entries) = payload.spec.exceptions.as_ref() else {
        return Vec::new();
    };
    let mut normalized: Vec<ExceptionResponse> = Vec::new();
    for entry in entries.iter().flatten() {
        let Some(kind) = exception_type(entry.kind.as_ref()) else {
            continue;
        };
        let Some(raw_value) = exception_value(entry.value.as_ref()) else {
            continue;
        };
        let value = raw_value.trim().to_string();
        if value.is_empty()
            || normalized
                .iter()
                .any(|existing| existing.kind == kind && existing.value == value)
        {
            continue;
        }
        normalized.push(ExceptionResponse {
            kind: kind.to_string(),
            value,
        });
    }
    normalized
}

/// `SkillBindingExceptionType`: only the three stored enum values validate.
fn exception_type(value: Option<&JsonScalar>) -> Option<&'static str> {
    match value {
        Some(JsonScalar::Text(text)) => match text.as_str() {
            "mode" => Some("mode"),
            "agent" => Some("agent"),
            "project" => Some("project"),
            _ => None,
        },
        _ => None,
    }
}

/// `SkillBindingException.value`: a non-empty `str` of at most 128 characters
/// (pydantic validates the raw, unstripped value).
fn exception_value(value: Option<&JsonScalar>) -> Option<String> {
    match value {
        Some(JsonScalar::Text(text)) if (1..=128).contains(&text.chars().count()) => {
            Some(text.clone())
        }
        _ => None,
    }
}

fn dependency_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "my skill bindings database dependency failure");
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_optional_default_binding_query() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(
                    |(path, methods)| *path == "/api/v1/kinds/skills/bindings/me"
                        && methods & (1 << 1) != 0
                )
        );
        assert_eq!(parse_optional_positive_int("skill_id", None).unwrap(), None);
        assert_eq!(
            parse_optional_positive_int("skill_id", Some("11")).unwrap(),
            Some(11)
        );
        for (input, kind) in [("0", "greater_than_equal"), ("bad", "int_parsing")] {
            let error = parse_optional_positive_int("skill_id", Some(input)).unwrap_err();
            let details: serde_json::Value =
                serde_json::from_str(&error.validation_detail()).unwrap();
            assert_eq!(details[0]["loc"], serde_json::json!(["query", "skill_id"]));
            assert_eq!(details[0]["type"], kind);
        }
    }

    fn payload(json: serde_json::Value) -> KindPayload {
        serde_json::from_value(json).expect("test payload projects")
    }

    fn at(text: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S").unwrap()
    }

    #[test]
    fn projects_binding_fields() {
        let value = payload(serde_json::json!({
            "spec": {
                "targetType": "user",
                "targetId": "user:2594",
                "skillRef": {
                    "skillId": 494125,
                    "name": "sentinel-report_dev",
                    "namespace": "default",
                    "isPublic": false
                },
                "exceptions": [],
                "forcePreload": false
            }
        }));
        let rendered = serde_json::to_value(to_response(
            494126,
            at("2026-09-17 02:50:09"),
            at("2026-09-17 02:50:09"),
            &value,
            494125,
        ))
        .unwrap();
        assert_eq!(
            rendered,
            serde_json::json!({
                "id": 494126,
                "target_type": "user",
                "target_id": "user:2594",
                "skill_ref": {
                    "skill_id": 494125,
                    "name": "sentinel-report_dev",
                    "namespace": "default",
                    "is_public": false
                },
                "exceptions": [],
                "force_preload": false,
                "created_at": "2026-09-17T02:50:09",
                "updated_at": "2026-09-17T02:50:09"
            })
        );
    }

    #[test]
    fn normalizes_exceptions_and_force_preload() {
        let value = payload(serde_json::json!({
            "spec": {
                "skillRef": {"skillId": 7},
                "exceptions": [
                    {"type": "mode", "value": "  chat  "},
                    {"type": "mode", "value": "chat"},
                    {"type": "agent", "value": ""},
                    {"type": "bogus", "value": "x"},
                    {"type": "project", "value": "p-1"}
                ],
                "force_preload": true
            }
        }));
        let rendered = serde_json::to_value(to_response(
            1,
            at("2026-01-02 03:04:05"),
            at("2026-01-02 03:04:05"),
            &value,
            7,
        ))
        .unwrap();
        assert_eq!(
            rendered["exceptions"],
            serde_json::json!([
                {"type": "mode", "value": "chat"},
                {"type": "project", "value": "p-1"}
            ])
        );
        assert_eq!(rendered["force_preload"], serde_json::json!(true));
    }

    #[test]
    fn personal_binding_removal_is_registered_for_delete() {
        assert!(
            crate::registered_routes().contains(&("/api/v1/kinds/skills/:skill_id/bindings/me", 1))
        );
    }

    #[test]
    fn defaults_missing_skill_ref_members() {
        let value = payload(serde_json::json!({
            "spec": {"targetId": "user:5", "skillRef": {"skillId": 9, "isPublic": true}}
        }));
        let rendered = serde_json::to_value(to_response(
            2,
            at("2026-01-02 03:04:05"),
            at("2026-01-02 03:04:05"),
            &value,
            9,
        ))
        .unwrap();
        assert_eq!(
            rendered["skill_ref"],
            serde_json::json!({
                "skill_id": 9,
                "name": "",
                "namespace": "default",
                "is_public": true
            })
        );
        assert_eq!(rendered["force_preload"], serde_json::json!(false));
    }
}
