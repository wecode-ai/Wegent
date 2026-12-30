// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/connector-apps` implementation.
//!
//! Source: `app/api/endpoints/connector_apps.py::list_connector_apps`
//! (router mounted under the `/connector-apps` prefix in `app/api/api.py`, so
//! the full route is `/api/connector-apps`).
//!
//! Flow: `get_current_user` loads the session user; `list_visible_apps` reads
//! every active `ConnectorApp` kind ordered by name and id, keeps the enabled
//! apps the caller's role may see, and `user_response` projects each one with
//! the caller's own connection view.

mod handler;
pub mod models;
pub(crate) mod service;
