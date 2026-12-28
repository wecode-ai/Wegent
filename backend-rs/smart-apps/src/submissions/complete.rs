// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! An upload moves through uploading -> scanning -> published or rejected.
//! Never release unscanned bytes or commit only part of a recipient list.
use super::*;
use crate::smart_apps_marketplace::{
    models::{PublishedSmartAppRow, object_or_empty, pydantic_datetime},
    service::item,
};
use crate::sql_support::quote_sql_literal as quote;
use chrono::{Local, NaiveDateTime, Utc};
use wegent_python_compat::json_compat::python_json_value;
use wegent_storage::plugin_package::Storage;

fn bad(msg: &str) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, msg.to_owned())
}

fn parse(bytes: &[u8]) -> Result<(Value, Value), FastApiError> {
    let (files, report) =
        wegent_plugin_package::scan(bytes).map_err(|_| bad("Invalid Smart app ZIP"))?;
    let mut manifests = files.iter().filter(|(path, file)| {
        !file.directory
            && path.split('/').count() <= 2
            && path.rsplit('/').next() == Some("plugin-manifest.json")
    });
    let err = || bad("Smart app ZIP must contain one plugin-manifest.json");
    let (_, file) = manifests.next().ok_or_else(err)?;
    if manifests.next().is_some() {
        return Err(err());
    }
    let manifest: Value =
        serde_json::from_slice(&file.bytes).map_err(|_| bad("Smart app manifest is invalid"))?;
    validate_manifest(&manifest)?;
    Ok((manifest, report))
}

fn text<'a>(doc: &'a Value, field: &str) -> &'a str {
    doc[field].as_str().unwrap_or_default().trim()
}
fn validate_manifest(doc: &Value) -> Result<(), FastApiError> {
    if doc["type"] != "deepseek-harness-plugin-bundle" {
        return Err(bad("Unsupported Smart app package type"));
    }
    let name = text(doc, "name");
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(bad("Smart app name is invalid"));
    }
    if text(doc, "displayName").is_empty() || text(doc, "description").is_empty() {
        return Err(bad("Smart app displayName and description are required"));
    }
    semver::Version::parse(text(doc, "version"))
        .map_err(|_| bad("Smart app version must be SemVer"))?;
    let install = text(&doc["entry"], "installPackage");
    if install.is_empty() || text(&doc["entry"], "profile").is_empty() {
        return Err(bad("Smart app entry is incomplete"));
    }
    if text(&doc["requirements"], "dsh").is_empty() || text(&doc["requirements"], "node").is_empty()
    {
        return Err(bad("Smart app requirements are incomplete"));
    }
    if install.starts_with('/') || install.split('/').any(|s| s == "..") || install.contains('\\') {
        return Err(bad("Smart app installPackage must stay inside the ZIP"));
    }
    Ok(())
}

async fn transition(
    tx: &mut impl MysqlTransaction,
    id: i64,
    from: Option<&str>,
    status: &str,
    error: Option<&str>,
) -> Result<bool, FastApiError> {
    let now = Local::now().naive_local();
    let message = error
        .map(|e| {
            format!(
                "error_message={}, ",
                quote(&e.chars().take(1000).collect::<String>())
            )
        })
        .unwrap_or_default();
    let condition = from
        .map(|value| format!(" AND status={}", quote(value)))
        .unwrap_or_default();
    let updated = tx
        .execute(
            format!(
                "UPDATE smart_app_submissions SET status={}, {message}updated_at=? WHERE smart_app_submissions.id = {id}{condition}",
                quote(status)
            ),
            (now,),
        )
        .await
        .map_err(db)?;
    Ok(updated.rows_affected == 1)
}
async fn submission(state: &SmartAppsState, id: i64) -> Result<MysqlRow, FastApiError> {
    state
        .mysql
        .fetch_one(
            format!(
                "SELECT {} FROM smart_app_submissions WHERE smart_app_submissions.id = {id}",
                columns("smart_app_submissions", FIELDS, true)
            ),
            (),
        )
        .await
        .map_err(db)
}

/// Refresh the scanning lease so stale-scan reclamation cannot interrupt an
/// active publication while persistent objects are being written.
async fn touch_submission(state: &SmartAppsState, id: i64) -> Result<(), FastApiError> {
    let now = Local::now().naive_local();
    let updated = state
        .mysql
        .execute(
            "UPDATE smart_app_submissions SET updated_at = ? WHERE smart_app_submissions.id = ? AND smart_app_submissions.status = 'scanning'",
            (now, id),
        )
        .await
        .map_err(db)?;
    if updated.rows_affected != 1 {
        return Err(conflict("Submission is not scanning"));
    }
    Ok(())
}

/// Renews the scanning lease on a timer for as long as a publication runs.
/// Storage calls are bounded per read instead of in total, so a single slow
/// transfer can outlast the scan cutoff; refreshing in the background keeps
/// the submission inside the cutoff while this process is still publishing.
/// Dropping the guard stops the refreshes.
struct PublishLease {
    task: tokio::task::JoinHandle<()>,
    state: std::sync::Arc<LeaseState>,
}

struct LeaseState {
    renewed_at: std::sync::Mutex<std::time::Instant>,
    lost: std::sync::atomic::AtomicBool,
    timeout: std::time::Duration,
}

impl PublishLease {
    fn start(mysql: brz_mysql::MysqlService, id: i64) -> Self {
        Self::start_with(mysql, id, init::scan_lease_interval(), init::scan_timeout())
    }

    fn start_with(
        mysql: brz_mysql::MysqlService,
        id: i64,
        interval: std::time::Duration,
        timeout: std::time::Duration,
    ) -> Self {
        let state = std::sync::Arc::new(LeaseState {
            renewed_at: std::sync::Mutex::new(std::time::Instant::now()),
            lost: std::sync::atomic::AtomicBool::new(false),
            timeout,
        });
        let task_state = std::sync::Arc::clone(&state);
        let task = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                let now = Local::now().naive_local();
                let refreshed = mysql
                    .execute(
                        "UPDATE smart_app_submissions SET updated_at = ? WHERE smart_app_submissions.id = ? AND smart_app_submissions.status = 'scanning'",
                        (now, id),
                    )
                    .await;
                match refreshed {
                    Ok(updated) if updated.rows_affected == 0 => {
                        task_state
                            .lost
                            .store(true, std::sync::atomic::Ordering::SeqCst);
                        break;
                    }
                    Ok(_) => {
                        *task_state.renewed_at.lock().unwrap() = std::time::Instant::now();
                    }
                    Err(_) => {}
                }
            }
        });
        Self { task, state }
    }

    /// Stop publication once renewals have stalled for half the scan cutoff,
    /// so it cannot keep writing objects a reclaimer is about to cancel.
    fn ensure(&self) -> Result<(), FastApiError> {
        let lost = self.state.lost.load(std::sync::atomic::Ordering::SeqCst);
        let renewed_at = *self.state.renewed_at.lock().unwrap();
        if lost {
            return Err(conflict("Submission is not scanning"));
        }
        if renewed_at.elapsed() > self.state.timeout / 2 {
            return Err(conflict("Smart app publication lease expired"));
        }
        Ok(())
    }
}

impl Drop for PublishLease {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[brz_http_server::post("/api/smart-apps/submissions/:submission_id/complete")]
async fn complete(
    #[inject(state)] state: &SmartAppsState,
    submission_id: i64,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let uid = i64::from(user.id);
    let id = submission_id;
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            lock_submission(tx, id, uid).await?;
            if !transition(tx, id, Some("uploading"), "scanning", None).await? {
                return Err(conflict("Submission is not uploading"));
            }
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    )
    .await?;
    let lease = PublishLease::start(state.mysql.clone(), id);
    let (app_id, key) = match publish(state, id, uid, &lease).await {
        Ok(result) => result,
        Err(error) => {
            let row = submission(state, id).await?;
            if row.get_at::<String>(4).map_err(db)? == "scanning" {
                transaction_outcome::run(
                    &state.mysql,
                    async |tx| {
                        transition(
                            tx,
                            id,
                            Some("scanning"),
                            "rejected",
                            Some(
                                error
                                    .detail_message()
                                    .unwrap_or("Smart app publication failed"),
                            ),
                        )
                        .await?;
                        Ok(Completion::Commit(()))
                    },
                    FastApiError::unhandled,
                )
                .await?;
            }
            return Err(error);
        }
    };
    let refreshed: MysqlRow = state
        .mysql
        .fetch_one(crate::smart_apps_download::db::FIND_SMART_APP, (app_id,))
        .await
        .map_err(db)?;
    let app = from_refresh(&refreshed)?;
    let row = submission(state, id).await?;
    let Json(metadata): Json<Value> = row.get_at(8).map_err(db)?;
    Storage::discard_staging_with_prefix(staging_keys(&key, &metadata), "smart-apps/staging/");
    let response = json!({"id":id,"smartAppId":app_id,"version":row.get_at::<String>(3).map_err(db)?,"status":row.get_at::<String>(4).map_err(db)?,"error":row.get_at::<String>(9).map_err(db)?,"createdAt":pydantic_datetime(row.get_at(10).map_err(db)?)});
    let projected = item(&state.mysql, &app, "owner", None).await.map_err(db)?;
    Ok(json!({"submission":response,"item":projected}))
}
fn from_refresh(row: &MysqlRow) -> Result<PublishedSmartAppRow, FastApiError> {
    Ok(PublishedSmartAppRow {
        id: row.get_at(0).map_err(db)?,
        owner_user_id: row.get_at(1).map_err(db)?,
        name: row.get_at(2).map_err(db)?,
        display_name: row.get_at(3).map_err(db)?,
        summary: row.get_at(4).map_err(db)?,
        description_md: row.get_at(5).map_err(db)?,
        source_type: row.get_at(6).map_err(db)?,
        visibility: row.get_at(7).map_err(db)?,
        status: row.get_at(8).map_err(db)?,
        tags_json: row.get_at(9).map_err(db)?,
        icon_storage_key: row.get_at(10).map_err(db)?,
        screenshots_json: row.get_at(11).map_err(db)?,
        extensions_json: row.get_at(12).map_err(db)?,
        latest_release_id: row.get_at(13).map_err(db)?,
        featured_rank: row.get_at(14).map_err(db)?,
        is_listed: row.get_at(15).map_err(db)?,
        created_at: row.get_at(16).map_err(db)?,
        updated_at: row.get_at(17).map_err(db)?,
        published_at: row.get_at(18).map_err(db)?,
    })
}
async fn publish(
    state: &SmartAppsState,
    id: i64,
    uid: i64,
    lease: &PublishLease,
) -> Result<(i64, String), FastApiError> {
    let row = submission(state, id).await?;
    let app_id: i64 = row.get_at(1).map_err(db)?;
    let version: String = row.get_at(3).map_err(db)?;
    let key: String = row.get_at(5).map_err(db)?;
    let digest: String = row.get_at(6).map_err(db)?;
    let size: i64 = row.get_at(7).map_err(db)?;
    let Json(meta): Json<Value> = row.get_at(8).map_err(db)?;
    let storage = Storage::new().map_err(storage_error)?;
    touch_submission(state, id).await?;
    let bytes = storage.get(&key).await.map_err(storage_error)?;
    verify_package(&bytes, size, &digest)?;
    let (manifest, report) = parse(&bytes)?;
    let app: PublishedSmartAppRow = state
        .mysql
        .fetch_optional(format!("{SMART_APP_SELECT}smart_apps.id = {app_id}"), ())
        .await
        .map_err(db)?
        .ok_or_else(|| bad("Uploaded Smart app identity does not match the submission"))?;
    if app.owner_user_id != uid
        || app.name != text(&manifest, "name")
        || version != text(&manifest, "version")
    {
        return Err(bad(
            "Uploaded Smart app identity does not match the submission",
        ));
    }
    init::newer(state, app_id, &version).await?;

    let release_key = format!("smart-apps/releases/{app_id}/{version}/{digest}.zip");
    let mut created = Vec::new();
    let outcome: Result<(), FastApiError> = async {
        lease.ensure()?;
        if storage
            .put(&release_key, &bytes)
            .await
            .map_err(storage_error)?
        {
            created.push(release_key.clone());
        }
        let activated = assets::activate(&storage, &key, app_id, &meta, &mut created).await?;
        lease.ensure()?;
        transaction_outcome::run(&state.mysql,async |tx|{
 let created=Local::now().naive_local();
 let published=Local::now().naive_local();
 let sql="INSERT INTO smart_app_releases (smart_app_id, version, manifest_json, release_notes, storage_key, sha256, size_bytes, scan_status, scan_report_json, extensions_json, created_by_user_id, created_at, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'passed', ?, ?, ?, ?, ?)";
 let release=tx.execute(sql,(app_id,version.as_str(),python_json_value(&manifest),meta["releaseNotes"].as_str().unwrap_or_default(),release_key.as_str(),digest.as_str(),size,python_json_value(&report),python_json_value(&meta["releaseExtensions"]),uid,created,published)).await.map_err(db)?.last_insert_id;
 replace_grants(tx,app_id,uid,&meta).await?;
 update_app(tx,&app,&manifest,&meta,release as i64,&activated).await?;
 if !transition(tx,id,Some("scanning"),"published",None).await? {
     return Err(conflict("Submission is not scanning"));
 }
 Ok(Completion::Commit(()))
 },FastApiError::unhandled).await
    }
    .await;
    if outcome.is_err() {
        discard_failed_publication(state, app_id, id, &version, &created).await;
    }
    outcome?;
    Ok((app_id, key))
}

fn is_referenced(release_exists: bool, icon: &str, screenshots: &[Value], key: &str) -> bool {
    if key.starts_with("smart-apps/releases/") {
        return release_exists;
    }
    icon == key || screenshots.iter().any(|item| item.as_str() == Some(key))
}

/// Delete persistent objects created by a failed publication attempt once
/// nothing references them and no other publication for the app is pending.
/// The app row lock keeps a retry from starting to use the keys mid-cleanup;
/// objects a successful release or the catalog still references stay.
async fn discard_failed_publication(
    state: &SmartAppsState,
    app_id: i64,
    submission_id: i64,
    version: &str,
    keys: &[String],
) {
    if keys.is_empty() {
        return;
    }
    let Ok(storage) = Storage::new() else {
        return;
    };
    let _ = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let app: Option<MysqlRow> = tx
                .fetch_optional(
                    "SELECT smart_apps.icon_storage_key, smart_apps.screenshots_json FROM smart_apps WHERE smart_apps.id = ? FOR UPDATE",
                    (app_id,),
                )
                .await
                .map_err(db)?;
            let Some(app) = app else {
                return Ok(Completion::Rollback(()));
            };
            let pending: Option<MysqlRow> = tx
                .fetch_optional(
                    "SELECT smart_app_submissions.id FROM smart_app_submissions WHERE smart_app_submissions.smart_app_id = ? AND smart_app_submissions.id <> ? AND smart_app_submissions.status IN ('uploading', 'scanning') LIMIT 1",
                    (app_id, submission_id),
                )
                .await
                .map_err(db)?;
            if pending.is_some() {
                return Ok(Completion::Rollback(()));
            }
            let release: Option<MysqlRow> = tx
                .fetch_optional(
                    "SELECT smart_app_releases.id FROM smart_app_releases WHERE smart_app_releases.smart_app_id = ? AND smart_app_releases.version = ? LIMIT 1",
                    (app_id, version),
                )
                .await
                .map_err(db)?;
            let icon: String = app.get_at(0).map_err(db)?;
            let Json(screenshots): Json<Value> = app.get_at(1).map_err(db)?;
            let screenshots = screenshots.as_array().map(Vec::as_slice).unwrap_or_default();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            for key in keys {
                if is_referenced(release.is_some(), &icon, screenshots, key) {
                    continue;
                }
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let _ = tokio::time::timeout(remaining, storage.delete(key)).await;
            }
            Ok(Completion::Rollback(()))
        },
        FastApiError::unhandled,
    )
    .await;
}

async fn replace_grants(
    tx: &mut impl MysqlTransaction,
    id: i64,
    uid: i64,
    meta: &Value,
) -> Result<(), FastApiError> {
    tx.execute("DELETE FROM resource_members WHERE resource_members.resource_type IN ('SmartApp', 'SMART_APP') AND resource_members.resource_id = ?",(id,)).await.map_err(db)?;
    if meta["scope"] != "restricted" {
        return Ok(());
    }
    let reviewed = Local::now().naive_local();
    let targets = meta["targets"]
        .as_array()
        .ok_or_else(FastApiError::internal)?;
    for target in targets {
        let kind = text(target, "entityType");
        let entity = text(target, "entityId");
        let name = target["displayName"].as_str().unwrap_or_default();
        let user = if kind == "user" {
            entity.parse::<i64>().map_err(db)?
        } else {
            0
        };
        let requested = Utc::now().naive_utc();
        let sql = "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, updated_at) VALUES ('SmartApp', ?, ?, ?, ?, ?, 'Reporter', 'approved', ?, 0, ?, ?, 0, ?, now(), now())";
        tx.execute(
            sql,
            (id, kind, entity, name, user, uid, uid, reviewed, requested),
        )
        .await
        .map_err(db)?;
    }
    Ok(())
}

fn merge(existing: &mut Value, patch: &Value) {
    if let (Some(dst), Some(src)) = (existing.as_object_mut(), patch.as_object()) {
        for (key, value) in src {
            merge(dst.entry(key.clone()).or_insert(Value::Null), value);
        }
    } else {
        *existing = patch.clone();
    }
}

async fn update_app(
    tx: &mut impl MysqlTransaction,
    app: &PublishedSmartAppRow,
    manifest: &Value,
    meta: &Value,
    release: i64,
    activated: &assets::Activated,
) -> Result<(), FastApiError> {
    let mut changes = vec![];
    let description = text(manifest, "description");
    for (field, before, after) in [
        (
            "display_name",
            app.display_name.as_str(),
            text(manifest, "displayName"),
        ),
        (
            "summary",
            app.summary.as_str(),
            meta["summary"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(description),
        ),
        (
            "description_md",
            app.description_md.as_str(),
            meta["descriptionMd"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(description),
        ),
        (
            "visibility",
            app.visibility.as_str(),
            meta["scope"].as_str().unwrap_or(&app.visibility),
        ),
        ("status", app.status.as_str(), "published"),
    ] {
        if before != after {
            changes.push(format!("{field}={}", quote(after)));
        }
    }
    if app.tags_json.0.to_value() != meta["tags"] {
        changes.push(format!(
            "tags_json={}",
            quote(&python_json_value(&meta["tags"]))
        ));
    }
    if let Some(icon) = &activated.icon
        && *icon != app.icon_storage_key
    {
        changes.push(format!("icon_storage_key={}", quote(icon)));
    }
    if let Some(images) = &activated.screenshots
        && app.screenshots_json.0.to_value() != json!(images)
    {
        changes.push(format!(
            "screenshots_json={}",
            quote(&python_json_value(&json!(images)))
        ));
    }
    let mut extensions = object_or_empty(&app.extensions_json);
    let previous = extensions.clone();
    merge(&mut extensions, &meta["extensions"]);
    if extensions != previous {
        changes.push(format!(
            "extensions_json={}",
            quote(&python_json_value(&extensions))
        ));
    }
    changes.push(format!("latest_release_id={release}"));
    let published = if app.published_at == NaiveDateTime::default() {
        Some(Local::now().naive_local())
    } else {
        None
    };
    let now = Local::now().naive_local();
    changes.push("updated_at=?".into());
    if let Some(date) = published {
        changes.push(format!("published_at='{date}'"));
    }
    tx.execute(
        format!(
            "UPDATE smart_apps SET {} WHERE smart_apps.id = {}",
            changes.join(", "),
            app.id
        ),
        (now,),
    )
    .await
    .map_err(db)?;
    Ok(())
}

#[test]
fn check_manifest_before_release() {
    let mut manifest = json!({"type":"deepseek-harness-plugin-bundle","name":"demo","version":"1.0.1","displayName":"Demo","description":"Example","entry":{"installPackage":"dist/app.tgz","profile":"demo"},"requirements":{"dsh":"1","node":"2"}});
    assert!(validate_manifest(&manifest).is_ok());
    manifest["entry"]["installPackage"] = json!("../outside");
    assert!(validate_manifest(&manifest).is_err());
}

#[tokio::test]
async fn publish_lease_renews_the_scanning_lease_until_dropped() {
    use wegent_backend_test_support::mysql_rows::MysqlRows;
    let db = MysqlRows::start_results_with_text_updates(|_| (vec![], vec![])).await;
    let refreshes = |db: &MysqlRows| {
        db.requests()
            .into_iter()
            .filter(|query| {
                query
                    .sql
                    .starts_with("UPDATE smart_app_submissions SET updated_at")
            })
            .count()
    };
    let lease = PublishLease::start_with(
        db.mysql.clone(),
        7,
        std::time::Duration::from_millis(20),
        std::time::Duration::from_secs(60),
    );
    // A slow storage transfer keeps running while the lease refreshes on its own timer.
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    drop(lease);
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let renewed = refreshes(&db);
    assert!(
        renewed >= 2,
        "expected periodic lease refreshes, saw {renewed}"
    );
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    assert_eq!(refreshes(&db), renewed, "lease kept refreshing after drop");
}

#[tokio::test]
async fn publish_lease_stops_publication_when_renewals_stall() {
    use wegent_backend_test_support::mysql_rows::MysqlRows;
    let db = MysqlRows::start_results_with_text_updates(|_| (vec![], vec![])).await;
    let lease = PublishLease::start_with(
        db.mysql.clone(),
        7,
        std::time::Duration::from_secs(60),
        std::time::Duration::from_millis(100),
    );
    assert!(
        lease.ensure().is_ok(),
        "a fresh lease must allow publication"
    );
    // The first renewal is immediate; the next one is an interval away, so the
    // lease cannot be trusted once half the cutoff passes without a renewal.
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert!(
        lease.ensure().is_err(),
        "stalled renewals must stop publication"
    );
}

#[test]
fn failed_publication_cleanup_keeps_referenced_objects() {
    let icon = "smart-apps/assets/1/icon-abc.png";
    let screenshot = "smart-apps/assets/1/screenshot-1-def.png";
    let screenshots = vec![json!(screenshot)];
    let release = "smart-apps/releases/1/1.0.0/abcdef.zip";
    assert!(!is_referenced(false, icon, &screenshots, release));
    assert!(is_referenced(true, icon, &screenshots, release));
    assert!(is_referenced(false, icon, &screenshots, icon));
    assert!(is_referenced(false, icon, &screenshots, screenshot));
    assert!(!is_referenced(
        false,
        icon,
        &screenshots,
        "smart-apps/assets/1/icon-new.png"
    ));
}
