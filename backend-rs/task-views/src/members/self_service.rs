// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{TaskViewsState, group::Group, internal, mutations::table};
use crate::task_share_api::token::{generate_share_token, task_share_base_url, token_hash};
use brz_http_server::{Query, StatusCode};
use brz_mysql::{MysqlTransaction, MysqlTransactionService};
use chrono::{Duration, Utc};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_http_compat::{FastApiError, validation::lax_i64};
use wegent_identity::auth::SessionUser;

#[derive(serde::Deserialize)]
struct InviteQuery {
    expires_hours: Option<String>,
}

impl InviteQuery {
    fn hours(&self) -> Result<i64, FastApiError> {
        let Some(raw) = self.expires_hours.as_deref() else {
            return Ok(0);
        };
        let (kind, msg, context) = match lax_i64(raw) {
            Ok(hours @ 0..=720) => return Ok(hours),
            Ok(..0) => (
                "greater_than_equal",
                "Input should be greater than or equal to 0",
                Some(json!({"ge":0})),
            ),
            Ok(_) => (
                "less_than_equal",
                "Input should be less than or equal to 720",
                Some(json!({"le":720})),
            ),
            Err(_) => (
                "int_parsing",
                "Input should be a valid integer, unable to parse string as an integer",
                None,
            ),
        };
        let mut error = json!({"type":kind,"msg":msg,"loc":["query","expires_hours"],"input":raw});
        if let Some(ctx) = context {
            error["ctx"] = ctx;
        }
        Err(FastApiError::request_validation([error]))
    }
}

fn persistence_error() -> FastApiError {
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

const INSERT_INVITATION: &str = "INSERT INTO share_links (resource_type,resource_id,share_token,token_hash,token_version,\
    require_approval,default_role,expires_at,created_by_user_id,is_active,created_at,updated_at) \
    VALUES ('TaskInvite',?,?,?,2,0,'Reporter',?,?,1,NOW(),NOW())";

#[brz_http_server::post("/api/tasks/:task_id/invite-link")]
async fn invite_link(
    #[inject(state)] state: &TaskViewsState,
    #[auth] user: SessionUser,
    task_id: i64,
    query: Query<InviteQuery>,
) -> Result<Value, FastApiError> {
    let hours = query.hours()?;
    let table = table(state, task_id).await?;
    let token = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            Group::for_member(tx, &table, task_id, user.id.into())
                .await?
                .require_group()?;
            let token = generate_share_token().map_err(|()| FastApiError::unhandled())?;
            let lifetime = if hours == 0 {
                Duration::days(3650)
            } else {
                Duration::hours(hours)
            };
            let expiry = Utc::now().naive_utc() + lifetime;
            // Avoid emitting SQL parameters containing the bearer on insert failure.
            tx.execute(
                INSERT_INVITATION,
                (task_id, token.as_str(), token_hash(&token), expiry, user.id),
            )
            .await
            .map_err(|_| persistence_error())?;
            Ok(Completion::Commit(token))
        },
        persistence_error,
    )
    .await?;
    Ok(
        json!({"invite_url":format!("{}/chat?invite={token}",task_share_base_url()),"invite_token":token,"expires_hours":hours}),
    )
}

#[brz_http_server::post("/api/tasks/:task_id/leave")]
async fn leave(
    #[inject(state)] state: &TaskViewsState,
    #[auth] user: SessionUser,
    task_id: i64,
) -> Result<Value, FastApiError> {
    let table = table(state, task_id).await?;
    let caller = i64::from(user.id);
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            leave_member(tx, &table, task_id, caller).await?;
            Ok(Completion::Commit(
                json!({"message":"Successfully left the group chat","user_id":caller}),
            ))
        },
        FastApiError::internal,
    )
    .await
}

pub(super) async fn leave_member(
    tx: &mut MysqlTransactionService,
    table: &str,
    task_id: i64,
    caller: i64,
) -> Result<(), FastApiError> {
    let task = Group::for_member(tx, table, task_id, caller).await?;
    if task.user_id == caller {
        return Err(FastApiError::forbidden(
            "Task owner cannot leave the group chat",
        ));
    }
    let sql = "UPDATE resource_members SET status='rejected', reviewed_by_user_id=?, \
        reviewed_at=UTC_TIMESTAMP(), updated_at=UTC_TIMESTAMP() WHERE resource_type='Task' \
        AND resource_id=? AND entity_type='user' AND entity_id=? AND status='approved' AND copied_resource_id=0 LIMIT 1";
    let removed = tx
        .execute(sql, (caller, task_id, caller.to_string()))
        .await
        .map_err(internal)?;
    if removed.rows_affected == 0 {
        return Err(FastApiError::not_found("Member not found"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invite_lifetime_accepts_permanent_and_up_to_thirty_days() {
        let query = |raw: Option<&str>| {
            InviteQuery {
                expires_hours: raw.map(String::from),
            }
            .hours()
        };
        assert_eq!(query(None).unwrap(), 0);
        assert_eq!(query(Some("0")).unwrap(), 0);
        assert_eq!(query(Some("720.0")).unwrap(), 720);
        for (raw, kind) in [
            ("-1", "greater_than_equal"),
            ("721", "less_than_equal"),
            ("1.1", "int_parsing"),
        ] {
            assert_eq!(
                query(Some(raw)).unwrap_err().body_json()["errors"][0]["type"],
                kind
            );
        }
    }
}
