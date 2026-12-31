// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Plugin publication requests, artifact uploads and automated checks.
//!
//! Both the admin route (`GET /api/admin/plugins/publication-requests`,
//! `app/api/endpoints/admin/plugin_publications.py`) and the submitter route
//! (`GET /api/plugins/publication-requests`,
//! `app/api/endpoints/plugin_publications.py`) call
//! `PluginPublicationService.list_requests`
//! and share batched summary lookups and projection.
//!
//! After count and page selection, batch queries fetch plugins, submitters,
//! revisions and checks in that order.

mod admin;
mod batch;
mod complete;
mod create;
mod detail;
pub(crate) mod gitlab_events;
mod idempotency;
mod inspect;
mod sql;
mod summary;
mod upload;
mod user;
mod writes;

/// Pydantic's naive-datetime rendering, shared with the marketplace release
/// list (`PluginReleaseItem.publishedAt`).
pub(crate) use summary::iso_datetime;

/// `TERMINAL_PUBLICATION_STATUSES` (`plugin_publication_service.py:104`).
pub(super) const TERMINAL_PUBLICATION_STATUSES: [&str; 3] = ["published", "withdrawn", "closed"];
/// `ADMIN_REVIEW_STATUSES` (`:119`).
pub(super) const ADMIN_REVIEW_STATUSES: [&str; 2] = ["awaiting_admin", "admin_review"];
/// `CODE_REVIEW_STATUSES` (`:120`).
pub(super) const CODE_REVIEW_STATUSES: [&str; 7] = [
    "admin_accepted",
    "materializing",
    "draft_mr_open",
    "ci_running",
    "code_changes_requested",
    "merge_ready",
    "merged",
];
/// Source `EPOCH_TIME` (`app/models/plugin_marketplace.py`): the 1970-01-01
/// sentinel `submitted_at` that `_summary` maps to `created_at`.
pub(super) const EPOCH_TIME: chrono::NaiveDateTime = chrono::NaiveDateTime::new(
    chrono::NaiveDate::from_ymd_opt(1970, 1, 1).expect("valid epoch date"),
    chrono::NaiveTime::from_hms_opt(0, 0, 0).expect("valid epoch time"),
);
