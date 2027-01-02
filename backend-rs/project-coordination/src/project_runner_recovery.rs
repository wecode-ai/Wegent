//! Explicit recovery of rejected assignments, without moving live work.

use crate::{
    project_authority as authority,
    project_execution::{COLUMNS, Execution},
    project_store::{self as store, Node},
};
use anyhow::{Context, Result};
use brz_mysql::MysqlExecutor;

/// The runner of a fixed v2 assignment is pinned when its authorized plan
/// is admitted. A member never changes the manager's Issue or session binding.
pub struct Assignment<'a> {
    pub project: &'a str,
    pub issue: &'a str,
    pub agent: &'a str,
    pub actor: i64,
    pub origin: &'a serde_json::Value,
}

impl Assignment<'_> {
    /// Called only for a validated group plan, under the Issue lock.
    pub fn pin(&self, issue: &Node, route: &serde_json::Value) -> Result<serde_json::Value> {
        anyhow::ensure!(
            self.issue == issue.id
                && self.project == issue.cloud_project_id
                && crate::project_group_access::current_dispatch(&issue.metadata.0, self.origin),
            "Collaboration dispatch is no longer current"
        );
        let parent = issue_binding(&issue.metadata.0)?;
        let pin = serde_json::json!({
            "project": self.project, "issue": self.issue, "agent": self.agent, "actor": self.actor,
            "dispatch": self.origin["dispatch_id"], "round": self.origin["coordination_round_id"],
            "assignment": self.origin["assignment_id"], "issue_environment_id": parent,
            "environment_id": authority::integer(&route["execution_policy"]["environment_id"]).map(|id|id.to_string())
        });
        self.require_pin(&pin, route, parent.as_deref())?;
        Ok(pin)
    }

    fn require_pin<'a>(
        &self,
        pin: &'a serde_json::Value,
        route: &serde_json::Value,
        parent: Option<&str>,
    ) -> Result<&'a str> {
        let target = pin["environment_id"]
            .as_str()
            .filter(|v| v.parse::<i64>().is_ok_and(|id| id > 0))
            .context("Invalid assignment runner")?;
        anyhow::ensure!(
            self.origin["dispatch_protocol_version"] == 2
                && self.origin["dispatch_kind"] == "collaboration_group"
                && self.origin["dispatch_role"] == "member"
                && self.origin["dispatch_task_id"] == self.issue
                && pin["project"] == self.project
                && pin["issue"] == self.issue
                && pin["agent"] == self.agent
                && !self.agent.is_empty()
                && pin["actor"] == self.actor
                && self.actor > 0
                && match parent {
                    Some(id) => pin["issue_environment_id"] == id,
                    None => pin
                        .get("issue_environment_id")
                        .is_some_and(serde_json::Value::is_null),
                }
                && pin["dispatch"] == self.origin["dispatch_id"]
                && pin["round"] == self.origin["coordination_round_id"]
                && pin["assignment"] == self.origin["assignment_id"]
                && ["dispatch", "round", "assignment"]
                    .iter()
                    .all(|field| pin[*field].as_str().is_some_and(|v| !v.is_empty()))
                && route["execution_policy"]["mode"] == "fixed"
                && authority::integer(&route["execution_policy"]["environment_id"])
                    == target.parse::<i64>().ok()
                && route["source"] == "fixed"
                && route["recovery_from_environment_id"].is_null(),
            "Assignment runner no longer matches the admitted plan"
        );
        Ok(target)
    }

    /// Both the queue and the locked claim must satisfy the same binding.
    /// An invalid assignment cannot fall back to the manager's environment.
    pub fn binding<'a>(
        &self,
        selection: &'a serde_json::Value,
        parent: Option<&'a str>,
    ) -> Result<Option<&'a str>> {
        match selection.get("assignment_runner") {
            Some(pin) => self
                .require_pin(pin, &selection["runner_routing"], parent)
                .map(Some),
            None => Ok(parent),
        }
    }
}

pub fn execution_binding<'a>(
    execution: &Execution,
    intent: &'a serde_json::Value,
    parent: Option<&'a str>,
) -> Result<Option<&'a str>> {
    Assignment {
        project: &execution.cloud_project_id,
        issue: &execution.loop_item_id,
        actor: execution.assigner_user_id,
        agent: &execution.agent_id,
        origin: &intent["origin_context"],
    }
    .binding(crate::project_execution::runtime_selection(intent), parent)
}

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
