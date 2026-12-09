// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::{auth::SessionUser, http_compat::FastApiError, state::AppState};
use serde::Serialize;
use std::sync::Arc;
use wegent_connector_apps::{ConnectorAppAvailability, connector_app_availability};
use wegent_mcp_providers::mcp_provider_registry::get_mcp_provider;

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum AuthorizationTarget {
    Connector { slug: String },
    Personal,
    Unavailable,
}

#[brz_http_server::get(
    "/api/users/me/mcps/providers/:provider_id/services/:service_id/authorization"
)]
async fn authorization_target(
    #[inject(state)] state: &Arc<AppState>,
    #[auth] user: SessionUser,
    provider_id: &str,
    service_id: &str,
) -> Result<AuthorizationTarget, FastApiError> {
    let Some(provider) = get_mcp_provider(provider_id) else {
        return Ok(AuthorizationTarget::Unavailable);
    };
    let Some(service) = provider
        .services
        .iter()
        .find(|service| service.service_id == service_id)
    else {
        return Ok(AuthorizationTarget::Unavailable);
    };
    resolve_authorization(
        state,
        &user.role,
        service.connector_slug,
        provider.configuration_mode == "user",
    )
    .await
}

#[brz_http_server::get("/api/connector-apps/:slug/authorization-target")]
async fn connector_authorization_target(
    #[inject(state)] state: &Arc<AppState>,
    #[auth] user: SessionUser,
    slug: &str,
) -> Result<AuthorizationTarget, FastApiError> {
    resolve_authorization(state, &user.role, Some(slug), false).await
}

async fn resolve_authorization(
    state: &AppState,
    role: &str,
    slug: Option<&str>,
    supports_personal: bool,
) -> Result<AuthorizationTarget, FastApiError> {
    let app = match slug {
        Some(slug) => connector_app_availability(&state.mysql, slug, role)
            .await
            .map_err(|error| {
                tracing::warn!(%error, "MCP authorization target lookup failed");
                FastApiError::unhandled()
            })?,
        None => ConnectorAppAvailability::Missing,
    };
    Ok(resolve_target(supports_personal, app))
}

fn resolve_target(supports_personal: bool, app: ConnectorAppAvailability) -> AuthorizationTarget {
    match app {
        ConnectorAppAvailability::OAuth { slug } => AuthorizationTarget::Connector { slug },
        ConnectorAppAvailability::Missing if supports_personal => AuthorizationTarget::Personal,
        _ => AuthorizationTarget::Unavailable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dingtalk_services_keep_their_distinct_connector_targets() {
        let provider = get_mcp_provider("dingtalk").unwrap();
        for (service_id, expected) in [
            ("ai_table", "dingtalk_aitable"),
            ("table", "dingtalk_sheet"),
        ] {
            let service = provider
                .services
                .iter()
                .find(|s| s.service_id == service_id)
                .unwrap();
            assert_eq!(service.connector_slug, Some(expected));
            assert_eq!(
                resolve_target(
                    true,
                    ConnectorAppAvailability::OAuth {
                        slug: "published-under-a-different-slug".into(),
                    }
                ),
                AuthorizationTarget::Connector {
                    slug: "published-under-a-different-slug".into(),
                },
            );
            assert_eq!(
                resolve_target(true, ConnectorAppAvailability::Unavailable),
                AuthorizationTarget::Unavailable,
            );
            assert_eq!(
                resolve_target(true, ConnectorAppAvailability::Missing),
                AuthorizationTarget::Personal,
            );
        }
        assert_eq!(
            resolve_target(false, ConnectorAppAvailability::Missing),
            AuthorizationTarget::Unavailable,
        );
    }
}
