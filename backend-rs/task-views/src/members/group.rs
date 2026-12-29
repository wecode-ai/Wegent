// SPDX-License-Identifier: Apache-2.0

use super::{TaskViewsState, internal};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, MysqlTransaction, MysqlTransactionService};
use chrono::Utc;
use serde_json::json;
use wegent_http_compat::FastApiError;

pub(super) fn bad_request(detail: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, detail)
}

#[derive(FromMysqlRow)]
pub(super) struct Group {
    pub id: i64,
    pub db_time: chrono::NaiveDateTime,
    pub user_id: i64,
    pub title: String,
    pub is_group_chat: i8,
    pub spec_group: i64,
    team_name: Option<String>,
    team_namespace: String,
    team_owner: Option<i64>,
}

#[derive(FromMysqlRow)]
struct Team {
    id: i64,
    display_name: Option<String>,
}

impl Group {
    // The task row serializes member transitions, including concurrent joins
    // for which no resource_members row exists yet.
    pub async fn load(
        tx: &mut MysqlTransactionService,
        table: &str,
        id: i64,
        lock: bool,
    ) -> Result<Option<Self>, FastApiError> {
        // MySQL marks JSON-extracted text as binary. Cast it for String decoding.
        let suffix = if lock { " FOR UPDATE" } else { "" };
        tx.fetch_optional(format!(
            "SELECT id, user_id, is_group_chat, NOW() AS db_time, \
             COALESCE(NULLIF(json->>'$.spec.title', 'null'), NULLIF(name,''), 'Untitled') AS title, \
             IF(json->'$.spec.is_group_chat' = true, 1, 0) AS spec_group, \
             CAST(NULLIF(json->>'$.spec.teamRef.name','null') AS CHAR CHARACTER SET utf8mb4) AS team_name, \
             CAST(NULLIF(json->>'$.spec.teamRef.user_id','null') AS SIGNED) AS team_owner, \
             CAST(COALESCE(json->>'$.spec.teamRef.namespace','default') AS CHAR CHARACTER SET utf8mb4) AS team_namespace \
             FROM `{table}` WHERE id = ? AND kind = 'Task' AND is_active IN (1,2){suffix}"
        ), (id,)).await.map_err(internal)
    }

    pub async fn for_member(
        tx: &mut MysqlTransactionService,
        table: &str,
        id: i64,
        user: i64,
    ) -> Result<Self, FastApiError> {
        let denied = || FastApiError::forbidden("You are not a member of this group chat");
        let task = Self::load(tx, table, id, true).await?.ok_or_else(denied)?;
        if !task.is_member(tx, user).await? {
            return Err(denied());
        }
        Ok(task)
    }

    pub fn require_group(&self) -> Result<(), FastApiError> {
        if self.is_group_chat == 0 && self.spec_group == 0 {
            return Err(bad_request("This task is not a group chat"));
        }
        Ok(())
    }

    pub async fn is_member(
        &self,
        tx: &mut MysqlTransactionService,
        user: i64,
    ) -> Result<bool, FastApiError> {
        if self.user_id == user {
            return Ok(true);
        }
        let row: Option<i64> = tx
            .fetch_optional(
                crate::task_share_api::handler::APPROVED_MEMBERSHIP_QUERY,
                (self.id, user.to_string()),
            )
            .await
            .map_err(internal)?;
        Ok(row.is_some())
    }

    pub async fn team(
        &self,
        state: &TaskViewsState,
    ) -> Result<(i64, Option<String>), FastApiError> {
        let Some(name) = self.team_name.as_deref().filter(|s| !s.is_empty()) else {
            return Ok((0, None));
        };
        let team: Option<Team> = if let Some(owner) = self.team_owner {
            state
                .mysql
                .fetch_optional(
                    "SELECT id, CAST(COALESCE(\
                     NULLIF(json->>'$.spec.displayName','null'), \
                     NULLIF(NULLIF(TRIM(json->>'$.metadata.displayName'),''),'null')) AS CHAR CHARACTER SET utf8mb4) AS display_name FROM kinds \
             WHERE kind='Team' AND name=? AND namespace=? AND user_id=? AND is_active=1 LIMIT 1",
                    (name, self.team_namespace.as_str(), owner),
                )
                .await
                .map_err(internal)?
        } else {
            let store = wegent_capabilities::task_skills::kinds::KindCacheStore::new(
                &state.mysql,
                state.redis.as_ref(),
                state.erp.as_ref(),
                &state.entity_resolvers,
            );
            store
                .resolve_team(self.user_id, &self.team_namespace, name)
                .await
                .map_err(internal)?
                .map(|row| Team {
                    id: row.kinds_id,
                    display_name: {
                        let team = row.kinds_json.0.to_value();
                        team.pointer("/spec/displayName")
                            .and_then(|v| v.as_str())
                            .or_else(|| {
                                team.pointer("/metadata/displayName")
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .filter(|name| !name.is_empty())
                            })
                            .map(str::to_owned)
                    },
                })
        };
        let id = team.as_ref().map_or(0, |t| t.id);
        Ok((
            id,
            team.and_then(|t| t.display_name)
                .or_else(|| Some(name.to_owned())),
        ))
    }

    pub async fn notify(
        &self,
        state: &TaskViewsState,
        recipient: i64,
        inviter: i64,
        inviter_name: &str,
    ) {
        let (team_id, team_name) = self
            .team(state)
            .await
            .unwrap_or_else(|_| (0, self.team_name.clone()));
        (state.publish_invitation)(
            recipient,
            json!({
                "task_id":self.id,"title":self.title,"team_id":team_id,
                "team_name":team_name.as_deref().unwrap_or("Unknown"),
                "invited_by":{"user_id":inviter,"user_name":inviter_name},
                "is_group_chat":true,"created_at":Utc::now().naive_utc()
            }),
        )
        .await;
    }
}
