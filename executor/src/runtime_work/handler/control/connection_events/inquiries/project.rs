//! Device ownership and project assignment are independent requirements.
use super::*;
use crate::runtime_work::handler::stand_in_processing::validate_followup_issue_lifecycle;

pub(super) fn principal(link: &RuntimeTaskLink) -> Result<(i64, String), AppIpcError> {
    let origin = &link.runtime_handle["origin"];
    if let Some(role) = StandInMcpIdentity::inquiry_project_role(origin) {
        let user = link.runtime_handle["executionRequest"]["user_id"]
            .as_i64()
            .filter(|id| *id > 0)
            .ok_or_else(|| denied("Missing project execution owner"))?;
        if link.status == "cancelled"
            || link.turn_status.as_deref() == Some("cancelled")
            || link.interaction_status.as_deref() == Some("cancelled")
        {
            return Err(denied("Project task was cancelled"));
        }
        return Ok((user, role));
    }
    let user = origin["userId"]
        .as_i64()
        .ok_or_else(|| denied("Missing inquiry owner"))?;
    Ok((
        user,
        origin["standInId"]
            .as_str()
            .unwrap_or("@primary")
            .to_owned(),
    ))
}

pub(super) fn project_record(record: &Value) -> bool {
    record["role_id"]
        .as_str()
        .is_some_and(|role| role.starts_with("project-inquiry:"))
}

pub(super) fn verify_binding(
    link: &RuntimeTaskLink,
    user: i64,
    role_id: &str,
) -> Result<(), AppIpcError> {
    let (owner, role) = principal(link)?;
    if owner != user || role != role_id || !link.runtime_handle["origin"]["standInId"].is_null() {
        return Err(denied("The project inquiry belongs to another assignment"));
    }
    Ok(())
}

fn check_assignment(issue: &Value, origin: &Value) -> Result<(), AppIpcError> {
    validate_followup_issue_lifecycle(issue, true)?;
    if issue["id"] != origin["loopItemId"]
        || issue["cloud_project_id"] != origin["cloudProjectId"]
        || issue["permissions"]["execute"] != true
        || issue["coordination"]["dispatchId"] != origin["dispatchId"]
        || !current_participant(&issue["coordination"], origin)
    {
        return Err(denied(
            "Project execution permission or collaboration assignment changed",
        ));
    }
    Ok(())
}

fn current_participant(coordination: &Value, origin: &Value) -> bool {
    if origin["dispatchRole"] == "manager" {
        let leader = &coordination["leader"];
        return leader["kind"] == "agent"
            && id_field(leader, "id")
                .is_some_and(|id| Some(id) == id_field(origin, "managerAgentId"));
    }
    let Some(assignment) =
        id_field(origin, "assignmentId").or_else(|| id_field(origin, "assignment_id"))
    else {
        return false;
    };
    // A workflow plan has at most 20 assignments. The Issue projects only its latest batch.
    // roundId is the next numeric round, not the opaque coordination_round_id of this batch.
    let execution = id_field(origin, "executionId").or_else(|| id_field(origin, "execution_id"));
    coordination["assignments"].as_array().is_some_and(|batch| {
        batch.iter().any(|entry| {
            entry["assignmentId"] == assignment
                && entry["assigneeType"] == "agent"
                && matches!(
                    entry["status"].as_str(),
                    Some("queued" | "pending" | "running" | "completed" | "waiting_input")
                )
                && execution
                    .as_ref()
                    .is_none_or(|id| id_field(entry, "executionId").as_ref() == Some(id))
        })
    })
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn project_inquiry_operation(
        &self,
        identity: &StandInMcpIdentity,
        name: &str,
        args: &Value,
        command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        if !StandInMcpIdentity::permits_project_inquiry(name)
            || !identity.ask_before_act
            || (name == "find_dingtalk_inquiry_targets" && args["kind"] != "direct")
            || (name == "ask_dingtalk"
                && (args["source"]["kind"] != "direct" || !args["recipient"].is_null()))
            || args["includeOtherConversations"] == true
        {
            return Err(denied(
                "Only direct inquiries for this project task are available",
            ));
        }
        let command = command
            .filter(|id| !id.is_empty())
            .ok_or_else(|| denied("Missing inquiry command"))?;
        if identity
            .project
            .as_ref()
            .and_then(|p| p["command"].as_str())
            != Some(command)
        {
            return Err(denied("Project inquiry turn has changed"));
        }
        self.dingtalk_inquiry_operation(identity, name, args).await
    }

    pub(super) async fn project_inquiry_role(
        &self,
        user: i64,
        role_id: &str,
        link: &RuntimeTaskLink,
    ) -> Result<Value, AppIpcError> {
        verify_binding(link, user, role_id)?;
        let origin = &link.runtime_handle["origin"];
        let issue = self
            .read_cloud_project_issue(user, field(origin, "loopItemId")?)
            .await
            .map_err(|error| {
                if error.code == "not_found" {
                    denied("Project Issue no longer available")
                } else {
                    error
                }
            })?;
        check_assignment(&issue, origin)?;
        Ok(json!({"id":role_id}))
    }
}
