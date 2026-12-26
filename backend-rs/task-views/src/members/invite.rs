// SPDX-License-Identifier: Apache-2.0

use super::{
    TaskViewsState, active_name,
    group::{Group, bad_request},
    internal,
    mutations::{approve, table},
};
use crate::task_share_api::PublicShareQuery;
use brz_http_server::Query;
use brz_mysql::{FromMysqlRow, MysqlTransaction, MysqlTransactionService};
use chrono::{NaiveDateTime, Utc};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_http_compat::FastApiError;
use wegent_identity::{
    auth::{OptionalSessionUser, SessionUser},
    share_token::{legacy_viewer, token_hash},
};

fn invite_token(token: Option<&str>) -> Result<&str, FastApiError> {
    token.ok_or_else(|| {
        FastApiError::request_validation([json!({
            "type":"missing","loc":["query","token"],"msg":"Field required","input":null
        })])
    })
}

#[derive(FromMysqlRow)]
struct Invitation {
    id: i64,
    resource_id: i64,
    created_by_user_id: i64,
    expires_at: NaiveDateTime,
    token_version: i32,
}

impl Invitation {
    async fn find(state: &TaskViewsState, token: &str, digest: &str) -> Result<Self, FastApiError> {
        // Keep the unique-index lookup separate from the historical hashless
        // rows. The raw token is never interpolated into SQL.
        const SELECT: &str = "SELECT id,resource_id,created_by_user_id,expires_at,token_version FROM share_links \
            WHERE resource_type='TaskInvite' AND is_active=1 AND ";
        if let Some(link) = state
            .mysql
            .fetch_optional(format!("{SELECT}token_hash=?"), (digest,))
            .await
            .map_err(internal)?
        {
            return Ok(link);
        }
        // Old writers stored the locator either raw or URL-quoted. Probe
        // the unique share_token index first, then verify the digest because
        // the column collation is case insensitive.
        let raw = wegent_identity::share_token::decode_share_token(token).into_owned();
        let plus = raw.replace('+', "%2B");
        let equals = raw.replace('=', "%3D");
        let quoted = plus.replace('=', "%3D");
        state.mysql.fetch_optional(
            format!("{SELECT}share_token IN (?,?,?,?,?) AND token_hash IS NULL AND token_version=1 AND \
                     SHA2(REPLACE(REPLACE(share_token,'%2B','+'),'%3D','='),256)=? LIMIT 1"),
            (token, raw, plus, equals, quoted, digest),
        )
            .await
            .map_err(internal)?
            .ok_or_else(|| bad_request("Invalid invite link"))
    }

    fn viewer(&self, viewer: Option<i64>) -> Result<Option<i64>, FastApiError> {
        self.check_expiry()?;
        legacy_viewer(self.token_version, viewer)
    }

    fn check_expiry(&self) -> Result<(), FastApiError> {
        if Utc::now().naive_utc() > self.expires_at {
            return Err(bad_request("Share link has expired or is inactive"));
        }
        Ok(())
    }

    async fn task(
        &self,
        tx: &mut MysqlTransactionService,
        table: &str,
        viewer: Option<i64>,
        join: bool,
    ) -> Result<Group, FastApiError> {
        let legacy = self.viewer(viewer)?;
        let task = Group::load(tx, table, self.resource_id, join).await?;
        if let Some(user) = legacy {
            let denied = || FastApiError::forbidden("Legacy share link requires resource access");
            let current = task.as_ref().ok_or_else(denied)?;
            if !current.is_member(tx, user).await? {
                return Err(denied());
            }
        }
        task.ok_or_else(|| FastApiError::not_found("Task not found"))
    }
}

#[brz_http_server::get("/api/tasks/invite/info",access = optional)]
async fn info(
    #[inject(state)] state: &TaskViewsState,
    #[auth] user: Option<OptionalSessionUser>,
    query: Query<PublicShareQuery>,
) -> Result<Value, FastApiError> {
    let token = invite_token(query.token.as_deref())?;
    let digest = token_hash(token);
    let invite = Invitation::find(state, token, &digest).await?;
    let viewer = user.as_ref().map(|u| i64::from(u.id));
    let table = table(state, invite.resource_id).await?;
    let (task, count) = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let task = invite.task(tx, &table, viewer, false).await?;
            let count: i64 = tx
                .fetch_one(
                    "SELECT COUNT(*) FROM resource_members WHERE resource_type='Task' \
            AND resource_id=? AND status='approved' AND copied_resource_id=0 AND NOT (entity_type='user' AND entity_id=?)",
                    (task.id,task.user_id.to_string()),
                )
                .await
                .map_err(internal)?;
            Ok(Completion::Commit((task, count)))
        },
        FastApiError::internal,
    )
    .await?;
    let inviter = active_name(state, invite.created_by_user_id)
        .await?
        .ok_or_else(|| FastApiError::not_found("Inviter not found"))?;
    let (_, team_name) = task.team(state).await?;
    Ok(
        json!({"task_id":task.id,"task_title":task.title,"inviter_id":invite.created_by_user_id,
        "inviter_name":inviter,"team_name":team_name,"member_count":count+1,"expires_at":invite.expires_at}),
    )
}

#[brz_http_server::post("/api/tasks/invite/join")]
async fn join(
    #[inject(state)] state: &TaskViewsState,
    #[auth] user: SessionUser,
    query: Query<PublicShareQuery>,
) -> Result<Value, FastApiError> {
    let token = invite_token(query.token.as_deref())?;
    let digest = token_hash(token);
    let invite = Invitation::find(state, token, &digest).await?;
    let table = table(state, invite.resource_id).await?;
    let target = i64::from(user.id);
    let inviter = invite.created_by_user_id;
    let (task, already) = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            // A replica may still serve a revoked or rotated bearer.
            let current: Option<Invitation> = tx.fetch_optional(
                "SELECT id,resource_id,created_by_user_id,expires_at,token_version \
                 FROM share_links WHERE id=? AND resource_type='TaskInvite' AND is_active=1 AND resource_id=? \
                 AND created_by_user_id=? AND token_version=? AND (token_hash=? OR (token_hash IS NULL \
                 AND token_version=1 AND SHA2(REPLACE(REPLACE(share_token,'%2B','+'),'%3D','='),256)=?)) FOR SHARE",
                (invite.id, invite.resource_id, inviter, invite.token_version, digest.as_str(), digest.as_str()),
            ).await.map_err(internal)?;
            let current = current.ok_or_else(|| bad_request("Invalid invite link"))?;
            let task = current.task(tx, &table, Some(target), true).await?;
            // The invite may have expired while waiting for the task lock.
            current.check_expiry()?;
            task.require_group()?;
            let already = approve(tx, &task, target, inviter, true).await?.is_none();
            Ok(Completion::Commit((task, already)))
        },
        FastApiError::internal,
    ).await?;
    let message = if already {
        "You are already a member"
    } else {
        let name = active_name(state, inviter).await.unwrap_or_default();
        task.notify(state, target, inviter, name.as_deref().unwrap_or("Unknown"))
            .await;
        "Successfully joined the group chat"
    };
    Ok(json!({"message":message,"task_id":task.id,"already_member":already}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_http_server::StatusCode;

    #[test]
    fn expiry_precedes_legacy_authentication_and_only_bearers_are_public() {
        let mut invite = Invitation {
            id: 1,
            resource_id: 7,
            created_by_user_id: 3,
            expires_at: NaiveDateTime::MAX,
            token_version: 2,
        };
        assert_eq!(invite.viewer(None).unwrap(), None);
        invite.token_version = 1;
        assert_eq!(
            invite.viewer(None).unwrap_err().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(invite.viewer(Some(5)).unwrap(), Some(5));
        invite.expires_at = NaiveDateTime::MIN;
        assert_eq!(
            invite.viewer(None).unwrap_err().body_json(),
            json!({"detail":"Share link has expired or is inactive"})
        );
    }
}
