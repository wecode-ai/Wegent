// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Lock, scan, and promote a restricted personal submission in two transactions.
use super::super::{
    db::{PLUGIN_COLUMNS, PluginReleaseRow, PluginRow, UserRepository},
    models::MarketplaceItem,
    service::{MarketplaceItemInput, marketplace_item, select_installed},
};
use super::{
    FastApiError, StatusCode, Submission, db_error, invalid, notify, owned, release, storage_error,
    validate,
};
use crate::plugin_release_publish::{UploadInfo as Package, analyze_package, scan_report};
use crate::{
    CatalogState,
    auth::SessionUser,
    plugin_publications::iso_datetime,
    transaction_outcome::{self, Completion},
};
use brz_http_server::HttpResponse;
use brz_mysql::{Json, MysqlTransaction};
use chrono::Local;
use serde::Serialize;
use serde_json::{Value, json};
use wegent_storage::plugin_package::Storage;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    id: i64,
    plugin_id: i64,
    release_id: i64,
    purpose: String,
    status: String,
    review_note: String,
    submitted_at: String,
    reviewed_at: Option<String>,
}
#[derive(Serialize)]
struct Completed {
    submission: Item,
    plugin: Option<MarketplaceItem>,
}

fn conflict(message: &str) -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, message)
}
fn missing() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Submission resources not found")
}

#[brz_http_server::post("/api/plugins/submissions/:submission_id/complete")]
async fn complete_plugin_submission(
    #[inject(state)] state: &CatalogState,
    #[auth] user: SessionUser,
    submission_id: i64,
) -> Result<HttpResponse<Completed>, FastApiError> {
    let uid = i64::from(user.id);
    let plugin_id = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row = owned(tx, submission_id, uid).await?;
            if row.purpose != "restricted_share" {
                return Err(conflict("Submission is not uploading"));
            }
            match row.status.as_str() {
                "uploading" => {
                    let sql = format!("UPDATE plugin_submissions SET status='scanning' WHERE plugin_submissions.id = {submission_id}");
                    tx.execute(sql, ()).await.map_err(db_error)?;
                }
                "scanning" => {}
                _ => return Err(conflict("Submission is not uploading")),
            }
            Ok(Completion::Commit(row.plugin_id))
        },
        FastApiError::unhandled,
    ).await?;
    let mut created = None;
    let mut scanning = None;
    let mut abandoned = Vec::new();
    let result = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let sql = format!("SELECT {PLUGIN_COLUMNS} \nFROM plugins \nWHERE plugins.id = {plugin_id} \n LIMIT 1 FOR UPDATE");
            let mut plugin: PluginRow = tx.fetch_optional(sql, ()).await.map_err(db_error)?.ok_or_else(missing)?;
            let row = owned(tx, submission_id, uid).await?;
            if row.status == "approved" {
                // The committing request owns delivery of publication events.
                return Ok(Completion::Rollback((None,row,false,false)));
            }
            if row.status != "scanning" {
                return Err(conflict("Submission is not scanning"));
            }
            let current = release(tx, row.release_id).await?;
            if current.plugin_id != plugin.id || plugin.owner_user_id != uid {
                return Err(missing());
            }
            scanning = Some(current.id);
            let staging = current.scan_report_json.0.to_value();
            // A different device may have published during upload. Only the
            // access endpoint can replace an existing audience and revoke installs.
            if plugin.status == "published"
                && (staging["firstShare"] == true || staging.get("pendingAccess").is_some())
            {
                return Err(super::private_install::conflict());
            }
            let private = staging["privateFirstInstall"] == true;
            if private {
                if staging.get("pendingAccess").is_some() {
                    return Err(super::private_install::conflict());
                }
                super::private_install::check_identity(&plugin)?;
                abandoned = super::private_install::check_access(tx, plugin.id, uid).await?;
                if plugin.status == "deleted" {
                    plugin.latest_release_id = 0;
                }
            }
            let storage = Storage::new().map_err(storage_error)?;
            let bytes = storage.get(&current.storage_key).await.map_err(storage_error)?;
            validate(&bytes, current.size_bytes, &current.sha256)?;
            let (package, security) = analyze_package(&bytes)?;
            validate_name(&package.name, &plugin.slug)?;
            if package.version.as_ref() != Some(&current.version) {
                return Err(invalid("Manifest version does not match submitted version"));
            }
            let key = format!("plugins/{}/{}/{}.zip", plugin.id, current.id, current.sha256);
            if key != current.storage_key && storage.put(&key, &bytes).await.map_err(storage_error)? {
                created = Some(key.clone());
            }
            let report = report(&package, &row, &staging, &security);
            let access = if let Some(pending) = report.get("pendingAccess") {
                Some(super::grants::apply(tx, &state.entity_resolvers, plugin.id, uid, pending).await?)
            } else {
                if private && plugin.allow_copy {
                    tx.execute("UPDATE plugins SET allow_copy=false WHERE id=?", (plugin.id,)).await.map_err(db_error)?;
                }
                None
            };
            // A draft with no prior release cannot have historical installations.
            if plugin.status == "draft" && plugin.latest_release_id == 0 {
                super::grants::initialize(tx, plugin.id, uid, access.as_ref()).await?;
            }
            publish(tx, &plugin, &current, &row, &package, &key, report).await?;
            let approved = owned(tx, submission_id, uid).await?;
            Ok(Completion::Commit(((key != current.storage_key).then_some(current.storage_key),approved,true,private)))
        },
        FastApiError::unhandled,
    ).await;
    let (row, published, private) = match result {
        Ok((cleanup, row, published, private)) => {
            Storage::discard_staging(abandoned);
            if let Some(key) = cleanup {
                delete(&key).await;
            }
            (row, published, private)
        }
        Err(err) => {
            if let Some(key) = created {
                delete(&key).await;
            }
            if let Some(release_id) = scanning {
                reject(state, submission_id, release_id, &err).await?;
            }
            return Err(err);
        }
    };
    let plugin = match notify::published_release(state, row.release_id, published && !private).await
    {
        Some((plugin, release))
            if plugin.status == "published" && plugin.latest_release_id == release.id =>
        {
            Some(render(state, &plugin, &release, uid, private).await?)
        }
        _ => super::super::detail::get_plugin(
            &state.mysql,
            state.redis.as_ref(),
            &state.entity_resolvers,
            uid,
            &user.user_name,
            plugin_id,
            None,
        )
        .await
        .ok(),
    };
    Ok(HttpResponse::new(Completed {
        submission: Item {
            id: row.id,
            plugin_id: row.plugin_id,
            release_id: row.release_id,
            purpose: row.purpose,
            status: row.status,
            review_note: row.review_note,
            submitted_at: iso_datetime(row.submitted_at),
            reviewed_at: (row.reviewed_at.and_utc().timestamp() != 0)
                .then(|| iso_datetime(row.reviewed_at)),
        },
        plugin,
    }))
}

pub(super) async fn delete(key: &str) {
    if let Ok(store) = Storage::new() {
        let _ = store.delete(key).await;
    }
}

async fn render(
    state: &CatalogState,
    plugin: &PluginRow,
    release: &PluginReleaseRow,
    uid: i64,
    first_install: bool,
) -> Result<MarketplaceItem, FastApiError> {
    let owner = UserRepository::find_user_by_id(&state.mysql, uid)
        .await
        .map_err(db_error)?
        .map(|u| u.user_name)
        .unwrap_or_default();
    let rows = if first_install {
        Vec::new()
    } else {
        UserRepository::list_installed_kinds(&state.mysql, uid)
            .await
            .map_err(db_error)?
    };
    let installed = select_installed(&rows);
    let grants = UserRepository::list_plugin_grants_for_plugin(&state.mysql, plugin.id)
        .await
        .map_err(db_error)?;
    Ok(marketplace_item(MarketplaceItemInput {
        plugin,
        release,
        user_id: Some(uid),
        device_id: None,
        device_row: None,
        installed: installed.get(&plugin.id),
        owner_display_name: &owner,
        grants: &grants,
        external_entity_types: &state
            .entity_resolvers
            .external_types()
            .map(ToOwned::to_owned)
            .collect(),
    }))
}

fn promote(version: &str, previous: &str, next_id: i64, old_id: i64) -> bool {
    match (
        version.parse::<pep440_rs::Version>(),
        previous.parse::<pep440_rs::Version>(),
    ) {
        (Ok(next), Ok(old)) => next > old,
        _ => next_id >= old_id,
    }
}

fn validate_name(name: &str, slug: &str) -> Result<(), FastApiError> {
    if matches!(name, "." | "..") || name.contains(['/', '\\', ':', '\0']) {
        return Err(invalid(
            "Personal plugin manifest name must be a safe path component",
        ));
    }
    let pattern = regex::Regex::new("[^a-z0-9._-]+").expect("slug pattern");
    if pattern.replace_all(&name.to_lowercase(), "-") != slug {
        return Err(invalid("Personal plugin slug must match the manifest name"));
    }
    Ok(())
}

async fn reject(
    state: &CatalogState,
    id: i64,
    release_id: i64,
    error: &FastApiError,
) -> Result<(), FastApiError> {
    let detail = error
        .detail_message()
        .unwrap_or("Plugin package validation failed");
    let note = detail.chars().take(2000).collect::<String>();
    let report = json!({"error":detail.chars().take(1000).collect::<String>()});
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            tx.execute("UPDATE plugin_submissions SET status='rejected', review_note=?, reviewed_at=? WHERE plugin_submissions.id = ? AND status='scanning'", (note,Local::now().naive_local(),id)).await.map_err(db_error)?;
            tx.execute("UPDATE plugin_releases SET status='rejected', scan_status='failed', scan_report_json=? WHERE plugin_releases.id = ? AND status='processing'", (Json(report),release_id)).await.map_err(db_error)?;
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    ).await
}

fn report(package: &Package, row: &Submission, staging: &Value, security: &Value) -> Value {
    let provenance =
        json!({"kind":row.purpose,"submitterUserId":row.submitter,"submissionId":row.id});
    let mut value = scan_report(package, security, provenance);
    for key in ["requestedVisibility", "pendingAccess", "taskBinding"] {
        if let Some(field) = staging.get(key) {
            value[key] = field.clone();
        }
    }
    value
}

async fn publish<T: MysqlTransaction>(
    tx: &mut T,
    plugin: &PluginRow,
    current: &PluginReleaseRow,
    row: &Submission,
    package: &Package,
    key: &str,
    scan: Value,
) -> Result<(), FastApiError> {
    let interface = package.interface.clone().unwrap_or_else(|| json!({}));
    let now = Local::now().naive_local();
    let previous = if plugin.latest_release_id != 0 {
        Some(release(tx, plugin.latest_release_id).await?)
    } else {
        None
    };
    if previous
        .as_ref()
        .is_none_or(|old| promote(&current.version, &old.version, current.id, old.id))
    {
        let previous = if let Some(old) = previous {
            Some(release(tx, old.id).await?)
        } else {
            None
        };
        let listing = previous.as_ref().map(|p| p.scan_report_json.0.to_value());
        let mut changes = Vec::new();
        let quote = wegent_backend_persistence::sql_support::quote_sql_literal;
        for (column, old, new) in [
            ("name", &plugin.name, &package.name),
            ("display_name", &plugin.display_name, &package.display_name),
        ] {
            if old != new && !new.is_empty() {
                changes.push(format!("{column}={}", quote(new)));
            }
        }
        let summary = package.description.chars().take(500).collect::<String>();
        for (column, field, old, new) in [
            ("summary", "summary", &plugin.summary, &summary),
            (
                "description_md",
                "descriptionMd",
                &plugin.description_md,
                &package.description,
            ),
        ] {
            if old != new
                && listing
                    .as_ref()
                    .is_none_or(|v| v["listing"][field].as_str() == Some(old.as_str()))
            {
                changes.push(format!("{column}={}", quote(new)));
            }
        }
        if plugin.interface_json.0.to_value() != interface {
            changes.push(format!(
                "interface_json={}",
                quote(&crate::json_compat::python_json_value(&interface))
            ));
        }
        if plugin.status != "unpublished" && plugin.status != "published" {
            changes.push("status='published'".to_string());
        }
        changes.push(format!("latest_release_id={}", current.id));
        changes.push(format!("updated_at='{now}'"));
        if plugin.published_at.and_utc().timestamp() == 0 {
            changes.push(format!("published_at='{now}'"));
        }
        tx.execute(
            format!(
                "UPDATE plugins SET {} WHERE plugins.id = {}",
                changes.join(", "),
                plugin.id
            ),
            (),
        )
        .await
        .map_err(db_error)?;
    }

    tx.execute("UPDATE plugin_releases SET manifest_json=?, interface_json=?, storage_key=?, status='ready', scan_status='passed', scan_report_json=?, published_at=? WHERE plugin_releases.id = ?",(Json(package.manifest.clone()),Json(interface),key,Json(scan),now,current.id)).await.map_err(db_error)?;
    tx.execute("UPDATE plugin_submissions SET status='approved', reviewed_at=? WHERE plugin_submissions.id = ?",(Local::now().naive_local(),row.id)).await.map_err(db_error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn personal_names_must_be_safe_and_match_the_slug() {
        assert!(validate_name("Example Plugin", "example-plugin").is_ok());
        assert!(validate_name("../escape", "..-escape").is_err());
        assert!(validate_name("other", "example-plugin").is_err());
    }
    #[test]
    fn version_order_controls_latest_release() {
        assert!(promote("1.10.0", "1.9.0", 2, 1));
        assert!(!promote("1.0.0", "2.0.0", 2, 1));
        assert!(!promote("1.2.3", "1.2.3", 2, 1));
        assert!(promote("invalid", "1.2.3", 2, 1));
    }
}
