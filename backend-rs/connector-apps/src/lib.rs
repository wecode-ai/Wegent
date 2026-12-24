// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Connector App catalog, OAuth grants, and tool execution.

#![forbid(unsafe_code)]

use std::{future::Future, sync::Arc};
use wegent_backend_config as config;
use wegent_http_compat::{self as http_compat, log_safe_request_id};
use wegent_identity::{auth, jwt_compat, sensitive_data, task_token};
use wegent_python_compat::json_compat;

#[cfg(test)]
use wegent_backend_test_support as sql_test_support;

mod admin_connector_apps;
mod apps_catalog;
mod apps_installed;
mod connector_runtime;
mod connector_status;
pub use connector_status::{ConnectorStatus, connector_status};
mod execution_apps;
pub mod external_authorization;
mod mcp_server;
pub use mcp_server::read_project_tool;
mod oauth;

tokio::task_local! {
    static REQUEST_ID: Option<String>;
}

struct LogRequestId<'a>(Option<&'a str>);

impl<'a> brz_http_server::FromHeader<'a> for LogRequestId<'a> {
    fn from_header(value: &'a [u8]) -> Result<Self, brz_http_server::ExtractError> {
        // Correlation metadata must never reject an otherwise valid request.
        Ok(Self(
            std::str::from_utf8(value)
                .ok()
                .and_then(log_safe_request_id),
        ))
    }
}

async fn with_request_id<T>(
    request_id: Option<LogRequestId<'_>>,
    future: impl Future<Output = T>,
) -> T {
    REQUEST_ID
        .scope(
            request_id.and_then(|value| value.0).map(str::to_owned),
            future,
        )
        .await
}

fn request_id() -> Option<String> {
    REQUEST_ID.try_with(Clone::clone).ok().flatten()
}

#[cfg(test)]
mod request_id_tests {
    #[tokio::test]
    async fn invalid_request_ids_do_not_fail_header_extraction_or_enter_the_log_context() {
        use super::{LogRequestId, request_id, with_request_id};
        use brz_http_server::__private::header_optional;

        for bytes in [b"\xff".as_slice(), b"bad request id"] {
            let header = header_optional::<LogRequestId<'_>>(Some(bytes)).unwrap();
            assert_eq!(with_request_id(header, async { request_id() }).await, None);
        }
        let header = header_optional::<LogRequestId<'_>>(Some(b"request-42")).unwrap();
        assert_eq!(
            with_request_id(header, async { request_id() })
                .await
                .as_deref(),
            Some("request-42")
        );
        assert_eq!(request_id(), None);
    }
}

pub use apps_installed::connection::{ConnectorCredentialError, connected_access_token};
pub use apps_installed::db::has_connector_history;
pub use apps_installed::mcp::list_tools_for_transport;
pub use apps_installed::service::ConnectorApp;
pub use execution_apps::{
    ConnectorAppAvailability, ExecutionApp, ExecutionApps, connector_app_availability,
    execution_apps, mcp_endpoint_key, subscription_apps,
};

#[cfg(feature = "test-support")]
pub mod test_support {
    pub use crate::apps_installed::db::KindRow;
    pub use crate::apps_installed::service::row_to_app;
    pub use crate::connector_runtime::loading::deferred_tools;
}

pub struct ConnectorState {
    pub tasks_table: &'static str,
    pub mysql: brz_mysql::MysqlService,
    pub auth: config::AuthConfig,
    pub redis: Option<brz_redis::RedisService>,
}

brz_http_server::registry!(
    dependencies(mysql: brz_mysql::MysqlService, state: Arc<ConnectorState>),
    auth = auth::AppAuthenticator
);

pub fn routes(
    state: Arc<ConnectorState>,
) -> Result<brz_http_server::Router<auth::AppAuthenticator>, brz_http_server::RegistryError> {
    let mysql = state.mysql.clone();
    brz_http_server::handlers!(mysql = mysql, state = state)
}

pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_http_apis::Entry>
        .into_iter()
        .flat_map(|entry| {
            (entry.0.routes)()
                .iter()
                .map(|route| (route.path, route.methods))
        })
        .collect()
}
