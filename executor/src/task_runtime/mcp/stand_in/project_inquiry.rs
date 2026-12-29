//! A collaboration task may ask one contact without acquiring a personal assistant identity.
use super::*;

impl StandInMcpIdentity {
    pub(crate) fn is_project_inquiry(&self) -> bool {
        self.project
            .as_ref()
            .is_some_and(|p| p["kind"] == "project_inquiry")
    }

    pub(crate) fn inquiry_project_role(origin: &Value) -> Option<String> {
        if !matches!(
            origin["type"].as_str(),
            Some("issue_dispatch" | "board_task" | "board_comment" | "project_automation")
        ) || !matches!(origin["dispatchRole"].as_str(), Some("manager" | "member"))
            || origin["initiatedBy"] == "stand_in"
            || !origin["standInId"].is_null()
            || matches!(
                origin["projectStore"].as_str(),
                Some("local" | "independent")
            )
        {
            return None;
        }
        let id = |key: &str| origin[key].as_str().filter(|s| !s.trim().is_empty());
        let binding = json!([
            id("cloudProjectId")?,
            id("loopItemId")?,
            id("dispatchId")?,
            origin["dispatchRole"],
            origin
                .get("assignmentId")
                .or_else(|| origin.get("assignment_id")),
            origin
                .get("coordinationRoundId")
                .or_else(|| origin.get("coordination_round_id")),
            origin["executionId"],
            origin["managerAgentId"]
        ]);
        Some(format!(
            "project-inquiry:{}",
            batch_fingerprint(&binding.to_string())
        ))
    }

    pub(crate) fn permits_project_inquiry(name: &str) -> bool {
        matches!(
            name,
            "find_dingtalk_inquiry_targets"
                | "ask_dingtalk"
                | "list_dingtalk_inquiries"
                | "close_dingtalk_inquiry"
        )
    }
}

pub(super) fn identity(request: &ExecutionRequest) -> Option<StandInMcpIdentity> {
    let origin = request.extra.get("origin")?;
    let role = StandInMcpIdentity::inquiry_project_role(origin)?;
    let grant = space_context_grant(request).ok()??;
    let address = |key: &str| {
        request
            .extra
            .get(key)?
            .as_str()
            .filter(|s| !s.trim().is_empty())
    };
    let command = address("runtime_command_id")?;
    if grant.space_id.as_deref() != origin["cloudProjectId"].as_str()
        || grant.item_id.as_deref() != origin["loopItemId"].as_str()
        || grant.dispatch_id.as_deref() != origin["dispatchId"].as_str()
    {
        return None;
    }
    Some(StandInMcpIdentity {
        task_id: address("runtimeLocalTaskId")?.to_owned(),
        device: address("runtimeDeviceId")?.to_owned(),
        user: request
            .extra
            .get("user_id")?
            .as_i64()
            .filter(|id| *id > 0)?,
        role: Some(role),
        project: Some(json!({"kind":"project_inquiry","command":command})),
        ask_before_act: true,
        work: None,
        coordinator_batch: None,
        review: false,
        memory_review: false,
        readonly_worker: false,
    })
}

pub(super) fn tools() -> Vec<Value> {
    let mut tools = inquiry_tools();
    tools.retain(|tool| {
        tool["name"]
            .as_str()
            .is_some_and(StandInMcpIdentity::permits_project_inquiry)
    });
    for tool in &mut tools {
        let name = tool["name"].as_str().unwrap();
        match name {
            "find_dingtalk_inquiry_targets" => {
                tool["inputSchema"]["properties"]["kind"]["enum"] = json!(["direct"]);
                tool["description"] = json!("Find a verified DingTalk contact on this device for the assigned Issue. Never guess between people with similar names.");
            }
            "ask_dingtalk" => {
                tool["inputSchema"]["properties"]
                    .as_object_mut()
                    .unwrap()
                    .remove("recipient");
                tool["description"] = json!(format!("Ask the verified direct contact for missing Issue information under native review of the message and temporary monitoring on this device. Use the exact source returned by find_dingtalk_inquiry_targets and a stable requestId. Replies continue only this task. {DINGTALK_INQUIRY_LIFECYCLE_INSTRUCTIONS}"));
            }
            "list_dingtalk_inquiries" => {
                tool["inputSchema"]["properties"] = json!({});
                tool["description"] =
                    json!("Check outstanding questions for this task before asking. Do not poll.");
            }
            _ => {}
        }
    }
    tools
}
