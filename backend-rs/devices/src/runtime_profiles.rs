// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/runtime-profiles` — the current user's Wework Runtime
//! profiles.
//!
//! Reuse the caller's device inventory for display and materialize missing
//! defaults in one transaction before listing profiles.
mod writes;
use std::collections::{HashMap, HashSet};

use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use chrono::NaiveDateTime;
use wegent_backend_persistence::sql_support::quote_sql_literal;

use crate::DevicesState;
use crate::auth::SessionUser;
use crate::devices::{DeviceItem, DeviceType, list_all_devices};
use crate::http_compat::FastApiError;
use brz_json::OpaqueJson;
use wegent_backend_persistence::project_projection::LOOP_ITEMS_COLUMNS;
use wegent_device_identity::{DeviceCandidates, record_id_from_route};

/// Source `_numeric_id` (`app/models/delivery.py`): the `LoopNode.id` default
/// `str(secrets.randbelow(9_000_000_000_000_000_000) + 1)` — a fresh
/// positive 64-bit integer allocated per inserted row.
fn numeric_id() -> String {
    let mut bytes = [0u8; 8];
    getrandom::getrandom(&mut bytes).expect("OS randomness is available");
    let mut value = u64::from_ne_bytes(bytes);
    value %= 9_000_000_000_000_000_000;
    (value + 1).to_string()
}

/// The metadata JSON the source sets when materializing a fresh device default
/// (`ensure_device_defaults`), serialized by SQLAlchemy's `json.dumps` default
/// (`", "` / `": "` separators) in the source dict insertion order.
const CLOUD_METADATA_JSON: &str = "{\"execution_environment\": \"cloud\", \
     \"model\": \"\", \"model_type\": null, \"model_options\": {}, \
     \"workspace_policy\": \"project\"}";
const LOCAL_METADATA_JSON: &str = "{\"execution_environment\": \"local\", \
     \"model\": \"\", \"model_type\": null, \"model_options\": {}, \
     \"workspace_policy\": \"project\"}";

/// One `loop_items` row projected to the columns the listing reads.
///
/// The full labeled [`LOOP_ITEMS_COLUMNS`] projection is selected (like the
/// source's SQLAlchemy query rendering); only these fields are consumed.
#[derive(Debug, FromMysqlRow)]
struct RuntimeProfileRow {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_name")]
    name: Option<String>,
    #[mysql(rename = "loop_items_title")]
    title: Option<String>,
    #[mysql(rename = "loop_items_device_id")]
    device_id: Option<String>,
    #[mysql(rename = "loop_items_status")]
    status: String,
    #[mysql(rename = "loop_items_version")]
    version: i64,
    #[mysql(rename = "loop_items_created_at")]
    created_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_items_updated_at")]
    updated_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_items_metadata")]
    metadata: Option<Json<OpaqueJson>>,
}

/// One `loop_items` row projected to the `device_id`/`metadata` columns
/// `ensure_device_defaults` reads when it collects the already-present
/// defaults.
#[derive(Debug, FromMysqlRow)]
struct ExistingDefaultRow {
    #[mysql(rename = "loop_items_device_id")]
    device_id: Option<String>,
    #[mysql(rename = "loop_items_metadata")]
    metadata: Option<Json<OpaqueJson>>,
}

/// The metadata JSON document (`metadata_json` on the source model).
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
struct RuntimeMetadata {
    #[serde(rename = "catalog_visibility")]
    catalog_visibility: Option<String>,
    device_name: Option<String>,
    last_used_at: Option<String>,
    #[serde(rename = "execution_environment")]
    execution_environment: Option<String>,
    model: Option<String>,
    #[serde(rename = "model_type")]
    model_type: Option<String>,
    #[serde(rename = "model_options")]
    model_options: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(rename = "workspace_policy")]
    workspace_policy: Option<String>,
}

/// The non-empty value or the fallback, mirroring the source `x or default`.
fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.is_empty())
}

/// `runtime_profile_service._catalog_visible`: a profile is visible unless its
/// metadata marks it `catalog_visibility == "internal"`.
fn catalog_visible(metadata: Option<&Json<OpaqueJson>>) -> bool {
    let document: RuntimeMetadata = metadata
        .and_then(|value| value.0.project())
        .unwrap_or_default();
    document.catalog_visibility.as_deref() != Some("internal")
}

/// Pydantic renders a naive `datetime` via `isoformat()`: seconds precision,
/// microseconds only when non-zero.
fn pydantic_datetime(value: NaiveDateTime) -> String {
    if value.and_utc().timestamp_subsec_micros() == 0 {
        value.format("%Y-%m-%dT%H:%M:%S").to_string()
    } else {
        value.format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
    }
}

/// `runtime_profile_service.to_view` from one `runtime_profile` row.
fn to_view(row: &RuntimeProfileRow) -> RuntimeProfileView {
    let metadata: RuntimeMetadata = row
        .metadata
        .as_ref()
        .and_then(|value| value.0.project())
        .unwrap_or_default();
    let name = non_empty(row.name.clone())
        .or_else(|| non_empty(row.title.clone()))
        .unwrap_or_else(|| "Runtime".to_string());
    RuntimeProfileView {
        id: row.id.clone(),
        name,
        execution_environment: non_empty(metadata.execution_environment)
            .unwrap_or_else(|| "local".to_string()),
        execution_device_id: row.device_id.clone().unwrap_or_default(),
        device_name: metadata.device_name,
        device_status: None,
        device_ambiguous: false,
        last_used_at: metadata.last_used_at,
        model: metadata.model.unwrap_or_default(),
        model_type: metadata.model_type,
        model_options: metadata.model_options.unwrap_or_default(),
        workspace_policy: non_empty(metadata.workspace_policy)
            .unwrap_or_else(|| "project".to_string()),
        status: if row.status.is_empty() {
            "active".to_string()
        } else {
            row.status.clone()
        },
        version: row.version,
        created_at: row.created_at.map(pydantic_datetime),
        updated_at: row.updated_at.map(pydantic_datetime),
    }
}

/// One response item (`RuntimeProfileView`, camelCase via the
/// `ProjectChatSchema` alias generator). Field order follows the source model.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeProfileView {
    id: String,
    name: String,
    execution_environment: String,
    execution_device_id: String,
    device_name: Option<String>,
    device_status: Option<String>,
    device_ambiguous: bool,
    last_used_at: Option<String>,
    model: String,
    model_type: Option<String>,
    model_options: serde_json::Map<String, serde_json::Value>,
    workspace_policy: String,
    status: String,
    version: i64,
    created_at: Option<String>,
    updated_at: Option<String>,
}

/// A device default the source materializes in `ensure_device_defaults`.
struct NewProfile<'a> {
    name: &'a str,
    device_id: &'a str,
    metadata: &'static str,
}

/// `ensure_device_defaults`'s existing-default scan: active, non-deleted
/// profiles for the user.
fn existing_defaults_sql() -> String {
    format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.user_id = ? AND loop_items.status = 'active' AND \
         (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND \
         loop_items.resource_type IN ('runtime_profile')"
    )
}

/// `runtime_profile_service.list`: the user's visible active profiles, newest
/// `updated_at` first.
fn list_sql() -> String {
    format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.user_id = ? AND (loop_items.deleted_at IS NULL OR \
         loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND loop_items.resource_type IN ('runtime_profile') \
         ORDER BY loop_items.updated_at DESC"
    )
}

// Match explicit profile creation. In particular, leave unrelated nullable
// unique keys (public_id, project_key and storage_prefix) unset.
const INSERT_PROFILE: &str = "INSERT INTO loop_items (id, resource_type, name, title, description, user_id, created_by_user_id, updated_by_user_id, device_id, metadata, status, version, created_at, updated_at) VALUES ";

fn profile_values(profile: &NewProfile<'_>, id: &str, user_id: i32) -> String {
    let id = quote_sql_literal(id);
    let name = quote_sql_literal(profile.name);
    let device_id = quote_sql_literal(profile.device_id);
    let metadata = quote_sql_literal(profile.metadata);
    format!(
        "({id}, 'runtime_profile', {name}, {name}, '', {user_id}, {user_id}, {user_id}, {device_id}, JSON_SET({metadata}, '$.device_name', {name}), 'active', 1, now(), now())"
    )
}

/// GET /api/v1/runtime-profiles: the free function, injecting the
/// process-lifetime application state.
#[brz_http_server::get("/api/v1/runtime-profiles")]
async fn list_runtime_profiles(
    #[inject(state)] state: &DevicesState,
    #[header("x-request-id")] request_id: Option<String>,
    #[auth] user: SessionUser,
) -> Result<Vec<RuntimeProfileView>, FastApiError> {
    runtime_profiles(state, user.0.id, request_id.as_deref()).await
}

type RuntimeTargets<'a> = HashMap<&'a str, DeviceCandidates<'a, DeviceItem>>;

pub(crate) fn runtime_targets(devices: &[DeviceItem]) -> RuntimeTargets<'_> {
    let mut aliases: HashMap<&str, DeviceCandidates<'_, DeviceItem>> = HashMap::new();
    for device in devices {
        let is_app = device.device_type() == DeviceType::App;
        let route = device.execution_target_id();
        let reported = device.reported_ids.iter().flatten().map(String::as_str);
        for id in [device.device_id(), route]
            .into_iter()
            .chain(reported)
            .map(str::trim)
        {
            if id.is_empty() || (record_id_from_route(id).is_some() && !(is_app && id == route)) {
                continue;
            }
            aliases.entry(id).or_default().add(device, is_app);
        }
    }
    aliases
}

/// Never materialize a default whose key resolves to a different installation.
pub(crate) fn default_target<'a>(
    device: &'a DeviceItem,
    targets: &RuntimeTargets<'_>,
) -> Option<&'a str> {
    [device.device_id().trim(), device.execution_target_id()]
        .into_iter()
        .find(|id| {
            targets
                .get(id)
                .and_then(DeviceCandidates::preferred)
                .is_some_and(|target| std::ptr::eq(target, device))
        })
}

/// Handler body for `GET /api/v1/runtime-profiles`.
async fn runtime_profiles(
    state: &DevicesState,
    user_id: i32,
    request_id: Option<&str>,
) -> Result<Vec<RuntimeProfileView>, FastApiError> {
    // `device_service.get_all_devices`: every provider lists its devices.
    let devices = list_all_devices(state, user_id, request_id).await?;
    // The settings device picker can omit offline registrations and replace
    // an App's persisted name with its record route. Resolve both from the
    // owner's unfiltered inventory. A shared alias cannot identify a device.
    let targets = runtime_targets(&devices);
    ensure_device_defaults(state, &devices, &targets, user_id).await?;

    // `runtime_profile_service.list`: visible active profiles, newest first.
    let rows: Vec<RuntimeProfileRow> = state
        .mysql
        .fetch_all(list_sql(), (user_id,))
        .await
        .map_err(|error| listing_error("runtime-profiles list", error))?;
    Ok(rows
        .iter()
        .filter(|row| catalog_visible(row.metadata.as_ref()))
        .map(|row| {
            let mut view = to_view(row);
            let target = targets
                .get(view.execution_device_id.trim())
                .map(DeviceCandidates::preferred);
            view.device_ambiguous = matches!(target, Some(None));
            if let Some(Some(device)) = target {
                if !device.name().trim().is_empty() {
                    view.device_name = Some(device.name().to_owned());
                }
                view.device_status = Some(device.status().to_owned());
            }
            view
        })
        .collect())
}

/// `runtime_profile_service.ensure_device_defaults`: insert one active
/// `runtime_profile` row for every device without a visible default, then
/// commit exactly once when any row was added.
async fn ensure_device_defaults(
    state: &DevicesState,
    devices: &[crate::devices::DeviceItem],
    targets: &RuntimeTargets<'_>,
    user_id: i32,
) -> Result<(), FastApiError> {
    let existing: Vec<ExistingDefaultRow> = state
        .mysql
        .fetch_all(existing_defaults_sql(), (user_id,))
        .await
        .map_err(|error| listing_error("runtime-profiles default scan", error))?;
    let mut existing_device_ids: HashSet<String> = HashSet::new();
    for row in &existing {
        let Some(device_id) = row.device_id.as_deref() else {
            continue;
        };
        if device_id.is_empty() {
            continue;
        }
        if catalog_visible(row.metadata.as_ref()) {
            let canonical = targets
                .get(device_id.trim())
                .and_then(DeviceCandidates::preferred)
                .map(|device| device.device_id().trim())
                .unwrap_or(device_id);
            existing_device_ids.insert(canonical.to_string());
        }
    }

    let mut pending: Vec<NewProfile<'_>> = Vec::new();
    for device in devices {
        let device_id = device.device_id().trim();
        if device_id.is_empty() || existing_device_ids.contains(device_id) {
            continue;
        }
        let Some(target_id) = default_target(device, targets) else {
            continue;
        };
        let name = match device.name().trim() {
            "" => device_id,
            reported => reported,
        };
        let environment = if matches!(device.device_type(), DeviceType::Local | DeviceType::App) {
            "local"
        } else {
            "cloud"
        };
        let metadata = if environment == "local" {
            LOCAL_METADATA_JSON
        } else {
            CLOUD_METADATA_JSON
        };
        existing_device_ids.insert(device_id.to_string());
        pending.push(NewProfile {
            name,
            device_id: target_id,
            metadata,
        });
    }

    if pending.is_empty() {
        return Ok(());
    }

    state
        .mysql
        .with_transaction(async |tx| {
            for batch in pending.chunks(128) {
                let mut sql = String::from(INSERT_PROFILE);
                for (index, profile) in batch.iter().enumerate() {
                    if index != 0 {
                        sql.push(',');
                    }
                    sql.push_str(&profile_values(profile, &numeric_id(), user_id));
                }
                tx.execute(sql.as_str(), ()).await?;
            }
            Ok(())
        })
        .await
        .map_err(|error| listing_error("runtime-profiles default insert", error))?;
    Ok(())
}

/// The application's `python_exception_handler` 500 body for an unexpected
/// dependency failure.
fn listing_error(operation: &'static str, error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "{operation} dependency failure");
    FastApiError::unhandled()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(metadata: &str, name: Option<&str>, status: &str) -> RuntimeProfileRow {
        RuntimeProfileRow {
            id: "2707156430929082554".to_string(),
            name: name.map(str::to_string),
            title: None,
            device_id: Some("9562a3b4-61a3-4217-9655-0341b231eb06".to_string()),
            status: status.to_string(),
            version: 1,
            created_at: Some(
                NaiveDateTime::parse_from_str("2026-10-07 15:36:09", "%Y-%m-%d %H:%M:%S").unwrap(),
            ),
            updated_at: Some(
                NaiveDateTime::parse_from_str("2026-10-07 15:36:09", "%Y-%m-%d %H:%M:%S").unwrap(),
            ),
            metadata: Some(Json(OpaqueJson::from(
                serde_json::from_str::<serde_json::Value>(metadata).unwrap(),
            ))),
        }
    }

    #[test]
    fn view_matches_recorded_shape() {
        let value = serde_json::to_value(to_view(&row(
            r#"{"execution_environment": "cloud", "model": "", "model_type": null, "model_options": {}, "workspace_policy": "project"}"#,
            Some("Cloud"),
            "active",
        )))
        .unwrap();
        assert_eq!(value["id"], "2707156430929082554");
        assert_eq!(value["name"], "Cloud");
        assert_eq!(value["executionEnvironment"], "cloud");
        assert_eq!(
            value["executionDeviceId"],
            "9562a3b4-61a3-4217-9655-0341b231eb06"
        );
        assert_eq!(value["model"], "");
        assert!(value["modelType"].is_null());
        assert_eq!(value["modelOptions"], serde_json::json!({}));
        assert_eq!(value["workspacePolicy"], "project");
        assert_eq!(value["status"], "active");
        assert_eq!(value["version"], 1);
        assert_eq!(value["createdAt"], "2026-10-07T15:36:09");
        assert_eq!(value["updatedAt"], "2026-10-07T15:36:09");
    }

    #[test]
    fn view_applies_source_defaults() {
        let mut source = row("{}", Some(""), "active");
        source.title = Option::None;
        let value = serde_json::to_value(to_view(&source)).unwrap();
        assert_eq!(value["name"], "Runtime");
        assert_eq!(value["executionEnvironment"], "local");
        assert_eq!(value["workspacePolicy"], "project");
    }

    #[test]
    fn internal_profiles_are_hidden() {
        let metadata = Some(Json(OpaqueJson::from(
            serde_json::json!({"catalog_visibility": "internal"}),
        )));
        assert!(!catalog_visible(metadata.as_ref()));
        let visible = Some(Json(OpaqueJson::from(
            serde_json::json!({"catalog_visibility": "public"}),
        )));
        assert!(catalog_visible(visible.as_ref()));
        assert!(catalog_visible(None));
    }

    #[test]
    fn numeric_id_is_positive_and_in_range() {
        for _ in 0..64 {
            let value: u64 = numeric_id().parse().unwrap();
            assert!((1..=9_000_000_000_000_000_000).contains(&value));
        }
    }

    #[test]
    fn default_profile_preserves_device_snapshot_and_escapes_names() {
        let profile = NewProfile {
            name: "user's ?",
            device_id: "dev",
            metadata: LOCAL_METADATA_JSON,
        };
        let sql = format!("{INSERT_PROFILE}{}", profile_values(&profile, "100", 42));
        assert!(sql.contains("JSON_SET("));
        assert!(sql.contains("'$.device_name'"));
        assert!(sql.contains(r"'user\'s ?', 'user\'s ?'"));
        assert!(sql.starts_with("INSERT INTO loop_items (id, "));
        assert!(sql.contains("'runtime_profile'"));
        assert!(sql.contains("now(), now()"));
    }

    #[test]
    fn list_sql_filters_active_visible_profiles_newest_first() {
        let sql = list_sql();
        assert!(sql.contains("loop_items.resource_type IN ('runtime_profile')"));
        assert!(sql.contains("ORDER BY loop_items.updated_at DESC"));
        assert!(!sql.contains("loop_items.status = 'active'"));
    }
}
