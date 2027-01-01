// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Open a publication or initialize a subsequent upload under the submitter lock.
pub(super) mod change;
mod input;
pub(super) use input::revision;

use super::{
    EPOCH_TIME, TERMINAL_PUBLICATION_STATUSES, detail::review::declarations, idempotency,
    iso_datetime,
};
use crate::{
    CatalogState,
    config::env_or_dotenv,
    http_compat::FastApiError,
    plugin_release_publish::{uuid4, valid_slug, valid_version},
    transaction_outcome::{self, Completion},
};
use brz_http_server::StatusCode;
use brz_mysql::{Json, MysqlTransaction};
use chrono::{NaiveDateTime, Utc};
use serde_json::{Value, json};
use std::sync::LazyLock;
use wegent_identity::marketplace_upload::issue_publication;

static CAPACITY: LazyLock<Option<usize>> = LazyLock::new(|| {
    env_or_dotenv("WEWORK_PLUGIN_PUBLICATION_MAX_ACTIVE_REQUESTS")
        .map_or(Ok(5), |s| s.trim().parse::<usize>())
        .ok()
        .filter(|n| *n > 0)
});

pub(super) async fn create(
    state: &CatalogState,
    user_id: i32,
    header: Option<&str>,
    body: &[u8],
) -> Result<Value, FastApiError> {
    let key = idempotency::key(header)?;
    let (payload, source_date) = input::parse(body)?;
    let resource = match payload["sourcePluginId"].as_i64() {
        Some(id) => format!("source:{id}"),
        None => format!("source:{}", payload["slug"].as_str().unwrap()),
    };
    idempotency::execute(
        &state.mysql,
        user_id,
        "publication_request.create",
        key,
        &resource,
        &payload,
        || {
            transaction_outcome::run(
                &state.mysql,
                async |tx| {
                    initialize(tx, user_id.into(), &payload, source_date)
                        .await
                        .map(Completion::Commit)
                },
                FastApiError::internal,
            )
        },
    )
    .await
}

fn db_error(e: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%e,"plugin publication initialization failed");
    FastApiError::internal()
}

fn conflict(detail: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, detail)
}

fn invalid(detail: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, detail)
}

pub(super) fn event_id() -> String {
    format!("internal:{}", uuid4())
}

// Lock in the same order as Legacy's create-revision path. The user lock also
// serializes concurrent activations when there are no active rows to lock.
async fn lock_submitter(tx: &mut impl MysqlTransaction, user: i64) -> Result<(), FastApiError> {
    let owner: Option<(i64,)> = tx
        .fetch_optional("SELECT id FROM users WHERE id=? FOR UPDATE", (user,))
        .await
        .map_err(db_error)?;
    if owner.is_none() {
        return Err(FastApiError::not_found("Publication submitter not found"));
    }
    Ok(())
}

async fn lock_active(
    tx: &mut impl MysqlTransaction,
    user: i64,
) -> Result<Vec<(i64,)>, FastApiError> {
    let capacity = CAPACITY.ok_or_else(FastApiError::internal)?;
    let [published, withdrawn, closed] = TERMINAL_PUBLICATION_STATUSES;
    let active: Vec<(i64,)> = tx
        .fetch_all(
            "SELECT source_plugin_id FROM plugin_publication_requests WHERE submitter_user_id=? \
         AND aggregate_status NOT IN (?,?,?) ORDER BY id LIMIT ? FOR UPDATE",
            (user, published, withdrawn, closed, capacity as u64),
        )
        .await
        .map_err(db_error)?;
    if active.len() >= capacity {
        return Err(FastApiError::detail(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many active plugin publication requests",
        ));
    }
    Ok(active)
}

async fn existing_source<T: MysqlTransaction>(
    tx: &mut T,
    user: i64,
    id: i64,
    release: Option<i64>,
    namespace: &str,
) -> Result<(), FastApiError> {
    let row: Option<(i64, String, String, String)> = tx
        .fetch_optional(
            "SELECT owner_user_id, visibility, status, catalog_namespace \
         FROM plugins WHERE id=? FOR UPDATE",
            (id,),
        )
        .await
        .map_err(db_error)?;
    let (_, visibility, status, catalog) = row
        .filter(|r| r.0 == user)
        .ok_or_else(|| FastApiError::not_found("Personal plugin not found"))?;
    if visibility != "personal" || status == "deleted" {
        return Err(conflict("Source plugin is not a personal plugin"));
    }
    if catalog != namespace {
        return Err(conflict("Source plugin catalog identity is not personal"));
    }
    if let Some(release) = release {
        let found: Option<(i64,)> = tx
            .fetch_optional(
                "SELECT id FROM plugin_releases WHERE id=? AND plugin_id=?",
                (release, id),
            )
            .await
            .map_err(db_error)?;
        if found.is_none() {
            return Err(invalid("sourceReleaseId does not belong to sourcePluginId"));
        }
    }
    Ok(())
}

async fn source<T: MysqlTransaction>(
    tx: &mut T,
    user: i64,
    input: &Value,
) -> Result<(i64, &'static str), FastApiError> {
    let namespace = format!("personal/{user}");
    if let Some(id) = input["sourcePluginId"].as_i64() {
        existing_source(tx, user, id, input["sourceReleaseId"].as_i64(), &namespace).await?;
        return Ok((id, "plugin"));
    }
    let slug = input["slug"].as_str().unwrap().trim();
    if !valid_slug(slug) {
        return Err(invalid("Invalid plugin slug"));
    }
    let row: Option<(i64, i64)> = tx
        .fetch_optional(
            "SELECT id, owner_user_id FROM plugins WHERE catalog_namespace=? AND slug=? FOR UPDATE",
            (namespace.as_str(), slug),
        )
        .await
        .map_err(db_error)?;
    if let Some((id, owner)) = row {
        if owner != user {
            return Err(conflict("Personal plugin is not owned"));
        }
        return Ok((id, "slug"));
    }
    let display = input["displayName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(slug);
    let now = chrono::Local::now().naive_local();
    let id = tx
        .execute(
            "INSERT INTO plugins (catalog_namespace, slug, name, display_name, summary, \
         description_md, listing_type, source_type, source_provider, owner_user_id, \
         origin_plugin_id, category, keywords_json, interface_json, visibility, \
         allow_copy, status, latest_release_id, featured_rank, created_at, updated_at, \
         published_at) VALUES (?, ?, ?, ?, '', '', ?, 'submission', 'user', ?, 0, '', \
         '[]', '{}', 'personal', 0, 'draft', 0, 0, ?, ?, ?)",
            (
                namespace,
                slug,
                slug,
                display,
                input["listingType"].as_str().unwrap(),
                user,
                now,
                now,
                EPOCH_TIME,
            ),
        )
        .await
        .map_err(db_error)?
        .last_insert_id as i64;
    Ok((id, "slug"))
}

async fn initialize<T: MysqlTransaction>(
    tx: &mut T,
    user: i64,
    input: &Value,
    source_date: NaiveDateTime,
) -> Result<Value, FastApiError> {
    lock_submitter(tx, user).await?;
    let active = lock_active(tx, user).await?;
    let (plugin, mode) = source(tx, user, input).await?;
    if active.contains(&(plugin,)) {
        return Err(conflict(
            "This personal plugin already has an active publication request; create a new revision on that request",
        ));
    }
    if !valid_version(input["requestedVersion"].as_str().unwrap()) {
        return Err(invalid("Plugin version must be SemVer"));
    }
    let now = Utc::now().naive_utc();
    let request = tx
        .execute(
            "INSERT INTO plugin_publication_requests (source_plugin_id,target_plugin_id, \
         submitter_user_id,current_revision_id,current_revision,aggregate_status,risk_level, \
         submitted_at,created_at,updated_at) VALUES (?,0,?,0,1,'uploading','none',?,?,?)",
            (plugin, user, EPOCH_TIME, now, now),
        )
        .await
        .map_err(db_error)?
        .last_insert_id as i64;
    start_upload(
        tx,
        Upload {
            request,
            plugin,
            user,
            number: 1,
            mode: Some(mode),
        },
        input,
        source_date,
    )
    .await
}

struct Upload {
    request: i64,
    plugin: i64,
    user: i64,
    number: i64,
    mode: Option<&'static str>,
}

async fn start_upload(
    tx: &mut impl MysqlTransaction,
    upload: Upload,
    input: &Value,
    source_date: NaiveDateTime,
) -> Result<Value, FastApiError> {
    let Upload {
        request,
        plugin,
        user,
        number,
        mode,
    } = upload;
    let now = Utc::now().naive_utc();
    let revision = insert_revision(tx, request, number, user, input, source_date, now).await?;
    let staging = format!(
        "plugins/publications/staging/{request}/{number}/{revision}-{}.zip",
        input["snapshotSha256"].as_str().unwrap()
    );
    tx.execute(
        "UPDATE plugin_publication_requests r JOIN plugin_publication_revisions v ON v.request_id=r.id \
         SET r.current_revision_id=v.id,r.current_revision=v.revision,r.aggregate_status='uploading', \
         r.risk_level='none',r.updated_at=?,v.staging_storage_key=? WHERE r.id=? AND v.id=?",
        (now, staging, request, revision),
    ).await.map_err(db_error)?;
    let (kind, message, payload) = match mode {
        Some(mode) => (
            "request.created",
            "Enterprise publication request created".to_owned(),
            json!({"sourceMode":mode}),
        ),
        None => (
            "revision.created",
            format!("Publication revision {number} created"),
            json!({}),
        ),
    };
    record_event(tx, revision, user, kind, &message, payload).await?;
    let (url, expires) = issue_publication(request, number, user)?;
    Ok(json!({
        "requestId": request,"sourcePluginId": plugin,"uploadUrl":url,"expiresAt":expires,
        "revision": {
            "id":revision,"number":number,"requestedVersion":input["requestedVersion"],
            "snapshotSha256":input["snapshotSha256"],"sourceTreeSha256":null,"status":"uploading",
            "releaseNotes":input["releaseNotes"],"testNotes":input["testNotes"],
            "sourceUpdatedAt":(source_date != EPOCH_TIME).then(|| iso_datetime(source_date)),
            "createdAt":iso_datetime(now),"declarations":declarations(&input["riskDeclaration"],&[]),
            "manifest":{},"packageEntries":[],"packageEntryCount":0,"packageEntriesTruncated":false,"capabilities":[]
        }
    }))
}

async fn record_event(
    tx: &mut impl MysqlTransaction,
    revision: i64,
    user: i64,
    kind: &str,
    message: &str,
    payload: Value,
) -> Result<(), FastApiError> {
    tx.execute(
        "INSERT INTO plugin_publication_events (revision_id,event_type,actor_type,actor_id,actor_name, \
         message,payload_json,external_event_id,created_at) VALUES (?,?,'user',?,'',?,?,?,UTC_TIMESTAMP(6))",
        (revision, kind,user,message,Json(payload),event_id()),
    ).await.map_err(db_error)?;
    Ok(())
}

async fn insert_revision<T: MysqlTransaction>(
    tx: &mut T,
    request: i64,
    number: i64,
    user: i64,
    input: &Value,
    source_date: NaiveDateTime,
    now: NaiveDateTime,
) -> Result<i64, FastApiError> {
    let result = tx.execute(
        "INSERT INTO plugin_publication_revisions (request_id,revision,source_release_id,requested_version, \
         snapshot_sha256,source_tree_sha256,storage_key,staging_storage_key,filename,size_bytes, \
         manifest_snapshot,package_entries_json,package_entry_count,capabilities_json,risk_declaration, \
         release_notes,test_notes,source_updated_at,status,gitlab_project_id,gitlab_project_url,source_branch, \
         merge_request_iid,merge_request_url,merge_request_status,pipeline_id,pipeline_url,pipeline_status, \
         commit_sha,created_by_user_id,completed_at,created_at,updated_at) VALUES \
         (?,?,?,?,?,'','','pending',?,?,'{}','[]',0,'[]',?,?,?,?,'uploading','','','',0,'','',0,'','','',?,?,?,?)",
        (
            request, number,input["sourceReleaseId"].as_i64().unwrap_or(0),
            input["requestedVersion"].as_str().unwrap(), input["snapshotSha256"].as_str().unwrap(),
            input["filename"].as_str().unwrap(), input["sizeBytes"].as_i64().unwrap(),
            Json(&input["riskDeclaration"]), input["releaseNotes"].as_str().unwrap(),
            input["testNotes"].as_str().unwrap(), source_date, user, EPOCH_TIME, now, now,
        ),
    ).await.map_err(db_error)?;
    Ok(result.last_insert_id as i64)
}
