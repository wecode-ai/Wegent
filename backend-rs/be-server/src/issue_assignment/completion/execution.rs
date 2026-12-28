// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Refresh a robot Run without creating a second assignment.
use super::*;
use crate::{
    background_jobs::project::{assignments, queue},
    cloud_projects::issue_creation::workflow,
};

pub(super) struct Refresh {
    cancellations: archive::Effects,
    queued: Option<i64>,
}

impl Refresh {
    pub(super) async fn publish(self, scan: &QueueScan) {
        self.cancellations.publish(scan).await;
        if let Some(id) = self.queued {
            crate::background_jobs::robot::wake_after_enqueue(&scan.queue, id).await;
        }
    }
}

pub(super) fn needs_refresh(
    agent: Option<&str>,
    request: &Request,
    previous: &str,
    project: &Value,
) -> bool {
    agent.is_some_and(|id| !id.is_empty())
        && (request.extra.get("execution_config").is_some()
            || wegent_project_scheduler::entered_processing(project, previous, &request.status))
}

pub(super) async fn refresh(
    tx: &mut MysqlTransactionService,
    scan: &QueueScan,
    id: &str,
    actor: i32,
) -> Result<Option<Refresh>, FastApiError> {
    let issue = store::get_on(&mut &mut *tx, "task", id)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::todo_not_found)?;
    let Some(agent) = store::get_on(&mut &mut *tx, "chat_agent", &issue.assignee_agent_id)
        .await
        .map_err(assignment_write_error)?
        .filter(|agent| {
            agent.status == "active" && agent.cloud_project_id == issue.cloud_project_id
        })
    else {
        return Ok(None);
    };
    let cancellations = archive::cancel_active(
        tx,
        scan,
        id,
        wegent_project_coordination::project_execution::stop_reason::RECONFIGURED,
    )
    .await
    .map_err(assignment_write_error)?;
    let mut effects = Refresh {
        cancellations,
        queued: None,
    };
    if issue.status == "completed" {
        return Ok(Some(effects));
    }
    let snapshot = &issue.metadata.0["execution_config"];
    let fallback;
    let config = if snapshot.is_object() {
        snapshot
    } else {
        fallback = workflow::robot_config(
            tx,
            scan.queue.resource_lookup(),
            &scan.queue.erp,
            &issue.cloud_project_id,
            &agent.id,
            actor,
        )
        .await
        .map_err(assignment_write_error)??;
        &fallback
    };
    let subject = if agent.created_by_user_id == 0 {
        i64::from(actor)
    } else {
        agent.created_by_user_id
    };
    let context = workflow::execution_context(config, subject);
    let admission = match Box::pin(assignments::agent_admission(
        scan.queue.resource_lookup(),
        &scan.queue.erp,
        &issue,
        &agent,
        i64::from(actor),
        context,
        "",
        None,
    ))
    .await
    {
        Ok(plan) => plan,
        Err(error) => {
            return Err(
                runner::routing_error(tx, scan.queue.resource_lookup(), actor, error)
                    .await
                    .map_err(assignment_write_error)?,
            );
        }
    };
    let execution = queue::enqueue_intent_on(
        tx,
        &issue,
        None,
        queue::IntentScope::Reusable(&format!("project_robot:{}", issue.id)),
        &admission,
    )
    .await
    .map_err(assignment_write_error)?;
    effects.queued = (execution.status == "queued").then_some(execution.id);
    Ok(Some(effects))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assigned_robot_restarts_only_on_entering_processing_or_configuration_change() {
        let patch = |status: &str| {
            Request::parse_patch(&json!({"version":1,"status":status}))
                .unwrap()
                .unwrap()
        };
        let board = json!({});
        let agent = Some("robot");
        let start = patch("in_progress");
        assert!(!needs_refresh(agent, &patch("inbox"), "completed", &board));
        assert!(needs_refresh(agent, &start, "inbox", &board));
        assert!(!needs_refresh(None, &start, "inbox", &board));
        assert!(!needs_refresh(agent, &start, "pending", &board));
        let custom = json!({"board_config":{"processing_start_status_id":"in_progress"}});
        assert!(needs_refresh(agent, &start, "pending", &custom));
        let mut updated = start;
        updated.extra["execution_config"] = json!({});
        assert!(needs_refresh(agent, &updated, "in_progress", &board));
    }
}
