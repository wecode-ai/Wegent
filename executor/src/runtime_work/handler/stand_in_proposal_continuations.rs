//! Configuration acceptance resumes only its verified, still-current owner request.
use super::stand_in_subagents::{matches_parent_turn, COMMAND_PREFIX, RESUME_MARKER};
use super::*;
use crate::runtime_work::store::OWNER_STOPPED_THROUGH;
use crate::task_runtime::mcp::StandInMcpIdentity;
use wegent_local_task_store::StandInProfileDraft;

pub(super) const OWNER: &str = "standInOwnerRequest";
pub(super) const EXPECTED: &str = "standInExpectedOwnerRequest";
pub(super) const ISSUE_COORDINATION_COMMAND: &str = "standInIssueCoordinationCommand";

fn owner_command_conversation_identity(origin: &Value) -> Option<String> {
    if origin["type"] != "stand_in_identity" {
        return None;
    }
    let user = origin["userId"].as_i64().filter(|id| *id >= 0)?;
    stand_in_conversations::scoped_conversation_task_id(
        user,
        origin["standInId"].as_str(),
        &origin["conversationScope"],
    )
    .ok()
}

#[cfg(test)]
#[path = "stand_in_proposal_continuations_tests.rs"]
mod tests;

pub(super) fn owner_revision_is_after_last_stop(link: &RuntimeTaskLink, revision: u64) -> bool {
    link.runtime_handle[OWNER_STOPPED_THROUGH]
        .as_u64()
        .is_none_or(|stopped_through| revision > stopped_through)
}

fn denied() -> AppIpcError {
    AppIpcError::new(
        "owner_request_changed",
        "The original owner request is no longer current",
    )
}

fn merge_owner_state(left: &Value, right: &Value) -> Option<Value> {
    let mut left_identity = left.as_object()?.clone();
    let mut right_identity = right.as_object()?.clone();
    let left_cancelled = left_identity.remove("cancelled")?.as_bool()?;
    let right_cancelled = right_identity.remove("cancelled")?.as_bool()?;
    if left_identity != right_identity {
        return None;
    }
    let mut owner = left.clone();
    owner["cancelled"] = json!(left_cancelled || right_cancelled);
    Some(owner)
}

fn project_owner_state(current: &Value, incoming: &Value) -> Option<Value> {
    let incoming_revision = incoming["revision"].as_u64()?;
    incoming["cancelled"].as_bool()?;
    if current.is_null() {
        return Some(incoming.clone());
    }
    match current["revision"].as_u64()?.cmp(&incoming_revision) {
        std::cmp::Ordering::Less => Some(incoming.clone()),
        std::cmp::Ordering::Equal => merge_owner_state(current, incoming),
        std::cmp::Ordering::Greater => None,
    }
}

pub(super) fn stale_native_resume(link: &RuntimeTaskLink, request: &ExecutionRequest) -> bool {
    request.extra.get(RESUME_MARKER) == Some(&Value::Bool(true))
        && (!request
            .extra
            .get("runtime_command_id")
            .and_then(Value::as_str)
            .is_some_and(|command| matches_parent_turn(link, command))
            || native_resume_owner(link).as_ref() != request.extra.get(EXPECTED))
}

fn native_resume_owner(link: &RuntimeTaskLink) -> Option<Value> {
    let persisted = &link.runtime_handle[OWNER];
    let profile = &link.runtime_handle["executionRequest"][OWNER];
    let mut owner = project_owner_state(persisted, profile)
        .or_else(|| persisted.is_object().then(|| persisted.clone()))?;
    if !owner_revision_is_after_last_stop(link, owner["revision"].as_u64()?) {
        owner["cancelled"] = json!(true);
    }
    Some(owner)
}

impl RuntimeWorkRpcHandler {
    pub(super) fn stamp_direct_issue_coordination(&self, request: &mut ExecutionRequest) {
        if !super::automatic_turns::is_automatic_input(request)
            && !request
                .extra
                .get("source")
                .is_some_and(|source| source["source"] == "im")
            && request.extra.get("issueFeedbackId").is_none()
            && request
                .extra
                .get("resource_event_keys")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty)
            && request
                .extra
                .get("origin")
                .and_then(super::stand_in_role_delegation::issue_coordination_scope)
                .is_some()
        {
            if let Some(command) = request
                .extra
                .get("runtime_command_id")
                .filter(|command| command.is_string())
                .cloned()
            {
                request
                    .extra
                    .insert(ISSUE_COORDINATION_COMMAND.into(), command);
            }
        }
    }

    pub(super) fn current_stand_in_owner_request(&self, task: &str) -> Option<Value> {
        let link = self.local_task_link(task)?;
        let mut candidates = vec![
            link.runtime_handle[OWNER].clone(),
            link.runtime_handle["executionRequest"][OWNER].clone(),
        ];
        candidates.extend(
            self.turn_scheduler
                .lock()
                .ok()?
                .queued_turns
                .iter()
                .filter(|turn| turn.local_task_id == task)
                .filter_map(|turn| turn.request.extra.get(OWNER).cloned()),
        );
        // An immediately started input is durable in the command journal before
        // the independently persisted task link receives its generation.
        candidates.extend(
            self.command_journal
                .lock()
                .ok()?
                .values()
                .filter(|command| command.turn.local_task_id == task)
                .filter_map(|command| command.turn.request.extra.get(OWNER).cloned()),
        );
        candidates.retain(|value| {
            value["taskId"] == task
                && value["deviceId"] == self.device_id
                && value["userId"] == link.runtime_handle["origin"]["userId"]
                && value["roleId"] == link.runtime_handle["origin"]["standInId"]
        });
        let revision = candidates
            .iter()
            .filter_map(|value| value["revision"].as_u64())
            .max()?;
        let mut current = candidates
            .into_iter()
            .filter(|value| value["revision"] == revision);
        let first = current.next()?;
        let first = merge_owner_state(&first, &first)?;
        let first = current.try_fold(first, |owner, candidate| {
            merge_owner_state(&owner, &candidate)
        })?;
        (first["taskId"] == task && first["deviceId"] == self.device_id).then_some(first)
    }

    pub(super) fn stamp_stand_in_owner_request(
        &self,
        task: &str,
        request: &mut ExecutionRequest,
        activity: bool,
        direct_owner_input: bool,
    ) -> Result<(), AppIpcError> {
        let expected = request
            .extra
            .remove(EXPECTED)
            .filter(|owner| !owner.is_null());
        request.extra.remove(OWNER);
        request.extra.remove(RESUME_MARKER);
        request.extra.remove(ISSUE_COORDINATION_COMMAND);
        let native_completion = activity
            && request
                .extra
                .get("runtime_command_id")
                .and_then(Value::as_str)
                .is_some_and(|id| id.starts_with(COMMAND_PREFIX));
        if native_completion {
            request.extra.insert(RESUME_MARKER.into(), json!(true));
        }
        if !activity {
            request.extra.remove("standInRoleResultRoot");
            request.extra.remove("standInRoleResultTaskId");
            request.extra.remove("standInRoleResultAttempt");
        }
        let origin = request.extra.get("origin").cloned().unwrap_or(Value::Null);
        if crate::task_runtime::personal_stand_in::supports_issue_role_delegation(&origin)
            && !activity
            && direct_owner_input
            && matches!(origin["trigger"].as_str(), Some("assignment" | "manual"))
            && origin["triggerCommentId"]
                .as_str()
                .is_none_or(str::is_empty)
            && super::stand_in_role_delegation::issue_coordination_scope(&origin).is_some()
            && request.extra.get("issueFeedbackId").is_none()
            && request
                .extra
                .get("resource_event_keys")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty)
        {
            let direct = !super::automatic_turns::is_automatic_input(request)
                && !request
                    .extra
                    .get("source")
                    .is_some_and(|source| source["source"] == "im");
            if let Some(command) = request
                .extra
                .get("runtime_command_id")
                .and_then(Value::as_str)
            {
                use sha2::{Digest, Sha256};
                let assignment = format!(
                    "stand-in-wake:{:x}",
                    Sha256::digest(
                        json!([task, origin["humanAssignmentId"]])
                            .to_string()
                            .as_bytes()
                    )
                );
                if direct || command == assignment {
                    request
                        .extra
                        .insert(ISSUE_COORDINATION_COMMAND.into(), json!(command));
                }
            }
        }
        if origin["type"] != "stand_in_identity" {
            return Ok(());
        }
        let user = request
            .extra
            .get("user_id")
            .and_then(Value::as_i64)
            .filter(|id| *id >= 0)
            .ok_or_else(denied)?;
        let role = origin["standInId"].as_str();
        if origin["userId"] != user
            || origin["deviceId"] != self.device_id
            || !self.matches_identity_conversation(user, role, &origin["conversationScope"], task)
        {
            return Err(denied());
        }
        let current = if native_completion {
            self.store
                .read_loaded_task(task, native_resume_owner)
                .flatten()
                .filter(|owner| {
                    owner["taskId"] == task
                        && owner["userId"] == user
                        && owner["deviceId"] == self.device_id
                        && owner["roleId"].as_str() == role
                })
        } else {
            self.current_stand_in_owner_request(task)
        };
        if native_completion && current != expected {
            return Err(denied());
        }
        if activity {
            if let Some(expected) = expected {
                if current.as_ref() != Some(&expected) || expected["cancelled"] == true {
                    return Err(denied());
                }
                request.extra.insert(EXPECTED.into(), expected);
            }
            if let Some(current) = current {
                request.extra.insert(OWNER.into(), current);
            }
        } else {
            let revision = current
                .as_ref()
                .and_then(|value| value["revision"].as_u64())
                .unwrap_or(0)
                + 1;
            let mut owner = json!({"id":uuid::Uuid::new_v4().to_string(),"revision":revision,"taskId":task,"userId":user,"deviceId":self.device_id,"roleId":role,"cancelled":false});
            if direct_owner_input
                && !super::automatic_turns::is_automatic_input(request)
                && !request
                    .extra
                    .get("source")
                    .is_some_and(|source| source["source"] == "im")
            {
                if let Some(command) = request
                    .extra
                    .get("runtime_command_id")
                    .and_then(Value::as_str)
                {
                    owner["commandId"] = json!(command);
                }
            }
            request.extra.insert(OWNER.into(), owner);
        }
        Ok(())
    }

    pub(super) fn record_stand_in_owner_admission(&self, task: &str, owner: &Value) {
        self.store.update_task(task, |link| {
            if let Some(projected) = project_owner_state(&link.runtime_handle[OWNER], owner) {
                link.runtime_handle[OWNER] = projected;
            }
        });
    }

    pub(super) fn bind_stand_in_owner_command(&self, payload: &mut Value, activity: bool) {
        // Native replies resolve the live turn through its input channel.
        if activity
            || payload.get("commandId").is_some()
            || request_user_input_response(payload)
                .is_some_and(|reply| reply["delivery"] != "async")
        {
            return;
        }
        let Some(task) = runtime_task_id(payload) else {
            return;
        };
        // Send has already refreshed through task lookup before taking its gate.
        let bound = self
            .store
            .read_loaded_task_with_conversation_bindings(&task, |link, bindings, identity| {
                let origin = &link.runtime_handle["origin"];
                if let Some(expected) = owner_command_conversation_identity(origin) {
                    return expected == task || identity == Some(expected.as_str());
                }
                let Some(user) = origin["userId"].as_i64() else {
                    return false;
                };
                crate::task_runtime::personal_stand_in::supports_issue_role_delegation(origin)
                    && origin["runtimeTaskId"] == task
                    && super::stand_in_role_delegation::owned_role_task(link, user, &self.device_id)
                    && bindings
                        .get(&super::stand_in_task_permissions::issue_conversation_identity(origin))
                        == Some(&task)
            })
            .unwrap_or_else(|| {
                execution_request(payload)
                    .and_then(|request| {
                        request
                            .extra
                            .get("origin")
                            .and_then(owner_command_conversation_identity)
                    })
                    .is_some_and(|identity| {
                        self.store
                            .identity_conversation_matches_loaded(&identity, &task)
                    })
            });
        if !bound {
            return;
        }
        let id = payload
            .get("clientUserMessageId")
            .or_else(|| payload.get("client_user_message_id"))
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(|id| {
                use sha2::{Digest, Sha256};
                format!("{:x}", Sha256::digest(id.as_bytes()))
            })
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        payload["commandId"] = json!(format!("stand-in-owner-input:{id}"));
    }

    pub(super) fn invalidate_stand_in_owner_request(&self, task: &str) -> Result<(), AppIpcError> {
        if let Some(current) = self.current_stand_in_owner_request(task) {
            self.cancel_stand_in_owner_request(task, &current)?;
        }
        Ok(())
    }

    pub(super) fn cancel_stand_in_owner_request(
        &self,
        task: &str,
        expected: &Value,
    ) -> Result<(), AppIpcError> {
        let mut cancelled = merge_owner_state(expected, expected).ok_or_else(denied)?;
        cancelled["cancelled"] = json!(true);
        let revision = cancelled["revision"].as_u64().ok_or_else(denied)?;
        let _lifecycle = self
            .stand_in_lifecycle_gate
            .lock()
            .expect("stand-in lifecycle gate poisoned");
        self.store
            .try_update_task(task, |link| {
                if let Some(projected) =
                    project_owner_state(&link.runtime_handle[OWNER], &cancelled)
                {
                    link.runtime_handle[OWNER] = projected;
                }
                if cancelled["roleId"].is_null() || cancelled["roleId"] == "@primary" {
                    let stopped_through = link.runtime_handle[OWNER_STOPPED_THROUGH]
                        .as_u64()
                        .unwrap_or(0);
                    link.runtime_handle[OWNER_STOPPED_THROUGH] =
                        json!(stopped_through.max(revision));
                }
            })
            .map_err(|error| {
                AppIpcError::new("owner_request_persistence_failed", error.to_string())
            })?
            .ok_or_else(denied)?;
        Ok(())
    }

    pub(super) fn stand_in_followup_is_after_last_stop(&self, task: &str, owner: &Value) -> bool {
        let Some(revision) = owner["revision"].as_u64() else {
            return false;
        };
        self.store
            .read_task(task, |link| {
                owner_revision_is_after_last_stop(link, revision)
            })
            .unwrap_or(false)
    }

    pub(super) fn stand_in_owner_request_matches(
        &self,
        request: &ExecutionRequest,
        task: &str,
    ) -> bool {
        if request.extra.get(RESUME_MARKER) == Some(&Value::Bool(true)) {
            return self
                .store
                .read_loaded_task(task, |link| !stale_native_resume(link, request))
                .unwrap_or(false);
        }
        request.extra.get(EXPECTED).is_none_or(|expected| {
            self.current_stand_in_owner_request(task).as_ref() == Some(expected)
                && expected["cancelled"] != true
        })
    }

    pub(super) fn owner_identity_conversation(
        &self,
        identity: &StandInMcpIdentity,
    ) -> Result<RuntimeTaskLink, AppIpcError> {
        let actor = self.local_task_link(&identity.task_id).ok_or_else(denied)?;
        let origin = &actor.runtime_handle["origin"];
        let task = &identity.task_id;
        if !self.matches_identity_conversation(
            identity.user,
            identity.role.as_deref(),
            &origin["conversationScope"],
            task,
        ) || identity.device != self.device_id
            || identity.work.is_some()
            || identity.project.is_some()
            || identity.coordinator_batch.is_some()
            || identity.readonly_worker
            || identity.review
            || actor.status == "archived"
            || actor.runtime_handle["executionRequest"]["user_id"] != identity.user
            || origin["type"] != "stand_in_identity"
            || origin["userId"] != identity.user
            || origin["deviceId"] != self.device_id
            || origin["standInId"].as_str() != identity.role.as_deref()
        {
            return Err(denied());
        }
        Ok(actor)
    }

    pub(super) fn propose_stand_in_profile(
        &self,
        identity: &StandInMcpIdentity,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let actor = self.owner_identity_conversation(identity)?;
        let task = &identity.task_id;
        if args
            .get("continueCurrentRequest")
            .is_some_and(|value| !value.is_boolean())
        {
            return Err(AppIpcError::new(
                "bad_request",
                "continueCurrentRequest must be a boolean",
            ));
        }
        let target_primary_device = match args.get("primaryExecutionDeviceId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) => Some(id.as_str()),
            Some(_) => {
                return Err(AppIpcError::new(
                    "bad_request",
                    "primaryExecutionDeviceId must be a string",
                ));
            }
        };
        let continuation = (args["continueCurrentRequest"] == true)
            .then(|| self.current_stand_in_owner_request(task))
            .flatten()
            .filter(|owner| {
                owner["cancelled"] != true
                    && actor.runtime_handle["executionRequest"][OWNER] == *owner
            });
        let draft = match (args.get("newRole"), args.get("settings"), args.get("editAndCreate")) {
            (Some(role), None, None) => StandInProfileDraft::CreateRole {
                version: args["version"].as_i64().ok_or_else(|| {
                    AppIpcError::new("bad_request", "version from get_profile is required")
                })?,
                role: role.clone(),
            },
            (None, Some(settings), None | Some(Value::Bool(false))) => {
                StandInProfileDraft::Edit(settings.clone())
            }
            (None, Some(settings), Some(Value::Bool(true))) => {
                StandInProfileDraft::EditAndCreate(settings.clone())
            }
            _ => return Err(AppIpcError::new(
                "bad_request",
                "Supply newRole with version or settings. editAndCreate is optional and only applies to settings.",
            )),
        };
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let mut proposal = store
            .propose_stand_in_profile_with_target_device(
                identity.user,
                &self.device_id,
                identity.role.as_deref(),
                args["summary"].as_str().unwrap_or_default(),
                draft,
                continuation.clone(),
                target_primary_device,
            )
            .map_err(super::stand_in::settings_error)?;
        proposal["willContinueCurrentRequest"] = json!(proposal["continuation"].is_object());
        Ok(proposal)
    }

    pub(super) async fn flush_stand_in_proposal_continuations(&self) -> Result<(), AppIpcError> {
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(super::stand_in::settings_error)?;
        for row in store
            .pending_stand_in_proposal_continuations(&self.device_id)
            .map_err(super::stand_in::settings_error)?
        {
            let id = row["proposalId"].as_str().ok_or_else(denied)?;
            let gate = self.task_send_gate(&format!("stand-in-proposal-resume:{id}"));
            let _guard = gate.lock().await;
            let owner = &row["ownerRequest"];
            let task = owner["taskId"].as_str().ok_or_else(denied)?;
            let user = owner["userId"].as_i64().ok_or_else(denied)?;
            let command = format!("stand-in-proposal-resume:{id}");
            let receipt = self
                .command_receipt(json!({"taskId":task,"commandId":command,"userId":user}))
                .await;
            let status = match receipt {
                Ok(_) => "delivered",
                Err(error) if error.code == "not_found" => {
                    let valid = self.local_task_link(task).is_some_and(|actor| {
                        actor.status != "archived"
                            && actor.runtime_handle["origin"]["type"] == "stand_in_identity"
                            && actor.runtime_handle["origin"]["userId"] == user
                            && actor.runtime_handle["origin"]["deviceId"] == self.device_id
                            && actor.runtime_handle["origin"]["standInId"] == owner["roleId"]
                            && actor.runtime_handle["executionRequest"]["user_id"] == user
                    }) && self.current_stand_in_owner_request(task).as_ref()
                        == Some(owner)
                        && owner["cancelled"] != true;
                    if !valid {
                        "cancelled"
                    } else {
                        let message = format!("Wework configuration proposal {id} was accepted for the same still-current owner request. Read the current profile and continue that original business request. This notification grants no additional permissions to any existing worker and is not a new business event or a reason to send an unrelated reminder. Preserve existing approvals; choose exact read sources for any new worker. Deliver the actual useful result in this original conversation.");
                        match self
                            .deliver_identity_activity(
                                user,
                                owner["roleId"].as_str(),
                                &command,
                                &message,
                                "配置已确认，继续原请求",
                                Some(owner),
                            )
                            .await
                        {
                            Ok(Some(result))
                                if result["accepted"] != false && result["success"] != false =>
                            {
                                "delivered"
                            }
                            Err(error) if error.code == "owner_request_changed" => "cancelled",
                            _ => continue,
                        }
                    }
                }
                Err(_) => continue,
            };
            store
                .settle_stand_in_proposal_continuation(id, status)
                .map_err(super::stand_in::settings_error)?;
        }
        Ok(())
    }
}
