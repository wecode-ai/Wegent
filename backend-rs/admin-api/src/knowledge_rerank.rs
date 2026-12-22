// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Knowledge rerank system policy and trusted model option APIs.
//!
//! Mirrors the Python contract for:
//! - `GET/PUT /api/admin/system-config/knowledge-rerank`
//! - `GET /api/knowledge-bases/rerank-options`
//!
//! The Python endpoints remain the Legacy fallback for Python-only execution;
//! the assembled Rust router owns these paths at the gateway. Retrieval and
//! reranking themselves stay in Python.

use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlTransaction};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_http_compat::FastApiError;
use wegent_identity::auth::{AdminUser, SessionUser};
use wegent_python_compat::json_compat::python_json_value_no_ascii;

use crate::AdminState;

mod model_policy;
use model_policy::{
    approval_status, endpoint_validation_reason, is_public_allowed_for_user, is_public_visible,
    model_category, model_fingerprint, model_ref_view, ref_view, spec_of,
};

const CONFIG_KEY: &str = "knowledge_rerank_policy";
const MAX_CONFIG_CHARS: usize = 4096;
const MAX_APPROVED: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct ModelRef {
    id: i64,
    name: String,
    namespace: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ApprovedRecord {
    id: i64,
    name: String,
    namespace: String,
    fingerprint: String,
    approved_at: String,
    #[serde(default)]
    approved_by: Option<i64>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct StoredPolicy {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    default_model: Option<ModelRef>,
    #[serde(default)]
    approved_models: Vec<ApprovedRecord>,
}

#[derive(Debug, Serialize)]
struct ModelRefView {
    id: i64,
    name: String,
    namespace: String,
    display_name: Option<String>,
}

#[derive(Debug, Serialize)]
struct ApprovedModelView {
    id: i64,
    name: String,
    namespace: String,
    display_name: Option<String>,
    valid: bool,
    reason: Option<String>,
    approved_at: Option<String>,
}

#[derive(Debug, Serialize)]
struct AvailableModelView {
    id: i64,
    name: String,
    namespace: String,
    display_name: Option<String>,
    approved: bool,
    approval_valid: bool,
    usable: bool,
    reason: Option<String>,
}

#[derive(Debug, Serialize)]
struct PolicyResponse {
    version: i64,
    enabled: bool,
    default_model: Option<ModelRefView>,
    default_model_valid: bool,
    approved_models: Vec<ApprovedModelView>,
    available_models: Vec<AvailableModelView>,
}

#[derive(Debug, Serialize)]
struct TeamOptionsResponse {
    system_enabled: bool,
    default_model: Option<ModelRefView>,
    default_model_valid: bool,
    models: Vec<ModelRefView>,
}

#[derive(Debug, FromMysqlRow)]
struct SystemConfigRow {
    #[allow(dead_code, reason = "selected to match source column list")]
    system_configs_id: i64,
    #[allow(dead_code, reason = "selected to match source column list")]
    system_configs_config_key: String,
    system_configs_config_value: Json<Value>,
    system_configs_version: i64,
}

#[derive(Debug, Clone, FromMysqlRow)]
struct KindRow {
    #[mysql(rename = "kinds_id")]
    id: i64,
    #[mysql(rename = "kinds_user_id")]
    user_id: i64,
    #[mysql(rename = "kinds_kind")]
    kind: String,
    #[mysql(rename = "kinds_name")]
    name: String,
    #[mysql(rename = "kinds_namespace")]
    namespace: String,
    #[mysql(rename = "kinds_json")]
    json: Json<Value>,
    #[mysql(rename = "kinds_is_active")]
    is_active: i8,
    #[mysql(rename = "kinds_updated_at")]
    updated_at: Option<NaiveDateTime>,
}

const KIND_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
     kinds.is_active AS kinds_is_active, kinds.updated_at AS kinds_updated_at \
     FROM kinds WHERE kinds.kind = 'Model' AND kinds.user_id = 0";

async fn load_row<M: Mysql>(mysql: &M) -> Result<Option<SystemConfigRow>, FastApiError> {
    mysql
        .fetch_optional(
            format!(
                "SELECT system_configs.id AS system_configs_id, \
                 system_configs.config_key AS system_configs_config_key, \
                 system_configs.config_value AS system_configs_config_value, \
                 system_configs.version AS system_configs_version \
                 FROM system_configs WHERE system_configs.config_key = '{CONFIG_KEY}' LIMIT 1"
            )
            .as_str(),
            (),
        )
        .await
        .map_err(|_| FastApiError::internal())
}

fn stored_policy(row: Option<&SystemConfigRow>) -> (i64, StoredPolicy) {
    let Some(row) = row else {
        return (0, StoredPolicy::default());
    };
    let policy = serde_json::from_value::<StoredPolicy>(row.system_configs_config_value.0.clone())
        .unwrap_or_default();
    (row.system_configs_version, policy)
}

async fn load_public_models<M: Mysql>(
    mysql: &M,
    ids: Option<&[i64]>,
) -> Result<Vec<KindRow>, FastApiError> {
    let sql = match ids {
        Some(ids) if ids.is_empty() => return Ok(Vec::new()),
        Some(ids) => format!(
            "{KIND_QUERY} AND kinds.id IN ({}) ORDER BY kinds.id ASC",
            ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",")
        ),
        None => format!("{KIND_QUERY} ORDER BY kinds.namespace ASC, kinds.name ASC, kinds.id ASC"),
    };
    mysql
        .fetch_all(sql.as_str(), ())
        .await
        .map_err(|_| FastApiError::internal())
}

fn build_admin_response(row: Option<&SystemConfigRow>, kinds: &[KindRow]) -> PolicyResponse {
    let (version, policy) = stored_policy(row);
    let all_kinds_by_id: BTreeMap<i64, &KindRow> =
        kinds.iter().map(|kind| (kind.id, kind)).collect();
    let public_kinds: Vec<&KindRow> = kinds
        .iter()
        .filter(|kind| {
            kind.is_active != 0
                && spec_of(kind).is_some_and(|spec| model_category(spec) == "rerank")
        })
        .collect();
    let approvals_by_id: BTreeMap<i64, &ApprovedRecord> = policy
        .approved_models
        .iter()
        .map(|record| (record.id, record))
        .collect();
    let mut approved_views = Vec::new();
    let mut valid_by_id = BTreeMap::new();
    for record in &policy.approved_models {
        let kind = all_kinds_by_id
            .get(&record.id)
            .copied()
            .filter(|kind| kind.is_active != 0);
        let (valid, reason) = approval_status(kind, record);
        valid_by_id.insert(record.id, valid);
        let view = ref_view(
            &ModelRef {
                id: record.id,
                name: record.name.clone(),
                namespace: record.namespace.clone(),
            },
            kind,
        );
        approved_views.push(ApprovedModelView {
            id: view.id,
            name: view.name,
            namespace: view.namespace,
            display_name: view.display_name,
            valid,
            reason,
            approved_at: Some(record.approved_at.clone()),
        });
    }
    let mut available_views = Vec::new();
    for &kind in &public_kinds {
        let record = approvals_by_id.get(&kind.id);
        let valid = record.is_some() && valid_by_id.get(&kind.id).copied().unwrap_or(false);
        let fingerprint = model_fingerprint(kind);
        let reason = endpoint_validation_reason(kind, &fingerprint);
        let view = model_ref_view(kind);
        available_views.push(AvailableModelView {
            id: view.id,
            name: view.name,
            namespace: view.namespace,
            display_name: view.display_name,
            approved: record.is_some(),
            approval_valid: valid,
            usable: reason.is_none(),
            reason,
        });
    }
    let mut default_view = None;
    let mut default_valid = false;
    if let Some(default) = &policy.default_model {
        if let Some(record) = approvals_by_id.get(&default.id)
            && record.name == default.name
            && record.namespace == default.namespace
        {
            default_valid = valid_by_id.get(&record.id).copied().unwrap_or(false);
        }
        let kind = all_kinds_by_id
            .get(&default.id)
            .copied()
            .filter(|kind| kind.is_active != 0);
        default_view = Some(ref_view(default, kind));
    }
    PolicyResponse {
        version,
        enabled: policy.enabled,
        default_model: default_view,
        default_model_valid: default_valid,
        approved_models: approved_views,
        available_models: available_views,
    }
}

async fn admin_policy_response<M: Mysql>(mysql: &M) -> Result<PolicyResponse, FastApiError> {
    let row = load_row(mysql).await?;
    let kinds = load_public_models(mysql, None).await?;
    Ok(build_admin_response(row.as_ref(), &kinds))
}

/// GET /api/admin/system-config/knowledge-rerank
#[brz_http_server::get("/api/admin/system-config/knowledge-rerank")]
async fn get_knowledge_rerank_policy(
    #[inject(state)] state: &AdminState,
    #[auth] _admin: AdminUser,
) -> Result<PolicyResponse, FastApiError> {
    admin_policy_response(&state.mysql).await
}

fn validation_error(field: &str, msg: &str, input: Value) -> FastApiError {
    FastApiError::request_validation(vec![json!({
        "type": "value_error",
        "loc": ["body", field],
        "msg": msg,
        "input": input,
    })])
}

fn parse_ref(value: &Value, field: &str) -> Result<ModelRef, FastApiError> {
    let object = value.as_object().ok_or_else(|| {
        validation_error(field, "Input should be a valid dictionary", value.clone())
    })?;
    if let Some(extra) = object
        .keys()
        .find(|key| !matches!(key.as_str(), "id" | "name" | "namespace"))
    {
        return Err(validation_error(
            field,
            &format!("Extra inputs are not permitted: {extra}"),
            value.clone(),
        ));
    }
    let id = object
        .get("id")
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
        .ok_or_else(|| validation_error(field, "id must be a positive integer", value.clone()))?;
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.chars().count() <= 256)
        .ok_or_else(|| validation_error(field, "name must not be blank", value.clone()))?
        .to_string();
    let namespace = match object.get("namespace") {
        None => "default".to_string(),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() || trimmed.chars().count() > 256 {
                return Err(validation_error(
                    field,
                    "namespace must not be blank",
                    value.clone(),
                ));
            }
            trimmed.to_string()
        }
        Some(_) => {
            return Err(validation_error(
                field,
                "namespace must be a string",
                value.clone(),
            ));
        }
    };
    Ok(ModelRef {
        id,
        name,
        namespace,
    })
}

struct UpdateInput {
    enabled: bool,
    default_model: Option<ModelRef>,
    approved_models: Vec<ModelRef>,
    expected_version: Option<i64>,
}

fn parse_update(body: &Value) -> Result<UpdateInput, FastApiError> {
    let object = body.as_object().ok_or_else(|| {
        validation_error("body", "Input should be a valid dictionary", body.clone())
    })?;
    if let Some(extra) = object.keys().find(|key| {
        !matches!(
            key.as_str(),
            "enabled" | "default_model" | "approved_models" | "expected_version"
        )
    }) {
        return Err(validation_error(
            "body",
            &format!("Extra inputs are not permitted: {extra}"),
            body.clone(),
        ));
    }
    let enabled = object
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            validation_error("enabled", "Input should be a valid boolean", body.clone())
        })?;
    let approved_models = match object.get("approved_models") {
        None => Vec::new(),
        Some(Value::Array(items)) => {
            if items.len() > MAX_APPROVED {
                return Err(validation_error(
                    "approved_models",
                    "List should have at most 50 items",
                    Value::Array(items.clone()),
                ));
            }
            items
                .iter()
                .enumerate()
                .map(|(index, item)| parse_ref(item, &format!("approved_models.{index}")))
                .collect::<Result<Vec<_>, _>>()?
        }
        Some(other) => {
            return Err(validation_error(
                "approved_models",
                "Input should be a valid list",
                other.clone(),
            ));
        }
    };
    let default_model = match object.get("default_model") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_ref(value, "default_model")?),
    };
    let expected_version = match object.get("expected_version") {
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => {
            let version = number
                .as_i64()
                .filter(|version| *version >= 0)
                .ok_or_else(|| {
                    validation_error(
                        "expected_version",
                        "Expected non-negative integer",
                        body.clone(),
                    )
                })?;
            Some(version)
        }
        Some(other) => {
            return Err(validation_error(
                "expected_version",
                "Expected non-negative integer",
                other.clone(),
            ));
        }
    };
    Ok(UpdateInput {
        enabled,
        default_model,
        approved_models,
        expected_version,
    })
}

fn conflict() -> FastApiError {
    FastApiError::detail(
        StatusCode::CONFLICT,
        "Knowledge rerank policy changed; reload before saving",
    )
}

fn unprocessable(message: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, message)
}

fn policy_within_capacity(serialized: &str) -> bool {
    serialized.chars().count() <= MAX_CONFIG_CHARS
}

fn expected_version_conflict(expected_version: Option<i64>, version: i64) -> bool {
    expected_version.is_some_and(|expected| expected != version)
}

fn validate_approved_records(
    refs: &[ModelRef],
    kinds: &[KindRow],
    existing: &StoredPolicy,
    updated_by: i64,
) -> Result<Vec<ApprovedRecord>, FastApiError> {
    let by_id: BTreeMap<i64, &KindRow> = kinds
        .iter()
        .filter(|kind| kind.is_active != 0)
        .map(|kind| (kind.id, kind))
        .collect();
    let previous_by_id: BTreeMap<i64, &ApprovedRecord> = existing
        .approved_models
        .iter()
        .map(|record| (record.id, record))
        .collect();
    let mut records = Vec::with_capacity(refs.len());
    for reference in refs {
        let kind = by_id.get(&reference.id).copied().filter(|kind| {
            kind.kind == "Model"
                && kind.name == reference.name
                && kind.namespace == reference.namespace
        });
        let Some(kind) = kind else {
            return Err(unprocessable(format!(
                "Public rerank model {}/{} not found",
                reference.namespace, reference.name
            )));
        };
        if !spec_of(kind).is_some_and(|spec| model_category(spec) == "rerank") {
            return Err(unprocessable("Selected model is not a rerank model"));
        }
        let fingerprint = model_fingerprint(kind);
        if let Some(reason) = endpoint_validation_reason(kind, &fingerprint) {
            return Err(unprocessable(format!(
                "Selected rerank model is not usable: {reason}"
            )));
        }
        let previous = previous_by_id.get(&kind.id);
        let (approved_at, approved_by) = match previous {
            Some(record)
                if record.name == kind.name
                    && record.namespace == kind.namespace
                    && record.fingerprint == fingerprint =>
            {
                (record.approved_at.clone(), record.approved_by)
            }
            _ => (
                chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Micros, false),
                Some(updated_by),
            ),
        };
        records.push(ApprovedRecord {
            id: kind.id,
            name: kind.name.clone(),
            namespace: kind.namespace.clone(),
            fingerprint,
            approved_at,
            approved_by,
        });
    }
    Ok(records)
}

/// PUT /api/admin/system-config/knowledge-rerank
#[brz_http_server::put("/api/admin/system-config/knowledge-rerank")]
async fn update_knowledge_rerank_policy(
    #[inject(state)] state: &AdminState,
    #[auth] admin: AdminUser,
    body: Value,
) -> Result<PolicyResponse, FastApiError> {
    let update = parse_update(&body)?;
    if update
        .approved_models
        .iter()
        .map(|model| model.id)
        .collect::<BTreeSet<_>>()
        .len()
        != update.approved_models.len()
    {
        return Err(unprocessable("Duplicate rerank model approval"));
    }
    let current_row = load_row(&state.mysql).await?;
    let (version, current) = stored_policy(current_row.as_ref());
    if expected_version_conflict(update.expected_version, version) {
        return Err(conflict());
    }
    let ids: Vec<i64> = update
        .approved_models
        .iter()
        .map(|model| model.id)
        .collect();
    let kinds = load_public_models(&state.mysql, Some(&ids)).await?;
    let records = validate_approved_records(
        &update.approved_models,
        &kinds,
        &current,
        i64::from(admin.0.id),
    )?;
    let by_id: BTreeMap<i64, &ApprovedRecord> =
        records.iter().map(|record| (record.id, record)).collect();
    let default_ref = match &update.default_model {
        None => None,
        Some(default) => {
            let Some(record) = by_id.get(&default.id) else {
                return Err(unprocessable(
                    "Default rerank model must be explicitly approved",
                ));
            };
            if record.name != default.name || record.namespace != default.namespace {
                return Err(unprocessable(
                    "Default rerank model must be explicitly approved",
                ));
            }
            Some(ModelRef {
                id: record.id,
                name: record.name.clone(),
                namespace: record.namespace.clone(),
            })
        }
    };
    if update.enabled && default_ref.is_none() {
        return Err(unprocessable(
            "Enabled rerank policy requires a default model",
        ));
    }
    let stored = StoredPolicy {
        enabled: update.enabled,
        default_model: default_ref,
        approved_models: records,
    };
    let serialized_value = serde_json::to_value(&stored).map_err(|_| FastApiError::internal())?;
    let serialized = python_json_value_no_ascii(&serialized_value);
    if !policy_within_capacity(&serialized) {
        return Err(unprocessable(
            "Knowledge rerank policy exceeds maximum size",
        ));
    }
    let existing = current_row.is_some();
    let user_id = i64::from(admin.0.id);
    let write_value = serialized.clone();
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            if existing {
                let result = tx
                    .execute(
                        "UPDATE system_configs SET config_value=?, version=?, updated_by=?, \
                         updated_at=now() WHERE system_configs.config_key = 'knowledge_rerank_policy' \
                         AND system_configs.version = ?",
                        (write_value, version + 1, user_id, version),
                    )
                    .await
                    .map_err(|_| FastApiError::internal())?;
                if result.rows_affected != 1 {
                    return Err(conflict());
                }
                Ok(Completion::Commit(()))
            } else {
                tx.execute(
                    "INSERT INTO system_configs (config_key, config_value, version, updated_by) \
                     VALUES ('knowledge_rerank_policy', ?, 1, ?)",
                    (write_value, user_id),
                )
                .await
                .map_err(|error| {
                    if error.is_duplicate_key() {
                        conflict()
                    } else {
                        FastApiError::internal()
                    }
                })?;
                Ok(Completion::Commit(()))
            }
        },
        FastApiError::internal,
    )
    .await?;
    admin_policy_response(&state.mysql).await
}

async fn team_options<M: Mysql>(
    mysql: &M,
    user_name: &str,
) -> Result<TeamOptionsResponse, FastApiError> {
    let row = load_row(mysql).await?;
    let (_, policy) = stored_policy(row.as_ref());
    let kinds = load_public_models(mysql, None).await?;
    let by_id: BTreeMap<i64, &KindRow> = kinds
        .iter()
        .filter(|kind| {
            kind.is_active != 0
                && spec_of(kind).is_some_and(|spec| model_category(spec) == "rerank")
        })
        .map(|kind| (kind.id, kind))
        .collect();
    let mut models = Vec::new();
    let mut valid_ids = BTreeSet::new();
    for record in &policy.approved_models {
        let kind = by_id.get(&record.id).copied();
        let (valid, _reason) = approval_status(kind, record);
        if valid
            && let Some(kind) = kind
            && is_public_visible(&kind.json.0)
            && is_public_allowed_for_user(&kind.json.0, user_name)
        {
            valid_ids.insert(record.id);
            models.push(model_ref_view(kind));
        }
    }
    let mut default_view = None;
    let mut default_valid = false;
    if let Some(default) = &policy.default_model {
        let kind = by_id.get(&default.id).copied();
        if let Some(kind) = kind {
            default_view = Some(model_ref_view(kind));
        } else if policy.approved_models.iter().any(|record| {
            record.id == default.id
                && record.name == default.name
                && record.namespace == default.namespace
        }) {
            default_view = Some(ref_view(default, None));
        }
        default_valid = policy.approved_models.iter().any(|record| {
            record.id == default.id
                && record.name == default.name
                && record.namespace == default.namespace
                && valid_ids.contains(&record.id)
        });
    }
    Ok(TeamOptionsResponse {
        system_enabled: policy.enabled,
        default_model: default_view,
        default_model_valid: default_valid,
        models,
    })
}

/// GET /api/knowledge-bases/rerank-options
#[brz_http_server::get("/api/knowledge-bases/rerank-options")]
async fn get_knowledge_rerank_options(
    #[inject(state)] state: &AdminState,
    #[auth] user: SessionUser,
) -> Result<TeamOptionsResponse, FastApiError> {
    team_options(&state.mysql, &user.0.user_name).await
}

#[cfg(test)]
#[path = "knowledge_rerank_tests.rs"]
mod tests;
