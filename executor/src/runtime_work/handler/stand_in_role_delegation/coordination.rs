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

pub(super) enum TriggerUse {
    Current,
    Handoff,
}

pub(super) fn result_consumed() -> AppIpcError {
    AppIpcError::new(
        "conflict",
        "This specialist result has already been consumed",
    )
}

pub(in crate::runtime_work::handler) fn validate_coordination_assignment(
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

pub(in crate::runtime_work::handler) fn coordination_is_current(
    actor: &RuntimeTaskLink,
    request: &Value,
) -> bool {
    IssueRoleCheck::Delegation.matches_coordination(actor, request)
}

impl IssueRoleCheck {
    pub(super) fn validate_role_assignment(
        self,
        actor: &RuntimeTaskLink,
        issue: &Value,
        request: &Value,
    ) -> Result<(), AppIpcError> {
        let origin = &actor.runtime_handle["origin"];
        let grant = &request["intent"][ISSUE_GRANT]["coordination"];
        if !grant.is_null() && !self.matches_coordination_scope(origin, &grant["scope"]) {
            return Err(denied());
        }
        if !self.manual_project(origin)
            && (!grant.is_null()
                || request["preparedCoordination"].is_object()
                || request["coordinatedResult"].is_object())
        {
            validate_coordination_assignment(actor, issue)?;
        }
        Ok(())
    }

    pub(super) fn matches_coordination(self, actor: &RuntimeTaskLink, request: &Value) -> bool {
        let scope = if let Some(action) = request.get("coordinatedResult") {
            if !action["receipt"].is_string() {
                return false;
            }
            &action["scope"]
        } else {
            let plan = &request["preparedCoordination"];
            if plan.is_null() {
                return true;
            }
            if !plan["activatedReceipt"].is_string() {
                return false;
            }
            &plan["scope"]
        };
        self.matches_coordination_scope(&actor.runtime_handle["origin"], scope)
    }

    fn matches_coordination_scope(self, origin: &Value, scope: &Value) -> bool {
        if !self.manual_project(origin) {
            return issue_coordination_scope(origin).as_ref() == Some(scope);
        }
        // A direct message preserves the binding but does not exercise assignment authority.
        supports_issue_role_delegation(origin)
            && [
                "userId",
                "deviceId",
                "runtimeTaskId",
                "projectStore",
                "cloudProjectId",
                "loopItemId",
                "standInId",
            ]
            .iter()
            .all(|field| origin[*field] == scope[*field])
    }
}

fn selectable_plan(record: &Value, expected_attempt: u64) -> Option<&Value> {
    let attempt = record["attempt"].as_u64().unwrap_or(0);
    if LocalTaskStore::matches_prepared_activation(record, expected_attempt) {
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

pub(super) struct MemberAssignmentScope<'a> {
    pub(super) scope: &'a Value,
    pub(super) operation: &'a str,
    pub(super) authority: Option<&'a Value>,
    pub(super) issue: Option<&'a Value>,
    pub(super) allow_explicit_null: bool,
}

pub(super) fn validate_member_assignment_scope(
    task_id: &str,
    saved: &Value,
    created: &str,
    check: MemberAssignmentScope<'_>,
) -> Result<(), AppIpcError> {
    if !LocalTaskStore::prepared_coordination_scope_matches(
        task_id,
        &saved["intent"],
        check.scope,
        check.operation,
        check.allow_explicit_null,
    ) {
        return Err(denied());
    }
    let unbound = saved["intent"]["issueDelegationGrant"]
        .get("coordination")
        .is_none_or(Value::is_null);
    if unbound {
        if let Some(authority) = check
            .authority
            .filter(|grant| grant["command"].is_string() && grant["scope"] == *check.scope)
        {
            if !LocalTaskStore::issue_role_member(
                task_id,
                saved,
                authority,
                check.operation,
                created,
            ) {
                return Err(denied());
            }
        }
        if let Some(issue) = check.issue {
            let start = issue_scope::latest_assignment_start(issue).ok_or_else(denied)?;
            if !LocalTaskStore::created_on_or_after_assignment(created, start) {
                return Err(denied());
            }
        }
    }
    Ok(())
}

impl RuntimeWorkRpcHandler {
    pub(super) fn result_was_consumed(
        &self,
        actor: &RuntimeTaskLink,
        saved: &Value,
        receipt: &Value,
    ) -> bool {
        receipt.as_str().is_some_and(|id| {
            saved["resultConsumedReceipt"] == id || self.store.has_stand_in_role_receipt(actor, id)
        })
    }

    pub(super) fn prepare_role_coordination(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        args: &Value,
        caller_command: Option<&str>,
        issue: &Value,
        authority: &Value,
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
        let target_id = required(args, "taskId")?;
        let (target_saved, target_created) = store
            .stand_in_role_request_with_created_at(target_id, user)
            .map_err(super::super::stand_in::settings_error)?
            .ok_or_else(denied)?;
        validate_member_assignment_scope(
            target_id,
            &target_saved,
            &target_created,
            MemberAssignmentScope {
                scope: &scope,
                operation: "continue",
                authority: Some(authority),
                issue: Some(issue),
                allow_explicit_null: true,
            },
        )?;
        let trigger = required(args, "prepareAfterTaskId")?;
        let (saved, created) = store
            .stand_in_role_request_with_created_at(trigger, user)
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
        validate_member_assignment_scope(
            trigger,
            &saved,
            &created,
            MemberAssignmentScope {
                scope: &scope,
                operation: "status",
                authority: Some(authority),
                issue: Some(issue),
                allow_explicit_null: false,
            },
        )?;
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
        if self.result_was_consumed(actor, &saved, &receipt) {
            return Err(denied());
        }
        Ok(
            json!({"scope":scope,"triggerTaskId":trigger,"triggerRoot":saved["root"],
            "triggerAttempt":saved["attempt"].as_u64().unwrap_or(0)}),
        )
    }

    pub(super) fn verified_coordination_trigger(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        purpose: TriggerUse,
    ) -> Result<(Value, Value, String), AppIpcError> {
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
        let (saved, created) = store
            .stand_in_role_request_with_created_at(trigger, user)
            .map_err(super::super::stand_in::settings_error)?
            .ok_or_else(denied)?;
        let intent = &saved["intent"];
        let attempt = saved["attempt"].as_u64().unwrap_or(0);
        if store
            .issue_role_attempt_stopped(user, trigger, attempt)
            .map_err(super::super::stand_in::settings_error)?
        {
            return Err(denied());
        }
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
        validate_member_assignment_scope(
            trigger,
            &saved,
            &created,
            MemberAssignmentScope {
                scope: &scope,
                operation: "status",
                authority: None,
                issue: None,
                allow_explicit_null: true,
            },
        )?;
        let issued = match &request["standInRoleResultAttempt"] {
            Value::Null => attempt,
            value => value.as_u64().ok_or_else(denied)?,
        };
        if issued > attempt {
            return Err(denied());
        }
        if issued < attempt {
            // A superseded result has no live proof. Only handoff admission may
            // look up its exact durable receipt, never authorize a new turn.
            if matches!(purpose, TriggerUse::Current) {
                return Err(reservation_error(TaskRuntimeError::StandInRoleResultStale));
            }
        } else if intent["sourceRoute"].is_null() {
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
            "triggerAttempt":issued,"receipt":receipt}),
            saved,
            created,
        ))
    }

    pub(super) fn validate_coordination_target(
        &self,
        actor: &RuntimeTaskLink,
        intent: &Value,
        settings: &Value,
    ) -> Result<(), AppIpcError> {
        let device = required(intent, "targetDevice")?;
        if !self.role_grant_is_authorized(actor, intent) {
            return Err(denied());
        }
        if !settings["lifecycle"]["status"].is_null()
            || !actor_role_directory(
                actor,
                settings,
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
        Ok(())
    }

    pub(super) async fn lock_issue_coordination<'a>(
        &'a self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        device: &str,
        gate: &'a tokio::sync::Mutex<()>,
    ) -> Result<
        (
            tokio::sync::MutexGuard<'a, ()>,
            tokio::sync::MutexGuard<'a, ()>,
            Value,
            Value,
            Value,
        ),
        AppIpcError,
    > {
        let user = actor.runtime_handle["origin"]["userId"]
            .as_i64()
            .ok_or_else(denied)?;
        let origin = &actor.runtime_handle["origin"];
        let local = origin["projectStore"] == "local" && origin["trigger"] != "mention";
        let verify = async || {
            let settings = store
                .read_personal_stand_in(user, &self.device_id)
                .map_err(super::super::stand_in::settings_error)?;
            let (issue, _) = self
                .validate_issue_task_source(store, actor, &settings, user, Some(device))
                .await?;
            validate_coordination_assignment(actor, &issue)?;
            let authority = issue_scope::history_authority(actor, &issue);
            Ok::<_, AppIpcError>((settings, authority, issue))
        };
        let verify_gate = (!local).then(|| self.task_send_gate(&format!("stand-in-verify:{user}")));
        role_issue_budget(None)
            .read(&actor.local_task_id, "verify_issue_activation", async {
                // Local assignment reads are synchronous. Preserve the FIFO position of
                // simultaneous activations and check the assignment after both waits.
                if local {
                    let processing = gate.lock().await;
                    let queue = self.turn_queue_operation.lock().await;
                    let (settings, authority, issue) = verify().await?;
                    return Ok((processing, queue, settings, authority, issue));
                }
                // Never wait for a cloud response under either gate. A contended
                // gate invalidates the preceding proof, including on a replay.
                // Serialize per-user cloud revalidation so concurrent activations stay O(N).
                let _verify = verify_gate
                    .as_ref()
                    .expect("cloud verify gate")
                    .lock()
                    .await;
                loop {
                    if gate.try_lock().is_err() {
                        drop(gate.lock().await);
                    }
                    if self.turn_queue_operation.try_lock().is_err() {
                        drop(self.turn_queue_operation.lock().await);
                    }
                    let (settings, authority, issue) = verify().await?;
                    let Ok(processing) = gate.try_lock() else {
                        drop(gate.lock().await);
                        continue;
                    };
                    let Ok(queue) = self.turn_queue_operation.try_lock() else {
                        drop(processing);
                        drop(self.turn_queue_operation.lock().await);
                        continue;
                    };
                    let current = store
                        .read_personal_stand_in(user, &self.device_id)
                        .map_err(super::super::stand_in::settings_error)?;
                    if current["version"] != settings["version"] {
                        return Err(role_settings_changed());
                    }
                    return Ok((processing, queue, current, authority, issue));
                }
            })
            .await
    }

    pub(super) async fn activate_role_coordination(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        args: &Value,
        caller_command: Option<&str>,
        roles: &[Value],
    ) -> Result<Value, AppIpcError> {
        let user = actor.runtime_handle["origin"]["userId"]
            .as_i64()
            .ok_or_else(denied)?;
        let id = required(args, "taskId")?;
        let expected_attempt = args["attempt"].as_u64().ok_or_else(denied)?;
        let (target, target_created) = store
            .stand_in_role_request_with_created_at(id, user)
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
        {
            return Err(denied());
        }
        let verify_trigger = |record: &Value| {
            let purpose = if LocalTaskStore::matches_prepared_activation(record, expected_attempt)
                && caller_command.is_some()
                && record["preparedCoordination"]["activatedReceipt"].as_str() == caller_command
            {
                TriggerUse::Handoff
            } else {
                TriggerUse::Current
            };
            self.verified_coordination_trigger(store, actor, purpose)
        };
        let (mut activation, source, created) = verify_trigger(&target)?;
        if caller_command != activation["receipt"].as_str() {
            return Err(denied());
        }
        let trigger = required(&activation, "triggerTaskId")?.to_owned();
        validate_member_assignment_scope(
            &trigger,
            &source,
            &created,
            MemberAssignmentScope {
                scope: &activation["scope"],
                operation: "status",
                authority: None,
                issue: None,
                allow_explicit_null: false,
            },
        )?;
        let replayed = reconcile_activation(&target, &target, expected_attempt, &activation)?;
        validate_member_assignment_scope(
            id,
            &target,
            &target_created,
            MemberAssignmentScope {
                scope: &activation["scope"],
                operation: "continue",
                authority: None,
                issue: None,
                allow_explicit_null: !replayed,
            },
        )?;
        if replayed {
            activation["evidence"] = target["dependencyEvidence"][0].clone();
        } else {
            if self.result_was_consumed(actor, &source, &activation["receipt"]) {
                return Err(denied());
            }
            let outcome = if source["intent"]["sourceRoute"].is_null() {
                let link = self
                    .store
                    .read_task(&trigger, RuntimeTaskLink::shell_execution_snapshot)
                    .ok_or_else(denied)?;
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
        let (_guard, _queue, settings, authority, issue) = self
            .lock_issue_coordination(store, actor, device, &gate)
            .await?;
        // A concurrent activation may have advanced the target while evidence
        // was being read. Reconcile the accepted receipt before checking the
        // native attempt, which may already be running.
        let (current, current_created) = store
            .stand_in_role_request_with_created_at(id, user)
            .map_err(super::super::stand_in::settings_error)?
            .ok_or_else(denied)?;
        let replayed = reconcile_activation(&target, &current, expected_attempt, &activation)?;
        validate_member_assignment_scope(
            id,
            &current,
            &current_created,
            MemberAssignmentScope {
                scope: &activation["scope"],
                operation: "continue",
                authority: Some(&authority),
                issue: Some(&issue),
                allow_explicit_null: !replayed,
            },
        )?;
        if !replayed
            && !LocalTaskStore::prepared_coordination_scope_matches(
                id,
                &current["pendingPreparedCoordination"]["intent"],
                &activation["scope"],
                "continue",
                false,
            )
        {
            return Err(denied());
        }
        if replayed {
            activation["evidence"] = current["dependencyEvidence"][0].clone();
        }
        let intent = &current["intent"];
        self.validate_coordination_target(actor, intent, &settings)?;
        if !replayed && intent["sourceRoute"].is_null() {
            let link = self
                .store
                .read_task(id, RuntimeTaskLink::shell_execution_snapshot)
                .ok_or_else(denied)?;
            let pending_intent = &current["pendingPreparedCoordination"]["intent"];
            self.validate_local_role_attempt_binding(&link, pending_intent, user)?;
            self.validate_role_attempt_state_with_store(
                Some(store),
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
        let (row, replayed) =
            self.with_locked_delegation_command(actor, caller_command, false, || {
                let (current, source, created) = verify_trigger(&current)?;
                validate_member_assignment_scope(
                    &trigger,
                    &source,
                    &created,
                    MemberAssignmentScope {
                        scope: &current["scope"],
                        operation: "status",
                        authority: Some(&authority),
                        issue: Some(&issue),
                        allow_explicit_null: false,
                    },
                )?;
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
                    return Err(denied());
                }
                if !replayed
                    && self
                        .store
                        .read_task(&actor.local_task_id, |link| {
                            self.result_was_consumed(link, &source, &activation["receipt"])
                        })
                        .ok_or_else(denied)?
                {
                    return Err(result_consumed());
                }
                store
                    .activate_prepared_role_task(id, user, expected_attempt, &activation)
                    .map_err(reservation_error)
            })?;
        if !replayed && intent["sourceRoute"].is_null() {
            self.local_role_dispatch_wakeup.notify_one();
        }
        let response = if let Some(admission) = row["preparedCoordination"].get("admission") {
            let mut response = admission.clone();
            response["alreadyAccepted"] = json!(replayed);
            response
        } else {
            self.role_submission_response(user, id, &row, replayed)
        };
        self.remember_issue_delegation(actor, caller_command, intent, id, &response);
        Ok(response)
    }

    pub(super) async fn list_prepared_role_coordination(
        &self,
        actor: &RuntimeTaskLink,
        identity: &StandInMcpIdentity,
        caller_command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(super::super::stand_in::settings_error)?;
        let settings = store
            .personal_stand_in(identity.user, &self.device_id)
            .map_err(super::super::stand_in::settings_error)?;
        let (issue, _) = self
            .validate_issue_task_source(&store, actor, &settings, identity.user, None)
            .await?;
        validate_coordination_assignment(actor, &issue)?;
        let authority = issue_scope::history_authority(actor, &issue);
        self.with_current_delegation_command(actor, caller_command, false, || {
            let (activation, source, created) =
                self.verified_coordination_trigger(&store, actor, TriggerUse::Current)?;
            if caller_command != activation["receipt"].as_str() {
                return Err(denied());
            }
            let trigger = required(&activation, "triggerTaskId")?;
            validate_member_assignment_scope(
                trigger,
                &source,
                &created,
                MemberAssignmentScope {
                    scope: &activation["scope"],
                    operation: "status",
                    authority: Some(&authority),
                    issue: Some(&issue),
                    allow_explicit_null: false,
                },
            )?;
            let mut tasks = Vec::new();
            let targets = source["preparedTargets"].as_array().map(Vec::as_slice).unwrap_or_default();
            let records = store.prepared_role_targets(identity.user, targets).map_err(reservation_error)?;
            for target in targets {
                let Some(id) = target["taskId"].as_str() else { continue };
                let Some((record, target_created)) = records.get(id) else { continue };
                let Some(attempt) = target["attempt"].as_u64() else { continue };
                let Some(plan) = selectable_plan(record,attempt) else { continue };
                let activated = !plan["activatedReceipt"].is_null();
                if ["scope", "triggerTaskId", "triggerRoot", "triggerAttempt"].iter()
                        .any(|key| plan[*key] != activation[*key])
                    || record["cancelRequested"] == true || record["cancelGroup"] == true
                    || (record["coordinationCancelled"] == true && record["attempt"] == attempt)
                    || !self.role_grant_is_authorized(actor, &record["intent"])
                    || validate_member_assignment_scope(
                        id,
                        record,
                        target_created,
                        MemberAssignmentScope {
                            scope: &activation["scope"],
                            operation: "continue",
                            authority: Some(&authority),
                            issue: Some(&issue),
                            allow_explicit_null: !activated,
                        },
                    )
                    .is_err()
                    || (!activated
                        && !LocalTaskStore::prepared_coordination_scope_matches(
                            id,
                            &record["pendingPreparedCoordination"]["intent"],
                            &activation["scope"],
                            "continue",
                            false,
                        ))
                {
                    continue;
                }
                let status = if !activated { "waiting_for_dependencies" } else { remote_role_status(record) };
                tasks.push(json!({"taskId":id,"roleId":record["intent"]["roleId"],"title":record["intent"]["title"],
                    "attempt":attempt,"status":status}));
            }
            Ok(json!({"tasks":tasks,"nextCursor":null}))
        }).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ci_grants_require_the_current_owner_or_a_self_assignment() {
        let mut actor = RuntimeTaskLink::new_pending("parent".into(), "".into(), "Issue".into());
        let wake = super::super::super::stand_in_execution::assignment_wake_command(
            "parent",
            &json!("issue-1"),
        );
        actor.runtime_handle = json!({
            "origin":{"type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,
                "runtimeTaskId":"parent","userId":7,"deviceId":"mac","standInId":"role",
                "projectStore":"cloud","cloudProjectId":"project","loopItemId":"issue",
                "trigger":"assignment","humanAssignmentId":"issue-1","assignedByOwner":true},
            "executionRequest":{"runtime_command_id":wake, (ISSUE_COORDINATION_COMMAND):wake,
                "standInAutomatic":true}
        });
        let mut issue = json!({"assignment_history":[{"by_user_id":7}]});
        assert!(issue_scope::trusted_ci_dispatch(
            &actor,
            Some(&wake),
            &issue
        ));
        issue["assignment_history"] = json!([{"by_user_id":7},{"by_user_id":8}]);
        assert!(!issue_scope::trusted_ci_dispatch(
            &actor,
            Some(&wake),
            &issue
        ));
        assert!(!issue_scope::trusted_ci_dispatch(
            &actor,
            Some(&wake),
            &Value::Null
        ));
        actor.runtime_handle["executionRequest"] = json!({
            "runtime_command_id":"direct", (ISSUE_COORDINATION_COMMAND):"direct"
        });
        assert!(issue_scope::trusted_ci_dispatch(
            &actor,
            Some("direct"),
            &issue
        ));
        assert!(!issue_scope::trusted_ci_dispatch(
            &actor,
            Some(&wake),
            &issue
        ));
    }

    #[test]
    fn coordination_retains_formal_assignment_across_mentions_but_rejects_reassignment() {
        let mut origin = json!({"type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,"runtimeTaskId":"parent","userId":7,"deviceId":"mac","standInId":"role","projectStore":"local","cloudProjectId":"project","loopItemId":"issue","trigger":"assignment","humanAssignmentId":"issue-1"});
        let scope = issue_coordination_scope(&origin).unwrap();
        origin["coordinationAssignmentId"] =
            json!(formal_coordination_assignment(&origin).unwrap());
        origin["trigger"] = json!("mention");
        origin["triggerCommentId"] = json!("comment");
        origin["humanAssignmentId"] = json!("mention:comment");
        assert_eq!(issue_coordination_scope(&origin), Some(scope.clone()));
        let mut intent = json!({"roleDelegation":{"ancestors":["parent"]}});
        let binding = json!({"scope":scope,"taskId":"site","operations":["status"]});
        let bind = |intent: &mut Value, grant| {
            issue_scope::bind_task_grant(intent, 7, "parent", "root", grant)
        };
        bind(&mut intent, binding.clone()).unwrap();
        let mut renewed = binding.clone();
        renewed["scope"]["humanAssignmentId"] = json!("issue-2");
        assert!(bind(&mut intent, renewed).is_err());
        let mut wrong = binding.clone();
        wrong["taskId"] = json!("other");
        assert!(bind(&mut intent, wrong).is_err());
        let mut expanded = binding.clone();
        expanded["operations"] = json!(["status", "continue"]);
        bind(&mut intent, expanded).unwrap();
        assert_eq!(intent[ISSUE_GRANT]["coordination"], binding);
        let mut actor = RuntimeTaskLink::new_pending("parent".into(), "".into(), "Issue".into());
        actor.runtime_handle = json!({"origin":origin,"standInRoleConsumedResults":["consumed"]});
        let mut issue = json!({"assignee_user_id":7,"metadata":{"assignment_history":[{}]}});
        assert!(validate_coordination_assignment(&actor, &issue).is_ok());
        let direct = json!({"intent":intent});
        assert!(IssueRoleCheck::Delegation
            .validate_role_assignment(&actor, &issue, &direct)
            .is_ok());
        let mut reassigned = actor.clone();
        reassigned.runtime_handle["origin"]["coordinationAssignmentId"] = json!("issue-2");
        issue["metadata"]["assignment_history"] = json!([{}, {}]);
        assert!(validate_coordination_assignment(&reassigned, &issue).is_ok());
        assert!(IssueRoleCheck::Delegation
            .validate_role_assignment(&reassigned, &issue, &direct)
            .is_err());
        assert!(IssueRoleCheck::OwnerContinuation
            .validate_role_assignment(&reassigned, &issue, &direct)
            .is_ok());
        reassigned.runtime_handle["origin"]["loopItemId"] = json!("unrelated");
        assert!(IssueRoleCheck::OwnerContinuation
            .validate_role_assignment(&reassigned, &issue, &direct)
            .is_err());
        assert!(validate_coordination_assignment(&actor, &issue).is_err());
        let mut row = json!({"coordinatedResult":{"scope":scope,"receipt":"result"}});
        row["coordinatedResult"]["scope"]["humanAssignmentId"] = json!("previous");
        assert!(!coordination_is_current(&actor, &row));
        assert!(IssueRoleCheck::OwnerContinuation.matches_coordination(&actor, &row));
        row["coordinatedResult"]["scope"]["loopItemId"] = json!("unrelated");
        assert!(!IssueRoleCheck::OwnerContinuation.matches_coordination(&actor, &row));
        let root = tempfile::tempdir().unwrap();
        let _guard = crate::test_env::lock();
        let _home = crate::runtime_work::handler::tests::ScalarEnv::set(
            "WEGENT_EXECUTOR_HOME",
            root.path().to_str().unwrap(),
        );
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        assert!(handler.result_was_consumed(&actor, &json!({}), &json!("consumed")));
        assert!(!handler.result_was_consumed(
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
