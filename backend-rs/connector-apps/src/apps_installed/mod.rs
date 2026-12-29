// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/apps/installed` implementation.
//!
//! Source: `app/api/endpoints/connector_app_projection.py::installed_apps`
//! (router mounted under the `/apps` prefix in `app/api/api.py`, so the full
//! route is `/api/apps/installed`).
//!
//! Flow: JWT session auth (`get_current_user`) loads the active user row;
//! `connector_runtime_service.list_tools` discovers tools for every connected
//! connector app (one MCP `initialize`/`notifications/initialized`/
//! `tools/list` exchange per streamable-http app); then each visible enabled
//! app with a `connected` user view is projected into a
//! `ConnectorInstalledApp`.

/// Default user agent of the Python Source's connector HTTP client
/// (`create_connector_http_client`, a plain `httpx.AsyncClient` 0.28.1).
/// Every outbound connector call inherits it from the library default, so
/// each request the Target sends must carry it too.
pub(crate) const SOURCE_USER_AGENT: &str = "python-httpx/0.28.1";

pub(crate) mod admission;
pub(crate) mod connection;
pub(crate) mod coordination;
pub mod db;
pub(crate) mod directory;
pub(crate) mod handler;
pub(crate) mod http_tools;
pub mod mcp;
pub(crate) mod mcp_sse;
pub mod models;
pub(crate) mod refresh;
pub(crate) mod refresh_endpoint;
#[cfg(test)]
mod refresh_mysql_tests;
pub mod service;
