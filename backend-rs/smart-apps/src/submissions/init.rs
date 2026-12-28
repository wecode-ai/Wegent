// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Validate package metadata and create the draft and submission atomically.
use super::*;
mod validation;
use semver::Version;
use serde_json::Map;
use wegent_python_compat::json_compat::python_json_value;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Init {
    smart_app_id: Option<i64>,
    name: String,
    display_name: String,
    version: String,
    filename: String,
    sha256: String,
    size_bytes: i64,
    summary: String,
    tags: Vec<String>,
    #[serde(default)]
    description_md: String,
    #[serde(default)]
    release_notes: String,
    #[serde(default)]
    extensions: Map<String, Value>,
    #[serde(default)]
    release_extensions: Map<String, Value>,
    scope: Option<String>,
    #[serde(default)]
    targets: Vec<Value>,
    icon_data_url: Option<String>,
    screenshot_data_urls: Option<Vec<String>>,
}
fn validate_extensions(map: &mut Map<String, Value>) -> Result<(), FastApiError> {
    if !map.is_empty() {
        map.entry("schemaVersion").or_insert(json!(1));
    }
    if serde_json::to_vec(map).map_err(db)?.len() > 65536 {
        return Err(invalid("extensions must not exceed 65536 bytes"));
    }
    Ok(())
}
impl Init {
    fn validate(&mut self) -> Result<(), FastApiError> {
        if self.sha256.len() != 64 || !self.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid("sha256 must be hexadecimal"));
        }
        if self.filename.contains(['/', '\\', '\0'])
            || matches!(self.filename.as_str(), "." | "..")
            || !(1..=50 * 1024 * 1024).contains(&self.size_bytes)
        {
            return Err(invalid("Invalid Smart app package"));
        }
        Version::parse(&self.version).map_err(|_| invalid("version must be SemVer"))?;
        validate_extensions(&mut self.extensions)?;
        validate_extensions(&mut self.release_extensions)?;
        Ok(())
    }
}

async fn tags(
    tx: &mut impl MysqlTransaction,
    requested: &[String],
) -> Result<Vec<String>, FastApiError> {
    let row: Option<Json<Value>> = tx
        .fetch_optional(
            "SELECT config_value FROM system_configs WHERE config_key = 'marketplace_tags' LIMIT 1",
            (),
        )
        .await
        .map_err(db)?;
    let config = match row {
        Some(Json(config)) => config,
        None => {
            json!({"items":(["product_design","technical_development","marketing_operations","content_creation","data_analysis","sales_customer_service","human_resources","finance","legal_security","daily_work"].into_iter().map(|id|json!({"id":id})).collect::<Vec<_>>())})
        }
    };
    // `validate_resource_tags`: trim, drop blanks and duplicates, then reject
    // an empty result, unknown ids, and disabled ids as `HTTPException(400)`.
    let mut result = Vec::new();
    for tag in requested {
        let tag = tag.trim();
        if tag.is_empty() || result.iter().any(|t| t == tag) {
            continue;
        }
        result.push(tag.to_owned());
    }
    if result.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "At least one marketplace tag is required",
        ));
    }
    let items = config["items"].as_array();
    let unknown: Vec<&str> = result
        .iter()
        .map(String::as_str)
        .filter(|tag| {
            !items.is_some_and(|items| items.iter().any(|v| v["id"].as_str() == Some(tag)))
        })
        .collect();
    if !unknown.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!("Unknown marketplace tags: {}", unknown.join(", ")),
        ));
    }
    let disabled: Vec<&str> = result
        .iter()
        .map(String::as_str)
        .filter(|tag| {
            items.is_some_and(|items| {
                items
                    .iter()
                    .any(|v| v["id"].as_str() == Some(tag) && v["enabled"] == false)
            })
        })
        .collect();
    if !disabled.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!(
                "Disabled marketplace tags cannot be selected: {}",
                disabled.join(", ")
            ),
        ));
    }
    Ok(result)
}

pub(super) async fn validate_inherited_access(
    tx: &mut impl MysqlTransaction,
    id: i64,
    visibility: &str,
) -> Result<(), FastApiError> {
    if visibility == "restricted" {
        let grant: Option<i64> = tx
            .fetch_optional(
                "SELECT id FROM resource_members \
                 WHERE resource_type IN ('SmartApp', 'SMART_APP') AND resource_id = ? \
                 AND status IN ('approved', 'APPROVED') LIMIT 1 FOR SHARE",
                (id,),
            )
            .await
            .map_err(db)?;
        if grant.is_none() {
            return Err(invalid("Restricted sharing requires at least one target"));
        }
    }
    Ok(())
}

pub(super) async fn newer(
    tx: &mut impl MysqlTransaction,
    id: i64,
    latest_release_id: i64,
    version: &str,
) -> Result<(), FastApiError> {
    // A selected release can predate the historical maximum. Both bounds are indexed,
    // and a missing bound must never turn a previously published app into a draft.
    let (latest, highest, duplicate, has_history): (Option<String>, Option<String>, i64, i64) = tx
        .fetch_one(
            "SELECT (SELECT version FROM smart_app_releases WHERE id = ? AND smart_app_id = ?), \
                    (SELECT max_version FROM smart_app_version_floors WHERE smart_app_id = ?), \
                    EXISTS(SELECT 1 FROM smart_app_releases WHERE smart_app_id = ? AND version = ?), \
                    EXISTS(SELECT 1 FROM smart_app_releases WHERE smart_app_id = ?)",
            (latest_release_id, id, id, id, version, id),
        )
        .await
        .map_err(db)?;
    if duplicate != 0 {
        return Err(conflict("Smart app version already exists"));
    }
    if (latest_release_id != 0 && latest.is_none()) || (has_history != 0 && highest.is_none()) {
        return Err(conflict("Smart app release history needs verification"));
    }
    let candidate = Version::parse(version).map_err(|_| invalid("version must be SemVer"))?;
    for bound in [
        highest.as_ref(),
        latest.as_ref().filter(|v| Some(*v) != highest.as_ref()),
    ]
    .into_iter()
    .flatten()
    {
        let previous = Version::parse(bound)
            .map_err(|_| conflict("Stored Smart app release version is not SemVer"))?;
        if !candidate.cmp_precedence(&previous).is_gt() {
            return Err(conflict("Smart app version must be newer than latest"));
        }
    }
    Ok(())
}

#[derive(FromMysqlRow)]
struct OwnedApp {
    id: i64,
    name: String,
    source_type: String,
    visibility: String,
    icon_storage_key: String,
    latest_release_id: i64,
}

const APP_FIELDS: &str = "SELECT id, name, source_type, visibility, icon_storage_key, latest_release_id \
                          FROM smart_apps WHERE owner_user_id = ? AND ";

fn validate_app(app: Option<OwnedApp>, request: &Init) -> Result<OwnedApp, FastApiError> {
    let app = app
        .filter(|app| app.source_type == "user")
        .ok_or_else(|| FastApiError::not_found("Owned Smart app not found"))?;
    if app.name != request.name {
        return Err(conflict("Smart app name cannot change"));
    }
    if request.icon_data_url.is_none() && app.icon_storage_key.is_empty() {
        return Err(invalid("Smart app icon is required"));
    }
    Ok(app)
}

async fn check_pending(
    tx: &mut impl MysqlTransaction,
    uid: i64,
    id: i64,
    version: &str,
) -> Result<(), FastApiError> {
    let pending: Option<i64> = tx
        .fetch_optional(
            "SELECT id FROM smart_app_submissions WHERE owner_user_id = ? AND smart_app_id = ? \
             AND version = ? AND status IN ('uploading', 'scanning') LIMIT 1",
            (uid, id, version),
        )
        .await
        .map_err(db)?;
    if pending.is_some() {
        return Err(conflict("Smart app version is uploading"));
    }
    Ok(())
}

// Check immutable releases without holding a row lock during validation or asset I/O.
// A writer transaction also sees drafts and version reservations absent from a replica.
async fn preflight(
    tx: &mut impl MysqlTransaction,
    uid: i64,
    request: &Init,
) -> Result<Option<OwnedApp>, FastApiError> {
    let row = match request.smart_app_id {
        Some(id) => {
            tx.fetch_optional(format!("{APP_FIELDS}id = ?"), (uid, id))
                .await
        }
        None => {
            tx.fetch_optional(
                format!("{APP_FIELDS}name = ?"),
                (uid, request.name.as_str()),
            )
            .await
        }
    }
    .map_err(db)?;
    if row.is_none() && request.smart_app_id.is_none() {
        return Ok(None);
    }
    let app = validate_app(row, request)?;
    newer(tx, app.id, app.latest_release_id, &request.version).await?;
    if request.icon_data_url.is_some()
        || request
            .screenshot_data_urls
            .as_ref()
            .is_some_and(|images| !images.is_empty())
    {
        check_pending(tx, uid, app.id, &request.version).await?;
    }
    Ok(Some(app))
}

async fn ensure_draft(
    tx: &mut impl MysqlTransaction,
    uid: i64,
    request: &Init,
) -> Result<i64, FastApiError> {
    // Reserve (owner, name) atomically. Never hold a gap lock on a missing draft.
    let now = chrono::Local::now().naive_local();
    let insert = "INSERT INTO smart_apps (owner_user_id, name, display_name, summary, description_md, \
        source_type, visibility, status, tags_json, icon_storage_key, screenshots_json, extensions_json, \
        latest_release_id, featured_rank, is_listed, created_at, updated_at, published_at) \
        VALUES (?, ?, ?, '', '', 'user', 'restricted', 'draft', '[]', '', '[]', '{}', 0, 0, 1, ?, ?, \
        '1970-01-01 00:00:00') ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)";
    let draft = tx
        .execute(
            insert,
            (
                uid,
                request.name.as_str(),
                request.display_name.as_str(),
                now,
                now,
            ),
        )
        .await
        .map_err(db)?;
    Ok(draft.last_insert_id as i64)
}

async fn prepare_app(
    tx: &mut impl MysqlTransaction,
    uid: i64,
    request: &Init,
    checked: Option<&OwnedApp>,
    meta: &mut Value,
) -> Result<i64, FastApiError> {
    // Serialize the pending check and insert for the same app on the writer.
    let id = match checked {
        Some(app) => app.id,
        None => ensure_draft(tx, uid, request).await?,
    };
    let row = tx
        .fetch_optional(format!("{APP_FIELDS}id = ? FOR UPDATE"), (uid, id))
        .await
        .map_err(db)?;
    let app = validate_app(row, request)?;
    let base = checked.map_or(0, |app| app.latest_release_id);
    if base != app.latest_release_id {
        if request.scope.is_some() {
            return Err(conflict("Smart app release changed during publication"));
        }
        newer(tx, id, app.latest_release_id, &request.version).await?;
    }
    check_pending(tx, uid, id, &request.version).await?;
    if request.scope.is_none() {
        // Null means inherit at promotion, never replay a snapshot of the recipients.
        validate_inherited_access(tx, id, &app.visibility).await?;
    } else {
        meta["baseReleaseId"] = json!(base);
    }
    Ok(id)
}

async fn save(
    tx: &mut impl MysqlTransaction,
    uid: i64,
    request: &Init,
    checked: Option<&OwnedApp>,
    key: &str,
    mut meta: Value,
) -> Result<(i64, Value), FastApiError> {
    let app_id = prepare_app(tx, uid, request, checked, &mut meta).await?;
    let now = chrono::Local::now().naive_local();
    let sql = "INSERT INTO smart_app_submissions (smart_app_id, owner_user_id, version, status, \
        staging_storage_key, sha256, size_bytes, metadata_json, error_message, created_at, updated_at) \
        VALUES (?, ?, ?, 'uploading', ?, ?, ?, ?, '', ?, ?)";
    let inserted = tx
        .execute(
            sql,
            (
                app_id,
                uid,
                request.version.as_str(),
                key,
                request.sha256.to_ascii_lowercase(),
                request.size_bytes,
                python_json_value(&meta),
                now,
                now,
            ),
        )
        .await
        .map_err(db)?;

    // Sign locally before committing. No ticket failure can leave an unusable upload.
    let id = inserted.last_insert_id as i64;
    let (url, expires) = marketplace_upload::issue_upload(Marketplace::SmartApp, id, uid).await?;
    let receipt =
        json!({"submissionId":id,"smartAppId":app_id,"uploadUrl":url,"expiresAt":expires});
    Ok((id, receipt))
}

// A failed COMMIT acknowledgement does not prove a rollback. Wait for the writer's
// decision on the inserted PK before discarding assets referenced by that upload.
pub(super) async fn staging_unreferenced(
    state: &SmartAppsState,
    committing: Option<i64>,
    key: &str,
) -> bool {
    let Some(id) = committing else {
        // The transaction never reached COMMIT.
        return true;
    };
    let result = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let saved: Option<i64> = tx
                .fetch_optional(
                    "SELECT id FROM smart_app_submissions \
                     WHERE id = ? AND staging_storage_key = ? FOR SHARE",
                    (id, key),
                )
                .await
                .map_err(db)?;
            Ok(Completion::Commit(saved))
        },
        FastApiError::internal,
    )
    .await;
    matches!(result, Ok(None))
}

fn parse_request(body: Value) -> Result<Init, FastApiError> {
    // FastAPI binds the pydantic model before the endpoint. A malformed body
    // is a `RequestValidationError`, rendered by the app's 422 handler.
    let mut request: Init = if body.is_object() {
        let mut body = body;
        validation::fields(&mut body)?;
        serde_json::from_value(body).map_err(|error| {
            FastApiError::request_validation([serde_json::json!({
                "type": "value_error",
                "loc": ["body"],
                "msg": error.to_string(),
                "input": serde_json::Value::Null,
            })])
        })?
    } else {
        return Err(FastApiError::request_validation([serde_json::json!({
            "type": "model_attributes_type",
            "loc": ["body"],
            "msg": "Input should be a valid dictionary or object to extract fields from",
            "input": body,
        })]));
    };
    request.validate()?;
    Ok(request)
}

fn staging_metadata(
    request: &Init,
    tags: Vec<String>,
    targets: Vec<Value>,
) -> Result<(String, Value), FastApiError> {
    let nonce = wegent_identity::wework_auth_tokens::uuid4_hex()
        .unwrap_or_default()
        .replace('-', "");
    if nonce.len() != 32 {
        return Err(FastApiError::internal());
    }
    let meta = json!({
        "filename": request.filename, "summary": request.summary, "descriptionMd": request.description_md,
        "tags": tags, "releaseNotes": request.release_notes, "extensions": request.extensions,
        "releaseExtensions": request.release_extensions, "scope": request.scope, "targets": targets,
    });
    Ok((nonce, meta))
}

#[brz_http_server::post("/api/smart-apps/submissions/init")]
pub(super) async fn initialize(
    #[inject(state)] state: &SmartAppsState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    let request = parse_request(body)?;
    let uid = i64::from(user.id);
    let (tags, checked) = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let tags = tags(tx, &request.tags).await?;
            let checked = preflight(tx, uid, &request).await?;
            Ok(Completion::Commit((tags, checked)))
        },
        FastApiError::internal,
    )
    .await?;
    let targets = if request.targets.is_empty() {
        vec![]
    } else {
        targets::normalize(state, uid, &request.targets).await?
    };
    let (nonce, mut meta) = staging_metadata(&request, tags, targets)?;
    let prefix = format!("smart-apps/staging/{uid}/{nonce}");
    let key = format!("{prefix}/{}", request.filename);
    let mut staged = vec![];
    let mut committing = None;
    let result = async {
        assets::prepare(
            &prefix,
            request.icon_data_url.as_deref(),
            request.screenshot_data_urls.as_deref(),
            &mut meta,
            &mut staged,
        )
        .await?;
        transaction_outcome::run(
            &state.mysql,
            async |tx| {
                let (id, receipt) = save(tx, uid, &request, checked.as_ref(), &key, meta).await?;
                committing = Some(id);
                Ok(Completion::Commit(receipt))
            },
            FastApiError::internal,
        )
        .await
    }
    .await;
    if result.is_err()
        && !staged.is_empty()
        && staging_unreferenced(state, committing, &key).await
        && let Ok(storage) = wegent_storage::plugin_package::Storage::new()
    {
        let _ = storage.delete_batch(staged).await;
    }
    result
}
