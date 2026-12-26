// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Administrator catalog and mutations of ordinary connector applications.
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
mod input;
pub mod models;
pub mod service;
mod writes;

#[cfg(test)]
pub(crate) use writes::{create, delete, patch};

mod crypto;
