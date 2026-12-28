// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/connector-runtime/tools` and `POST /api/connector-runtime/call`
//! handlers (source `app/api/endpoints/connector_runtime.py`).
use std::sync::Arc;

use crate::ConnectorState;
use crate::apps_installed::{db, service as apps};
use crate::http_compat::FastApiError;

use super::list_connected_tools;
use super::models::{
    ConnectorToolCallRequest, ConnectorToolCallResponse, ConnectorToolListResponse,
};
use super::service;

/// GET /api/connector-runtime/tools: the connector-runtime tool listing,
/// injecting the process-lifetime application state.
#[brz_http_server::get("/api/connector-runtime/tools")]
async fn list_connector_tools(
    #[inject(state)] state: &Arc<ConnectorState>,
    #[auth] user: super::auth::ConnectorUser,
    #[header("x-connector-app")] app_scope: Option<&str>,
    #[header("x-connector-loading")] loading: Option<&str>,
    #[header("x-request-id")] request_id: Option<crate::LogRequestId<'_>>,
) -> Result<ConnectorToolListResponse, FastApiError> {
    crate::with_request_id(
        request_id,
        crate::apps_installed::coordination::scope(
            state,
            connector_tools(state, &user, app_scope, loading),
        ),
    )
    .await
}

/// POST /api/connector-runtime/call: invoke one connector tool for the
/// connector-token caller (`call_connector_tool`).
#[brz_http_server::post("/api/connector-runtime/call")]
async fn call_connector_tool(
    #[inject(state)] state: &Arc<ConnectorState>,
    #[auth] user: super::auth::ConnectorUser,
    body: ConnectorToolCallRequest,
) -> Result<ConnectorToolCallResponse, FastApiError> {
    crate::apps_installed::coordination::scope(state, connector_call(state, &user, &body)).await
}

/// Handler body for `POST /api/connector-runtime/call`.
async fn connector_call(
    state: &Arc<ConnectorState>,
    user: &super::auth::ConnectorUser,
    body: &ConnectorToolCallRequest,
) -> Result<ConnectorToolCallResponse, FastApiError> {
    // `name: str = Field(min_length=1, max_length=300)`.
    let length = body.name.chars().count();
    if length == 0 {
        return Err(FastApiError::request_validation([serde_json::json!({
            "type": "string_too_short",
            "loc": ["body", "name"],
            "msg": "String should have at least 1 character",
            "input": body.name,
            "ctx": {"min_length": 1},
        })]));
    }
    if length > 300 {
        return Err(FastApiError::request_validation([serde_json::json!({
            "type": "string_too_long",
            "loc": ["body", "name"],
            "msg": "String should have at most 300 characters",
            "input": body.name,
            "ctx": {"max_length": 300},
        })]));
    }
    service::call_tool(&state.mysql, &user.0, &body.name, &body.arguments).await
}

/// Handler body for `GET /api/connector-runtime/tools`.
async fn connector_tools(
    state: &Arc<ConnectorState>,
    user: &super::auth::ConnectorUser,
    app_scope: Option<&str>,
    loading: Option<&str>,
) -> Result<ConnectorToolListResponse, FastApiError> {
    let catalog_error = |error| {
        tracing::error!(%error, "connector app catalog read failed");
        FastApiError::internal()
    };
    let compact = loading == Some("compact");
    let columns = if compact {
        db::COMPACT_COLUMNS
    } else {
        db::KIND_COLUMNS
    };
    let (catalog, scoped) = if let Some(slug) = app_scope {
        let app = db::projected_app_by_slug(&state.mysql, slug, columns)
            .await
            .map_err(catalog_error)?
            .as_ref()
            .map(apps::row_to_app)
            // MySQL collation can match a different spelling of the slug.
            .filter(|app| app.slug == slug && apps::is_visible(app, user))
            .ok_or_else(|| FastApiError::not_found("Connector app not found"))?;
        // An on-demand discovery is an operation, not a best-effort inventory
        // read. Keep a missing grant distinguishable from an empty directory.
        let grants = apps::scoped_grants(&state.mysql, &app, user.users_id)
            .await
            .map_err(|error| scoped_session_error(slug, error))?;
        (vec![app], Some(grants))
    } else {
        let apps = db::projected_catalog(&state.mysql, user.users_id, columns)
            .await
            .map_err(catalog_error)?
            .iter()
            .map(apps::row_to_app)
            .collect();
        (apps, None)
    };
    let visible = apps::list_visible_apps(&catalog, &**user);
    let grants = match scoped {
        Some(grants) => grants,
        None => apps::grants(&state.mysql, visible.iter().copied(), user.users_id)
            .await
            .map_err(catalog_error)?,
    };
    let connected: Vec<_> = visible
        .into_iter()
        .filter(|app| apps::available(app, &grants))
        .collect();
    let deferred_tools = compact.then(|| {
        connected
            .iter()
            .copied()
            .filter(|app| app.tool_loading_mode == "lazy")
            .flat_map(super::loading::deferred_tools)
            .collect()
    });
    let eager = connected
        .into_iter()
        .filter(|app| !compact || app.tool_loading_mode != "lazy");
    let tools =
        list_connected_tools(&state.mysql, eager, &user.0, &grants, app_scope.is_some()).await?;
    Ok(ConnectorToolListResponse {
        tools,
        deferred_tools,
    })
}

fn scoped_session_error(slug: &str, error: apps::SessionError) -> FastApiError {
    match error {
        apps::SessionError::AuthorizationRequired => {
            FastApiError::unauthorized(format!("Connector '{slug}' requires authorization"))
        }
        other => FastApiError::detail(
            brz_http_server::StatusCode::SERVICE_UNAVAILABLE,
            other.to_string(),
        ),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn scoped_discovery_distinguishes_missing_grants_from_configuration_errors() {
        let missing = super::scoped_session_error(
            "records",
            super::apps::SessionError::AuthorizationRequired,
        );
        assert_eq!(missing.status(), brz_http_server::StatusCode::UNAUTHORIZED);
        assert_eq!(
            missing.detail_message(),
            Some("Connector 'records' requires authorization")
        );
        let configuration =
            super::scoped_session_error("records", super::apps::SessionError::Crypto);
        assert_eq!(
            configuration.status(),
            brz_http_server::StatusCode::SERVICE_UNAVAILABLE
        );
        assert!(
            !configuration
                .detail_message()
                .unwrap()
                .contains("requires authorization")
        );
    }

    /// The tool-call route is registered exactly once in the public group and
    /// only accepts POST, matching the active route selection.
    #[test]
    fn connector_tool_call_is_registered_in_the_public_group() {
        use brz_http_server::__private::inventory;

        // Bit 5 in the route method mask is POST (see `hybrid::routes`).
        const POST_BIT: u16 = 1 << 5;
        let routes: Vec<_> = inventory::iter::<crate::__http_registry_http_apis::Entry>()
            .flat_map(|entry| (entry.0.routes)())
            .filter(|route| route.path == "/api/connector-runtime/call")
            .collect();
        assert_eq!(
            routes.len(),
            1,
            "the connector tool call route is registered"
        );
        assert_eq!(routes[0].methods, POST_BIT, "the route is POST-only");
    }
}
