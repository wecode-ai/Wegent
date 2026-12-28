// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! An upload moves through uploading -> scanning -> published or rejected.
//! Never release unscanned bytes or commit only part of a recipient list.
use super::*;
use crate::smart_apps_marketplace::{
    models::{PublishedSmartAppRow, object_or_empty, pydantic_datetime},
    service::{ItemRelease, item_for_release},
};
use crate::sql_support::{StatementArg, quote_sql_literal as quote};
use chrono::{Local, NaiveDateTime, Utc};
use wegent_python_compat::json_compat::python_json_value;
use wegent_storage::plugin_package::Storage;

#[derive(FromMysqlRow)]
struct Submission {
    id: i64,
    smart_app_id: i64,
    owner_user_id: i64,
    version: String,
    staging_storage_key: String,
    sha256: String,
    size_bytes: i64,
    metadata_json: Json<Value>,
    error_message: String,
    created_at: chrono::NaiveDateTime,
}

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

#[brz_http_server::post("/api/smart-apps/submissions/:submission_id/complete")]
async fn complete(
    #[inject(state)] state: &SmartAppsState,
    submission_id: i64,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let uid = i64::from(user.id);
    let id = submission_id;
    let row = start_scan(state, id, uid).await?;
    let (app, release) = finish_scan(state, &row).await?;
    let response = json!({
        "id": id, "smartAppId": app.id, "version": release.version, "status": "published",
        "error": row.error_message, "createdAt": pydantic_datetime(row.created_at)
    });
    let projected = item_for_release(&app, release, "owner", user.0.user_name)
        .await
        .map_err(db)?;
    Ok(json!({"submission":response,"item":projected}))
}

async fn start_scan(state: &SmartAppsState, id: i64, uid: i64) -> Result<Submission, FastApiError> {
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row: Submission = lock_submission(
                tx,
                id,
                uid,
                "id, smart_app_id, owner_user_id, version, staging_storage_key, \
                 sha256, size_bytes, metadata_json, error_message, created_at",
            )
            .await?;
            tx.execute(
                "UPDATE smart_app_submissions SET status='scanning', updated_at=? WHERE id=?",
                (Local::now().naive_local(), id),
            )
            .await
            .map_err(db)?;
            Ok(Completion::Commit(row))
        },
        FastApiError::unhandled,
    )
    .await
}

// A commit can succeed on MySQL even when its acknowledgement is lost.
// Serialize rejection with that commit before removing any release objects.
async fn reject(
    state: &SmartAppsState,
    row: &Submission,
    error: &FastApiError,
) -> Result<bool, FastApiError> {
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let status: String = tx
                .fetch_one(
                    "SELECT status FROM smart_app_submissions \
                     WHERE id=? AND owner_user_id=? FOR UPDATE",
                    (row.id, row.owner_user_id),
                )
                .await
                .map_err(db)?;
            if status != "scanning" {
                return Ok(Completion::Commit(matches!(
                    status.as_str(),
                    "cancelled" | "rejected"
                )));
            }
            let message: String = error
                .detail_message()
                .unwrap_or("Smart app publication failed")
                .chars()
                .take(1000)
                .collect();
            tx.execute(
                "UPDATE smart_app_submissions SET status='rejected', error_message=?, \
                 updated_at=? WHERE id=?",
                (message, Local::now().naive_local(), row.id),
            )
            .await
            .map_err(db)?;
            Ok(Completion::Commit(true))
        },
        FastApiError::unhandled,
    )
    .await
}

async fn finish_scan(
    state: &SmartAppsState,
    row: &Submission,
) -> Result<(PublishedSmartAppRow, ItemRelease), FastApiError> {
    let storage = match Storage::new() {
        Ok(storage) => storage,
        Err(error) => {
            let error = storage_error(error);
            reject(state, row, &error).await?;
            return Err(error);
        }
    };
    let mut objects = assets::ReleaseObjects {
        storage: &storage,
        app_id: row.smart_app_id,
        submission_id: row.id,
        created: vec![],
    };
    let result = publish(state, row, &mut objects).await;
    let mut discard = vec![];
    if let Err(error) = &result {
        if !reject(state, row, error).await? {
            return result;
        }
        discard = objects.created;
    }
    discard.extend(staging_keys(row));
    if storage.delete_batch(discard).await.is_err() {
        tracing::warn!(
            submission_id = row.id,
            "Failed to clean up Smart app upload objects"
        );
    }
    result
}

fn staging_keys(row: &Submission) -> Vec<String> {
    let key = &row.staging_storage_key;
    let Some((prefix, _)) = key.rsplit_once('/') else {
        return vec![];
    };
    if !prefix.starts_with(&format!("smart-apps/staging/{}/", row.owner_user_id))
        || key.split('/').any(|part| matches!(part, "." | ".."))
    {
        return vec![];
    }
    let meta = &row.metadata_json.0;
    let mut keys = vec![key.clone()];
    for asset in meta
        .get("icon")
        .into_iter()
        .chain(meta["screenshots"].as_array().into_iter().flatten())
    {
        if let Some(key) = asset["key"].as_str().filter(|k| {
            !k.contains("..") && k.rsplit_once('/').is_some_and(|(dir, _)| dir == prefix)
        }) {
            keys.push(key.to_owned());
        }
    }
    keys
}

async fn checked_app(
    state: &SmartAppsState,
    row: &Submission,
    manifest: &Value,
) -> Result<PublishedSmartAppRow, FastApiError> {
    let app_id = row.smart_app_id;
    let version = &row.version;
    // A newly created draft may not exist on the reader yet.
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let app: Option<PublishedSmartAppRow> = tx
                .fetch_optional(format!("{SMART_APP_SELECT}smart_apps.id = ?"), (app_id,))
                .await
                .map_err(db)?;
            let app = app
                .filter(|app| {
                    app.owner_user_id == row.owner_user_id
                        && app.name == text(manifest, "name")
                        && version == text(manifest, "version")
                })
                .ok_or_else(|| bad("Uploaded Smart app identity does not match the submission"))?;
            init::newer(tx, app_id, app.latest_release_id, version).await?;
            // Older submissions materialized inherited grants without a base revision.
            // Only a first publication can safely apply an unbound explicit scope.
            let meta = &row.metadata_json.0;
            if !meta["scope"].is_null()
                && meta["baseReleaseId"].as_i64().unwrap_or(0) != app.latest_release_id
            {
                return Err(conflict("Smart app release changed during publication"));
            }
            Ok(Completion::Commit(app))
        },
        FastApiError::unhandled,
    )
    .await
}

async fn publish(
    state: &SmartAppsState,
    row: &Submission,
    objects: &mut assets::ReleaseObjects<'_>,
) -> Result<(PublishedSmartAppRow, ItemRelease), FastApiError> {
    let key = &row.staging_storage_key;
    let bytes = objects.storage.get(key).await.map_err(storage_error)?;
    verify_package(&bytes, row.size_bytes, &row.sha256)?;
    let (manifest, report) = parse(&bytes)?;
    let app = checked_app(state, row, &manifest).await?;
    let release_key = objects.package(&row.version, &row.sha256, &bytes).await?;
    drop(bytes);
    let activated = objects.activate(key, &row.metadata_json.0, &app).await?;
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let result =
                promote(tx, row, &app, &manifest, &report, &release_key, &activated).await?;
            Ok(Completion::Commit(result))
        },
        FastApiError::unhandled,
    )
    .await
}

async fn insert_release(
    tx: &mut impl MysqlTransaction,
    row: &Submission,
    manifest: &Value,
    report: &Value,
    release_key: &str,
) -> Result<ItemRelease, FastApiError> {
    let meta = &row.metadata_json.0;
    let published_at = Local::now().naive_local();
    let notes = meta["releaseNotes"].as_str().unwrap_or_default();
    let sql = "INSERT INTO smart_app_releases (smart_app_id, version, manifest_json, release_notes, \
        storage_key, sha256, size_bytes, scan_status, scan_report_json, extensions_json, \
        created_by_user_id, created_at, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'passed', ?, ?, ?, ?, ?)";
    let release_id = tx
        .execute(
            sql,
            (
                row.smart_app_id,
                row.version.as_str(),
                python_json_value(manifest),
                notes,
                release_key,
                row.sha256.as_str(),
                row.size_bytes,
                python_json_value(report),
                python_json_value(&meta["releaseExtensions"]),
                row.owner_user_id,
                published_at,
                published_at,
            ),
        )
        .await
        .map_err(|error| {
            if error.is_duplicate_key() {
                conflict("Smart app version already exists")
            } else {
                db(error)
            }
        })?
        .last_insert_id as i64;
    Ok(ItemRelease {
        id: release_id,
        version: row.version.clone(),
        release_notes: notes.to_owned(),
        size_bytes: row.size_bytes,
        requirements: manifest["requirements"].clone(),
        extensions: meta["releaseExtensions"].clone(),
        published_at,
    })
}

async fn promote(
    tx: &mut impl MysqlTransaction,
    row: &Submission,
    app: &PublishedSmartAppRow,
    manifest: &Value,
    report: &Value,
    release_key: &str,
    activated: &assets::Activated,
) -> Result<(PublishedSmartAppRow, ItemRelease), FastApiError> {
    let meta = &row.metadata_json.0;
    let inherit = meta["scope"].is_null();
    let release = insert_release(tx, row, manifest, report, release_key).await?;
    update_app(tx, app, manifest, meta, release.id, activated).await?;

    // The app pointer comparison above serializes promotions. Advance both values
    // in the same transaction so a cancellation or grant failure rolls back both.
    tx.execute(
        "INSERT INTO smart_app_version_floors (smart_app_id, max_version) VALUES (?, ?) \
         AS incoming ON DUPLICATE KEY UPDATE max_version=incoming.max_version",
        (app.id, row.version.as_str()),
    )
    .await
    .map_err(db)?;

    // If the owner cancelled during the scan, roll back the entire promotion.
    let result = tx
        .execute(
            "UPDATE smart_app_submissions SET status='published', updated_at=? \
             WHERE id=? AND owner_user_id=? AND status='scanning'",
            (Local::now().naive_local(), row.id, row.owner_user_id),
        )
        .await
        .map_err(db)?;
    if result.rows_affected != 1 {
        return Err(conflict("Submission is not scanning"));
    }

    // Read back the updated app while its release pointer still belongs to this transaction.
    let published: PublishedSmartAppRow = tx
        .fetch_one(format!("{SMART_APP_SELECT}smart_apps.id = ?"), (app.id,))
        .await
        .map_err(db)?;
    if inherit {
        init::validate_inherited_access(tx, app.id, &published.visibility).await?;
    } else {
        replace_grants(tx, app.id, row.owner_user_id, meta).await?;
    }
    Ok((published, release))
}

async fn replace_grants(
    tx: &mut impl MysqlTransaction,
    id: i64,
    uid: i64,
    meta: &Value,
) -> Result<(), FastApiError> {
    use StatementArg::{DateTime, Int, Str};
    tx.execute(
        "DELETE FROM resource_members WHERE resource_type IN ('SmartApp', 'SMART_APP') AND resource_id = ?",
        (id,),
    ).await.map_err(db)?;
    if meta["scope"] != "restricted" {
        return Ok(());
    }
    let targets = meta["targets"]
        .as_array()
        .ok_or_else(FastApiError::internal)?;
    let reviewed = Local::now().naive_local();
    let requested = Utc::now().naive_utc();
    const INSERT: &str = "INSERT INTO resource_members (resource_type, resource_id, entity_type, \
        entity_id, entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, \
        reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, updated_at) VALUES ";
    const VALUES: &str =
        "('SmartApp', ?, ?, ?, ?, ?, 'Reporter', 'approved', ?, 0, ?, ?, 0, ?, now(), now())";
    // Bound statement size without one database round trip per recipient.
    for batch in targets.chunks(128) {
        let mut args = Vec::with_capacity(9 * batch.len());
        for target in batch {
            let kind = text(target, "entityType");
            let entity = text(target, "entityId");
            let name = target["displayName"].as_str().unwrap_or_default();
            let user = if kind == "user" {
                entity.parse::<i64>().map_err(db)?
            } else {
                0
            };
            args.extend([
                Int(id),
                Str(kind.into()),
                Str(entity.into()),
                Str(name.into()),
                Int(user),
                Int(uid),
                Int(uid),
                DateTime(reviewed),
                DateTime(requested),
            ]);
        }
        let sql = format!("{INSERT}{}", vec![VALUES; batch.len()].join(", "));
        tx.execute(sql, args).await.map_err(db)?;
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
    // Another release may have been committed while this package was in storage.
    let changed = tx.execute(
        format!("UPDATE smart_apps SET {} WHERE id = ? AND owner_user_id = ? AND latest_release_id = ?",
            changes.join(", ")),
        (now, app.id, app.owner_user_id, app.latest_release_id),
    ).await.map_err(db)?;
    if changed.rows_affected != 1 {
        return Err(conflict("Smart app release changed during publication"));
    }
    Ok(())
}

#[test]
fn check_manifest_before_release() {
    let mut manifest = json!({"type":"deepseek-harness-plugin-bundle","name":"demo","version":"1.0.1","displayName":"Demo","description":"Example","entry":{"installPackage":"dist/app.tgz","profile":"demo"},"requirements":{"dsh":"1","node":"2"}});
    assert!(validate_manifest(&manifest).is_ok());
    manifest["entry"]["installPackage"] = json!("../outside");
    assert!(validate_manifest(&manifest).is_err());
}

#[cfg(test)]
mod mysql_tests;
