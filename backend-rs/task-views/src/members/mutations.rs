// SPDX-License-Identifier: Apache-2.0

use super::{
    Member, Membership, TaskViewsState,
    group::{Group, bad_request},
    internal,
};
use brz_mysql::{FromMysqlRow, MysqlTransaction, MysqlTransactionService};
use chrono::NaiveDateTime;
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_http_compat::{
    FastApiError,
    validation::{Rule, required, validate},
};
use wegent_identity::auth::SessionUser;

pub(super) async fn table(state: &TaskViewsState, task: i64) -> Result<String, FastApiError> {
    Ok(state
        .task_store
        .message_edit_tables(task)
        .await
        .map_err(internal)?
        .tasks)
}

#[brz_http_server::post("/api/tasks/:task_id/convert-to-group-chat")]
async fn convert(
    #[inject(state)] state: &TaskViewsState,
    #[auth] user: SessionUser,
    task_id: i64,
) -> Result<Value, FastApiError> {
    let table = table(state, task_id).await?;
    let converted = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let task = Group::load(tx, &table, task_id, true)
                .await?
                .filter(|task| task.user_id == i64::from(user.id))
                .ok_or_else(|| FastApiError::forbidden(
                    "Only the task owner can convert this task to group chat"
                ))?;
            if task.spec_group != 0 {
                return Ok(Completion::Commit(false));
            }
            let sql = format!(
                "UPDATE `{table}` SET json=JSON_SET(json,'$.spec',\
                 JSON_SET(COALESCE(json->'$.spec',JSON_OBJECT()),'$.is_group_chat',CAST('true' AS JSON))),\
                 is_group_chat=1, updated_at=UTC_TIMESTAMP() WHERE id=? AND user_id=?"
            );
            tx.execute(sql, (task_id,user.id)).await.map_err(internal)?;
            Ok(Completion::Commit(true))
        },
        FastApiError::internal,
    ).await?;
    let message = if converted {
        "Task converted to group chat successfully"
    } else {
        "Task is already a group chat"
    };
    Ok(json!({"message":message,"task_id":task_id,"is_group_chat":true}))
}

#[brz_http_server::delete("/api/tasks/:task_id/members/:user_id")]
async fn remove(
    #[inject(state)] state: &TaskViewsState,
    #[auth] user: SessionUser,
    task_id: i64,
    user_id: i64,
) -> Result<Value, FastApiError> {
    let table = table(state, task_id).await?;
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let task = Group::load(tx, &table, task_id, true)
                .await?
                .filter(|task| task.user_id == i64::from(user.id))
                .ok_or_else(|| FastApiError::forbidden("Only the task owner can remove members"))?;
            if task.user_id == user_id {
                return Err(bad_request("Cannot remove the task owner"));
            }
            let removed = tx
                .execute(
                    "UPDATE resource_members SET status='rejected', reviewed_by_user_id=?, \
            reviewed_at=UTC_TIMESTAMP(), updated_at=UTC_TIMESTAMP() WHERE resource_type='Task' \
            AND resource_id=? AND entity_type='user' AND entity_id=? AND status='approved'",
                    (user.id, task_id, user_id.to_string()),
                )
                .await
                .map_err(internal)?;
            if removed.rows_affected == 0 {
                return Err(FastApiError::not_found("Member not found"));
            }
            Ok(Completion::Commit(
                json!({"message":"Member removed successfully","user_id":user_id}),
            ))
        },
        FastApiError::internal,
    )
    .await
}

#[derive(FromMysqlRow)]
struct Existing {
    id: i64,
    status: String,
    created_at: NaiveDateTime,
    copied_resource_id: i64,
}

const LOOKUP: &str = "SELECT id,status,created_at,copied_resource_id FROM resource_members \
    WHERE resource_type='Task' AND resource_id=? AND entity_type='user' AND entity_id=? FOR UPDATE";

pub(super) async fn approve(
    tx: &mut MysqlTransactionService,
    task: &Group,
    target: i64,
    inviter: i64,
    join: bool,
) -> Result<Option<Membership>, FastApiError> {
    if task.user_id == target {
        if !join {
            return Err(bad_request("User is already a member"));
        }
        return Ok(None);
    }
    let existing: Option<Existing> = tx
        .fetch_optional(LOOKUP, (task.id, target.to_string()))
        .await
        .map_err(internal)?;
    let (id, created_at) = if let Some(row) = existing {
        if row.status == "approved" {
            return if join && row.copied_resource_id == 0 {
                Ok(None)
            } else {
                Err(bad_request("User is already a member"))
            };
        }
        tx.execute(
            "UPDATE resource_members SET status='approved', invited_by_user_id=?, \
            requested_at=UTC_TIMESTAMP(),updated_at=UTC_TIMESTAMP(),`role`='Maintainer', \
            reviewed_by_user_id=0, reviewed_at='1970-01-01 00:00:00' WHERE id=?",
            (inviter, row.id),
        )
        .await
        .map_err(internal)?;
        (row.id, row.created_at)
    } else {
        let inserted = tx.execute(
            "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,user_id,\
            `role`,status,invited_by_user_id,requested_at,created_at,updated_at) \
            VALUES ('Task',?,'user',?,?,'Maintainer','approved',?,UTC_TIMESTAMP(),?,NOW())",
            (task.id, target.to_string(), target, inviter, task.db_time),
        )
        .await
        .map_err(internal)?;
        (inserted.last_insert_id as i64, task.db_time)
    };
    // ResourceMember.joined_at aliases created_at even on reactivation.
    Ok(Some(Membership {
        resource_members_id: id,
        resource_members_user_id: target,
        resource_members_invited_by_user_id: inviter,
        resource_members_requested_at: created_at,
    }))
}

fn target_user(mut body: Value) -> Result<i64, FastApiError> {
    validate(&mut body, &[required("user_id", Rule::Integer)])?;
    body["user_id"].as_i64().ok_or_else(FastApiError::internal)
}

#[brz_http_server::post("/api/tasks/:task_id/members")]
async fn add(
    #[inject(state)] state: &TaskViewsState,
    #[auth] user: SessionUser,
    task_id: i64,
    body: Value,
) -> Result<Member, FastApiError> {
    let target = target_user(body)?;
    let inviter = i64::from(user.id);
    let table = table(state, task_id).await?;
    let (task, member) = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let task = Group::for_member(tx, &table, task_id, inviter).await?;
            let username: Option<String> = tx
                .fetch_optional(super::ACTIVE_NAME, (target,))
                .await
                .map_err(internal)?;
            let username = username.ok_or_else(|| FastApiError::not_found("User not found"))?;
            task.require_group()?;
            let member = approve(tx, &task, target, inviter, false)
                .await?
                .and_then(|row| row.render(task_id, Some(username), Some(user.user_name.clone())))
                .ok_or_else(FastApiError::internal)?;
            Ok(Completion::Commit((task, member)))
        },
        FastApiError::internal,
    )
    .await?;
    task.notify(state, target, inviter, &user.user_name).await;
    Ok(member)
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value::*};

    #[test]
    fn add_accepts_legacy_integer_strings_and_rejects_fractional_ids() {
        assert_eq!(target_user(json!({"user_id":"17"})).unwrap(), 17);
        let error = target_user(json!({"user_id":1.5})).unwrap_err();
        assert_eq!(
            error.body_json()["errors"][0]["loc"],
            json!(["body", "user_id"])
        );
    }

    #[tokio::test]
    async fn repeated_join_is_idempotent_but_direct_add_rejects_duplicates() {
        let database = MysqlRows::start(|sql| {
            if sql.contains("FROM resource_members") {
                return vec![
                    ("id", I32(5)),
                    ("status", Text("approved".into())),
                    ("created_at", DateTime),
                    ("copied_resource_id", I64(0)),
                ];
            }
            vec![
                ("id", I64(9)),
                ("db_time", DateTime),
                ("user_id", I32(1)),
                ("title", Text("chat".into())),
                ("is_group_chat", I8(0)),
                ("spec_group", I64(1)),
                ("team_name", Null),
                ("team_namespace", Text("default".into())),
                ("team_owner", I64(1)),
            ]
        })
        .await;
        transaction_outcome::run(
            &database.mysql,
            async |tx| {
                let denied = crate::members::self_service::leave_member(tx, "tasks", 9, 1)
                    .await
                    .unwrap_err();
                assert_eq!(
                    denied.body_json(),
                    json!({"detail":"Task owner cannot leave the group chat"})
                );
                let group = Group::load(tx, "tasks", 9, true).await?.unwrap();
                group.require_group()?;
                assert!(approve(tx, &group, 1, 1, true).await?.is_none());
                assert!(approve(tx, &group, 1, 1, false).await.is_err());
                assert!(approve(tx, &group, 7, 1, true).await?.is_none());
                let error = approve(tx, &group, 7, 1, false).await.err().unwrap();
                assert_eq!(
                    error.body_json(),
                    json!({"detail":"User is already a member"})
                );
                Ok(Completion::Commit(()))
            },
            FastApiError::internal,
        )
        .await
        .unwrap();
    }
}
