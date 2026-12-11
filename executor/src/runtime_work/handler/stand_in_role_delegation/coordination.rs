//! Prepared continuations are admitted in a trusted Issue turn. A result may
//! select that exact pending action but cannot supply its execution instruction.
use super::super::stand_in_proposal_continuations::ISSUE_COORDINATION_COMMAND;
use super::super::stand_in_task_results::{stand_in_result_command, stand_in_result_completion};
use super::*;

pub(in crate::runtime_work::handler) fn formal_coordination_assignment(
    origin: &Value,
) -> Option<&str> {
    if !supports_issue_role_delegation(origin) {
        return None;
    }
    let assignment = if matches!(origin["trigger"].as_str(), Some("assignment" | "manual"))
        && origin["triggerCommentId"]
            .as_str()
            .is_none_or(str::is_empty)
    {
        &origin["humanAssignmentId"]
    } else {
        &origin["coordinationAssignmentId"]
    };
    assignment
        .as_str()
        .filter(|id| !id.is_empty() && !id.starts_with("mention:"))
}

pub(in crate::runtime_work::handler) fn issue_coordination_scope(origin: &Value) -> Option<Value> {
    let assignment = formal_coordination_assignment(origin)?;
    Some(json!({
        "userId":origin["userId"], "deviceId":origin["deviceId"],
        "runtimeTaskId":origin["runtimeTaskId"], "projectStore":origin["projectStore"],
        "cloudProjectId":origin["cloudProjectId"], "loopItemId":origin["loopItemId"],
        "standInId":origin["standInId"], "humanAssignmentId":assignment
    }))
}

pub(super) fn validate_coordination_assignment(
    actor: &RuntimeTaskLink,
    issue: &Value,
) -> Result<(), AppIpcError> {
    let origin = &actor.runtime_handle["origin"];
    let assignment = formal_coordination_assignment(origin).ok_or_else(denied)?;
    if matches!(origin["trigger"].as_str(), Some("assignment" | "manual"))
        && origin["humanAssignmentId"] == assignment
    {
        // The caller has already verified this current assignment with the existing Issue admission.
        return Ok(());
    }
    if issue["assignee_user_id"] != origin["userId"] {
        return Err(denied());
    }
    let matches = match origin["projectStore"].as_str() {
        Some("cloud") => issue["human_task_binding"]["humanAssignmentId"] == assignment,
        Some("local") => issue["metadata"]["assignment_history"]
            .as_array()
            .is_some_and(|history| {
                origin["loopItemId"]
                    .as_str()
                    .is_some_and(|id| assignment == format!("{id}-{}", history.len()))
            }),
        _ => false,
    };
    if !matches {
        return Err(denied());
    }
    Ok(())
}

pub(in crate::runtime_work::handler) fn prepared_coordination_is_current(
    actor: &RuntimeTaskLink,
    request: &Value,
) -> bool {
    let plan = &request["preparedCoordination"];
    plan.is_null()
        || (plan["activatedReceipt"].is_string()
            && issue_coordination_scope(&actor.runtime_handle["origin"]).as_ref()
                == Some(&plan["scope"]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coordination_retains_formal_assignment_across_mentions_but_rejects_reassignment() {
        let mut origin = json!({"type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,"runtimeTaskId":"parent","userId":7,"deviceId":"mac","standInId":"role","projectStore":"local","cloudProjectId":"project","loopItemId":"issue","trigger":"assignment","humanAssignmentId":"issue-1"});
        let scope = issue_coordination_scope(&origin).unwrap();
        origin["coordinationAssignmentId"] =
            json!(formal_coordination_assignment(&origin).unwrap());
        origin["trigger"] = json!("mention");
        origin["triggerCommentId"] = json!("comment");
        origin["humanAssignmentId"] = json!("mention:comment");
        assert_eq!(issue_coordination_scope(&origin), Some(scope));
        let mut actor = RuntimeTaskLink::new_pending("parent".into(), "".into(), "Issue".into());
        actor.runtime_handle = json!({"origin":origin,"standInRoleConsumedResults":["consumed"]});
        let mut issue = json!({"assignee_user_id":7,"metadata":{"assignment_history":[{}]}});
        assert!(validate_coordination_assignment(&actor, &issue).is_ok());
        issue["metadata"]["assignment_history"] = json!([{}, {}]);
        assert!(validate_coordination_assignment(&actor, &issue).is_err());
        assert!(result_was_consumed(&actor, &json!({}), &json!("consumed")));
        assert!(!result_was_consumed(
            &actor,
            &json!({"resultConsumedReceipt":"old"}),
            &json!("new")
        ));
    }

    #[test]
    fn activation_reconciles_a_concurrent_acceptance_but_rejects_a_replacement() {
        let plan = json!({"scope":{"userId":7},"triggerTaskId":"build","triggerRoot":"build-root","triggerAttempt":0});
        let pending = json!({"attempt":0,"pendingPreparedCoordination":{"baseAttempt":0,"intent":{"message":"test","preparedCoordination":plan}}});
        let mut activation = plan.clone();
        activation["receipt"] = json!("verified-result");
        let mut running = json!({"attempt":1,"preparedCoordination":plan,"taskAddress":{"deviceId":"mac"},"dependencyEvidence":[{"taskId":"build","attempt":0}]});
        running["preparedCoordination"]["activatedReceipt"] = activation["receipt"].clone();
        assert!(!reconcile_activation(&pending, &pending, 1, &activation).unwrap());
        assert!(reconcile_activation(&pending, &running, 1, &activation).unwrap());
        let mut replacement = pending.clone();
        replacement["pendingPreparedCoordination"]["intent"]["message"] = json!("different test");
        assert!(reconcile_activation(&pending, &replacement, 1, &activation).is_err());
        activation["receipt"] = json!("different-result");
        assert!(reconcile_activation(&pending, &running, 1, &activation).is_err());
    }
}

fn selectable_plan(record: &Value, expected_attempt: u64) -> Option<&Value> {
    let attempt = record["attempt"].as_u64().unwrap_or(0);
    if attempt == expected_attempt && record["preparedCoordination"]["activatedReceipt"].is_string()
    {
        return Some(&record["preparedCoordination"]);
    }
    let pending = &record["pendingPreparedCoordination"];
    (attempt.checked_add(1) == Some(expected_attempt)
        && pending["baseAttempt"].as_u64() == Some(attempt))
    .then(|| &pending["intent"]["preparedCoordination"])
    .filter(|plan| plan.is_object())
}

fn reconcile_activation(
    initial: &Value,
    current: &Value,
    expected_attempt: u64,
    activation: &Value,
) -> Result<bool, AppIpcError> {
    let plan = selectable_plan(current, expected_attempt).ok_or_else(denied)?;
    if ["scope", "triggerTaskId", "triggerRoot", "triggerAttempt"]
        .iter()
        .any(|key| plan[*key] != activation[*key])
    {
        return Err(denied());
    }
    if plan["activatedReceipt"].is_string() {
        return if plan["activatedReceipt"] == activation["receipt"] {
            Ok(true)
        } else {
            Err(denied())
        };
    }
    if current["pendingPreparedCoordination"] != initial["pendingPreparedCoordination"] {
        return Err(denied());
    }
    Ok(false)
}

fn result_was_consumed(actor: &RuntimeTaskLink, saved: &Value, receipt: &Value) -> bool {
    receipt.is_string()
        && (saved["resultConsumedReceipt"] == *receipt
            || actor.runtime_handle["standInRoleConsumedResults"]
                .as_array()
                .is_some_and(|receipts| receipts.contains(receipt)))
}

impl RuntimeWorkRpcHandler {
    pub(super) fn prepare_role_coordination(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        args: &Value,
        caller_command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let user = actor.runtime_handle["origin"]["userId"]
            .as_i64()
            .ok_or_else(denied)?;
        let command = caller_command.ok_or_else(denied)?;
        if !continuation::matches_delegation_command(actor, Some(command), true)
            || actor.runtime_handle["executionRequest"][ISSUE_COORDINATION_COMMAND] != command
            || args["taskId"].as_str().is_none()
            || !args["dependsOn"].is_null()
        {
            return Err(denied());
        }
        let scope = issue_coordination_scope(&actor.runtime_handle["origin"]).ok_or_else(denied)?;
        let trigger = required(args, "prepareAfterTaskId")?;
        let saved = store
            .stand_in_role_request(trigger, user)
            .map_err(super::super::stand_in::settings_error)?
            .ok_or_else(denied)?;
        if !self.role_grant_is_authorized(actor, &saved["intent"])
            || saved["intent"]["roleId"] == "@primary"
            || saved["intent"]["sourceDevice"] != self.device_id
            || saved["intent"]["sourceTaskId"] != actor.local_task_id
            || saved["intent"]["roleDelegation"]["ancestors"] != json!([actor.local_task_id])
        {
            return Err(denied());
        }
        // A completed result that has already reached the parent cannot open a
        // later activation window for this attempt.
        if saved["terminalError"].is_string()
            || saved["cancelRequested"] == true
            || saved["cancelGroup"] == true
        {
            return Err(denied());
        }
        let receipt = if saved["intent"]["sourceRoute"].is_null() {
            let current = self.store.read_task(trigger, |link| {
                if role_attempt(link) != saved["attempt"].as_u64().unwrap_or(0) {
                    return if saved["taskAddress"].is_null() {
                        Ok(Value::Null)
                    } else {
                        Err(denied())
                    };
                }
                if link.status == "cancelled" {
                    return Err(denied());
                }
                let receipt = stand_in_result_completion(link).map(|(status, completed)| {
                    json!(stand_in_result_command(link, completed, status))
                });
                Ok(receipt.unwrap_or(Value::Null))
            });
            current.transpose()?.unwrap_or(Value::Null)
        } else {
            saved["resultReceipt"]
                .as_str()
                .map(|receipt| json!(receipt))
                .unwrap_or_else(|| saved["pendingResult"]["resultId"].clone())
        };
        if result_was_consumed(actor, &saved, &receipt) {
            return Err(denied());
        }
        Ok(
            json!({"scope":scope,"triggerTaskId":trigger,"triggerRoot":saved["root"],
            "triggerAttempt":saved["attempt"].as_u64().unwrap_or(0)}),
        )
    }

    fn verified_coordination_trigger(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
    ) -> Result<(Value, Value), AppIpcError> {
        let scope = issue_coordination_scope(&actor.runtime_handle["origin"]).ok_or_else(denied)?;
        let user = scope["userId"].as_i64().ok_or_else(denied)?;
        let request = &actor.runtime_handle["executionRequest"];
        let trigger = request["standInRoleResultTaskId"]
            .as_str()
            .ok_or_else(denied)?;
        let root = request["standInRoleResultRoot"]
            .as_str()
            .ok_or_else(denied)?;
        let receipt = request["runtime_command_id"].as_str().ok_or_else(denied)?;
        let saved = store
            .stand_in_role_request(trigger, user)
            .map_err(super::super::stand_in::settings_error)?
            .ok_or_else(denied)?;
        let intent = &saved["intent"];
        let attempt = saved["attempt"].as_u64().unwrap_or(0);
        if saved["root"] != root
            || saved["cancelRequested"] == true
            || saved["cancelGroup"] == true
            || intent["roleId"] == "@primary"
            || intent["sourceDevice"] != self.device_id
            || intent["sourceTaskId"] != actor.local_task_id
            || intent["roleDelegation"]["ancestors"] != json!([actor.local_task_id])
            || !self.role_grant_is_authorized(actor, intent)
        {
            return Err(denied());
        }
        if intent["sourceRoute"].is_null() {
            let verified = self
                .store
                .read_task(trigger, |link| {
                    self.validate_local_role_attempt_binding(link, intent, user)
                        .is_ok()
                        && role_attempt(link) == attempt
                        && stand_in_result_completion(link).is_some_and(|(status, completed)| {
                            status != "cancelled"
                                && stand_in_result_command(link, completed, status) == receipt
                        })
                })
                .unwrap_or(false);
            if !verified {
                return Err(denied());
            }
        } else {
            let result = if saved["resultReceipt"] == receipt {
                &saved["resolvedResult"]
            } else {
                &saved["pendingResult"]
            };
            if result["resultId"] != receipt
                || result["attempt"].as_u64() != Some(attempt)
                || !matches!(result["status"].as_str(), Some("done" | "failed"))
            {
                return Err(denied());
            }
        }
        Ok((
            json!({"scope":scope,"triggerTaskId":trigger,"triggerRoot":root,
            "triggerAttempt":attempt,"receipt":receipt}),
            saved,
        ))
    }

    pub(super) async fn activate_role_coordination(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        args: &Value,
        caller_command: Option<&str>,
        roles: &[Value],
        cross_device: bool,
    ) -> Result<Value, AppIpcError> {
        let user = actor.runtime_handle["origin"]["userId"]
            .as_i64()
            .ok_or_else(denied)?;
        let id = required(args, "taskId")?;
        let expected_attempt = args["attempt"].as_u64().ok_or_else(denied)?;
        let target = store
            .stand_in_role_request(id, user)
            .map_err(super::super::stand_in::settings_error)?
            .ok_or_else(denied)?;
        let intent = &target["intent"];
        let device = required(intent, "targetDevice")?;
        if !self.role_grant_is_authorized(actor, intent)
            || !roles.iter().any(|role| {
                role["enabled"] == true
                    && role["id"] == intent["roleId"]
                    && role["executionDeviceId"] == device
            })
            || (!cross_device && !self.stand_in_device_runs_here(device))
        {
            return Err(denied());
        }
        let (mut activation, source) = self.verified_coordination_trigger(store, actor)?;
        if caller_command != activation["receipt"].as_str() {
            return Err(denied());
        }
        let trigger = required(&activation, "triggerTaskId")?;
        let replayed = reconcile_activation(&target, &target, expected_attempt, &activation)?;
        if replayed {
            activation["evidence"] = target["dependencyEvidence"][0].clone();
        } else {
            if result_was_consumed(actor, &source, &activation["receipt"]) {
                return Err(denied());
            }
            let outcome = if source["intent"]["sourceRoute"].is_null() {
                let link = self.local_task_link(trigger).ok_or_else(denied)?;
                self.role_completion(&link, user).await?
            } else if source["resultReceipt"] == activation["receipt"] {
                source["resolvedResult"].clone()
            } else {
                source["pendingResult"].clone()
            };
            if !matches!(outcome["status"].as_str(), Some("done" | "failed"))
                || outcome["attempt"] != activation["triggerAttempt"]
            {
                return Err(denied());
            }
            // Only verified outcome data is attached to the immutable prepared instruction.
            activation["evidence"] = json!({"taskId":trigger,"attempt":activation["triggerAttempt"],
                "title":source["intent"]["title"],"status":outcome["status"],"conclusion":outcome["conclusion"]});
        }
        let gate = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let _guard = gate.lock().await;
        // A concurrent activation may have advanced the target while evidence
        // was being read. Reconcile the accepted receipt before checking the
        // native attempt, which may already be running.
        let current = store
            .stand_in_role_request(id, user)
            .map_err(super::super::stand_in::settings_error)?
            .ok_or_else(denied)?;
        let replayed = reconcile_activation(&target, &current, expected_attempt, &activation)?;
        if replayed {
            activation["evidence"] = current["dependencyEvidence"][0].clone();
        }
        let intent = &current["intent"];
        let device = required(intent, "targetDevice")?;
        if !self.role_grant_is_authorized(actor, intent) {
            return Err(denied());
        }
        let settings = store
            .read_personal_stand_in(user, &self.device_id)
            .map_err(super::super::stand_in::settings_error)?;
        let source_role = self.validate_issue_delegation_source(actor, &settings, user)?;
        if source_role["channelTaskPolicy"]["issue"]["crossDevice"] == false
            && !self.stand_in_device_runs_here(device)
        {
            return Err(issue_channel_denied());
        }
        if !settings["lifecycle"]["status"].is_null()
            || !actor_role_directory(
                actor,
                &settings,
                &actor.runtime_handle["executionRequest"]["standInDelegation"]["roleDirectory"],
            )
            .iter()
            .any(|role| {
                role["enabled"] == true
                    && role["id"] == intent["roleId"]
                    && role["executionDeviceId"] == device
            })
        {
            return Err(denied());
        }
        if !replayed && intent["sourceRoute"].is_null() {
            let link = self.local_task_link(id).ok_or_else(denied)?;
            let pending_intent = &current["pendingPreparedCoordination"]["intent"];
            self.validate_local_role_attempt_binding(&link, pending_intent, user)?;
            self.validate_role_attempt_state(
                Some(&link),
                pending_intent,
                user,
                expected_attempt,
                false,
            )?;
            if role_attempt(&link).checked_add(1) != Some(expected_attempt) {
                return Err(denied());
            }
        }
        let (row, replayed) = self
            .with_current_delegation_command(actor, caller_command, false, || {
                let (current, source) = self
                    .verified_coordination_trigger(store, actor)
                    .map_err(|_| TaskRuntimeError::VersionConflict)?;
                if [
                    "scope",
                    "triggerTaskId",
                    "triggerRoot",
                    "triggerAttempt",
                    "receipt",
                ]
                .iter()
                .any(|key| current[*key] != activation[*key])
                {
                    return Err(TaskRuntimeError::VersionConflict);
                }
                if !replayed
                    && self
                        .store
                        .read_task(&actor.local_task_id, |link| {
                            // The snapshot was checked before the lock. The matched
                            // command can only append its newly consumed receipt now.
                            let before = actor.runtime_handle["standInRoleConsumedResults"]
                                .as_array()
                                .map_or(0, Vec::len);
                            let current = link.runtime_handle["standInRoleConsumedResults"]
                                .as_array()
                                .map(Vec::as_slice)
                                .unwrap_or_default();
                            source["resultConsumedReceipt"] == activation["receipt"]
                                || current.len() != before
                                || current.last() == Some(&activation["receipt"])
                        })
                        .unwrap_or(true)
                {
                    return Err(TaskRuntimeError::VersionConflict);
                }
                store.activate_prepared_role_task(id, user, expected_attempt, &activation)
            })
            .await?;
        Ok(self.role_submission_response(user, id, &row, replayed))
    }

    pub(super) async fn list_prepared_role_coordination(
        &self,
        actor: &RuntimeTaskLink,
        identity: &StandInMcpIdentity,
        caller_command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::super::stand_in::settings_error)?;
        let settings = store
            .personal_stand_in(identity.user, &self.device_id)
            .map_err(super::super::stand_in::settings_error)?;
        let (issue, _) = self
            .validate_issue_task_source(&store, actor, &settings, identity.user, None)
            .await?;
        validate_coordination_assignment(actor, &issue)?;
        self.with_current_delegation_command(actor, caller_command, false, || {
            let (activation, source) = self.verified_coordination_trigger(&store, actor)
                .map_err(|_| TaskRuntimeError::VersionConflict)?;
            if caller_command != activation["receipt"].as_str() {
                return Err(TaskRuntimeError::VersionConflict);
            }
            let mut tasks = Vec::new();
            let targets = source["preparedTargets"].as_array().map(Vec::as_slice).unwrap_or_default();
            let ids: Vec<_> = targets.iter().filter_map(|target|target["taskId"].as_str()).collect();
            let records = store.stand_in_role_requests_by_ids(identity.user,&ids)?;
            for target in targets {
                let Some(id) = target["taskId"].as_str() else { continue };
                let Some(record) = records.get(id) else { continue };
                let Some(attempt) = target["attempt"].as_u64() else { continue };
                let Some(plan) = selectable_plan(record,attempt) else { continue };
                if ["scope", "triggerTaskId", "triggerRoot", "triggerAttempt"].iter()
                        .any(|key| plan[*key] != activation[*key])
                    || record["cancelRequested"] == true || record["cancelGroup"] == true
                    || !self.role_grant_is_authorized(actor, &record["intent"])
                {
                    continue;
                }
                let status = if plan["activatedReceipt"].is_null() { "waiting_for_dependencies" } else { remote_role_status(record) };
                tasks.push(json!({"taskId":id,"roleId":record["intent"]["roleId"],"title":record["intent"]["title"],
                    "attempt":attempt,"status":status}));
            }
            Ok(json!({"tasks":tasks,"nextCursor":null}))
        }).await
    }
}
