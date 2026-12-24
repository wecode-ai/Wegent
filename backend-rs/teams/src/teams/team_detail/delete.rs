// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! TeamKindsService.delete_with_user. Leaving an approved share takes
//! precedence over group permissions and never removes the underlying Team.

use super::{KindRecord, KindStore, TeamsState, check_group};
use crate::http_compat::FastApiError;
use brz_http_server::{Query, StatusCode};
use brz_mysql::{FromMysqlRow, Mysql, MysqlResult, MysqlTransaction};
use brz_redis::{Redis, RedisService};
use serde::{Deserialize, Serialize};
use wegent_access::group_queries::MEMBER_COLUMNS;

#[derive(Deserialize)]
struct Confirmation {
    force: Option<bool>,
    confirm_name: Option<String>,
}

#[derive(Serialize)]
struct Deleted {
    message: &'static str,
}

#[brz_http_server::delete("/api/teams/:team_id", group = teams)]
async fn delete_team(
    #[inject(state)] state: &TeamsState,
    team_id: i64,
    #[auth] current_user: crate::teams::auth::TeamsUser,
    query: Query<Confirmation>,
) -> Result<Deleted, FastApiError> {
    let user_id = i64::from(current_user.users_id);
    let team = KindStore {
        mysql: &state.mysql,
        redis: state.redis.as_ref(),
    }
    .get_by_id_text("Team", team_id)
    .await
    .map_err(|_| FastApiError::unhandled())?
    .filter(|team| team.id == team_id && team.kind == "Team" && team.is_active != 0)
    .ok_or_else(|| FastApiError::not_found("Team not found"))?;

    if team.user_id != user_id {
        if leave_share(&state.mysql, team_id, user_id)
            .await
            .map_err(|_| FastApiError::unhandled())?
        {
            return Ok(Deleted::SUCCESS);
        }
        if team.namespace == "default" {
            return Err(FastApiError::forbidden("Access denied"));
        }
        if !check_group(state, user_id, &team.namespace, "Developer").await? {
            return Err(FastApiError::forbidden(format!(
                "You need at least Developer role in group '{}' to delete this team",
                team.namespace
            )));
        }
    }
    query.require_confirmation(&team.name)?;
    remove(&state.mysql, state.redis.as_ref(), &team)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    Ok(Deleted::SUCCESS)
}

impl Deleted {
    const SUCCESS: Self = Self {
        message: "Team deleted successfully",
    };
}

impl Confirmation {
    fn require_confirmation(&self, name: &str) -> Result<(), FastApiError> {
        if self.force == Some(true) && self.confirm_name.as_deref() == Some(name) {
            return Ok(());
        }
        Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Deleting an agent requires force=true and the current technical name",
        ))
    }
}

#[derive(FromMysqlRow)]
struct Share {
    resource_members_id: i64,
}

async fn leave_share(mysql: &impl Mysql, id: i64, user: i64) -> MysqlResult<bool> {
    let share: Option<Share> = mysql
        .fetch_optional(
            format!(
                "SELECT {MEMBER_COLUMNS} FROM resource_members \
            WHERE resource_members.resource_type = 'Team' AND resource_members.resource_id = {id} \
            AND resource_members.entity_type = 'user' AND resource_members.entity_id = '{user}' \
            AND resource_members.status = 'approved' LIMIT 1"
            ),
            (),
        )
        .await?;
    let Some(share) = share else { return Ok(false) };
    mysql.with_transaction(async |tx| {
        tx.execute(format!(
            "UPDATE resource_members SET status='rejected', updated_at=now() WHERE resource_members.id = {}",
            share.resource_members_id
        ), ()).await?;
        Ok(())
    }).await?;
    Ok(true)
}

async fn remove(
    mysql: &impl Mysql,
    redis: Option<&RedisService>,
    team: &KindRecord,
) -> MysqlResult<()> {
    let id = team.id;
    mysql
        .with_transaction(async |tx| {
            tx.execute(
                format!(
                    "DELETE FROM resource_members WHERE resource_members.resource_type = 'Team' \
            AND resource_members.resource_id = {id}"
                ),
                (),
            )
            .await?;
            tx.execute(
                format!(
                    "DELETE FROM marketplace_resources WHERE marketplace_resources.kind_id = {id}"
                ),
                (),
            )
            .await?;
            tx.execute(format!("DELETE FROM kinds WHERE kinds.id = {id}"), ())
                .await?;

            // The Kind after_delete hook runs at flush, before the SQL commit.
            if let Some(redis) = redis {
                let keys =
                    crate::create::keys("Team", id, team.user_id, &team.namespace, &team.name);
                if redis.del_many(keys).await.is_err() {
                    tracing::warn!("team cache invalidation failed");
                }
            }
            Ok(())
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};

    #[test]
    fn registered_delete_requires_explicit_confirmation_of_the_technical_name() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(path, methods)| { *path == "/api/teams/:team_id" && methods & 1 != 0 })
        );
        for (force, name) in [
            (None, Some("agent")),
            (Some(false), Some("agent")),
            (Some(true), None),
            (Some(true), Some("Agent")),
        ] {
            let confirmation = Confirmation {
                force,
                confirm_name: name.map(str::to_owned),
            };
            assert_eq!(
                confirmation
                    .require_confirmation("agent")
                    .unwrap_err()
                    .status(),
                StatusCode::CONFLICT
            );
        }
        Confirmation {
            force: Some(true),
            confirm_name: Some("agent".into()),
        }
        .require_confirmation("agent")
        .unwrap();
        assert_eq!(
            serde_json::to_string(&Deleted::SUCCESS).unwrap(),
            r#"{"message":"Team deleted successfully"}"#
        );
    }

    #[tokio::test]
    async fn leaving_a_direct_share_only_rejects_the_current_membership() {
        let db = MysqlRows::start_results_with_text_updates(|sql| {
            if sql.starts_with("SELECT ") {
                let row = vec![("resource_members_id", Cell::I64(91))];
                let results = if sql.contains("resource_members.entity_id = '17'") {
                    vec![row.clone()]
                } else {
                    vec![]
                };
                (row, results)
            } else {
                (vec![], vec![])
            }
        })
        .await;
        assert!(!leave_share(&db.mysql, 42, 18).await.unwrap());
        assert!(leave_share(&db.mysql, 42, 17).await.unwrap());
        let queries = db.queries();
        assert_eq!(queries.len(), 3);
        assert!(queries[1].contains("resource_members.resource_id = 42"));
        assert!(queries[1].ends_with("resource_members.status = 'approved' LIMIT 1"));
        assert_eq!(
            queries[2],
            "UPDATE resource_members SET status='rejected', updated_at=now() WHERE resource_members.id = 91"
        );
        assert!(
            !db.requests()
                .iter()
                .any(|request| request.sql.starts_with("DELETE"))
        );
    }

    #[tokio::test]
    async fn destructive_deletion_removes_only_team_links_then_the_kind_before_commit() {
        let db = MysqlRows::start_results(|_| (vec![], vec![])).await;
        let team = KindRecord {
            id: 42,
            user_id: 7,
            name: "agent".into(),
            namespace: "default".into(),
            kind: "Team".into(),
            json: brz_mysql::Json(serde_json::json!({})),
            is_active: 1,
            created_at: Default::default(),
            updated_at: Default::default(),
        };
        remove(&db.mysql, None, &team).await.unwrap();
        let statements: Vec<_> = db
            .requests()
            .into_iter()
            .map(|request| request.sql)
            .collect();
        assert!(statements.ends_with(&[
            "BEGIN".into(),
            "DELETE FROM resource_members WHERE resource_members.resource_type = 'Team' AND resource_members.resource_id = 42".into(),
            "DELETE FROM marketplace_resources WHERE marketplace_resources.kind_id = 42".into(),
            "DELETE FROM kinds WHERE kinds.id = 42".into(),
            "COMMIT".into()
        ]));
    }
}
