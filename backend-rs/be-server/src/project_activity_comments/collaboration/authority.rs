// SPDX-License-Identifier: Apache-2.0

//! Bind an Issue reply to its active dispatch, including renewed coordination grants.
use super::super::{repository::mysql_literal as lit, write::WriteError};
use super::{Identity, conflict};
use crate::permissions::ResourceLookup;
use crate::{
    config::AuthConfig,
    http_compat::FastApiError,
    issue_assignment::{Manager, board::Board},
};
use brz_mysql::MysqlService;
use brz_mysql::{Json, Mysql, MysqlTransaction, MysqlTransactionService};
use brz_redis::RedisService;
use serde_json::Value;
use wegent_device_identity::{
    owned_device_identity_ids, resolve_owned_device_alias, runtime_device_id,
};
use wegent_identity::{
    auth::UserRow,
    task_token::{extract_token_from_header, verify_mcp_task_token},
};
use wegent_project_coordination::{
    loop_item_executions::{CommentExecution, TransactionView},
    project_group_access::coordination_key,
    project_store,
};

pub(super) async fn same_device(
    mysql: &impl Mysql,
    owner: i64,
    left: &str,
    right: &str,
) -> Result<bool, WriteError> {
    Ok(left == right
        || owned_device_identity_ids(mysql, owner, left)
            .await?
            .iter()
            .any(|alias| alias == right))
}

fn identifier(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) if n.as_i64() != Some(0) => n.to_string(),
        _ => String::new(),
    }
}

fn check_snapshot(context: &Value, item: &Value) -> Result<(), FastApiError> {
    if context["dispatch_kind"] != "collaboration_group"
        || !context["collaboration_group"].is_object()
    {
        return Err(conflict("Collaboration dispatch snapshot is unavailable"));
    }
    let id = identifier(&item["collaboration_group"]["id"]);
    let key = identifier(&item["collaboration_group_assignment_key"]);
    let mut assignment = identifier(&context["assignment_key"]);
    if assignment.is_empty() {
        let run = identifier(&context["run_id"]);
        assignment = run
            .strip_prefix("collaboration-group:")
            .unwrap_or(&run)
            .to_owned();
    }
    if id.is_empty()
        || key.is_empty()
        || key != assignment
        || id != identifier(&context["collaboration_group"]["id"])
        || id != identifier(&context["collaboration_group_id"])
    {
        return Err(conflict("Collaboration dispatch is no longer active"));
    }
    Ok(())
}

fn binding_matches(binding: &Value, scope: &Value, user: i64) -> bool {
    binding["enabled"] == true
        && binding["userId"].as_i64() == Some(user)
        && scope["userId"].as_i64() == Some(user)
        && ["deviceId", "generation"].into_iter().all(|key| {
            scope[key].as_str().is_some_and(|v| !v.is_empty()) && binding[key] == scope[key]
        })
}

pub(super) async fn authorized(
    pool: &MysqlService,
    redis: Option<&RedisService>,
    tx: &mut MysqlTransactionService,
    run: &CommentExecution,
    parent: Option<&CommentExecution>,
    viewer: i32,
) -> Result<bool, WriteError> {
    let inherited = parent.and_then(|p| p.origin().get("project_coordination"));
    let Some(scope) = run.origin().get("project_coordination").or(inherited) else {
        return run
            .authorized(&TransactionView::new(tx, pool), redis, viewer)
            .await
            .map_err(WriteError::from);
    };
    let row = &run.execution;
    let Some(group) = scope["groupId"].as_str().filter(|id| !id.is_empty()) else {
        return Ok(false);
    };
    if scope["projectId"] != row.cloud_project_id || inherited.is_some_and(|v| v != scope) {
        return Ok(false);
    }
    // A writer may already have a stale repeatable-read snapshot. Resolve
    // project coordination and execution permissions in a fresh session.
    pool.with_transaction(async |current| {
        let mysql = TransactionView::new(current, pool);
        let sql = format!(
            "SELECT metadata FROM loop_items WHERE id = {} AND resource_type = 'project'",
            lit(&row.cloud_project_id)
        );
        let project: Option<(Option<Json<Value>>,)> = mysql.fetch_optional(sql, ()).await?;
        let Some((Some(meta),)) = project else {
            return Ok(false);
        };
        if !binding_matches(
            &meta.0["projectCoordination"][group],
            scope,
            row.assigner_user_id,
        ) {
            return Ok(false);
        }
        let id = scope["deviceId"].as_str().unwrap_or_default();
        let device = resolve_owned_device_alias(&mysql, row.assigner_user_id, id).await?;
        if device.is_none_or(|d| runtime_device_id(&d) != id) {
            return Ok(false);
        }
        run.authorized(&mysql, redis, viewer).await
    })
    .await
    .map_err(WriteError::from)
}

fn answer_identity(claims: &Value, user: i32) -> Option<Manager> {
    let execution = claims["device_manager_execution_id"].as_i64()?;
    let batch = claims["subtask_id"].as_i64().filter(|v| *v >= 0)?;
    (claims["user_id"] == user
        && claims["project_group_execution"] == true
        && execution > 0
        && claims["task_id"] == 0)
        .then_some(Manager {
            execution,
            task: Some(0),
            batch: Some(batch),
        })
}

// The signed execution and this root are already locked by decision_trigger
// and the answer lookup. Reuse that result after the publication retry check.
pub(super) struct VerifiedAnswer {
    pub root: i64,
    pub waiting: bool,
    pub resumed_round: Option<String>,
}

// A signed reply may ask a follow-up, but cannot displace an unanswered
// question or reuse a turn already handed to a batch.
async fn require_answer_turn(
    tx: &mut MysqlTransactionService,
    board: &Board<'_>,
    dispatch: &CommentExecution,
    who: &Identity,
    signed: Manager,
) -> Result<VerifiedAnswer, WriteError> {
    let denied = || FastApiError::forbidden("The current manager answer is required");
    let row = &dispatch.execution;

    if !matches!(row.status.as_str(), "claimed" | "running")
        || !who.wait_for_reply
        || who.phase.is_some()
    {
        return Err(denied().into());
    }
    let issue = project_store::locked(tx, "task", &row.loop_item_id)
        .await?
        .ok_or_else(denied)?;
    let (comment, resumed_round) = signed
        .decision_trigger(
            tx,
            board,
            row,
            &issue,
            (&who.device_id, &who.task_id),
            (who.turn_id.as_deref().ok_or_else(denied)?, false),
        )
        .await?;
    let root = coordination_key(
        "issue_coordination",
        &[&row.cloud_project_id, &row.loop_item_id, &who.dispatch_id],
    );
    let answer: Option<(i64,i64)> = tx.fetch_optional(
        "SELECT id, CAST(JSON_CONTAINS_PATH(metadata,'one','$.pending_reply') AS SIGNED) FROM project_chat_messages WHERE message_id=? AND message_type='coordination'
         AND status='active' AND id < ?
         AND COALESCE(metadata->>'$.last_manager_turn','') <> ?
         AND (JSON_CONTAINS_PATH(metadata,'one','$.manager_answer')=0
              OR (metadata->'$.manager_answer.execution_id'=CAST(? AS SIGNED)
                  AND metadata->'$.manager_answer.comment_id'=CAST(? AS SIGNED)))
         AND (CAST(COALESCE(metadata->>'$.manager_reply_comment_id','0') AS SIGNED) < ?
              OR (metadata->'$.manager_reply_execution_id'=CAST(? AS SIGNED)
                  AND metadata->'$.manager_reply_comment_id'=CAST(? AS SIGNED)))
         AND IF(? = 0, CAST(COALESCE(metadata->>'$.investigation_comment_id','0') AS SIGNED) < ?,
                metadata->'$.manager_reply_execution_id'=CAST(? AS SIGNED)
                AND metadata->'$.manager_reply_comment_id'=CAST(? AS SIGNED))
         FOR UPDATE",
        (root,comment,who.turn_id.as_deref().ok_or_else(denied)?,signed.execution,comment,comment,signed.execution,comment,signed.batch.unwrap_or_default(),comment,signed.execution,comment),
    ).await?;
    let (root, waiting) = answer.ok_or_else(denied)?;
    Ok(VerifiedAnswer {
        root,
        waiting: waiting != 0,
        resumed_round,
    })
}

pub(super) async fn dispatch<'a>(
    lookup: ResourceLookup<'_>,
    auth: &AuthConfig,
    tx: &mut MysqlTransactionService,
    runs: &'a [CommentExecution],
    (who, header): (&Identity, Option<&str>),
    user: &UserRow,
    item: &Value,
) -> Result<(&'a CommentExecution, Option<VerifiedAnswer>), WriteError> {
    let denied = || FastApiError::forbidden("Collaboration execution is not owned by the caller");
    let dispatch = runs
        .iter()
        .find(|r| r.is_dispatch() && r.origin()["dispatch_id"] == who.dispatch_id)
        .ok_or_else(denied)?;
    let row = &dispatch.execution;
    check_snapshot(dispatch.origin(), item)?;
    let owner = i32::try_from(row.executor_owner_user_id).map_err(|_| denied())?;
    let reply_turn = who.wait_for_reply
        && who.turn_id.as_deref().is_some_and(|turn| {
            turn.strip_prefix(who.task_id.as_str())
                .is_some_and(|tail| tail.starts_with("-execution-"))
        });
    // A resumed reply carries a round hash even when the commenter owns the device.
    let signed = if who.wait_for_reply {
        header
            .and_then(extract_token_from_header)
            .and_then(|token| verify_mcp_task_token(auth, token).ok())
            .and_then(|(claims, _)| answer_identity(&claims, user.id))
    } else {
        None
    };
    let resumed = signed
        .as_ref()
        .is_some_and(|m| m.execution != row.id && m.batch.is_some_and(|id| id > 0));
    let answer = if owner != user.id || reply_turn || resumed {
        let project = row.cloud_project_id.parse().map_err(|_| denied())?;
        let board = Board {
            lookup,
            actor: user,
            project,
        };
        Some(
            Box::pin(require_answer_turn(
                tx,
                &board,
                dispatch,
                who,
                signed.ok_or_else(denied)?,
            ))
            .await?,
        )
    } else if !same_device(
        &TransactionView::new(tx, lookup.mysql),
        row.executor_owner_user_id,
        &row.runtime_device_id,
        &who.device_id,
    )
    .await?
    {
        return Err(denied().into());
    } else {
        None
    };
    if !authorized(lookup.mysql, lookup.redis, tx, dispatch, None, owner).await? {
        return Err(FastApiError::forbidden("Collaboration execution authority is revoked").into());
    }
    Ok((dispatch, answer))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_the_reply_actor_and_a_device_turn_can_continue_a_question() {
        let claims = json!({"user_id":7,"project_group_execution":true,"task_id":0,"subtask_id":0,"device_manager_execution_id":51});
        assert_eq!(answer_identity(&claims, 7).unwrap().execution, 51);
        assert!(answer_identity(&claims, 8).is_none());
        let mut resumed = claims.clone();
        resumed["subtask_id"] = json!(23);
        assert_eq!(answer_identity(&resumed, 7).unwrap().batch, Some(23));
        assert!(answer_identity(&resumed, 8).is_none());
        resumed["subtask_id"] = json!(-1);
        assert!(answer_identity(&resumed, 7).is_none());
        for key in [
            "project_group_execution",
            "task_id",
            "subtask_id",
            "device_manager_execution_id",
        ] {
            let mut missing = claims.clone();
            missing[key] = Value::Null;
            assert!(answer_identity(&missing, 7).is_none());
        }
    }
    #[test]
    fn snapshot_checks_assignment_generation_and_legacy_run() {
        let mut origin = json!({
            "dispatch_kind":"collaboration_group",
            "collaboration_group":{"id":42},
            "collaboration_group_id":"42",
            "run_id":"collaboration-group:g"
        });
        let item =
            json!({"collaboration_group":{"id":"42"},"collaboration_group_assignment_key":"g"});
        assert!(check_snapshot(&origin, &item).is_ok());
        origin["assignment_key"] = json!("older");
        assert!(check_snapshot(&origin, &item).is_err());
        origin["assignment_key"] = json!("g");
        origin["collaboration_group_id"] = json!("other");
        assert!(check_snapshot(&origin, &item).is_err());
    }
    #[test]
    fn revoked_or_replaced_coordination_cannot_publish() {
        let scope = json!({"deviceId":"d","userId":7,"generation":"r1"});
        let mut binding = scope.clone();
        binding["enabled"] = json!(true);
        assert!(binding_matches(&binding, &scope, 7));
        assert!(!binding_matches(&binding, &scope, 8));
        binding["generation"] = json!("r2");
        assert!(!binding_matches(&binding, &scope, 7));
        binding["generation"] = json!("r1");
        binding["enabled"] = json!(false);
        assert!(!binding_matches(&binding, &scope, 7));
    }
}
