//! Admit a new turn on the exact branch previously dispatched by this actor.
use super::super::stand_in::settings_error;
use super::super::stand_in_proposal_continuations::OWNER;
use super::super::stand_in_role_dependencies::LocalRoleRequestContext;
use super::super::stand_in_role_results::role_result_receipt;
use super::*;

pub(in crate::runtime_work::handler) struct RoleContinuationAdmission<'a, 'lock, 'guard> {
    pub(in crate::runtime_work::handler) store: &'a LocalTaskStore,
    pub(in crate::runtime_work::handler) processing: &'lock tokio::sync::Mutex<()>,
    pub(in crate::runtime_work::handler) guard:
        &'guard mut Option<tokio::sync::MutexGuard<'lock, ()>>,
    pub(in crate::runtime_work::handler) source_policy: bool,
    pub(in crate::runtime_work::handler) issue: Option<&'a Value>,
}

pub(super) fn role_dependencies(args: &Value) -> Result<Value, AppIpcError> {
    let Some(value) = args.get("dependsOn") else {
        return Ok(Value::Null);
    };
    let ids = value
        .as_array()
        .filter(|ids| ids.len() <= MAX_ROLE_TASKS && ids.iter().all(Value::is_string))
        .ok_or_else(|| {
            AppIpcError::new(
                "delegation_dependency_invalid",
                "Expected prerequisite task IDs",
            )
        })?;
    Ok(if ids.is_empty() {
        Value::Null
    } else {
        value.clone()
    })
}

pub(super) fn matches_delegation_command(
    actor: &RuntimeTaskLink,
    caller_command: Option<&str>,
    requires_owner_message: bool,
) -> bool {
    let Some(command) = caller_command else {
        return !requires_owner_message;
    };
    let request = &actor.runtime_handle["executionRequest"];
    let origin = &actor.runtime_handle["origin"];
    request["runtime_command_id"] == command
        && (!requires_owner_message
            || (request["standInRoleResultRoot"].is_null()
                && ((supports_role_delegation(origin) && request[OWNER]["commandId"] == command)
                    || supports_issue_role_delegation(origin)
                    || supports_task_derivation(origin))))
}

pub(super) fn admitted_primary_followup(admitted: &Value, current: &Value) -> bool {
    // A subsequent owner message may advance the generation before delivery.
    admitted["cancelled"] == false
        && current["cancelled"] == false
        && admitted["commandId"].is_string()
        && ["taskId", "userId", "deviceId", "roleId"]
            .iter()
            .all(|key| admitted[*key] == current[*key])
        && match (admitted["revision"].as_u64(), current["revision"].as_u64()) {
            (Some(before), Some(now)) => before < now || (before == now && admitted == current),
            _ => false,
        }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn primary_followup_is_authorized(&self, source: &str, admitted: &Value) -> bool {
        self.current_stand_in_owner_request(source)
            .is_some_and(|current| admitted_primary_followup(admitted, &current))
            && self.stand_in_followup_is_after_last_stop(source, admitted)
    }

    pub(in crate::runtime_work::handler) fn validate_local_primary_followup(
        &self,
        intent: &Value,
    ) -> Result<(), AppIpcError> {
        if intent["roleId"] == "@primary" && intent["followupOwnerRequest"].is_object() {
            let source = intent["sourceTaskId"].as_str().ok_or_else(denied)?;
            if !self.primary_followup_is_authorized(source, &intent["followupOwnerRequest"]) {
                return Err(denied());
            }
        }
        Ok(())
    }

    pub(in crate::runtime_work::handler) async fn with_current_delegation_command<T>(
        &self,
        actor: &RuntimeTaskLink,
        caller_command: Option<&str>,
        requires_owner_message: bool,
        operation: impl FnOnce() -> Result<T, AppIpcError>,
    ) -> Result<T, AppIpcError> {
        let owner = supports_role_delegation(&actor.runtime_handle["origin"]);
        let scoped = supports_issue_role_delegation(&actor.runtime_handle["origin"])
            || supports_task_derivation(&actor.runtime_handle["origin"]);
        let _queue = if owner || scoped {
            Some(self.turn_queue_operation.lock().await)
        } else {
            None
        };
        self.with_locked_delegation_command(
            actor,
            caller_command,
            requires_owner_message,
            operation,
        )
    }

    // The caller holds the turn queue for the duration of a scoped admission.
    pub(super) fn with_locked_delegation_command<T>(
        &self,
        actor: &RuntimeTaskLink,
        caller_command: Option<&str>,
        requires_owner_message: bool,
        operation: impl FnOnce() -> Result<T, AppIpcError>,
    ) -> Result<T, AppIpcError> {
        let owner = supports_role_delegation(&actor.runtime_handle["origin"]);
        let scoped = supports_issue_role_delegation(&actor.runtime_handle["origin"])
            || supports_task_derivation(&actor.runtime_handle["origin"]);
        let _lifecycle = (owner || scoped).then(|| {
            self.stand_in_lifecycle_gate
                .lock()
                .expect("stand-in lifecycle gate poisoned")
        });
        if owner && !self.has_current_stand_in_owner_request(actor) {
            return Err(denied());
        }
        if (caller_command.is_some() || requires_owner_message)
            && !self
                .store
                .read_task(&actor.local_task_id, |link| {
                    !matches!(link.status.as_str(), "archived" | "cancelled")
                        && link.runtime_handle["origin"] == actor.runtime_handle["origin"]
                        && matches_delegation_command(link, caller_command, requires_owner_message)
                })
                .unwrap_or(false)
        {
            return Err(denied());
        }
        operation()
    }

    pub(in crate::runtime_work::handler) async fn continue_assistant_task<'lock>(
        &self,
        identity: &StandInMcpIdentity,
        actor: &RuntimeTaskLink,
        args: &Value,
        caller_command: Option<&str>,
        processing: &'lock tokio::sync::Mutex<()>,
        guard: &mut Option<tokio::sync::MutexGuard<'lock, ()>>,
    ) -> Result<Value, AppIpcError> {
        use super::super::stand_in_tasks::required;
        let id = required(args, "taskId")?;
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let saved = store
            .stand_in_role_request(id, identity.user)
            .map_err(settings_error)?
            .ok_or_else(denied)?;
        let intent = &saved["intent"];
        let origin = &actor.runtime_handle["origin"];
        if intent["roleId"] != "@primary"
            || !(supports_role_delegation(origin)
                || supports_issue_role_delegation(origin)
                || supports_task_derivation(origin))
            || !matches_delegation_command(actor, caller_command, true)
        {
            return Err(denied());
        }
        if supports_issue_role_delegation(origin) {
            self.authorize_issue_task_execution(
                actor,
                identity.user,
                intent["targetDevice"].as_str(),
            )
            .await?;
        }
        if intent["sourceRoute"].is_null() {
            let link = self.stand_in_orchestration_task(id).ok_or_else(denied)?;
            self.validate_local_role_attempt_binding(&link, intent, identity.user)?;
            self.validate_continued_read_sources(identity, &link, args)?;
        } else {
            // Remote primary requests cannot carry device-local read references.
            super::super::stand_in_read_sources::validate_continued_source_selection(&[], args)?;
        }
        let role = json!({"id":"@primary","executionDeviceId":intent["targetDevice"]});
        let message = required(args, "message")?;
        let input = json!({
            "taskId":id, "roleDelegation":delegation_metadata(actor, "@owner", "@primary")?,
            "requestId":required(args, "requestId")?, "message":message, "requestBrief":message,
        });
        let result = self
            .continue_role_task(
                actor,
                &role,
                input,
                caller_command,
                Some(saved.into()),
                RoleContinuationAdmission {
                    store: &store,
                    processing,
                    guard,
                    source_policy: false,
                    issue: None,
                },
            )
            .await?;
        Ok(Self::assistant_task_receipt(result, id))
    }

    pub(in crate::runtime_work::handler) async fn continue_coordinated_assistant_task(
        &self,
        identity: &StandInMcpIdentity,
        target: &RuntimeTaskLink,
        args: &Value,
        admission: RoleContinuationAdmission<'_, '_, '_>,
    ) -> Result<Value, AppIpcError> {
        admission.guard.as_ref().ok_or_else(denied)?;
        let batch = identity.coordinator_batch.as_deref().ok_or_else(denied)?;
        let id = &target.local_task_id;
        let saved = self
            .local_owner_task_request(admission.store, target, identity.user)?
            .ok_or_else(denied)?;
        let intent = &saved["intent"];
        let branch = &intent["roleDelegation"];
        let source = self
            .local_task_link(intent["sourceTaskId"].as_str().ok_or_else(denied)?)
            .filter(|source| {
                supports_role_delegation(&source.runtime_handle["origin"])
                    && owned_role_task(source, identity.user, &self.device_id)
            })
            .ok_or_else(denied)?;
        self.validate_continued_read_sources(identity, target, args)?;
        let role = json!({"id":"@primary","executionDeviceId":self.device_id});
        use sha2::{Digest, Sha256};
        let request = super::super::stand_in_tasks::required(args, "requestId")?;
        let message = super::super::stand_in_tasks::required(args, "message")?;
        let request = format!(
            "coordinator:{:x}",
            Sha256::digest(json!([batch, request]).to_string())
        );
        let input = json!({
            "taskId":id, "roleDelegation":branch, "requestId":request,
            "message":message, "requestBrief":message,
        });
        let result = super::super::dispatch::boxed_rpc(|| {
            self.continue_role_task(&source, &role, input, None, Some(saved.into()), admission)
        })
        .await?;
        Ok(Self::assistant_task_receipt(result, id))
    }

    pub(in crate::runtime_work::handler) fn assistant_task_receipt(
        mut result: Value,
        id: &str,
    ) -> Value {
        result["success"] = result["accepted"].clone();
        if let Some(device) = result["deviceId"].as_str() {
            result["conversationId"] = json!(crate::workbench_control::conversation_id(device, id));
        }
        result
    }

    pub(super) async fn continue_role_task(
        &self,
        actor: &RuntimeTaskLink,
        role: &Value,
        mut input: Value,
        caller_command: Option<&str>,
        saved: Option<dynamic::ContinuationTarget>,
        admission: RoleContinuationAdmission<'_, '_, '_>,
    ) -> Result<Value, AppIpcError> {
        let RoleContinuationAdmission {
            store,
            processing,
            guard,
            source_policy,
            issue: issue_context,
        } = admission;
        let user = actor.runtime_handle["origin"]["userId"]
            .as_i64()
            .ok_or_else(denied)?;
        let source = actor.local_task_id.as_str();
        let mut branch = input["roleDelegation"].take();
        let request_root = branch["root"].as_str().ok_or_else(denied)?.to_owned();
        let id = super::super::stand_in_tasks::required(&input, "taskId")?;
        let (saved, coordinated_creation, target_created) = match saved {
            Some(dynamic::ContinuationTarget {
                record,
                coordinated_creation,
            }) => (record, coordinated_creation, None),
            None => {
                let (record, created) = store
                    .stand_in_role_request_with_created_at(id, user)
                    .map_err(settings_error)?
                    .ok_or_else(denied)?;
                (record, None, Some(created))
            }
        };
        let mut intent = saved["intent"].clone();
        intent
            .as_object_mut()
            .ok_or_else(denied)?
            .remove("repositories");
        // An explicit owner message may select an older task. The task's original
        // group still owns its ancestry, dependencies, cancellation and routing.
        let task_root = saved["root"].as_str().ok_or_else(denied)?;
        let later_message = task_root != request_root;
        let prepared = input["preparedCoordination"].is_object();
        let issue = supports_issue_role_delegation(&actor.runtime_handle["origin"]);
        let dynamic = coordinated_creation.is_some();
        let requires_owner_message = (later_message && !dynamic) || prepared;
        if !matches_delegation_command(actor, caller_command, requires_owner_message)
            || (issue
                && requires_owner_message
                && !issue_scope::trusted_issue_dispatch(actor, caller_command))
        {
            return Err(denied());
        }
        branch["root"] = json!(task_root);
        // Follow-ups keep the original CI target. Callers cannot add or replace it.
        if let Some(target) = intent["roleDelegation"].get(ci::TARGET) {
            branch[ci::TARGET] = target.clone();
        }
        if intent["roleDelegation"] != branch
            || intent["sourceTaskId"] != source
            || intent["sourceDevice"] != self.device_id
            || intent["roleId"] != role["id"]
        {
            return Err(denied());
        }
        if intent["targetDevice"] != role["executionDeviceId"] {
            return Err(AppIpcError::new(
                "role_device_changed",
                "The specialist has moved to another device",
            ));
        }
        if issue && role["id"] != "@primary" {
            if dynamic {
                let binding = issue_scope::result_task_grant(actor, id, &intent)?;
                issue_scope::bind_task_grant(&mut intent, user, source, task_root, binding)?;
            } else if let Some(binding) = issue_scope::trusted_task_grant(actor, caller_command, id)
            {
                let unbound = intent
                    .get(ISSUE_GRANT)
                    .and_then(|grant| grant.get("coordination"))
                    .is_none_or(Value::is_null);
                let created_at = target_created
                    .as_deref()
                    .or(coordinated_creation.as_deref());
                let can_bind = !unbound
                    || issue_context
                        .zip(created_at)
                        .is_some_and(|(issue_value, created)| {
                            let authority = issue_scope::history_authority(actor, issue_value);
                            coordination::validate_member_assignment_scope(
                                id,
                                &saved,
                                created,
                                coordination::MemberAssignmentScope {
                                    scope: &binding["scope"],
                                    operation: "continue",
                                    authority: Some(&authority),
                                    issue: Some(issue_value),
                                    allow_explicit_null: true,
                                },
                            )
                            .is_ok()
                        });
                if prepared && !can_bind {
                    return Err(denied());
                }
                if can_bind {
                    issue_scope::bind_task_grant(&mut intent, user, source, task_root, binding)?;
                }
            }
        }
        intent["followupRequestId"] = input["requestId"].clone();
        intent["requestBrief"] = input["requestBrief"].clone();
        intent["message"] = input["message"].clone();
        if prepared {
            intent["preparedCoordination"] = input["preparedCoordination"].clone();
        }
        if source_policy {
            intent["followupSourcePolicy"] = json!(true);
        } else {
            intent
                .as_object_mut()
                .ok_or_else(denied)?
                .remove("followupSourcePolicy");
        }
        if role["id"] == "@primary" && supports_role_delegation(&actor.runtime_handle["origin"]) {
            intent["followupOwnerRequest"] =
                actor.runtime_handle["executionRequest"][OWNER].clone();
        }
        if input["dependsOn"].is_null() {
            intent
                .as_object_mut()
                .ok_or_else(denied)?
                .remove("dependsOn");
        } else {
            intent["dependsOn"] = input["dependsOn"].clone();
        }

        if !intent["sourceRoute"].is_null() {
            let connection = self.require_runtime_connection()?;
            if self.connected_runtime_user(&connection).await? != user
                || intent["sourceRoute"] != self.cloud_device_id()?
            {
                return Err(denied());
            }
        }
        if super::has_bound_role_grant(&intent) {
            if user != 0 {
                let connection = self.require_runtime_connection()?;
                self.verify_role_grant_connection(&connection, user).await?;
            }
            if !self.role_grant_is_authorized(actor, &intent) {
                return Err(denied());
            }
        }
        if let Some(created) = coordinated_creation {
            return self
                .continue_issue_result(
                    store,
                    actor,
                    caller_command,
                    (&saved, &created),
                    &intent,
                    processing,
                )
                .await;
        }
        let lookup = || {
            store
                .replayed_stand_in_role_followup(id, user, &request_root, &intent)
                .map_err(reservation_error)
        };
        // A cross-request replay can bind the old receipt to this new request.
        let replay = if requires_owner_message {
            self.with_current_delegation_command(
                actor,
                caller_command,
                requires_owner_message,
                lookup,
            )
            .await?
        } else {
            lookup()?
        };
        if let Some(previous) = replay {
            return Ok(self.role_followup_submission_response(user, id, &previous, &intent, true));
        }
        let attempt = saved["attempt"].as_u64().unwrap_or(0);
        let next = attempt.checked_add(1).ok_or_else(denied)?;
        if intent["sourceRoute"].is_null() {
            let link = self.local_task_link(id).ok_or_else(denied)?;
            self.validate_local_role_attempt_binding(&link, &intent, user)?;
            self.validate_role_attempt_state_with_store(
                Some(store),
                Some(&link),
                &intent,
                user,
                next,
                false,
            )?;
            if role_attempt(&link) != attempt
                || (source_policy && !self.role_attempt_is_admitted(&link, user, attempt))
            {
                return Err(AppIpcError::new(
                    "conflict",
                    "The specialist has a pending turn",
                ));
            }
            self.ensure_role_result_delivered_before_continuation(&link)
                .await?;
        } else if saved["resultReceipt"].is_null() && saved["pendingResult"]["status"] == "done" {
            // The parent queue can accept the result before the relay records its receipt.
            let receipt = role_result_receipt(&saved["pendingResult"])?;
            if self
                .parent_role_result_receipt(source, user, receipt)
                .await?
                .is_some()
            {
                store
                    .record_remote_stand_in_role_result(id, user, attempt, "done", Some(receipt))
                    .map_err(settings_error)?;
            }
        }
        // Commit the same continuation receipt before either device prepares
        // execution. Preparation errors belong to the newly admitted attempt.
        let (row, replayed) = self
            .with_current_delegation_command(actor, caller_command, requires_owner_message, || {
                store
                    .continue_stand_in_role_request(id, user, &request_root, &intent, Some(attempt))
                    .map_err(reservation_error)
            })
            .await?;
        let admitted_intent = &row["intent"];
        if !prepared
            && !replayed
            && admitted_intent["sourceRoute"].is_null()
            && admitted_intent["dependsOn"].is_null()
        {
            super::super::dispatch::boxed_rpc(|| async {
                let settings = store
                    .read_personal_stand_in(user, &self.device_id)
                    .map_err(settings_error);
                self.start_and_record_local_role_request(
                    id,
                    &row,
                    actor,
                    &Value::Null,
                    LocalRoleRequestContext {
                        store,
                        settings,
                        processing,
                        guard,
                    },
                )
                .await
            })
            .await?;
        }
        Ok(self.role_followup_submission_response(user, id, &row, &intent, replayed))
    }

    fn role_followup_submission_response(
        &self,
        user: i64,
        id: &str,
        row: &Value,
        intent: &Value,
        replayed: bool,
    ) -> Value {
        let pending = &row["pendingPreparedCoordination"];
        if intent["preparedCoordination"].is_object()
            && pending["intent"]["followupRequestId"] == intent["followupRequestId"]
        {
            return json!({"accepted":true,"alreadyAccepted":replayed,"taskId":id,"deviceId":row["intent"]["targetDevice"],
                "status":"waiting_for_dependencies","attempt":pending["baseAttempt"].as_u64().unwrap_or(0)+1,
                "preparedForTaskId":pending["intent"]["preparedCoordination"]["triggerTaskId"]});
        }
        self.role_submission_response(user, id, row, replayed)
    }

    pub(in crate::runtime_work::handler) fn role_submission_response(
        &self,
        user: i64,
        id: &str,
        row: &Value,
        replayed: bool,
    ) -> Value {
        let mut status = remote_role_status(row);
        let local = self.accepted_local_role_branch(user, id, row);
        if let Some(link) = local.as_ref().filter(|_| status == "dispatched") {
            status = self.role_execution_status(link, true);
            if status == "done" && self.role_task_has_unprocessed_children(link, user) {
                status = "running";
            }
        }
        let mut response = json!({"accepted":true,"alreadyAccepted":replayed,"taskId":id,
            "deviceId":row["intent"]["targetDevice"], "status":status,
            "attempt":row["attempt"].as_u64().unwrap_or(0)});
        if row["preparedCoordination"].is_object() {
            response["preparedForTaskId"] = row["preparedCoordination"]["triggerTaskId"].clone();
        }
        if let Some(error) = row["terminalError"].as_str() {
            response["accepted"] = json!(false);
            response["errorCode"] = json!(error);
        }
        if replayed && local.is_some() {
            response["alreadyExists"] = json!(true);
        }
        response
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_followup_matches_delegation_command_for_conversation_history_and_continuation() {
        let origin = json!({
            "type": "issue_dispatch",
            "initiatedBy": "stand_in",
            "publicConversation": true,
            "userId": 7,
            "deviceId": "mac",
            "standInId": "dispatcher",
            "runtimeTaskId": "issue-1",
            "projectStore": "cloud",
            "cloudProjectId": "project",
            "loopItemId": "item-1"
        });
        let mut actor = RuntimeTaskLink::new_pending("issue-1".into(), "".into(), "Issue".into());
        actor.runtime_handle = json!({
            "origin": origin,
            "executionRequest": {
                "user_id": 7,
                "runtime_command_id": "cmd-2"
            }
        });
        assert!(matches_delegation_command(&actor, Some("cmd-2"), true));
        assert!(!matches_delegation_command(&actor, Some("cmd-1"), true));
        actor.runtime_handle["executionRequest"]["standInRoleResultRoot"] = json!("root-1");
        assert!(!matches_delegation_command(&actor, Some("cmd-2"), true));
        assert!(matches_delegation_command(&actor, Some("cmd-2"), false));
    }
}
