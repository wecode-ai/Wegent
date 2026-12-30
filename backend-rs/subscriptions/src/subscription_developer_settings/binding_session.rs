// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Start and cancel developer binding sessions on the same stores as the callback.

use brz_http_server::{Query, StatusCode};
use brz_mysql::{MysqlError, MysqlTransaction};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::SubscriptionState;
use crate::auth::SessionUser;
use crate::http_compat::FastApiError;
use crate::http_compat::validation::lax_i64;

use super::confirmation::{BindingSettingsSnapshot, binding_snapshot};
use super::{
    KindRow, binding_revision, find_subscription_sql, internal_error, invalidate_kind_cache,
    iso_binding_time, python_json_dumps, truthy, updated_at_bind,
};

mod request;
mod store;

use request::{CancelRequest, StartRequest};
use store::PendingKeys;
pub use store::{
    binding_log_id, pending_binding_index, pending_binding_key, pending_binding_start_keys,
};

#[derive(Default, Deserialize)]
struct BindingQuery {
    subscription_id: Option<String>,
}

impl BindingQuery {
    fn subscription_id(&self) -> Result<Option<i64>, FastApiError> {
        self.subscription_id
            .as_deref()
            .map(|value| {
                lax_i64(value).map_err(|_| {
                    FastApiError::request_validation(json!([{
                        "type": "int_parsing", "loc": ["query", "subscription_id"],
                        "msg": "Input should be a valid integer, unable to parse string as an integer",
                        "input": value,
                    }]))
                })
            })
            .transpose()
    }
}

#[brz_http_server::post("/api/subscriptions/:subscription_id/developer/binding/start")]
async fn start_saved(
    #[inject(state)] state: &SubscriptionState,
    subscription_id: i64,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    start(
        state,
        i64::from(user.id),
        Some(subscription_id),
        StartRequest::parse(body)?,
    )
    .await
}

#[brz_http_server::post("/api/subscriptions/developer/binding/start")]
async fn start_draft(
    #[inject(state)] state: &SubscriptionState,
    query: Query<BindingQuery>,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    start(
        state,
        i64::from(user.id),
        query.0.subscription_id()?,
        StartRequest::parse(body)?,
    )
    .await
}

#[brz_http_server::post("/api/subscriptions/:subscription_id/developer/binding/cancel")]
async fn cancel_saved(
    #[inject(state)] state: &SubscriptionState,
    subscription_id: i64,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    cancel(
        state,
        i64::from(user.id),
        Some(subscription_id),
        CancelRequest::parse(body)?,
    )
    .await
}

#[brz_http_server::post("/api/subscriptions/developer/binding/cancel")]
async fn cancel_draft(
    #[inject(state)] state: &SubscriptionState,
    query: Query<BindingQuery>,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    cancel(
        state,
        i64::from(user.id),
        query.0.subscription_id()?,
        CancelRequest::parse(body)?,
    )
    .await
}

async fn start(
    state: &SubscriptionState,
    user: i64,
    subscription: Option<i64>,
    request: StartRequest,
) -> Result<Value, FastApiError> {
    if !request.bind_private && !request.bind_group {
        return Err(bad_request("At least one binding target is required"));
    }
    let redis = state.redis.as_ref().ok_or_else(FastApiError::unhandled)?;
    let keys = PendingKeys::new(redis, user, request.channel);
    let session = new_session_id()?;
    let mut pending = json!({
        "user_id": user, "channel_id": request.channel, "session_id": session,
        "bind_private": request.bind_private, "bind_group": request.bind_group,
        "private_bound": false, "group_bound": false, "created_at": iso_binding_time(Utc::now()),
    });
    if let Some(id) = subscription {
        pending["subscription_id"] = json!(id);
    }
    let pending = pending.to_string();
    acquire_mutation(&keys, &session).await?;
    let mut publishing = false;
    let result = state
        .mysql
        .with_transaction(async |tx| {
            lock_user(tx, user).await?;
            let mut change = Change::default();
            if let Some(id) = subscription {
                let row = match owned_subscription(tx, user, id).await? {
                    Ok(row) => row,
                    Err(error) => return Ok(Err(error)),
                };
                change = start_subscription(tx, user, id, row, &request, &session).await?;
            }
            // Serialize publication and the persisted session with all callback and
            // cancel writers. A failed commit restores Redis only if we still own it.
            publishing = true;
            keys.start(&session, &pending).await?;
            Ok(Ok(change))
        })
        .await;
    let rollback = (result.is_err() && publishing).then_some(pending.as_str());
    keys.finish_start(&session, rollback).await;
    let change = result.map_err(internal_error)?.map_err(bad_request)?;
    tracing::info!(
        user_id = user,
        channel_id = request.channel,
        subscription_id = ?subscription,
        binding_attempt = binding_log_id(&session),
        "Subscription binding start published"
    );
    change.invalidate(state, user, subscription).await;
    let mut response = response("waiting", subscription, request.channel, change.snapshot);
    response["session_id"] = json!(session);
    response["bind_private"] = json!(request.bind_private);
    response["bind_group"] = json!(request.bind_group);
    Ok(response)
}

async fn start_subscription(
    tx: &mut impl MysqlTransaction,
    user: i64,
    id: i64,
    mut row: KindRow,
    request: &StartRequest,
    session: &str,
) -> Result<Change, MysqlError> {
    let channel = request.channel.to_string();
    let existing = &row.json.0["_internal"]["notification_channel_bindings"][&channel];
    let private = if request.bind_group && truthy(existing) {
        None
    } else {
        Some(request.bind_private)
    };
    rewrite_binding(
        &mut row.json.0,
        &channel,
        private,
        request.bind_group,
        Some(session),
    );
    save_subscription(tx, user, id, row, true).await
}

async fn cancel(
    state: &SubscriptionState,
    user: i64,
    subscription: Option<i64>,
    request: CancelRequest,
) -> Result<Value, FastApiError> {
    let redis = state.redis.as_ref().ok_or_else(FastApiError::unhandled)?;
    let keys = PendingKeys::new(redis, user, request.channel);
    let token = new_session_id()?;
    acquire_mutation(&keys, &token).await?;
    let result = cancel_current(state, &keys, user, subscription, &request).await;
    keys.release_mutation(&token).await;
    let (applied, change) = result?;
    change.invalidate(state, user, subscription).await;
    let mut response = response("cancelled", subscription, request.channel, change.snapshot);
    response["applied"] = json!(applied);
    Ok(response)
}

async fn acquire_mutation(keys: &PendingKeys<'_>, token: &str) -> Result<(), FastApiError> {
    if keys.acquire_mutation(token).await.map_err(internal_error)? {
        Ok(())
    } else {
        Err(FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Another notification binding update is in progress",
        ))
    }
}

async fn cancel_current(
    state: &SubscriptionState,
    keys: &PendingKeys<'_>,
    user: i64,
    subscription: Option<i64>,
    request: &CancelRequest,
) -> Result<(bool, Change), FastApiError> {
    let (applied, delete, change) = state
        .mysql
        .with_transaction(async |tx| {
            lock_user(tx, user).await?;
            let pending = keys.current().await?;
            let Some(id) = subscription else {
                let session = current_session(&pending, None, None)
                    .filter(|session| {
                        request
                            .session
                            .as_deref()
                            .filter(|id| !id.is_empty())
                            .is_none_or(|id| id == *session)
                    })
                    .map(str::to_owned);
                return Ok(Ok((false, session, Change::default())));
            };
            let row = match owned_subscription(tx, user, id).await? {
                Ok(row) => row,
                Err(error) => return Ok(Err(error)),
            };
            Ok(Ok(cancel_subscription(
                tx, user, id, row, &pending, request,
            )
            .await?))
        })
        .await
        .map_err(internal_error)?
        .map_err(bad_request)?;
    let applied = match (subscription, delete) {
        (None, Some(session)) => keys.delete(&session).await.map_err(internal_error)?,
        (Some(_), Some(session)) => {
            if let Err(error) = keys.delete(&session).await {
                tracing::warn!(%error, "Could not remove cancelled subscription binding from Redis");
            }
            applied
        }
        (_, None) => applied,
    };
    Ok((applied, change))
}

async fn cancel_subscription(
    tx: &mut impl MysqlTransaction,
    user: i64,
    id: i64,
    mut row: KindRow,
    pending: &Option<Value>,
    request: &CancelRequest,
) -> Result<(bool, Option<String>, Change), MysqlError> {
    let channel = request.channel.to_string();
    let existing = &row.json.0["_internal"]["notification_channel_bindings"][&channel];
    let persisted = existing["binding_session_id"].as_str();
    let requested = request.session.as_deref();
    let current = current_session(pending, Some(id), requested);
    let applied = if pending.is_some() && current.is_none() {
        false
    } else if let Some(wanted) = requested {
        persisted.or(current) == Some(wanted)
    } else {
        !matches!((persisted, current), (Some(saved), Some(active)) if saved != active)
    };
    let clear_group = request.clear_group && (requested.is_none() || applied);
    let delete = current
        .filter(|session| applied && requested.is_none_or(|wanted| wanted == *session))
        .map(str::to_owned);
    let changed = clear_group || (applied && truthy(existing));
    if changed {
        let session = persisted.filter(|_| !applied).map(str::to_owned);
        rewrite_binding(
            &mut row.json.0,
            &channel,
            None,
            clear_group,
            session.as_deref(),
        );
    }
    let change = save_subscription(tx, user, id, row, changed).await?;
    Ok((applied, delete, change))
}

fn current_session<'a>(
    pending: &'a Option<Value>,
    subscription: Option<i64>,
    requested: Option<&str>,
) -> Option<&'a str> {
    let pending = pending.as_ref()?;
    let session = pending["session_id"].as_str()?;
    let matches = match subscription {
        Some(_) if pending["subscription_id"].is_null() => requested == Some(session),
        Some(id) => {
            pending["subscription_id"]
                .as_i64()
                .or_else(|| lax_i64(pending["subscription_id"].as_str()?).ok())
                == Some(id)
        }
        None => pending["subscription_id"].is_null(),
    };
    matches.then_some(session)
}

fn rewrite_binding(
    document: &mut Value,
    channel: &str,
    private: Option<bool>,
    clear_group: bool,
    session: Option<&str>,
) {
    let existing = &mut document["_internal"]["notification_channel_bindings"][channel];
    let mut binding = json!({
        "bind_private": private.unwrap_or_else(|| existing.get("bind_private").is_none_or(truthy)),
        "bind_group": !clear_group && existing.get("bind_group").is_some_and(truthy),
        "group_conversation_id": if clear_group { None } else { existing["group_conversation_id"].as_str() },
        "group_name": if clear_group { None } else { existing["group_name"].as_str() },
        "updated_at": iso_binding_time(Utc::now()),
    });
    if let Some(session) = session {
        binding["binding_session_id"] = json!(session);
    } else if !clear_group && let Some(completed) = existing.get("completed_binding_session_id") {
        binding["completed_binding_session_id"] = completed.clone();
    }
    *existing = binding;
    document["_internal"]["notification_channel_binding_revision"] =
        json!(binding_revision(document).saturating_add(1));
}

#[derive(Default)]
struct Change {
    snapshot: Option<BindingSettingsSnapshot>,
    cache_identity: Option<(String, String)>,
}

impl Change {
    async fn invalidate(&self, state: &SubscriptionState, user: i64, subscription: Option<i64>) {
        if let Some((id, (namespace, name))) = subscription.zip(self.cache_identity.as_ref()) {
            invalidate_kind_cache(
                state.redis.as_ref(),
                "Subscription",
                id,
                user,
                namespace,
                name,
            )
            .await;
        }
    }
}

async fn save_subscription(
    tx: &mut impl MysqlTransaction,
    user: i64,
    id: i64,
    row: KindRow,
    changed: bool,
) -> Result<Change, MysqlError> {
    let cache_identity = if changed {
        tx.execute(
            "UPDATE kinds SET json=?, updated_at=? WHERE id=?",
            (
                python_json_dumps(&row.json.0),
                updated_at_bind(Utc::now().naive_utc()),
                id,
            ),
        )
        .await?;
        Some((row.namespace, row.name))
    } else {
        None
    };
    Ok(Change {
        cache_identity,
        snapshot: Some(binding_snapshot(tx, user, id, &row.json.0).await?),
    })
}

async fn lock_user(tx: &mut impl MysqlTransaction, user: i64) -> Result<(), MysqlError> {
    let row: Option<i64> = tx
        .fetch_optional("SELECT id FROM users WHERE id=? FOR UPDATE", (user,))
        .await?;
    row.map(|_| ()).ok_or_else(|| MysqlError::InvalidQuery {
        reason: "Binding user no longer exists".into(),
    })
}

async fn owned_subscription(
    tx: &mut impl MysqlTransaction,
    user: i64,
    subscription: i64,
) -> Result<Result<KindRow, &'static str>, MysqlError> {
    let row: Option<KindRow> = tx
        .fetch_optional(
            format!("{} FOR UPDATE", find_subscription_sql()),
            (subscription,),
        )
        .await?;
    Ok(match row {
        None => Err("Subscription not found"),
        Some(row) if i64::from(row.user_id) != user => {
            Err("Only subscription owner can configure bindings")
        }
        Some(row) => Ok(row),
    })
}

fn response(
    status: &str,
    subscription: Option<i64>,
    channel: i64,
    snapshot: Option<BindingSettingsSnapshot>,
) -> Value {
    let mut body = json!({
        "status": status, "subscription_id": subscription, "channel_id": channel,
        "bind_private": null, "bind_group": null, "session_id": null, "applied": null,
        "channel_binding_revision": null, "channel_binding_configs": [],
        "notification_level": null, "notification_channel_ids": [],
    });
    if let Some(snapshot) = snapshot {
        body.as_object_mut()
            .expect("response is an object")
            .extend(snapshot.into_payload());
    }
    body
}

fn bad_request(message: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, message)
}

fn new_session_id() -> Result<String, FastApiError> {
    let mut bytes = [0; 16];
    getrandom::getrandom(&mut bytes).map_err(|_| FastApiError::unhandled())?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}
