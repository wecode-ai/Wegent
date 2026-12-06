use serde_json::{json, Value};

/// A pending receipt or an ambiguous RPC outcome cannot reopen an Issue reply.
pub fn issue_reply_explicitly_refused(response: &Value) -> bool {
    response["pending"] != true
        && response["accepted"] != true
        && (response["accepted"] == false || response["success"] == false)
}

/// Acknowledgements can only change the reply they identify.
pub fn answering_issue_reply<'a>(
    metadata: &'a mut Value,
    request_id: &str,
    message_id: &str,
) -> Option<&'a mut Value> {
    metadata
        .get_mut("human_requests")?
        .as_array_mut()?
        .iter_mut()
        .find(|request| {
            request["id"].as_str() == Some(request_id)
                && request["status"] == "answering"
                && request["answer_message_id"].as_str() == Some(message_id)
        })
}

/// Reopen the current reply after explicit rejection. A replay is a no-op.
pub fn reject_issue_reply(
    metadata: &mut Value,
    request_id: &str,
    message_id: &str,
    timestamp: &str,
) -> bool {
    let Some(target) = answering_issue_reply(metadata, request_id, message_id) else {
        return false;
    };
    target["status"] = json!("pending");
    target["answer_message_id"] = Value::Null;
    target["delivery_error"] = json!("rejected");
    target["version"] = json!(target["version"].as_i64().unwrap_or(1) + 1);
    target["updated_at"] = json!(timestamp);
    let event = json!({"type":"delivery_rejected","at":timestamp,"message_id":message_id});
    if let Some(events) = target["events"].as_array_mut() {
        events.push(event);
    } else {
        target["events"] = json!([event]);
    }
    true
}

/// SQL projections for choosing an original activity from the same reply thread.
pub struct ReplyActivityColumns<'a> {
    pub guidance: &'a str,
    pub answer_receipt: &'a str,
    pub runtime_device: &'a str,
    pub runtime_task: &'a str,
    pub human_reply: &'a str,
    pub reply_device: &'a str,
    pub reply_task: &'a str,
    pub reply_to: &'a str,
}

/// Prefer the addressed activity, then the latest eligible activity in the thread.
pub fn reply_activity_selection_sql(columns: ReplyActivityColumns<'_>) -> String {
    let ReplyActivityColumns {
        guidance,
        answer_receipt,
        runtime_device,
        runtime_task,
        human_reply,
        reply_device,
        reply_task,
        reply_to,
    } = columns;
    format!(
        "AND COALESCE({guidance}, 'false') NOT IN ('true', '1')
         AND ({human_reply} = FALSE OR NOT ({answer_receipt})
              OR (COALESCE({runtime_device}, '') <> '' AND status <> 'failed'))
         ORDER BY CASE WHEN {runtime_device}={reply_device} AND {runtime_task}={reply_task} THEN 1 ELSE 0 END DESC,
                  (message_id={reply_to}) DESC, id DESC LIMIT 1"
    )
}

/// The persisted Issue supplies the reply address for candidate ordering.
pub fn issue_reply_address<'a>(
    metadata: &'a Value,
    request_id: &str,
) -> Option<(&'a str, &'a str)> {
    let request = metadata
        .get("human_requests")?
        .as_array()?
        .iter()
        .find(|request| request["id"].as_str() == Some(request_id))?;
    request["runtime_device_id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .zip(
            request["runtime_task_id"]
                .as_str()
                .filter(|id| !id.is_empty()),
        )
}

/// Group references include its working lead, members and stage assignees.
pub fn group_references_agent(group: &Value, agent_id: &str, source_team_id: Option<i64>) -> bool {
    let source_id = source_team_id.filter(|id| *id > 0).map(|id| id.to_string());
    group_agent_ids(group).any(|id| id == agent_id || source_id.as_deref() == Some(id))
}

/// Canonical Agent references used by group validation and deletion guards.
pub fn group_agent_ids(group: &Value) -> impl Iterator<Item = &str> {
    std::iter::once(&group["leader"])
        .chain(group["members"].as_array().into_iter().flatten())
        .chain(
            group["stages"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|stage| &stage["assignee"]),
        )
        .filter(|member| member["kind"] == "agent")
        .filter_map(|member| member["id"].as_str())
}

pub fn is_managed_project_agent(name: &str) -> bool {
    matches!(name, "current-device-agent" | "current-device-assistant")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_pending_or_ambiguous_reply_receipt_is_not_a_refusal() {
        for receipt in [
            json!({}),
            json!({"success":true}),
            json!({"accepted":true}),
            json!({"accepted":false,"pending":true}),
        ] {
            assert!(!issue_reply_explicitly_refused(&receipt));
        }
        for receipt in [json!({"success":false}), json!({"accepted":false})] {
            assert!(issue_reply_explicitly_refused(&receipt));
        }
    }

    #[test]
    fn an_explicit_rejection_reopens_only_its_current_reply() {
        let mut metadata = json!({"human_requests":[{
            "id":"question", "status":"answering", "answer_message_id":"first",
            "version":3, "events":[{"type":"answer_started"}]
        }]});
        assert!(reject_issue_reply(
            &mut metadata,
            "question",
            "first",
            "now"
        ));
        let pending = metadata.clone();
        let question = &pending["human_requests"][0];
        assert_eq!(question["status"], "pending");
        assert!(question["answer_message_id"].is_null());
        assert_eq!(question["delivery_error"], "rejected");
        assert_eq!(question["version"], 4);
        assert_eq!(question["events"][1]["message_id"], "first");
        assert!(!reject_issue_reply(
            &mut metadata,
            "question",
            "first",
            "duplicate"
        ));
        assert_eq!(metadata, pending);

        metadata["human_requests"][0]["status"] = json!("answering");
        metadata["human_requests"][0]["answer_message_id"] = json!("second");
        let new_reply = metadata.clone();
        assert!(!reject_issue_reply(
            &mut metadata,
            "question",
            "first",
            "late"
        ));
        assert_eq!(metadata, new_reply);
    }

    #[test]
    fn shared_source_references_also_protect_the_project_definition() {
        let group = json!({"members":[{"kind":"agent","id":"4001"}]});
        assert!(group_references_agent(&group, "project-agent", Some(4001)));
        assert!(!group_references_agent(&group, "project-agent", Some(4002)));
        assert!(!group_references_agent(
            &json!({"leader":{"kind":"human","id":"4001"}}),
            "project-agent",
            Some(4001)
        ));
    }

    #[test]
    fn references_cover_leaders_members_and_stages_without_matching_humans() {
        for group in [
            json!({"leader":{"kind":"agent","id":"a"}}),
            json!({"members":[{"kind":"agent","id":"a"}]}),
            json!({"stages":[{"assignee":{"kind":"agent","id":"a"}}]}),
        ] {
            assert!(group_references_agent(&group, "a", None));
            assert!(!group_references_agent(&group, "b", None));
        }
        assert!(!group_references_agent(
            &json!({"members":[{"kind":"human","id":"a"}]}),
            "a",
            None
        ));
    }
}
