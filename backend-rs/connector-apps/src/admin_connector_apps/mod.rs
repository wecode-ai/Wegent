// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/admin/connector-apps` implementation.
//!
//! Source: `app/api/endpoints/admin/connector_apps.py::list_connector_apps`
//! (router `prefix="/connector-apps"` included by
//! `app/api/endpoints/admin/router.py` and mounted under `prefix="/admin"` in
//! `app/api/api.py`, so the full route is `/api/admin/connector-apps`) and
//! `app/services/connector_apps.py::ConnectorAppService.list_all_apps` plus
//! `admin_response`.
//!
//! After the administrator check, one grouped read lists the active system
//! applications with their active connection counts. The projection exposes
//! only the names of stored provider headers.

mod db;
pub mod handler;
pub mod models;
pub mod service;

mod crypto;
