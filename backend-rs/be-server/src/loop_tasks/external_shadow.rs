// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Check whether a binding needs an external Issue shadow before taking the writer lock.

use super::{http_error::HttpError, loop_repository::LoopItemRepository};
use wegent_http_compat::FastApiError;
use wegent_project_coordination::project_issues::IssueStore;
use wegent_project_participation::issue_access::ensure_shadow;

pub(super) async fn ensure_binding_shadow(
    issues: IssueStore<'_>,
    http: &brz_http::Client,
    item_id: &str,
    user_id: i32,
) -> Result<(), FastApiError> {
    // Local items are checked under lock on the writer, even immediately after creation.
    if LoopItemRepository::new(issues.mysql)
        .find_external_project(item_id)
        .await
        .map_err(|error| HttpError::internal(error).into_fastapi())?
        .is_some()
    {
        let shadow: Option<brz_mysql::MysqlRow> = issues
            .mysql
            .fetch_optional(
                "SELECT 1 FROM loop_items WHERE id = ? AND resource_type = 'task'",
                (item_id,),
            )
            .await
            .map_err(|error| HttpError::internal(error).into_fastapi())?;
        if shadow.is_none() {
            ensure_shadow(issues, http, item_id, user_id).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "external_shadow_mysql_tests.rs"]
mod mysql_tests;
