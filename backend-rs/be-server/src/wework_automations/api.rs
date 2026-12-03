// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::Query;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{
    dispatch, migration,
    model::{Definition, invalid},
    run_store,
    store::{self, Arrangement, Change},
};
use crate::{
    AppState,
    auth::{RuntimeAccount, SessionUser},
    http_compat::FastApiError,
};

#[derive(Deserialize)]
struct Page {
    #[serde(default)]
    after: i64,
}

#[derive(Deserialize)]
struct History {
    before: Option<i64>,
}

#[derive(Deserialize)]
struct Update {
    version: i64,
    definition: Definition,
}

#[derive(Deserialize)]
struct Toggle {
    version: i64,
    enabled: bool,
}

#[derive(Deserialize)]
struct Version {
    version: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    request_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Admission {
    admission_token: String,
    runtime_device_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrepareDeletion {
    #[serde(default)]
    allow_unverified: bool,
}

async fn view(app: &AppState, row: &Arrangement) -> Result<Value, FastApiError> {
    let (online, deleted) = match store::bound_device(app, row.user_id, row.device_record_id)
        .await
        .map_err(store::storage_error)?
    {
        Some(device) => match store::deletion_state(app, row.user_id, &device)
            .await
            .map_err(store::storage_error)?
            .as_deref()
        {
            Some("deleted") => (false, true),
            Some("deleting") => (false, false),
            _ => (
                dispatch::online(app, row.user_id, &device)
                    .await
                    .unwrap_or(false),
                false,
            ),
        },
        None => (false, true),
    };
    Ok(row.response(online, deleted))
}

#[brz_http_server::get("/api/v1/wework-automations", api_log = false)]
async fn list(
    #[inject(state)] app: &AppState,
    #[auth] user: RuntimeAccount,
    query: Query<Page>,
) -> Result<Value, FastApiError> {
    let rows = store::list(app, i64::from(user.id), query.after)
        .await
        .map_err(store::storage_error)?;
    let next = (rows.len() == 100)
        .then(|| rows.last().map(|row| row.id))
        .flatten();
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push(view(app, row).await?);
    }
    Ok(json!({"items":items,"nextCursor":next}))
}

#[brz_http_server::post("/api/v1/wework-automations", api_log = false)]
async fn create(
    #[inject(state)] app: &AppState,
    #[auth] user: RuntimeAccount,
    body: Definition,
) -> Result<Value, FastApiError> {
    let row = store::create(app, i64::from(user.id), body).await?;
    Ok(json!({"automation":view(app,&row).await?}))
}

#[brz_http_server::get("/api/v1/wework-automations/:id", api_log = false)]
async fn get(
    #[inject(state)] app: &AppState,
    #[auth] user: RuntimeAccount,
    id: &str,
) -> Result<Value, FastApiError> {
    let row = store::get(app, i64::from(user.id), id).await?;
    Ok(json!({"automation":view(app,&row).await?}))
}

#[brz_http_server::put("/api/v1/wework-automations/:id", api_log = false)]
async fn update(
    #[inject(state)] app: &AppState,
    #[auth] user: RuntimeAccount,
    id: &str,
    body: Update,
) -> Result<Value, FastApiError> {
    let row = store::get(app, i64::from(user.id), id).await?;
    let updated = store::update(app, &row, body.version, body.definition, Change::Edit).await?;
    Ok(json!({"automation":view(app,&updated).await?}))
}

#[brz_http_server::post("/api/v1/wework-automations/:id/rebind", api_log = false)]
async fn rebind(
    #[inject(state)] app: &AppState,
    #[auth] user: SessionUser,
    id: &str,
    body: Update,
) -> Result<Value, FastApiError> {
    let owner = i64::from(user.id);
    let row = store::get(app, owner, id).await?;
    if row.version != body.version {
        return Err(store::conflict("Arrangement changed"));
    }
    body.definition.validate()?;
    dispatch::validate_binding(app, owner, &body.definition).await?;
    let updated = store::update(app, &row, body.version, body.definition, Change::Rebind).await?;
    Ok(json!({"automation":view(app,&updated).await?}))
}

#[brz_http_server::post("/api/v1/wework-automations/:id/toggle", api_log = false)]
async fn toggle(
    #[inject(state)] app: &AppState,
    #[auth] user: RuntimeAccount,
    id: &str,
    body: Toggle,
) -> Result<Value, FastApiError> {
    let row = store::get(app, i64::from(user.id), id).await?;
    let mut definition = row.definition()?;
    definition.enabled = body.enabled;
    let updated = store::update(app, &row, body.version, definition, Change::Toggle).await?;
    Ok(json!({"automation":view(app,&updated).await?}))
}

#[brz_http_server::delete("/api/v1/wework-automations/:id", api_log = false)]
async fn delete(
    #[inject(state)] app: &AppState,
    #[auth] user: RuntimeAccount,
    id: &str,
    query: Query<Version>,
) -> Result<Value, FastApiError> {
    let row = store::get(app, i64::from(user.id), id).await?;
    store::delete(app, &row, query.version).await?;
    Ok(json!({"deleted":true,"automationId":id}))
}

#[brz_http_server::get("/api/v1/wework-automations/:id/runs", api_log = false)]
async fn history(
    #[inject(state)] app: &AppState,
    #[auth] user: RuntimeAccount,
    id: &str,
    query: Query<History>,
) -> Result<Value, FastApiError> {
    let row = store::get(app, i64::from(user.id), id).await?;
    let runs = run_store::runs(app, &row, query.before.unwrap_or(i64::MAX))
        .await
        .map_err(store::storage_error)?;
    let next = (runs.len() == 100)
        .then(|| runs.last().map(|run| run.id))
        .flatten();
    Ok(
        json!({"items":runs.iter().map(|run|run.response(id)).collect::<Vec<_>>(),"nextCursor":next}),
    )
}

#[brz_http_server::post("/api/v1/wework-automations/:id/runs", api_log = false)]
async fn run_now(
    #[inject(state)] app: &AppState,
    #[auth] user: RuntimeAccount,
    id: &str,
    body: RunRequest,
) -> Result<Value, FastApiError> {
    if !(1..=64).contains(&body.request_id.len())
        || !body
            .request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err(invalid("Invalid requestId"));
    }
    let row = store::get(app, i64::from(user.id), id).await?;
    let run = store::manual(app, &row, &body.request_id).await?;
    Ok(json!({"run":run.response(id)}))
}

#[brz_http_server::post("/api/v1/wework-automation-runs/:id/admission", api_log = false)]
async fn admit(
    #[inject(state)] app: &AppState,
    #[auth] user: RuntimeAccount,
    id: i64,
    body: Admission,
) -> Result<Value, FastApiError> {
    let accepted = dispatch::admit(
        app,
        i64::from(user.id),
        id,
        &body.admission_token,
        &body.runtime_device_id,
    )
    .await?;
    Ok(json!({"accepted":accepted}))
}

#[brz_http_server::post(
    "/api/v1/wework-automations/devices/:device_id/migrate",
    api_log = false
)]
async fn migrate(
    #[inject(state)] app: &AppState,
    #[auth] user: RuntimeAccount,
    device_id: &str,
) -> Result<Value, FastApiError> {
    let owner = i64::from(user.id);
    let device = migration::device(app, owner, device_id).await?;
    Ok(json!({"imported":migration::migrate(app,owner,&device).await?}))
}

#[brz_http_server::get(
    "/api/v1/wework-automations/devices/:device_id/deletion-impact",
    api_log = false
)]
async fn deletion_impact(
    #[inject(state)] app: &AppState,
    #[auth] user: SessionUser,
    device_id: &str,
) -> Result<Value, FastApiError> {
    let owner = i64::from(user.id);
    let device = migration::device(app, owner, device_id).await?;
    migration::impact(app, owner, &device).await
}

#[brz_http_server::post(
    "/api/v1/wework-automations/devices/:device_id/prepare-deletion",
    api_log = false
)]
async fn prepare_deletion(
    #[inject(state)] app: &AppState,
    #[auth] user: SessionUser,
    device_id: &str,
    body: PrepareDeletion,
) -> Result<Value, FastApiError> {
    let owner = i64::from(user.id);
    let device = migration::device(app, owner, device_id).await?;
    let sandbox = store::sandbox(&device)
        .ok_or_else(|| invalid("Cloud device sandbox identity is unavailable"))?;
    migration::prepare_device_deletion(app, owner, &device, sandbox, body.allow_unverified).await?;
    Ok(json!({"prepared":true}))
}

#[brz_http_server::post(
    "/api/v1/wework-automations/devices/:device_id/finish-deletion",
    api_log = false
)]
async fn finish_deletion(
    #[inject(state)] app: &AppState,
    #[auth] user: SessionUser,
    device_id: &str,
) -> Result<Value, FastApiError> {
    migration::finish_deleted_device(app, i64::from(user.id), device_id).await?;
    Ok(json!({"finished":true}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AbortDeletion {
    owner_id: i64,
    device_id: String,
}

#[brz_http_server::post("/api/internal/wework-automations/abort-deletion", api_log = false)]
async fn abort_deletion(
    #[inject(state)] app: &AppState,
    #[auth] _service: crate::internal_auth::InternalService,
    body: AbortDeletion,
) -> Result<Value, FastApiError> {
    let device = migration::device(app, body.owner_id, &body.device_id).await?;
    let sandbox = store::sandbox(&device)
        .ok_or_else(|| invalid("Cloud device sandbox identity is unavailable"))?;
    migration::abort_device_deletion(app, body.owner_id, sandbox).await?;
    Ok(json!({"aborted":true}))
}
