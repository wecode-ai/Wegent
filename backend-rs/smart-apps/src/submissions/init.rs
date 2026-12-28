// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Validate package metadata and create the draft and submission atomically.
use super::*;
mod validation;
use semver::Version;
use serde_json::Map;
use wegent_python_compat::json_compat::python_json_value;
use wegent_storage::plugin_package::Storage;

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
async fn tags(state: &SmartAppsState, requested: &[String]) -> Result<Vec<String>, FastApiError> {
    let query = format!(
        "SELECT {} FROM system_configs WHERE system_configs.config_key = 'marketplace_tags' LIMIT 1",
        columns(
            "system_configs",
            "id config_key config_value version updated_by created_at updated_at",
            true
        )
    );
    let row: Option<MysqlRow> = state.mysql.fetch_optional(query, ()).await.map_err(db)?;
    let config = match row {
        Some(row) => row.get_at::<Json<Value>>(2).map_err(db)?.0,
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

async fn grants(state: &SmartAppsState, id: i64) -> Result<Vec<Value>, FastApiError> {
    let fields = "id resource_type resource_id entity_type entity_id entity_display_name user_id role status invited_by_user_id share_link_id reviewed_by_user_id reviewed_at copied_resource_id requested_at created_at updated_at";
    let query = format!(
        "SELECT {} FROM resource_members WHERE resource_members.resource_type IN ('SmartApp', 'SMART_APP') AND resource_members.resource_id = {id} AND resource_members.status IN ('approved', 'APPROVED')",
        columns("resource_members", fields, true)
    );
    let rows: Vec<MysqlRow> = state.mysql.fetch_all(query, ()).await.map_err(db)?;
    let mut targets = vec![];
    for row in rows {
        let kind: String = row.get_at(3).map_err(db)?;
        let entity: String = row.get_at(4).map_err(db)?;
        let name: String = row.get_at(5).map_err(db)?;
        targets.push(json!({"entityType":kind,"entityId":entity,"displayName":name}));
    }
    if targets.is_empty() {
        return Err(invalid("Restricted sharing requires at least one target"));
    }
    Ok(targets)
}

fn ensure_newer(
    releases: impl IntoIterator<Item = String>,
    version: &str,
) -> Result<(), FastApiError> {
    let candidate = Version::parse(version).map_err(|_| invalid("version must be SemVer"))?;
    let mut older = false;
    for existing in releases {
        if version == existing {
            return Err(conflict("Smart app version already exists"));
        }
        let other = Version::parse(&existing)
            .map_err(|_| conflict("Stored Smart app release version is not SemVer"))?;
        older |= !candidate.cmp_precedence(&other).is_gt();
    }
    if older {
        return Err(conflict("Smart app version must be newer than latest"));
    }
    Ok(())
}

fn release_versions(rows: Vec<MysqlRow>) -> Result<Vec<String>, FastApiError> {
    rows.into_iter()
        .map(|row| row.get_at::<String>(1).map_err(db))
        .collect()
}

pub(super) async fn newer(
    state: &SmartAppsState,
    id: i64,
    version: &str,
) -> Result<(), FastApiError> {
    let releases: Vec<MysqlRow> = state
        .mysql
        .fetch_all(
            format!("SELECT smart_app_releases.id AS smart_app_releases_id, smart_app_releases.version AS smart_app_releases_version FROM smart_app_releases WHERE smart_app_releases.smart_app_id = {id}"),
            (),
        )
        .await
        .map_err(db)?;
    ensure_newer(release_versions(releases)?, version)
}

async fn version_exists_tx(
    tx: &mut impl MysqlTransaction,
    id: i64,
    version: &str,
) -> Result<bool, FastApiError> {
    let row: Option<MysqlRow> = tx
        .fetch_optional(
            "SELECT smart_app_releases.id AS smart_app_releases_id FROM smart_app_releases WHERE smart_app_releases.smart_app_id = ? AND smart_app_releases.version = ? LIMIT 1",
            (id, version),
        )
        .await
        .map_err(db)?;
    Ok(row.is_some())
}

fn scan_timeout_seconds(value: Option<&str>) -> u32 {
    value
        .and_then(|raw| raw.parse::<u32>().ok())
        .unwrap_or(1200)
        .max(1)
}

pub(super) fn scan_timeout() -> std::time::Duration {
    let value = crate::config::env_or_dotenv("PLUGIN_SUBMISSION_SCAN_TIMEOUT_SECONDS");
    std::time::Duration::from_secs(u64::from(scan_timeout_seconds(value.as_deref())))
}

fn scan_cutoff() -> chrono::NaiveDateTime {
    let seconds = scan_timeout().as_secs() as i64;
    chrono::Local::now().naive_local() - chrono::Duration::seconds(seconds)
}

/// Keep the publication lease well inside the scan cutoff so a storage call
/// that outlasts the cutoff cannot let stale-scan reclamation interrupt it.
fn lease_interval(timeout: std::time::Duration) -> std::time::Duration {
    (timeout / 3).clamp(
        std::time::Duration::from_millis(50),
        std::time::Duration::from_secs(60),
    )
}

pub(super) fn scan_lease_interval() -> std::time::Duration {
    lease_interval(scan_timeout())
}

fn upload_cutoff() -> chrono::NaiveDateTime {
    let seconds = crate::config::env_or_dotenv("PLUGIN_PACKAGE_URL_EXPIRES_SECONDS")
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or(600);
    chrono::Local::now().naive_local() - chrono::Duration::seconds(i64::from(seconds))
}

fn pending_conflict(
    status: &str,
    updated_at: chrono::NaiveDateTime,
    scan_cutoff: chrono::NaiveDateTime,
    upload_cutoff: chrono::NaiveDateTime,
) -> bool {
    match status {
        "scanning" => updated_at > scan_cutoff,
        // `updated_at` records both the init time and the upload receipt time.
        "uploading" => updated_at > upload_cutoff,
        _ => false,
    }
}

async fn active_scan(
    state: &SmartAppsState,
    uid: i64,
    app_id: i64,
    version: &str,
) -> Result<bool, FastApiError> {
    let cutoff = scan_cutoff();
    let row: Option<MysqlRow> = state
        .mysql
        .fetch_optional(
            "SELECT smart_app_submissions.id AS smart_app_submissions_id FROM smart_app_submissions WHERE smart_app_submissions.owner_user_id = ? AND smart_app_submissions.status = 'scanning' AND smart_app_submissions.updated_at > ? AND smart_app_submissions.smart_app_id = ? AND smart_app_submissions.version = ? LIMIT 1",
            (uid, cutoff, app_id, version),
        )
        .await
        .map_err(db)?;
    Ok(row.is_some())
}

struct Reclaimed {
    key: String,
    metadata: Value,
}

async fn reclaim_pending(
    tx: &mut impl MysqlTransaction,
    uid: i64,
    app_id: i64,
    version: &str,
) -> Result<Vec<Reclaimed>, FastApiError> {
    // Look up the caller's pending submissions through the existing
    // `(owner_user_id, status)` index, then lock only the rows for this version.
    let candidates: Vec<MysqlRow> = tx
        .fetch_all(
            "SELECT smart_app_submissions.id, smart_app_submissions.smart_app_id, smart_app_submissions.version FROM smart_app_submissions WHERE smart_app_submissions.owner_user_id = ? AND smart_app_submissions.status IN ('uploading', 'scanning')",
            (uid,),
        )
        .await
        .map_err(db)?;
    let mut ids = Vec::new();
    for row in candidates {
        let candidate_app: i64 = row.get_at(1).map_err(db)?;
        let candidate_version: String = row.get_at(2).map_err(db)?;
        if candidate_app == app_id && candidate_version == version {
            ids.push(row.get_at::<i64>(0).map_err(db)?);
        }
    }
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let locked = ids
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "SELECT {} FROM smart_app_submissions WHERE smart_app_submissions.id IN ({locked}) AND smart_app_submissions.status IN ('uploading', 'scanning') FOR UPDATE NOWAIT",
        columns("smart_app_submissions", FIELDS, false)
    );
    let rows: Vec<MysqlRow> = tx.fetch_all(sql, ()).await.map_err(|error| {
        if error.database_code() == Some(3572) {
            conflict("Smart app version is uploading")
        } else {
            db(error)
        }
    })?;
    let cutoff = scan_cutoff();
    let uploaded_cutoff = upload_cutoff();
    for row in &rows {
        let status: String = row.get_at(4).map_err(db)?;
        let updated_at: chrono::NaiveDateTime = row.get_at(11).map_err(db)?;
        if pending_conflict(&status, updated_at, cutoff, uploaded_cutoff) {
            return Err(conflict("Smart app version is uploading"));
        }
    }
    let now = chrono::Local::now().naive_local();
    let mut reclaimed = Vec::with_capacity(rows.len());
    for row in rows {
        let id: i64 = row.get_at(0).map_err(db)?;
        tx.execute(
            "UPDATE smart_app_submissions SET status='cancelled', updated_at=? WHERE smart_app_submissions.id = ?",
            (now, id),
        )
        .await
        .map_err(db)?;
        reclaimed.push(Reclaimed {
            key: row.get_at(5).map_err(db)?,
            metadata: row.get_at::<Json<Value>>(8).map_err(db)?.0,
        });
    }
    Ok(reclaimed)
}

async fn lock_app(
    tx: &mut impl MysqlTransaction,
    uid: i64,
    existing: Option<i64>,
    request: &Init,
) -> Result<i64, FastApiError> {
    let app_id = match existing {
        Some(id) => id,
        None => {
            let now = chrono::Local::now().naive_local();
            tx.execute(
                "INSERT INTO smart_apps (owner_user_id, name, display_name, summary, description_md, source_type, visibility, status, tags_json, icon_storage_key, screenshots_json, extensions_json, latest_release_id, featured_rank, is_listed, created_at, updated_at, published_at) VALUES (?, ?, ?, '', '', 'user', 'restricted', 'draft', '[]', '', '[]', '{}', 0, 0, 1, ?, ?, '1970-01-01 00:00:00') ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)",
                (uid, request.name.as_str(), request.display_name.as_str(), now, now),
            )
            .await
            .map_err(db)?
            .last_insert_id as i64
        }
    };
    let app: MysqlRow = tx
        .fetch_optional(
            format!("{SMART_APP_SELECT}smart_apps.id = ? FOR UPDATE"),
            (app_id,),
        )
        .await
        .map_err(db)?
        .ok_or_else(|| FastApiError::not_found("Owned Smart app not found"))?;
    if app.get_at::<i64>(1).map_err(db)? != uid
        || app.get_at::<String>(6).map_err(db)? != "user"
        || app.get_at::<String>(2).map_err(db)? != request.name
    {
        return Err(FastApiError::not_found("Owned Smart app not found"));
    }
    if request.icon_data_url.is_none() && app.get_at::<String>(10).map_err(db)?.is_empty() {
        return Err(invalid("Smart app icon is required"));
    }
    Ok(app_id)
}

#[brz_http_server::post("/api/smart-apps/submissions/init")]
async fn initialize(
    #[inject(state)] state: &SmartAppsState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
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
    let uid = i64::from(user.id);
    let tags = tags(state, &request.tags).await?;
    let app: Option<MysqlRow> = match request.smart_app_id {
        Some(id) => state
            .mysql
            .fetch_optional(format!("{SMART_APP_SELECT}smart_apps.id = {id}"), ())
            .await
            .map_err(db)?,
        None => state
            .mysql
            .fetch_optional(
                format!(
                    "{SMART_APP_SELECT}smart_apps.owner_user_id = ? AND smart_apps.name = ? LIMIT 1"
                ),
                (uid, request.name.as_str()),
            )
            .await
            .map_err(db)?,
    };
    let missing = || FastApiError::not_found("Owned Smart app not found");
    let (existing, scope) = if let Some(app) = app {
        if app.get_at::<i64>(1).map_err(db)? != uid
            || app.get_at::<String>(6).map_err(db)? != "user"
        {
            return Err(missing());
        }
        if app.get_at::<String>(2).map_err(db)? != request.name {
            return Err(conflict("Smart app name cannot change"));
        }
        if request.icon_data_url.is_none() && app.get_at::<String>(10).map_err(db)?.is_empty() {
            return Err(invalid("Smart app icon is required"));
        }
        (
            Some(app.get_at::<i64>(0).map_err(db)?),
            request
                .scope
                .clone()
                .unwrap_or(app.get_at::<String>(7).map_err(db)?),
        )
    } else {
        if request.smart_app_id.is_some() {
            return Err(missing());
        }
        (
            None,
            request
                .scope
                .clone()
                .ok_or_else(|| invalid("Sharing scope is required"))?,
        )
    };
    let targets = if scope != "restricted" {
        vec![]
    } else if request.targets.is_empty() {
        grants(
            state,
            existing.ok_or_else(|| invalid("Restricted sharing requires at least one target"))?,
        )
        .await?
    } else {
        targets::normalize(state, uid, &request.targets).await?
    };
    if let Some(app_id) = existing {
        newer(state, app_id, &request.version).await?;
        if active_scan(state, uid, app_id, &request.version).await? {
            return Err(conflict("Smart app version is uploading"));
        }
    }
    let nonce = wegent_identity::wework_auth_tokens::uuid4_hex()
        .unwrap_or_default()
        .replace('-', "");
    if nonce.len() != 32 {
        return Err(FastApiError::internal());
    }
    let prefix = format!("smart-apps/staging/{uid}/{nonce}");
    let key = format!("{prefix}/{}", request.filename);
    let mut meta = json!({
        "filename": &request.filename,
        "summary": &request.summary,
        "descriptionMd": &request.description_md,
        "tags": &tags,
        "releaseNotes": &request.release_notes,
        "extensions": &request.extensions,
        "releaseExtensions": &request.release_extensions,
        "scope": &scope,
        "targets": &targets,
    });
    let mut staged = vec![];
    let saved: Result<(i64, i64, String, String, Vec<Reclaimed>), FastApiError> = async {
        assets::prepare(
            &prefix,
            request.icon_data_url.as_deref(),
            request.screenshot_data_urls.as_deref(),
            &mut meta,
            &mut staged,
        )
        .await?;
        let metadata = python_json_value(&meta);
        let digest = request.sha256.to_ascii_lowercase();
        let now = chrono::Local::now().naive_local();
        transaction_outcome::run(
            &state.mysql,
            async |tx| {
                let app_id = lock_app(tx, uid, existing, &request).await?;
                if version_exists_tx(tx, app_id, &request.version).await? {
                    return Err(conflict("Smart app version already exists"));
                }
                let reclaimed = reclaim_pending(tx, uid, app_id, &request.version).await?;
                let sql = "INSERT INTO smart_app_submissions (smart_app_id, owner_user_id, version, status, staging_storage_key, sha256, size_bytes, metadata_json, error_message, created_at, updated_at) VALUES (?, ?, ?, 'uploading', ?, ?, ?, ?, '', ?, ?)";
                let result = tx
                    .execute(
                        sql,
                        (
                            app_id,
                            uid,
                            request.version.as_str(),
                            key.as_str(),
                            digest.as_str(),
                            request.size_bytes,
                            metadata.as_str(),
                            now,
                            now,
                        ),
                    )
                    .await
                    .map_err(db)?;
                let id = result.last_insert_id as i64;
                let (url, expires) =
                    marketplace_upload::issue_upload(Marketplace::SmartApp, id, uid).await?;
                // The upload ticket expires from its issue time, so stamp the
                // submission after issuance to align the receipt-free window.
                let issued = chrono::Local::now().naive_local();
                tx.execute(
                    "UPDATE smart_app_submissions SET updated_at = ? WHERE smart_app_submissions.id = ?",
                    (issued, id),
                )
                .await
                .map_err(db)?;
                Ok(Completion::Commit((app_id, id, url, expires, reclaimed)))
            },
            FastApiError::internal,
        )
        .await
    }
    .await;
    let (app_id, id, url, expires, reclaimed) = match saved {
        Ok(saved) => saved,
        Err(error) => {
            Storage::discard_staging_with_prefix(staged, "smart-apps/staging/");
            return Err(error);
        }
    };
    let stale_keys = reclaimed
        .into_iter()
        .flat_map(|item| staging_keys(&item.key, &item.metadata))
        .collect();
    Storage::discard_staging_with_prefix(stale_keys, "smart-apps/staging/");
    Ok(json!({"submissionId":id,"smartAppId":app_id,"uploadUrl":url,"expiresAt":expires}))
}

#[test]
fn newer_versions_use_semver_precedence() {
    assert!(ensure_newer(Vec::<String>::new(), "1.0.0").is_ok());
    assert!(ensure_newer(["0.9.0".to_owned()], "1.0.0").is_ok());
    assert!(ensure_newer(["1.0.0-rc.1".to_owned()], "1.0.0").is_ok());
    assert!(ensure_newer(["2.0.0".to_owned()], "10.0.0").is_ok());
    assert!(ensure_newer(["1.0.0".to_owned()], "1.0.0").is_err());
    assert!(ensure_newer(["1.0.1".to_owned()], "1.0.0").is_err());
    assert!(ensure_newer(["1.0.0".to_owned()], "1.0.0-rc.1").is_err());
}

#[test]
fn pending_conflict_tracks_upload_and_scan_receipts() {
    let now = chrono::Local::now().naive_local();
    let scan_cutoff = now - chrono::Duration::seconds(1200);
    let upload_cutoff = now - chrono::Duration::seconds(600);
    let recent = now - chrono::Duration::seconds(30);
    let upload_expired = now - chrono::Duration::seconds(700);
    let scan_expired = now - chrono::Duration::seconds(1300);
    assert!(pending_conflict(
        "uploading",
        recent,
        scan_cutoff,
        upload_cutoff
    ));
    assert!(!pending_conflict(
        "uploading",
        upload_expired,
        scan_cutoff,
        upload_cutoff
    ));
    assert!(pending_conflict(
        "scanning",
        recent,
        scan_cutoff,
        upload_cutoff
    ));
    assert!(!pending_conflict(
        "scanning",
        scan_expired,
        scan_cutoff,
        upload_cutoff
    ));
    assert!(!pending_conflict(
        "rejected",
        recent,
        scan_cutoff,
        upload_cutoff
    ));
}

#[test]
fn scan_lease_interval_stays_inside_the_scan_cutoff() {
    use std::time::Duration;
    assert_eq!(
        lease_interval(Duration::from_secs(1200)),
        Duration::from_secs(60)
    );
    assert_eq!(
        lease_interval(Duration::from_secs(30)),
        Duration::from_secs(10)
    );
    assert_eq!(
        lease_interval(Duration::from_secs(3)),
        Duration::from_secs(1)
    );
    assert!(lease_interval(Duration::from_millis(300)) < Duration::from_millis(300));
}

#[test]
fn scan_timeout_never_drops_the_recovery_window_to_zero() {
    assert_eq!(scan_timeout_seconds(None), 1200);
    assert_eq!(scan_timeout_seconds(Some("0")), 1);
    assert_eq!(scan_timeout_seconds(Some("invalid")), 1200);
    assert_eq!(scan_timeout_seconds(Some("30")), 30);
}
