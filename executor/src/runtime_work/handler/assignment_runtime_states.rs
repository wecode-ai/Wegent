//! Observe existing recipient-owned tasks; receipt sync never starts execution.
use super::stand_in::settings_error;
use super::*;

fn work_in_progress(handle: &Value) -> bool {
    let result = &handle["standInResult"];
    matches!(
        result["businessOutcome"].as_str(),
        Some("delegated" | "waiting_person" | "waiting_event" | "waiting_reply" | "tracking")
    ) && result["turnId"].is_string()
        && result["turnId"] == handle["lastTurnId"]
}

fn runtime_state(
    status: &str,
    running: bool,
    interaction: bool,
    handle: &Value,
) -> (&'static str, &'static str, Option<String>) {
    if interaction {
        return ("waiting_user", "user_input_required", None);
    }
    if running || (status == "done" && work_in_progress(handle)) {
        return ("running", "runtime_running", None);
    }
    match status {
        "failed" => ("failed", "runtime_failed", None),
        "cancelled" => ("cancelled", "runtime_cancelled", None),
        "done" => {
            let origin = &handle["origin"];
            let public_turn = &handle["standInPublicTurn"];
            let result = handle["standInIssueReplies"]
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(_, report)| {
                    report["sent"] == true
                        && origin["humanAssignmentId"].is_string()
                        && report["origin"]["humanAssignmentId"] == origin["humanAssignmentId"]
                        && public_turn["turn"].is_string()
                        && public_turn["thread"].is_string()
                        && public_turn["generation"].is_number()
                        && public_turn["turn"] == handle["lastTurnId"]
                        && report["publicTurn"] == *public_turn
                })
                .filter_map(|(_, report)| report["messageId"].as_str())
                .next_back();
            match result {
                Some(id) => ("completed", "public_result_published", Some(id.to_owned())),
                None => ("waiting_user", "awaiting_publication", None),
            }
        }
        _ => ("queued", "awaiting_runtime", None),
    }
}

pub(in crate::runtime_work) fn receipt_scope(task: &RuntimeTaskLink) -> Option<(&str, i64)> {
    let origin = &task.runtime_handle["origin"];
    (origin["type"] == "issue_dispatch"
        && origin["initiatedBy"] == "stand_in"
        && origin["projectStore"] == "cloud"
        && origin["trigger"] == "assignment"
        && origin["roundId"] == "direct"
        && origin["assignmentId"].is_string())
    .then(|| Some((origin["backendUrl"].as_str()?, origin["userId"].as_i64()?)))
    .flatten()
}

fn observation(task: &RuntimeTaskLink) -> (&'static str, &'static str, Option<String>, Value) {
    let (state, reason, result) = runtime_state(
        &task.status,
        task.running,
        task.interaction_status.is_some(),
        &task.runtime_handle,
    );
    let signature = json!([
        task.runtime_handle["origin"]["humanAssignmentId"],
        state,
        result
    ]);
    (state, reason, result, signature)
}

// A native turn can be done while the assignment is waiting for CI.
// Resolve its generation before the receipt projection drops the request.
pub(in crate::runtime_work) fn receipt_runtime(task: &RuntimeTaskLink) -> (&str, bool) {
    let status = super::stand_in_role_delegation::role_assignment_status(task);
    (
        status,
        task.running || (task.status == "done" && status == "running"),
    )
}

pub(in crate::runtime_work) fn receipt_input(task: &RuntimeTaskLink) -> Value {
    let handle = &task.runtime_handle;
    let (status, running) = receipt_runtime(task);
    let mut input = json!([
        status,
        running,
        task.interaction_status.is_some(),
        handle["origin"]["assignmentId"],
        handle["origin"]["humanAssignmentId"],
        handle["standInPublicTurn"],
        handle["lastTurnId"],
        handle["assignmentPublicResultRevision"],
    ]);
    if work_in_progress(handle) {
        input.as_array_mut().unwrap().push(json!("in_progress"));
    }
    input
}

pub(in crate::runtime_work) fn receipt_pending(task: &RuntimeTaskLink) -> bool {
    // An active process may disappear before it can persist a new observation.
    task.running || receipt_input(task) != task.runtime_handle["assignmentReceiptObservation"]
}

impl RuntimeWorkRpcHandler {
    pub(super) fn record_assignment_start_outcome(
        &self,
        config: &Value,
        issue: &Value,
        binding: &Value,
        error: &AppIpcError,
    ) -> Result<(), AppIpcError> {
        if config["projectStore"] != "cloud"
            || config["manual"] == true
            || binding["dispatchRoundId"] != "direct"
            || issue["assignee_user_id"] != config["userId"]
        {
            return Ok(());
        }
        let Some(connection) = self.backend_connection_snapshot()? else {
            return Ok(());
        };
        let dispatch = if error.code == "stand_in_busy" {
            json!({"state":"queued","reasonCode":"stand_in_busy","observedAt":chrono::Utc::now()})
        } else {
            json!({"state":"failed","reasonCode":"execution_rejected",
                "failureCode":error.code,"observedAt":chrono::Utc::now()})
        };
        LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?
            .queue_assignment_receipt(&json!({
                "projectId":config["projectId"],"issueId":issue["id"],"assignmentId":binding["assignmentId"],
                "userId":config["userId"],"deviceId":self.cloud_device_id()?,"backendUrl":connection.backend_url,
                "taskId":null,"dispatch":dispatch,
            })).map_err(settings_error)
    }

    pub(super) fn queue_assignment_runtime_states(
        &self,
        backend: &str,
        owner: i64,
        store: &LocalTaskStore,
    ) -> Result<(), AppIpcError> {
        let storage_error =
            |error: std::io::Error| AppIpcError::new("receipt_persistence", error.to_string());
        for task in self
            .store
            .pending_assignment_state_tasks(backend, owner)
            .map_err(storage_error)?
        {
            if self.archived_link_is_deleted(&task) {
                continue;
            }
            let input = receipt_input(&task);
            if task.runtime_handle["assignmentReceiptObservation"] == input {
                continue;
            }
            let origin = &task.runtime_handle["origin"];
            let (state, reason, result, signature) = observation(&task);
            if task.runtime_handle["assignmentReceiptState"] != signature {
                store.queue_assignment_receipt(&json!({
                    "projectId":origin["cloudProjectId"], "issueId":origin["loopItemId"],
                    "assignmentId":origin["assignmentId"], "userId":origin["userId"],
                    "backendUrl":origin["backendUrl"],"deviceId":self.cloud_device_id()?,
                    "taskId":task.local_task_id,
                    "dispatch":{"state":state,"reasonCode":reason,"publicMessageId":result,"observedAt":chrono::Utc::now()},
                })).map_err(settings_error)?;
            }
            self.store
                .try_update_task(&task.local_task_id, |link| {
                    if receipt_scope(link) == Some((backend, owner)) && receipt_input(link) == input
                    {
                        link.runtime_handle["assignmentReceiptState"] = signature;
                        link.runtime_handle["assignmentReceiptObservation"] = input;
                    }
                })
                .map_err(storage_error)?;
        }
        Ok(())
    }

    pub(super) async fn record_assignment_policy_block(
        &self,
        context: &Value,
        issue: &str,
        assignment: &str,
        reason: &str,
    ) -> Result<(), AppIpcError> {
        let connection = self.backend_connection_snapshot()?.ok_or_else(|| {
            AppIpcError::new("cloud_unavailable", "Cloud connection is unavailable")
        })?;
        let owner = self.connected_runtime_user(&connection).await?;
        if context["userId"].as_i64() != Some(owner) {
            self.log_stand_in_decision(
                context,
                &json!({"id":issue,"human_task_binding":{"assignmentId":assignment}}),
                "notification_account_mismatch",
                json!({}),
            );
            return Ok(());
        }
        LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?
            .queue_assignment_receipt(&json!({
                "projectId":context["projectId"],"issueId":issue,"assignmentId":assignment,
                "userId":context["userId"],"backendUrl":connection.backend_url,
                "deviceId":self.cloud_device_id()?,"taskId":null,
                "dispatch":{"state":"blocked_policy","reasonCode":reason,"observedAt":chrono::Utc::now()},
            })).map_err(settings_error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn runtime_completion_requires_publication_for_the_same_assignment() {
        let mut handle = json!({
            "origin":{"humanAssignmentId":"new"},
            "lastTurnId":"current",
            "standInPublicTurn":{"thread":"thread","turn":"current","generation":2},
            "standInIssueReplies":{"old":{"sent":true,"messageId":"old-result","origin":{"humanAssignmentId":"old"}}}
        });
        assert_eq!(
            runtime_state("done", false, false, &handle).0,
            "waiting_user"
        );
        handle["standInIssueReplies"]["new"] = json!({"sent":true,"messageId":"new-result","origin":{"humanAssignmentId":"new"},"publicTurn":{"thread":"thread","turn":"previous","generation":2}});
        assert_eq!(
            runtime_state("done", false, false, &handle).0,
            "waiting_user"
        );
        handle["standInIssueReplies"]["new"]["publicTurn"] =
            json!({"thread":"thread","turn":"current","generation":1});
        assert_eq!(
            runtime_state("done", false, false, &handle).0,
            "waiting_user"
        );
        handle["standInIssueReplies"]["new"]["publicTurn"] = handle["standInPublicTurn"].clone();
        assert_eq!(
            runtime_state("done", false, false, &handle),
            (
                "completed",
                "public_result_published",
                Some("new-result".into())
            )
        );
        assert_eq!(runtime_state("done", true, false, &handle).0, "running");
        assert_eq!(runtime_state("done", true, true, &handle).0, "waiting_user");
        for outcome in [
            "delegated",
            "waiting_person",
            "waiting_event",
            "waiting_reply",
            "tracking",
        ] {
            handle["standInResult"] = json!({"businessOutcome":outcome,"turnId":"current"});
            assert_eq!(
                runtime_state("done", false, false, &handle),
                ("running", "runtime_running", None)
            );
        }
        assert_eq!(
            runtime_state("done", false, true, &handle).0,
            "waiting_user"
        );
        handle["lastTurnId"] = json!("next");
        assert_eq!(
            runtime_state("done", false, false, &handle).0,
            "waiting_user"
        );
    }
}
