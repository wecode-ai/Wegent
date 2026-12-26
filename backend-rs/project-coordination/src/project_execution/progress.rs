// SPDX-License-Identifier: Apache-2.0

//! Evidence of real output for the no-output watchdog.
use super::Execution;
use crate::sql_support::StatementArg;
use serde_json::Value;

pub fn output_probe(row: &Execution, args: &mut Vec<StatementArg>) -> Option<String> {
    let intent = row.intent();
    if has_public_output(&intent, row.id)
        || (row.agent_id.is_empty()
            && (row.runtime_device_id.is_empty() || row.runtime_task_id.is_empty()))
    {
        return None;
    }
    let trigger = intent["origin_context"]["comment_trigger_message_id"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    let extra = if trigger.is_empty() {
        ""
    } else {
        args.push(StatementArg::Str(trigger));
        "project_chat_messages.trigger_message_id=? AND "
    };
    let identity = if !row.runtime_device_id.is_empty() && !row.runtime_task_id.is_empty() {
        args.push(StatementArg::Str(row.runtime_device_id.clone()));
        args.push(StatementArg::Str(row.conversation_id_for(&intent)));
        "project_chat_messages.runtime_device_id=? AND project_chat_messages.runtime_task_id=?"
    } else {
        args.push(StatementArg::Str(row.loop_item_id.clone()));
        args.push(StatementArg::Str(row.agent_id.clone()));
        "project_chat_messages.task_id=? AND project_chat_messages.agent_id=?"
    };
    // A manager waiting for members has already delivered a structured batch.
    // Its assignment card deliberately has no text. Match the current dispatch
    // as well as the session so an older assignment cannot keep it alive.
    let assignment = if let Some(dispatch) = manager_dispatch(&intent) {
        args.push(StatementArg::Str(dispatch.to_owned()));
        " OR (JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.activity_type'))='manager_assignment' \
         AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.dispatch_id'))=? \
         AND JSON_LENGTH(JSON_EXTRACT(metadata,'$.dispatch_assignments'))>0)"
    } else {
        ""
    };
    // Public questions intentionally have no runtime binding. Only the live
    // dispatch's own question counts while waiting and during answer handoff.
    let waiting = if let Some(dispatch) = manager_dispatch(&intent)
        && intent["runtime_selection"]["executor_kind"] == "collaboration_group_dispatch"
    {
        args.push(StatementArg::Str(
            crate::project_group_access::coordination_key(
                "issue_coordination",
                &[&row.cloud_project_id, &row.loop_item_id, dispatch],
            ),
        ));
        format!(
            " OR EXISTS (SELECT 1 FROM project_chat_messages WHERE message_id=? \
            AND message_type='coordination' AND status='active' \
            AND (metadata->'$.pending_reply.execution_id'=CAST({0} AS SIGNED) OR \
                 (metadata->'$.manager_answer.question.execution_id'=CAST({0} AS SIGNED) \
                  AND EXISTS (SELECT 1 FROM loop_item_executions a \
                    WHERE a.id=CAST(project_chat_messages.metadata->>'$.manager_answer.execution_id' AS SIGNED) \
                    AND a.status IN ('queued','claimed','running','waiting_runtime','pending_approval')))))",
            row.id
        )
    } else {
        String::new()
    };
    Some(format!(
        "SELECT {} AS execution_id WHERE EXISTS (SELECT 1 FROM project_chat_messages WHERE {extra}{identity} \
         AND project_chat_messages.sender_type='agent' AND (project_chat_messages.deleted_at IS NULL \
         OR project_chat_messages.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND (length(trim(project_chat_messages.content)) > 0{assignment})){waiting}",
        row.id
    ))
}

fn manager_dispatch(intent: &serde_json::Value) -> Option<&str> {
    let origin = &intent["origin_context"];
    origin["dispatch_id"]
        .as_str()
        .filter(|id| !id.is_empty() && origin["dispatch_role"] == "manager")
}

fn has_public_output(intent: &serde_json::Value, id: i64) -> bool {
    intent["origin_context"]["dispatch_role"] == "member"
        && intent["origin_context"]["public_output_execution_id"].as_i64() == Some(id)
}

pub fn member_output(meta: &Value, body: &str) -> Option<i64> {
    if body.trim().is_empty() || meta["collaboration_turn_start"] == true {
        return None;
    }
    meta["collaboration_member_execution_id"]
        .as_i64()
        .filter(|id| *id > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn retries_do_not_inherit_progress_from_a_previous_execution() {
        let mut intent = json!({"origin_context":{"dispatch_role":"member"}});
        assert!(!has_public_output(&intent, 665));
        intent["origin_context"]["public_output_execution_id"] = json!(665);
        assert!(has_public_output(&intent, 665));
        assert!(!has_public_output(&intent, 666));
        intent["origin_context"]["dispatch_role"] = json!("manager");
        assert!(!has_public_output(&intent, 665));
        assert_eq!(manager_dispatch(&intent), None);
        intent["origin_context"]["dispatch_id"] = json!("this-dispatch");
        assert_eq!(manager_dispatch(&intent), Some("this-dispatch"));
        intent["origin_context"]["dispatch_role"] = json!("member");
        assert_eq!(manager_dispatch(&intent), None);
    }

    #[test]
    fn only_bound_member_output_counts_as_progress() {
        let mut meta = json!({"collaboration_member_execution_id":665});
        assert_eq!(member_output(&meta, "verified"), Some(665));
        assert_eq!(member_output(&meta, "  "), None);
        assert_eq!(member_output(&json!({"dispatch_id":"d"}), "verified"), None);
        meta["collaboration_turn_start"] = json!(true);
        assert_eq!(member_output(&meta, "started"), None);
    }
}
