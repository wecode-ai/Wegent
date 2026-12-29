// SPDX-License-Identifier: Apache-2.0

//! A new discussion has no reply anchor. Resolve the active dispatch under
//! the Issue lock and never infer a role from the selected agent alone.
use super::*;
use wegent_project_coordination::project_group_access::{coordination_key, current_dispatch_id};

pub(super) struct Session {
    pub row: model::Execution,
    pub root_id: i64,
    pub intent: Value,
    pub task: String,
}

pub(super) async fn active(
    tx: &mut brz_mysql::MysqlTransactionService,
    issue: &store::Node,
    target: &str,
) -> Result<Option<Session>, MysqlError> {
    let metadata = &issue.metadata.0;
    let Some(dispatch) = current_dispatch_id(metadata) else {
        return Ok(None);
    };
    let key = metadata["collaboration_group_assignment_key"]
        .as_str()
        .unwrap_or_default();
    // Each branch is a single seek on (execution_scope, status, id).
    let manual = groups::manual_scope(&issue.id, key);
    let automated = format!("project_robot:{}", issue.id);
    let row: Option<model::Execution> = tx.fetch_optional(format!(
        "SELECT {} FROM loop_item_executions WHERE cloud_project_id=? AND loop_item_id=?
         AND id=(SELECT MAX(id) FROM (
          (SELECT id FROM loop_item_executions WHERE execution_scope=? AND status='running' ORDER BY id DESC LIMIT 1)
          UNION ALL (SELECT id FROM loop_item_executions WHERE execution_scope=? AND status='claimed' ORDER BY id DESC LIMIT 1)
          UNION ALL (SELECT id FROM loop_item_executions WHERE execution_scope=? AND status='running' ORDER BY id DESC LIMIT 1)
          UNION ALL (SELECT id FROM loop_item_executions WHERE execution_scope=? AND status='claimed' ORDER BY id DESC LIMIT 1)
         ) candidates) AND status IN ('running','claimed') FOR UPDATE", model::COLUMNS),
         (issue.cloud_project_id.as_str(),issue.id.as_str(),manual.as_str(),manual.as_str(),automated.as_str(),automated.as_str())).await?;
    let Some(row) = row else { return Ok(None) };
    let intent = row.intent();
    let origin = &intent["origin_context"];
    if wegent_project_coordination::project_execution::runtime_selection(&intent)["executor_kind"]
        != "collaboration_group_dispatch"
        || row.execution_environment == "wegent"
        || row.runtime_device_id.is_empty()
        || row.runtime_task_id.is_empty()
        || !matches_target(metadata, origin, &row.agent_id, target)
    {
        return Ok(None);
    }
    let root = coordination_key(
        "issue_coordination",
        &[&issue.cloud_project_id, &issue.id, &dispatch],
    );
    let active: Option<(i64,)> = tx.fetch_optional(
        "SELECT id FROM project_chat_messages WHERE message_id=? AND message_type='coordination'
         AND status='active' AND metadata->>'$.project_id'=? AND metadata->>'$.issue_id'=?
         AND metadata->>'$.assignment_key'=? FOR UPDATE",
        (root,issue.cloud_project_id.as_str(),issue.id.as_str(),key)).await?;
    Ok(active.map(|(root_id,)| Session {
        root_id,
        task: row.conversation_id_for(&intent),
        row,
        intent,
    }))
}

fn matches_target(metadata: &Value, origin: &Value, leader: &str, target: &str) -> bool {
    !leader.is_empty()
        && (target.is_empty() || target == leader)
        && origin["dispatch_protocol_version"] == 2
        && origin["dispatch_role"] == "manager"
        && origin["manager_agent_id"] == leader
        && groups::current_dispatch(metadata, origin)
}

#[test]
fn only_current_leader_can_resume_from_root_comment() {
    let mut issue =
        json!({"collaboration_group":{"id":"42"},"collaboration_group_assignment_key":"a"});
    let origin = json!({"dispatch_protocol_version":2,"dispatch_kind":"collaboration_group","dispatch_id":"collaboration-group:42:a","collaboration_group":{"id":"42"},"assignment_key":"a","collaboration_group_id":"42","manager_agent_id":"7","dispatch_role":"manager"});
    assert!(matches_target(&issue, &origin, "7", ""));
    assert!(matches_target(&issue, &origin, "7", "7"));
    assert!(!matches_target(&issue, &origin, "7", "8"));
    assert!(!matches_target(&issue, &origin, "8", "8"));
    issue["collaboration_group_assignment_key"] = json!("b");
    assert!(!matches_target(&issue, &origin, "7", "7"));
}
