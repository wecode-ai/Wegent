// SPDX-License-Identifier: Apache-2.0

//! Bind an Issue reply to its active dispatch, including renewed coordination grants.
use super::super::{repository::mysql_literal as lit, write::WriteError};
use super::{Identity, conflict};
use crate::{http_compat::FastApiError, state::AppState};
use brz_mysql::{Json, Mysql, MysqlTransactionService};
use serde_json::Value;
use wegent_device_identity::{
    owned_device_identity_ids, resolve_owned_device_alias, runtime_device_id,
};
use wegent_project_coordination::loop_item_executions::{CommentExecution, TransactionView};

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
    state: &AppState,
    tx: &mut MysqlTransactionService,
    run: &CommentExecution,
    parent: Option<&CommentExecution>,
    viewer: i32,
) -> Result<bool, WriteError> {
    let inherited = parent.and_then(|p| p.origin().get("project_coordination"));
    let Some(scope) = run.origin().get("project_coordination").or(inherited) else {
        return run
            .authorized(
                &TransactionView::new(tx, &state.mysql),
                state.redis.as_ref(),
                viewer,
            )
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
    state
        .mysql
        .with_transaction(async |current| {
            let mysql = TransactionView::new(current, &state.mysql);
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
            run.authorized(&mysql, state.redis.as_ref(), viewer).await
        })
        .await
        .map_err(WriteError::from)
}

pub(super) async fn dispatch<'a>(
    state: &AppState,
    tx: &mut MysqlTransactionService,
    runs: &'a [CommentExecution],
    who: &Identity,
    viewer: i32,
    item: &Value,
) -> Result<&'a CommentExecution, WriteError> {
    let denied = || FastApiError::forbidden("Collaboration execution is not owned by the caller");
    let dispatch = runs
        .iter()
        .find(|r| r.is_dispatch() && r.origin()["dispatch_id"] == who.dispatch_id)
        .ok_or_else(denied)?;
    let row = &dispatch.execution;
    if row.executor_owner_user_id != i64::from(viewer)
        || !same_device(
            &TransactionView::new(tx, &state.mysql),
            row.executor_owner_user_id,
            &row.runtime_device_id,
            &who.device_id,
        )
        .await?
    {
        return Err(denied().into());
    }
    check_snapshot(dispatch.origin(), item)?;
    if !authorized(state, tx, dispatch, None, viewer).await? {
        return Err(FastApiError::forbidden("Collaboration execution authority is revoked").into());
    }
    Ok(dispatch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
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
