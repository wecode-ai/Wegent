// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/tasks/{task_id}/share`
//! (`app/api/endpoints/adapter/tasks.share_task` ->
//! `SharedTaskService.validate_task_exists` / `share_task`,
//! `app/services/shared_task.py`).
//!
//! The route reads the caller's membership, then re-reads the task to reuse its
//! owner for the persisted opaque share token. Every task read is the active-task
//! projection (`id = ? AND kind = 'Task' AND is_active IN (1, 2)`): the access
//! store's `_get_active_task_any_owner` and the store's `get_task_by_states` render
//! the same statement, so this handler reuses
//! [`TaskStore::get_active_task_any_owner`](wegent_task_store::task_store::TaskStore::get_active_task_any_owner)
//! for both.

use brz_http_server::StatusCode;
use brz_mysql::{MysqlService, MysqlTransaction};
use chrono::Duration;
use tracing::warn;
use wegent_backend_persistence::sql_support::quote_sql_literal as quote;

use crate::TaskViewsState;
use wegent_http_compat::FastApiError;

use super::models::TaskShareResponse;
use super::token::{generate_share_token, generate_share_url, token_hash};

/// `401`-independent route details, matching the source's `HTTPException`
/// messages.
const NOT_A_MEMBER: &str = "Task not found or you don't have permission";
const TASK_NOT_FOUND: &str = "Task not found";

/// `_approved_membership_query` (`app/stores/tasks/sqlalchemy_access_store.py`):
/// the approved membership of `entity_id = str(user_id)` for one task,
/// excluding copied rows. The source's `.first()` renders the trailing
/// `LIMIT 1`.
pub(crate) const APPROVED_MEMBERSHIP_QUERY: &str = "SELECT resource_members.id AS resource_members_id \n\
     FROM resource_members \nWHERE resource_members.resource_type = 'Task' \
     AND resource_members.resource_id = ? \nAND resource_members.entity_type = 'user' \
     AND resource_members.entity_id = ? \nAND resource_members.status = 'approved' \
     AND resource_members.copied_resource_id = 0 \n LIMIT 1";

const INSERT_SHARE_LINK_QUERY: &str = "INSERT INTO share_links \
     (resource_type, resource_id, share_token, token_hash, token_version, require_approval, \
     default_role, expires_at, created_by_user_id, is_active, created_at, updated_at) \
     VALUES ('TaskShare', ";

/// `task_member_service.is_member` over `task_access_store.is_member`: the
/// viewer owns the active task, or holds an approved membership in it.
pub(crate) async fn is_member(
    mysql: &brz_mysql::MysqlService,
    task_store: &dyn wegent_task_store::task_store::TaskStore,
    task_id: i64,
    user_id: i64,
) -> Result<bool, FastApiError> {
    let task = task_store
        .get_active_task_any_owner(task_id)
        .await
        .map_err(|error| internal(&error))?;
    let Some(task) = task else {
        return Ok(false);
    };
    let owner: i64 = task
        .get_required(
            task.columns()
                .find(|label| label.ends_with("_user_id"))
                .unwrap_or("user_id"),
        )
        .map_err(|error| internal(&error))?;
    is_member_of_active_task(mysql, task_id, owner, user_id).await
}

pub(super) async fn is_member_of_active_task(
    mysql: &MysqlService,
    task_id: i64,
    owner: i64,
    user_id: i64,
) -> Result<bool, FastApiError> {
    if owner == user_id {
        return Ok(true);
    }
    let membership: Option<brz_mysql::MysqlRow> = mysql
        .fetch_optional(APPROVED_MEMBERSHIP_QUERY, (task_id, user_id.to_string()))
        .await
        .map_err(|error| internal(&error))?;
    Ok(membership.is_some())
}

/// `SharedTaskService.validate_task_exists`: the route's first gate. A false
/// result is the route's own `404` detail.
pub(super) async fn validate_task_exists(
    state: &TaskViewsState,
    task_id: i64,
    user_id: i64,
) -> Result<bool, FastApiError> {
    is_member(&state.mysql, state.task_store.as_ref(), task_id, user_id).await
}

/// `SharedTaskService.share_task`: re-check membership, read the task to reuse
/// its owner, then persist the opaque token and render its share link.
pub(super) async fn share_task(
    state: &TaskViewsState,
    task_id: i64,
    user_id: i64,
) -> Result<TaskShareResponse, FastApiError> {
    if !is_member(&state.mysql, state.task_store.as_ref(), task_id, user_id).await? {
        return Err(not_found(TASK_NOT_FOUND));
    }
    // `task_store.get_task_by_states(states=is_active_query())`: the token uses
    // the task owner's user id, not the viewer's.
    let task = state
        .task_store
        .get_active_task_any_owner(task_id)
        .await
        .map_err(|error| internal(&error))?;
    let Some(task) = task else {
        return Err(not_found(TASK_NOT_FOUND));
    };
    let owner: i64 = task
        .get_required(
            task.columns()
                .find(|label| label.ends_with("_user_id"))
                .unwrap_or("user_id"),
        )
        .map_err(|error| internal(&error))?;
    create_share_link(&state.mysql, task_id, owner).await
}

async fn create_share_link(
    mysql: &MysqlService,
    task_id: i64,
    owner: i64,
) -> Result<TaskShareResponse, FastApiError> {
    let share_token = generate_share_token().map_err(|()| FastApiError::unhandled())?;
    let issued = chrono::Utc::now();
    let expires_at = issued.naive_utc() + Duration::days(365 * 100);
    let sql = format!(
        "{INSERT_SHARE_LINK_QUERY}{task_id}, {}, {}, 2, 0, 'Reporter', '{}', {owner}, 1, now(), now())",
        quote(&share_token),
        quote(&token_hash(&share_token)),
        expires_at.format("%Y-%m-%d %H:%M:%S%.6f")
    );
    // Return the issued token only after its write commits. A read-pool refresh
    // can miss this row before replication and turn a committed link into a 500.
    mysql
        .with_transaction(async |tx| {
            tx.execute(sql, ()).await?;
            Ok(())
        })
        .await
        .map_err(|error| internal(&error))?;
    let share_url = generate_share_url(&share_token);
    Ok(TaskShareResponse {
        share_url,
        share_token,
    })
}

/// The route's `validate_task_exists` rejection detail.
pub(super) fn not_a_member() -> FastApiError {
    not_found(NOT_A_MEMBER)
}

fn not_found(detail: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, detail)
}

fn internal(error: &impl std::fmt::Display) -> FastApiError {
    warn!(%error, "[task_share] database error");
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, TextWriteReply, Value};

    #[test]
    fn read_only_task_issuance_uses_a_separate_link_type() {
        assert!(INSERT_SHARE_LINK_QUERY.contains("VALUES ('TaskShare'"));
    }

    #[tokio::test]
    async fn committed_share_is_returned_before_replication() {
        let writer = MysqlRows::start_results_with_text_writes(
            |_| (Vec::new(), Vec::new()),
            |sql| {
                sql.starts_with("INSERT ")
                    .then_some(TextWriteReply::Inserted)
            },
        )
        .await;
        let reader = MysqlRows::start_results(|_| {
            (
                vec![("share_links_share_token", Value::Text(String::new()))],
                Vec::new(),
            )
        })
        .await;
        let mysql = MysqlService::connect_lazy_read_write_with_options(
            &writer.url,
            &reader.url,
            brz_mysql::MysqlServiceOptions::default().with_max_connections(1),
        )
        .unwrap();

        let response = create_share_link(&mysql, 42, 7).await.unwrap();

        let requests = writer.requests();
        let writes = requests
            .iter()
            .filter(|query| query.sql.starts_with("INSERT "))
            .collect::<Vec<_>>();
        assert_eq!(writes.len(), 1);
        assert!(writes[0].sql.contains(&quote(&response.share_token)));
        assert!(
            response
                .share_url
                .ends_with(&format!("?token={}", response.share_token))
        );
        assert!(requests.iter().any(|query| query.sql == "COMMIT"));
        assert!(reader.queries().is_empty());
        mysql.close().await;
    }

    #[tokio::test]
    async fn failed_persistence_does_not_return_a_share_link() {
        let fixture = MysqlRows::start_results(|_| (Vec::new(), Vec::new())).await;
        fixture.mysql.close().await;

        let error = create_share_link(&fixture.mysql, 42, 7)
            .await
            .err()
            .unwrap();

        assert_eq!(error.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(fixture.requests().is_empty());
    }

    #[tokio::test]
    async fn rejected_insert_or_commit_does_not_return_a_share_link() {
        for rejected in ["INSERT ", "COMMIT"] {
            let fixture = MysqlRows::start_results_with_text_writes(
                |_| (Vec::new(), Vec::new()),
                move |sql| {
                    if sql.starts_with(rejected) {
                        Some(TextWriteReply::Rejected)
                    } else {
                        sql.starts_with("INSERT ")
                            .then_some(TextWriteReply::Inserted)
                    }
                },
            )
            .await;

            let error = create_share_link(&fixture.mysql, 42, 7)
                .await
                .expect_err("a rejected write must not issue a share link");

            assert_eq!(error.status(), StatusCode::INTERNAL_SERVER_ERROR);
            assert!(
                fixture
                    .requests()
                    .iter()
                    .any(|query| query.sql.starts_with(rejected))
            );
            fixture.mysql.close().await;
        }
    }
}
