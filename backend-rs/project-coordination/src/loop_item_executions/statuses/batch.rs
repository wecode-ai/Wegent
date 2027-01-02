// SPDX-License-Identifier: Apache-2.0

use super::*;

/// Read the work referenced by the accepted batch. Issue details only need status,
/// so they never fetch the delivery markdown or expose a member's private result.
pub(crate) async fn assignment_progress<M: Mysql>(
    mysql: &M,
    project: &str,
    issue: &str,
    batch: &str,
) -> MysqlResult<(bool, Vec<Value>, Vec<Value>)> {
    batch_progress(mysql, project, issue, batch, BatchView::Details).await
}

/// Collect terminal assignment evidence for the authorized manager's next turn.
pub async fn manager_round_outcomes<M: Mysql>(
    mysql: &M,
    project: &str,
    issue: &str,
    batch: &str,
) -> MysqlResult<(bool, Vec<Value>)> {
    let (waiting, outcomes, _) =
        batch_progress(mysql, project, issue, batch, BatchView::Outcomes).await?;
    Ok((waiting, outcomes))
}

#[derive(PartialEq)]
enum BatchView {
    Waiting,
    Details,
    Outcomes,
}

/// The managed runner only needs the barrier, not private results or public questions.
pub async fn manager_round_waiting<M: Mysql>(
    mysql: &M,
    project: &str,
    issue: &str,
    batch: &str,
) -> MysqlResult<bool> {
    let (waiting, ..) = batch_progress(mysql, project, issue, batch, BatchView::Waiting).await?;
    Ok(waiting)
}

async fn batch_progress<M: Mysql>(
    mysql: &M,
    project: &str,
    issue: &str,
    batch: &str,
    view: BatchView,
) -> MysqlResult<(bool, Vec<Value>, Vec<Value>)> {
    let snapshot::Snapshot { entries, agents } =
        snapshot::Snapshot::read(mysql, project, issue, batch, view == BatchView::Details).await?;
    let humans = human_progress(mysql, project, issue, &entries).await?;
    let mut progress = Vec::new();
    let mut questions = Vec::new();
    let mut waiting = entries.is_empty();
    for mut entry in entries {
        let agent = current_execution(&entry);
        let human = entry["human_assignment_id"]
            .as_str()
            .filter(|_| agent.is_none());
        let (status, execution) = if let Some(id) = agent {
            match agents.get(&id) {
                Some((latest, status)) => (status.as_str(), Some(*latest)),
                None => ("unavailable", Some(id)),
            }
        } else if let Some(id) = human {
            let status = match humans.get(id) {
                Some(Some(_)) => "completed",
                Some(None) => "running",
                None => "queued",
            };
            (status, None)
        } else {
            (entry["status"].as_str().unwrap_or("unavailable"), None)
        };
        waiting |= !terminal(status);
        if view == BatchView::Waiting {
            if waiting {
                break;
            }
            continue;
        }
        let assignee = entry.get("assignee_id").filter(|id| !id.is_null());
        let mut item = json!({
            "assignmentId":entry["assignment_id"], "assigneeType":entry["assignee_type"],
            "assigneeId":assignee.map(|id| id.as_str().map(str::to_owned).unwrap_or_else(|| id.to_string())).unwrap_or_default(),
            "status":status
        });
        if let Some(id) = execution {
            item["executionId"] = json!(id);
        } else if let Some(id) = human {
            item["humanAssignmentId"] = json!(id);
            if view == BatchView::Outcomes
                && let Some(Some(delivery)) = humans.get(id)
            {
                item["deliveryId"] = json!(delivery);
            }
        }
        if view == BatchView::Details && entry["workflow_stage_id"].is_string() {
            item["workflowStageId"] = entry["workflow_stage_id"].take();
        }
        if view == BatchView::Details && entry["member_question"].is_object() {
            questions.push(entry["member_question"].take());
        }
        progress.push(item);
    }
    if view == BatchView::Outcomes && !waiting {
        let results = snapshot::evidence(
            mysql,
            project,
            issue,
            agents.values().map(|(latest, _)| *latest),
        )
        .await?;
        for item in &mut progress {
            if let Some(id) = item["executionId"].as_i64()
                && let Some(evidence) = results.get(&id)
            {
                item["result"] = evidence["result"].clone();
                item["error"] = evidence["error"].clone();
            }
        }
    }
    Ok((waiting, progress, questions))
}
