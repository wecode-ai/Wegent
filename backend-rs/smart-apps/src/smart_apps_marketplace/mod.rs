// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/smart-apps/marketplace`.
//!
//! Port of `list_marketplace` (`app/api/endpoints/smart_apps.py`) and
//! `SmartAppMarketplaceService.list_marketplace` / `_item`
//! (`app/services/smart_app_marketplace_service.py`): read every published
//! Smart app, resolve the caller's ERP-department grants once, filter by the
//! optional `q`/`source`/`tag` parameters, and render each visible entry with
//! its latest release, owner name, and presigned icon/screenshot URLs.
//!
//! Each signed URL consumes its own UTC signing instant before response sorting.

pub(crate) mod db;
mod handler;
pub(crate) mod models;
pub(crate) mod service;
