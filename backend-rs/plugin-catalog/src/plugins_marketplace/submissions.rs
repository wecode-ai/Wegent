// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Restricted personal plugin submissions.

mod artifact;
mod complete;
pub mod grants;
mod init;
mod notify;
mod private_install;
pub use private_install::{conflict as private_install_conflict, restore_private_install};
mod ticket;

use super::db::{PluginReleaseRow, RELEASE_COLUMNS};
use crate::http_compat::FastApiError;
use artifact::validate;
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use chrono::NaiveDateTime;
use ticket::issue_upload;

const SUBMISSION_COLUMNS: &str = "plugin_submissions.id AS plugin_submissions_id, plugin_submissions.plugin_id AS plugin_submissions_plugin_id, plugin_submissions.release_id AS plugin_submissions_release_id, \
plugin_submissions.submitter_user_id AS plugin_submissions_submitter_user_id, plugin_submissions.purpose AS plugin_submissions_purpose, plugin_submissions.status AS plugin_submissions_status, \
plugin_submissions.reviewer_user_id AS plugin_submissions_reviewer_user_id, plugin_submissions.review_note AS plugin_submissions_review_note, plugin_submissions.submitted_at AS plugin_submissions_submitted_at, \
plugin_submissions.reviewed_at AS plugin_submissions_reviewed_at";

#[derive(FromMysqlRow)]
struct Submission {
    #[mysql(rename = "plugin_submissions_id")]
    id: i64,
    #[mysql(rename = "plugin_submissions_plugin_id")]
    plugin_id: i64,
    #[mysql(rename = "plugin_submissions_release_id")]
    release_id: i64,
    #[mysql(rename = "plugin_submissions_submitter_user_id")]
    submitter: i64,
    #[mysql(rename = "plugin_submissions_purpose")]
    purpose: String,
    #[mysql(rename = "plugin_submissions_status")]
    status: String,
    #[mysql(rename = "plugin_submissions_review_note")]
    review_note: String,
    #[mysql(rename = "plugin_submissions_submitted_at")]
    submitted_at: NaiveDateTime,
    #[mysql(rename = "plugin_submissions_reviewed_at")]
    reviewed_at: NaiveDateTime,
}

fn db_error<T>(_: T) -> FastApiError {
    FastApiError::unhandled()
}
fn storage_error<T>(_: T) -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Plugin package storage unavailable",
    )
}
fn invalid(message: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, message)
}

async fn owned<T: MysqlTransaction>(
    tx: &mut T,
    id: i64,
    user: i64,
) -> Result<Submission, FastApiError> {
    let row:Option<Submission>=tx.fetch_optional(format!("SELECT {SUBMISSION_COLUMNS} \nFROM plugin_submissions \nWHERE plugin_submissions.id = {id} \n LIMIT 1 FOR UPDATE"),()).await.map_err(db_error)?;
    row.filter(|r| r.submitter == user)
        .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Submission not found"))
}
async fn release<T: MysqlTransaction>(
    tx: &mut T,
    id: i64,
) -> Result<PluginReleaseRow, FastApiError> {
    tx.fetch_optional(
        format!(
            "SELECT {RELEASE_COLUMNS} \nFROM plugin_releases \nWHERE plugin_releases.id = {id}"
        ),
        (),
    )
    .await
    .map_err(db_error)?
    .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Submission release not found"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn registers_all_three_submission_routes_once() {
        let routes = crate::registered_routes();
        for path in [
            "/api/plugins/submissions/init",
            "/api/plugins/submissions/:submission_id/artifact",
            "/api/plugins/submissions/:submission_id/complete",
        ] {
            assert_eq!(
                routes.iter().filter(|(name, _)| *name == path).count(),
                1,
                "{path}"
            );
        }
    }
}
