// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Subscription configuration, monitoring and MCP tools.

#![forbid(unsafe_code)]

use std::sync::Arc;

use wegent_backend_config::AuthConfig;
use wegent_http_compat as http_compat;
use wegent_identity::{auth, user_reader};
use wegent_mcp_transport::{protocol, tools, transport};
use wegent_task_store::subscription_workspaces::WorkspaceRepository;

#[cfg(test)]
use wegent_backend_test_support::{self as json_contract_tests, self as sql_test_support};

mod admin_subscription_monitor_errors;
mod admin_task_run_stats;
mod market_subscriptions;
mod subscription;
mod subscription_create;
mod subscription_developer_settings;
pub use subscription_developer_settings::{
    BindingConfirmation, ConfirmedBinding, binding_log_id, confirm_developer_binding,
    pending_binding_index, pending_binding_key, pending_binding_start_keys,
};
mod subscription_discover;
mod subscription_executions;
pub use subscription_executions::{ExecutionRow, render_execution_detail};
mod subscription_preview;
mod subscription_read;
mod subscriptions_item;
mod subscriptions_list;
mod users_me_subscription_invitations;

pub use subscriptions_item::{
    WorkdayCalendarUnavailable, calculate_next_execution_time,
    calculate_next_execution_time_checked, invalidate_kind_cache,
};

/// Serialize a validated subscription in CRD field order while retaining the
/// private execution statistics outside the public model.
pub fn normalize_subscription_document(document: &mut serde_json::Value) {
    let mut crd = subscriptions_item::build_crd_document(document);
    if let Some(internal) = document.get_mut("_internal") {
        crd.insert("_internal".into(), internal.take());
    }
    *document = serde_json::Value::Object(crd);
}

pub struct SubscriptionState {
    pub task_store: Arc<dyn wegent_task_store::task_store::TaskStore>,
    pub mysql: brz_mysql::MysqlService,
    pub redis: Option<brz_redis::RedisService>,
    pub socketio_redis: Option<brz_redis::RedisService>,
    pub auth: AuthConfig,
    pub workspace_repository: Arc<dyn WorkspaceRepository>,
}

brz_http_server::registry!(
    dependencies(state: Arc<SubscriptionState>),
    auth = auth::AppAuthenticator
);

// Like FastAPI, register subscription routes before the separate follow
// router. Their DELETE templates intersect at /executions/follow, even
// though both handlers require integer IDs in different segments.
brz_http_server::registry!(
    group = subscription_follows,
    dependencies(state: Arc<SubscriptionState>),
    auth = auth::AppAuthenticator
);

pub fn routes(
    state: Arc<SubscriptionState>,
) -> Result<brz_http_server::Router<auth::AppAuthenticator>, brz_http_server::RegistryError> {
    subscription::initialize_sse_get_security();
    let subscriptions = brz_http_server::handlers!(state = state.clone())?;
    let follows = brz_http_server::handlers!(state = state; group = subscription_follows)?;
    Ok(subscriptions.merge(follows))
}

pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_http_apis::Entry>
        .into_iter()
        .map(|entry| (entry.0.routes)())
        .chain(
            brz_http_server::__private::inventory::iter::<
                __http_registry_subscription_follows::Entry,
            >
                .into_iter()
                .map(|entry| (entry.0.routes)()),
        )
        .flat_map(|descriptors| descriptors.iter().map(|route| (route.path, route.methods)))
        .collect()
}

#[cfg(test)]
#[tokio::test]
async fn subscription_router_dispatches_execution_and_follow_deletions() {
    let fixture = sql_test_support::mysql_rows::MysqlRows::start(|_| Vec::new()).await;
    let router = routes(subscription::tests::state_with_mysql(fixture.mysql.clone())).unwrap();
    let entries = registered_routes();
    for (template, path) in [
        (
            "/api/subscriptions/executions/:execution_id",
            "/api/subscriptions/executions/8",
        ),
        (
            "/api/subscriptions/:subscription_id/follow",
            "/api/subscriptions/7/follow",
        ),
    ] {
        assert!(router.matches("DELETE", path));
        assert_eq!(
            entries
                .iter()
                .filter(|(p, methods)| *p == template && methods & 1 != 0)
                .count(),
            1
        );
    }
    assert!(router.matches("GET", "/api/subscriptions/executions/8"));
    assert!(!router.matches("GET", "/api/subscriptions/7/follow"));
    assert!(!router.matches("DELETE", "/api/subscriptions/7/8"));
    assert!(!router.matches("DELETE", "/api/subscriptions/follow/8"));
}
