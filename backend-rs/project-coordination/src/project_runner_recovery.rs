//! Explicit recovery of rejected assignments, without moving live work.

use crate::{
    project_authority as authority,
    project_execution::{COLUMNS, Execution},
    project_store::{self as store, Node},
};
use anyhow::{Context, Result};
use brz_mysql::MysqlExecutor;

pub fn original_session(execution: &Execution) -> bool {
    !execution.runtime_device_id.is_empty()
        && execution.intent()["runtime_request"]["newSession"] == false
}

pub async fn session_matches_on(
    query: &mut impl MysqlExecutor,
    execution: &Execution,
    device_id: i64,
) -> Result<bool> {
    if !original_session(execution) {
        return Ok(true);
    }
    let source = wegent_device_identity::resolve_owned_device_alias_on(
        query,
        execution.executor_owner_user_id,
        &execution.runtime_device_id,
    )
    .await?;
    Ok(source.is_some_and(|device| device.id == device_id))
}

pub async fn available_on(
    query: &mut impl MysqlExecutor,
    issue: &str,
    exclude: i64,
) -> Result<bool> {
    let rows: Vec<Execution> = query.fetch_all(
        format!("SELECT {COLUMNS} FROM loop_item_executions WHERE loop_item_id=? AND id<>? AND status IN ('queued','pending_approval','claimed','running','cancel_requested') FOR UPDATE"),
        (issue, exclude),
    ).await?;
    Ok(rows.iter().all(Execution::assignment_pending))
}

pub async fn revalidate_on(
    query: &mut impl MysqlExecutor,
    issue: &Node,
    selection: &serde_json::Value,
    exclude: i64,
) -> Result<bool> {
    let route = &selection["runner_routing"];
    let Some(expected) = route["recovery_from_environment_id"].as_str() else {
        return Ok(true);
    };
    let locked: Option<Node> = query.fetch_optional(
        format!("SELECT {} FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='task' AND {} FOR UPDATE", store::COLUMNS, store::LIVE),
        (issue.id.as_str(), issue.cloud_project_id.as_str()),
    ).await?;
    let Some(locked) = locked else {
        return Ok(false);
    };
    let binding = issue_binding(&locked.metadata.0)?;
    if route["execution_policy"]["mode"] == "fixed"
        && binding
            .as_deref()
            .is_some_and(|bound| route["execution_policy"]["environment_id"] == bound)
    {
        return Ok(true);
    }
    if binding.as_deref() != Some(expected) {
        return Ok(false);
    }
    available_on(query, &issue.id, exclude).await
}

pub async fn permits_on(
    query: &mut impl MysqlExecutor,
    execution: &Execution,
    bound: &str,
) -> Result<bool> {
    let context = execution.context();
    // Manual group dispatches also have internal run IDs.
    let manual_group = context["dispatch_kind"] == "collaboration_group"
        && context["assignment_key"].as_str().is_some_and(|key| {
            !key.is_empty()
                && execution.automation_run_id == format!("collaboration-group:{key}")
                && context["run_id"] == format!("collaboration-group:{key}")
        });
    if execution.automatic() && !manual_group
        || execution.selection()["runner_routing"]["recovery_from_environment_id"] != bound
    {
        return Ok(false);
    }
    available_on(query, &execution.loop_item_id, execution.id).await
}

/// Only a successful Agent claim establishes Issue affinity. Personal task links
/// and legacy history conflict flags describe activity, not a claim.
pub fn issue_binding(metadata: &serde_json::Value) -> Result<Option<String>> {
    let binding = &metadata["runner_binding"];
    if binding.is_null() {
        return Ok(None);
    }
    let id = authority::integer(&binding["environment_id"])
        .filter(|id| *id > 0)
        .context("ISSUE_RUNNER_CONFIGURATION_REQUIRED: Invalid Issue runner binding")?;
    Ok(Some(id.to_string()))
}
