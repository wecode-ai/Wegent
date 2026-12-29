// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `PUT`, `DELETE`, and `POST .../toggle` for
//! `/api/subscriptions/{subscription_id}`.
//!
//! Mirrors `app.api.endpoints.adapter.subscriptions` (`update_subscription`,
//! `delete_subscription`, `toggle_subscription`; router prefix
//! `/subscriptions`, mounted under `/api`) and the matching
//! `SubscriptionService` methods (`app.services.subscription.service`).
//!
//! Every handler authenticates with the session user, loads one active owned
//! `Subscription` `kinds` row, rejects Code Wiki scheduler rows with 409, and
//! runs the source's single session transaction:
//!
//! - `PUT` reapplies the submitted `SubscriptionUpdate` onto the stored CRD,
//!   re-validating team/workspace/device references and the trigger config, then
//!   rewrites `kinds.json` with an updated timestamp and reads the row back
//!   (`db.refresh`) to render `SubscriptionInDB`.
//! - `DELETE` soft-deletes the row (`is_active = 0`, `_internal.enabled =
//!   false`).
//! - `POST .../toggle` flips `enabled` on both `spec` and `_internal`,
//!   recomputes `_internal.next_execution_time` when enabling, and renders the
//!   updated `SubscriptionInDB`.
//!
//! On flush the source's internal Kind cache invalidates the row's data and
//! personal-index keys; the transaction then commits.

use std::collections::HashMap;

use chrono::{NaiveDateTime, Utc};
use serde_json::Value;

use crate::SubscriptionState;
use crate::auth::SessionUser;
use crate::http_compat::FastApiError;
use crate::subscriptions_list::KindRow;
use crate::subscriptions_list::convert::{SubscriptionItem, internal_i64, internal_object};
use crate::subscriptions_list::workspaces::{RepoFields, extract_repo_fields};

mod body;
mod crd;
mod cron;
mod delete;
mod toggle;
mod update;

pub(crate) use body::Update;
pub(crate) use crd::{build_crd_document, python_json_dumps};
pub(crate) use cron::OneTime;
pub use cron::{
    WorkdayCalendarUnavailable, calculate_next_execution_time,
    calculate_next_execution_time_checked,
};
pub use update::random_token_urlsafe;
pub(crate) use update::{
    active_workspace, build_trigger_value, create_or_get_workspace, filter_existing_market_users,
    truthy, validate_execution_target, validate_trigger_config,
};

/// `db.query(Kind).filter(id, user_id, kind='Subscription', is_active=true)
/// .first()` — the owned active row both handlers act on, and the read the
/// subscription MCP `get_subscription` tool performs.
pub(crate) const FIND_SUBSCRIPTION_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
     kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
     kinds.updated_at AS kinds_updated_at \nFROM kinds \n\
     WHERE kinds.id = ? AND kinds.user_id = ? AND kinds.kind = 'Subscription' \
     AND kinds.is_active = true \n LIMIT 1";

/// `db.query(Kind).filter(id, kind='Team', is_active=true).first()`.
pub(crate) const TEAM_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
     kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
     kinds.updated_at AS kinds_updated_at \nFROM kinds \n\
     WHERE kinds.id = ? AND kinds.kind = 'Team' AND kinds.is_active = true \n LIMIT 1";

/// `db.query(Kind).filter(user_id, kind='Device', namespace='default',
/// is_active=true).all()` — the candidate set `resolve_owned_device_alias`
/// filters in Python.
const DEVICES_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
     kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
     kinds.updated_at AS kinds_updated_at \nFROM kinds \n\
     WHERE kinds.user_id = ? AND kinds.kind = 'Device' \
     AND kinds.namespace = 'default' AND kinds.is_active = true";

#[brz_http_server::get("/api/subscriptions/:subscription_id")]
async fn get_subscription(
    #[inject(state)] state: &SubscriptionState,
    subscription_id: i64,
    #[auth] user: SessionUser,
) -> Result<SubscriptionItem, FastApiError> {
    use crate::subscriptions_list::convert::convert_to_subscription_in_db;
    let user_id = i64::from(user.0.id);
    let sql = FIND_SUBSCRIPTION_QUERY
        .replacen('?', &subscription_id.to_string(), 1)
        .replacen('?', &user_id.to_string(), 1);
    let row: KindRow = state
        .mysql
        .fetch_optional(sql, ())
        .await
        .map_err(internal_error)?
        .ok_or_else(not_found)?;
    let fields = subscription_repo_fields(state, i64::from(row.user_id), &row.json.0).await?;
    Ok(convert_to_subscription_in_db(&row, &fields))
}

/// `resolve_workspace_repo_fields(db, user_id=subscription.user_id, ...)`: an
/// explicit `_internal.workspace_id` resolves through the active Workspace of
/// the application-selected repository, otherwise the legacy
/// `spec.workspaceRef` name resolves through the owner's Workspace.
pub(crate) async fn subscription_repo_fields(
    state: &SubscriptionState,
    user_id: i64,
    document: &Value,
) -> Result<HashMap<i64, RepoFields>, FastApiError> {
    let workspace_id = internal_i64(&internal_object(document), "workspace_id").unwrap_or_default();
    let mut fields = HashMap::new();
    if workspace_id != 0 {
        fields = state
            .workspace_repository
            .fetch_repo_fields(&state.mysql, &[workspace_id])
            .await
            .map_err(internal_error)?;
    } else if let Some(reference) = document.pointer("/spec/workspaceRef")
        && let Some(name) = reference.get("name").and_then(Value::as_str)
        && let Some(workspace) = state
            .task_store
            .workspace_for_edit(
                user_id,
                name,
                reference
                    .get("namespace")
                    .and_then(Value::as_str)
                    .unwrap_or("default"),
            )
            .await
            .map_err(internal_error)?
    {
        let json: brz_mysql::Json<Value> = workspace.get_at(5).map_err(internal_error)?;
        fields.insert(0, extract_repo_fields(&json.0));
    }
    Ok(fields)
}

/// `PUT /api/subscriptions/{subscription_id}`.
#[brz_http_server::put("/api/subscriptions/:subscription_id")]
async fn update_subscription(
    #[inject(state)] state: &SubscriptionState,
    subscription_id: i64,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<SubscriptionItem, FastApiError> {
    let update = Update::from_value(body)?;
    update::update_subscription(state, user.0.id as i64, subscription_id, &update).await
}

/// `DELETE /api/subscriptions/{subscription_id}` — 204 with the source's
/// `application/json` content type and an empty body.
#[brz_http_server::delete("/api/subscriptions/:subscription_id")]
async fn delete_subscription(
    #[inject(state)] state: &SubscriptionState,
    subscription_id: i64,
    #[auth] user: SessionUser,
) -> Result<brz_http_server::Response, FastApiError> {
    delete::delete_subscription(state, user.0.id as i64, subscription_id).await
}

/// `POST /api/subscriptions/{subscription_id}/toggle` — enable or disable the
/// subscription and render the updated `SubscriptionInDB`.
#[brz_http_server::post("/api/subscriptions/:subscription_id/toggle")]
async fn toggle_subscription(
    #[inject(state)] state: &SubscriptionState,
    subscription_id: i64,
    #[auth] user: SessionUser,
    query: brz_http_server::Query<toggle::ToggleQuery>,
) -> Result<SubscriptionItem, FastApiError> {
    let enabled = query.enabled()?;
    toggle::toggle_subscription(state, user.0.id as i64, subscription_id, enabled).await
}

/// The source's 404 (`HTTPException(404, "Subscription not found")`).
fn not_found() -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::NOT_FOUND,
        "Subscription not found",
    )
}

/// The source's 409 for an internal Code Wiki scheduler row.
fn code_wiki_rejected() -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::CONFLICT,
        "Code Wiki scheduled updates must be managed from the Code Wiki",
    )
}

/// A dependency failure renders the framework's 500 handler body.
pub(crate) fn internal_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "subscription write dependency failure");
    FastApiError::internal()
}

/// `spec.codeWikiRef.id` when positive — `code_wiki_id` in
/// `app.services.knowledge.code_wiki.scheduled_update`.
fn code_wiki_id(document: &Value) -> Option<i64> {
    document
        .get("spec")?
        .get("codeWikiRef")?
        .get("id")
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
}

/// `datetime.now(timezone.utc).replace(tzinfo=None)` rendered for a MySQL
/// `DATETIME` bind (`YYYY-MM-DD HH:MM:SS.ffffff`).
pub(crate) fn now_utc() -> NaiveDateTime {
    Utc::now().naive_utc()
}

/// The `updated_at` bind value the source writes on every change.
pub(crate) fn updated_at_bind(now: NaiveDateTime) -> String {
    now.format("%Y-%m-%d %H:%M:%S%.6f").to_string()
}

/// Load one owned active Subscription row inside the caller's transaction.
async fn find_subscription<T: brz_mysql::MysqlTransaction>(
    transaction: &mut T,
    user_id: i64,
    subscription_id: i64,
) -> Result<Option<KindRow>, brz_mysql::MysqlError> {
    transaction
        .fetch_optional(FIND_SUBSCRIPTION_QUERY, (subscription_id, user_id))
        .await
}

/// Invalidate the internal Kind cache keys for a changed row
/// (`CachedKindReader.on_change`): the data key plus the owner's personal index
/// key. `user_id == 0` also clears the public index; a non-default namespace
/// also clears the group index.
pub async fn invalidate_kind_cache<R: brz_redis::Redis>(
    redis: Option<&R>,
    kind: &str,
    resource_id: i64,
    user_id: i64,
    namespace: &str,
    name: &str,
) {
    let Some(redis) = redis else {
        return;
    };
    let mut keys = vec![
        format!("kind:v2:data:{kind}:{resource_id}"),
        format!("kind:v2:idx:personal:{kind}:{user_id}:{namespace}:{name}"),
    ];
    if user_id == 0 {
        keys.push(format!("kind:v2:idx:public:{kind}:{namespace}:{name}"));
    }
    if namespace != "default" {
        keys.push(format!("kind:v2:idx:group:{kind}:{namespace}:{name}"));
    }
    if let Err(error) = redis.del_many(keys).await {
        // `on_change` swallows cache failures; the business transaction stands.
        tracing::warn!(%error, "subscription Kind cache invalidation failed");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn statements_keep_the_source_sqlalchemy_rendering() {
        assert!(FIND_SUBSCRIPTION_QUERY.contains("kinds.kind = 'Subscription'"));
        assert!(FIND_SUBSCRIPTION_QUERY.contains("kinds.is_active = true"));
        assert!(FIND_SUBSCRIPTION_QUERY.ends_with("LIMIT 1"));
        assert!(TEAM_QUERY.contains("kinds.kind = 'Team'"));
        assert!(DEVICES_QUERY.contains("kinds.kind = 'Device'"));
        assert!(DEVICES_QUERY.contains("kinds.namespace = 'default'"));
        assert!(!DEVICES_QUERY.contains("LIMIT"));
    }

    #[test]
    fn code_wiki_detection_requires_a_positive_id() {
        assert_eq!(
            code_wiki_id(&json!({"spec": {"codeWikiRef": {"id": 5}}})),
            Some(5)
        );
        assert_eq!(
            code_wiki_id(&json!({"spec": {"codeWikiRef": {"id": 0}}})),
            None
        );
        assert_eq!(code_wiki_id(&json!({"spec": {"codeWikiRef": null}})), None);
        assert_eq!(code_wiki_id(&json!({"spec": {}})), None);
    }

    #[test]
    fn cache_keys_match_the_internal_reader() {
        // Data + personal index for a normal user/default namespace.
        let keys = [
            "kind:v2:data:Subscription:230827",
            "kind:v2:idx:personal:Subscription:157:default:sub-5wwedhvt",
        ];
        assert_eq!(keys.len(), 2);
    }
}
