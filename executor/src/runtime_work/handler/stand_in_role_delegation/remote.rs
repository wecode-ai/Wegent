//! Route specialist attempts between their two owning Executors.
use super::super::runtime_owner::runtime_user;
use super::super::stand_in::settings_error;
use super::super::stand_in_role_dependencies::with_prerequisite_results;
use super::super::stand_in_role_results::matches_role_reply;
use super::super::stand_in_tasks::required;
use super::*;
use serde::Deserialize;

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn flush_remote_stand_in_role_requests(
        &self,
    ) -> Result<(), AppIpcError> {
        let Some(connection) = self.backend_connection_snapshot()? else {
            return Ok(());
        };
        if connection.auth_token.is_empty() || connection.backend_url.is_empty() {
            return Ok(());
        }
        let user = Self::connected_runtime_user(&connection).await?;
        let gate = self.task_send_gate(&format!("stand-in-role-relay:{user}"));
        let _guard = gate.lock().await;
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let pending = store
            .pending_remote_stand_in_role_requests(user, &self.device_id, &connection.backend_url)
            .map_err(settings_error)?;
        let results = store
            .due_remote_stand_in_role_results(user, &self.device_id, &connection.backend_url)
            .map_err(settings_error)?;
        if pending.is_empty() && results.is_empty() {
            return Ok(());
        }
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let stopped = !settings["lifecycle"]["status"].is_null();
        let relay = connect_role_relay(&connection).await?;
        for (id, row) in pending.into_iter().filter(|_| !stopped) {
            let intent = &row["intent"];
            let attempt = row["attempt"].as_u64().unwrap_or(0);
            let (Some(source), Some(target)) = (
                intent["sourceTaskId"].as_str(),
                intent["targetDevice"].as_str(),
            ) else {
                continue;
            };
            if !self.local_task_link(source).is_some_and(|link| {
                owned_role_task(&link, user, &self.device_id)
                    && !matches!(link.status.as_str(), "archived" | "cancelled")
            }) {
                store
                    .record_stand_in_role_route_failure(
                        &id,
                        user,
                        attempt,
                        "source_unavailable",
                        false,
                    )
                    .map_err(settings_error)?;
                continue;
            }
            let result = relay
                .start_role_task(
                    target,
                    json!({"userId":user,"taskId":id,"intent":intent,"attempt":attempt}),
                )
                .await;
            match result {
                Ok(result)
                    if result["accepted"] == true
                        && matches_role_reply(&result, &id, intent, attempt) =>
                {
                    store.record_stand_in_role_task_address(&id, user, attempt, target)
                }
                Ok(_) => store.record_stand_in_role_route_failure(
                    &id,
                    user,
                    attempt,
                    "invalid_response",
                    true,
                ),
                Err(error) => store.record_stand_in_role_route_failure(
                    &id,
                    user,
                    attempt,
                    &error.code,
                    retryable_role_dispatch(&error.code),
                ),
            }
            .map_err(settings_error)?;
        }
        for (id, metadata) in results
            .into_iter()
            .filter(|(_, row)| !stopped || row["cancelRequested"] == true)
        {
            if let Err(error) = self
                .reconcile_remote_role_result(&store, &relay, user, &id, &metadata)
                .await
            {
                log_executor_event(
                    "Specialist result reconciliation failed",
                    &[("code", error.code)],
                );
            }
        }
        relay.close().await;
        Ok(())
    }

    pub(in crate::runtime_work::handler) async fn accept_remote_role_task(
        &self,
        payload: &Value,
    ) -> Result<Value, AppIpcError> {
        let user = runtime_user(payload)?;
        self.verify_runtime_user(payload).await?;
        let id = required(payload, "taskId")?;
        let intent = &payload["intent"];
        let attempt = payload["attempt"].as_u64().unwrap_or(0);
        let root = validate_remote_intent(intent, id)?;
        let target = intent["targetDevice"].as_str().ok_or_else(denied)?;
        if target != self.device_id && self.cloud_device_id()?.as_str() != target {
            return Err(denied());
        }
        let source_route = intent["sourceRoute"].as_str().ok_or_else(denied)?;
        let connection = self.require_runtime_connection()?;
        let relay = connect_role_relay(&connection).await?;
        let mut verification = json!({"userId":user,"taskId":id,"intent":intent,"attempt":attempt});
        if intent["followupRequestId"].is_string() {
            verification["resumeExistingTask"] = json!(true);
        }
        let verified = relay.verify_role_task(source_route, verification).await;
        relay.close().await;
        let verified = verified?;
        if verified["verified"] != true {
            return Err(denied());
        }
        let gate = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let _guard = gate.lock().await;
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let retrying = verified["retrying"].as_bool().unwrap_or(attempt > 0);
        let link = self.local_task_link(id);
        let reserve = || -> Result<(), AppIpcError> {
            let reservation = store
                .reserve_verified_stand_in_role_request(
                    id,
                    user,
                    root,
                    intent,
                    MAX_ROLE_TASKS,
                    attempt,
                )
                .map_err(reservation_error)?;
            if reservation["cancelRequested"] == true {
                return Err(AppIpcError::new(
                    "delegation_cancelled",
                    "This task was cancelled",
                ));
            }
            Ok(())
        };
        if let Some(link) = link.as_ref() {
            if !owned_role_task(link, user, &self.device_id)
                || !remote_role_intent_matches_link(link, intent)
            {
                return Err(denied());
            }
            if self.role_attempt_is_admitted(link, user, attempt) {
                reserve()?;
                store
                    .record_stand_in_role_task_address(id, user, attempt, target)
                    .map_err(settings_error)?;
                return Ok(
                    json!({"accepted":true,"taskId":id,"deviceId":target,"status":link.status,"attempt":attempt,"alreadyExists":true}),
                );
            }
        }
        self.validate_role_attempt_start(link.as_ref(), intent, user, attempt, retrying)?;
        let primary_task = intent["roleId"] == "@primary";
        if primary_task && link.is_none() {
            store
                .materialize_implicit_primary(user, &self.device_id)
                .map_err(settings_error)?;
        }
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let mut role = stand_in_identities(&settings)
            .into_iter()
            .find(|role| {
                role["id"] == intent["roleId"]
                    && role["enabled"] == true
                    && (primary_task || role["executionDeviceId"] == self.device_id)
            })
            .filter(|_| settings["lifecycle"]["status"].is_null())
            .ok_or_else(|| {
                AppIpcError::new(
                    "role_unavailable",
                    "Role is no longer enabled on this execution device",
                )
            })?;
        let mut args = with_prerequisite_results(intent, &verified["dependencyEvidence"]);
        if intent["roleDelegation"]["routineIssueOperation"].is_string() {
            args["message"] = json!(required(&verified, "routineIssueData")?);
        }
        reserve()?;
        role["userId"] = json!(user);
        role["handlingPolicy"] = json!({"automatic":true,"askBeforeAct":true});
        let mut delegation = json!({
            "userId":user,"sourceTaskId":intent["sourceTaskId"],"sourceDeviceId":intent["sourceDevice"],
            "sourceRoute":intent["sourceRoute"],"askBeforeAct":true,"readSources":[],
            "roleDelegation":intent["roleDelegation"],"roleDirectory":verified["roleDirectory"],"attempt":attempt,
        });
        if let Some(request_id) = intent["followupRequestId"].as_str() {
            delegation["followupRequestId"] = json!(request_id);
            delegation["retrying"] = json!(retrying);
        }
        if primary_task && intent["followupRequestId"].is_string() {
            let link = link.as_ref().ok_or_else(denied)?;
            let mut request = link.runtime_handle["executionRequest"].clone();
            request["prompt"] = args["message"].clone();
            request["standInDelegation"] = delegation;
            let result = self
                .send_prepared_role_attempt(
                    intent,
                    json!({
                        "taskId":id, "message":args["message"], "executionRequest":request,
                        "commandId":super::super::stand_in_tasks::role_attempt_command(id, attempt),
                        "automaticStandIn":true
                    }),
                    attempt,
                )
                .await?;
            store
                .record_stand_in_role_task_address(id, user, attempt, target)
                .map_err(settings_error)?;
            return Ok(
                json!({"accepted":true,"taskId":id,"deviceId":target,"status":result["status"],"attempt":attempt}),
            );
        }
        let result = self
            .start_delegated_task(
                &args,
                id,
                &role,
                delegation,
                Some(if primary_task {
                    StandInTaskPermissions::deserialize(&intent["taskPermissions"])
                        .unwrap_or_default()
                } else if intent["roleDelegation"]["routineIssueOperation"].is_string() {
                    StandInTaskPermissions::default()
                } else {
                    StandInTaskPermissions::from_role(&role)
                }),
                None,
            )
            .await?;
        if result["accepted"] == true {
            store
                .record_stand_in_role_task_address(id, user, attempt, target)
                .map_err(settings_error)?;
        }
        Ok(
            json!({"accepted":result["accepted"],"taskId":id,"deviceId":target,"status":result["status"],"attempt":attempt}),
        )
    }

    pub(in crate::runtime_work::handler) async fn verify_remote_role_task(
        &self,
        payload: &Value,
    ) -> Result<Value, AppIpcError> {
        let user = runtime_user(payload)?;
        let connection = self.require_runtime_connection()?;
        if Self::connected_runtime_user(&connection).await? != user {
            return Err(denied());
        }
        let id = required(payload, "taskId")?;
        let intent = &payload["intent"];
        validate_remote_intent(intent, id)?;
        let source = intent["sourceTaskId"].as_str().ok_or_else(denied)?;
        let cancelling = payload["cancel"] == true;
        let actor = self
            .local_task_link(source)
            .filter(|link| {
                owned_role_task(link, user, &self.device_id)
                    && (cancelling || !matches!(link.status.as_str(), "archived" | "cancelled"))
            })
            .ok_or_else(denied)?;
        if intent["sourceDevice"] != self.device_id
            || intent["backendUrl"] != connection.backend_url
        {
            return Err(denied());
        }
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let Some(request) = store
            .matching_stand_in_role_request(id, user, intent, Some(cancelling))
            .map_err(settings_error)?
        else {
            return Ok(json!({"verified":false}));
        };
        let attempt = request["attempt"].as_u64().unwrap_or(0);
        if attempt != payload["attempt"].as_u64().unwrap_or(0) {
            return Ok(json!({"verified":false}));
        }
        if cancelling {
            return Ok(json!({"verified":true}));
        }
        if !settings["lifecycle"]["status"].is_null()
            || (intent["dependsOn"].is_array() && !request["dependencyEvidence"].is_array())
            || (intent["followupRequestId"].is_string() && payload["resumeExistingTask"] != true)
        {
            return Ok(json!({"verified":false}));
        }
        let current_issue = if intent["roleDelegation"]["routineIssueOperation"].is_string() {
            if intent["followupRequestId"].is_string() || intent["dependsOn"].is_array() {
                return Ok(json!({"verified":false}));
            }
            Some(
                self.validate_routine_issue_target(
                    &store,
                    &actor,
                    &settings,
                    required(intent, "roleId")?,
                    user,
                )
                .await?,
            )
        } else {
            None
        };
        if intent["roleId"] == "@primary" {
            let owner_authorized = if intent["followupRequestId"].is_string() {
                let admitted = &intent["followupOwnerRequest"];
                self.current_stand_in_owner_request(source)
                    .is_some_and(|current| admitted_primary_followup(admitted, &current))
                    && self.stand_in_followup_is_after_last_stop(source, admitted)
            } else {
                self.has_current_stand_in_owner_request(&actor)
                    && intent["ownerRequest"]
                        == actor.runtime_handle["executionRequest"]
                            [super::super::stand_in_proposal_continuations::OWNER]
            };
            if actor.runtime_handle["origin"]["type"] != "stand_in_identity"
                || !matches!(
                    actor.runtime_handle["origin"]["standInId"].as_str(),
                    None | Some("@primary")
                )
                || super::super::stand_in_tasks::validate_task_execution_selection(intent).is_err()
                || intent["userId"] != user
                || !owner_authorized
                || intent["execution"]["deviceId"] != intent["targetDevice"]
            {
                return Ok(json!({"verified":false}));
            }
            return Ok(
                json!({"verified":true,"roleDirectory":[],"retrying":role_request_is_retry(&request)}),
            );
        }
        let directory = actor_role_directory(
            &actor,
            &settings,
            &actor.runtime_handle["executionRequest"]["standInDelegation"]["roleDirectory"],
        );
        if (intent["roleDelegation"]["routineIssueOperation"].is_string()
            || intent["followupRequestId"].is_string()
            || team_scope_id(&actor.runtime_handle["origin"]["conversationScope"]).is_some())
            && !directory.iter().any(|role| {
                role["id"] == intent["roleId"]
                    && role["executionDeviceId"] == intent["targetDevice"]
                    && role["enabled"] == true
            })
        {
            return Ok(json!({"verified":false}));
        }
        let routes = directory
            .into_iter()
            .filter(|_| intent["roleDelegation"]["team"] != true)
            .filter(|role| role["id"] != "@primary")
            .map(|role| {
                json!({
                    "id":role["id"],"name":role["name"],"prompt":role["prompt"],
                    "enabled":role["enabled"],"executionDeviceId":role["executionDeviceId"],
                })
            })
            .collect::<Vec<_>>();
        let evidence = &request["dependencyEvidence"];
        let retrying = role_request_is_retry(&request);
        let mut response = json!({"verified":true,"roleDirectory":routes,"dependencyEvidence":evidence,"retrying":retrying});
        if let Some(issue) = current_issue {
            response["routineIssueData"] = json!(routine_issue_data(&issue));
        }
        Ok(response)
    }
}

fn admitted_primary_followup(admitted: &Value, current: &Value) -> bool {
    // The relay already matched the durable, uncancelled branch attempt. A new
    // owner message can advance the generation before that attempt is delivered.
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

#[cfg(test)]
mod primary_task_tests {
    use super::*;

    #[test]
    fn newer_owner_input_does_not_invalidate_an_admitted_remote_followup() {
        let admitted = json!({"taskId":"assistant","deviceId":"source","userId":7,"roleId":"@primary",
            "cancelled":false,"revision":2,"commandId":"followup"});
        let mut current = admitted.clone();
        current["revision"] = json!(3);
        current["commandId"] = json!("next-message");
        assert!(admitted_primary_followup(&admitted, &current));
        current["cancelled"] = json!(true);
        assert!(!admitted_primary_followup(&admitted, &current));
        current["cancelled"] = json!(false);
        current["userId"] = json!(8);
        assert!(!admitted_primary_followup(&admitted, &current));
    }

    #[tokio::test]
    async fn remote_primary_verifies_execution_selection_and_durable_owner_cancellation() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = {
            let _guard = crate::test_env::lock();
            let _home = super::super::super::tests::ScalarEnv::set(
                "WEGENT_EXECUTOR_HOME",
                root.path().to_str().unwrap(),
            );
            RuntimeWorkRpcHandler::new("source", "unused")
        };
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: "http://192.0.2.1".into(),
            auth_token: "fixture".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        });
        let origin = json!({"type":"stand_in_identity","userId":7,"deviceId":"source"});
        let mut execution = ExecutionRequest::default();
        execution.extra.insert("user_id".into(), json!(7));
        execution.extra.insert("origin".into(), origin.clone());
        execution
            .extra
            .insert("runtime_command_id".into(), json!("owner-command"));
        let source_id = &super::super::super::stand_in_conversations::conversation_task_id(7, None);
        handler
            .stamp_stand_in_owner_request(source_id, &mut execution, false, true)
            .unwrap();
        let actor = RuntimeTaskLink {
            local_task_id: source_id.into(),
            thread_id: Some("assistant-thread".into()),
            runtime_handle: json!({"origin":origin,"executionRequest":execution}),
            ..Default::default()
        };
        handler.upsert_local_task(actor.clone());
        handler.record_stand_in_owner_admission(
            source_id,
            &actor.runtime_handle["executionRequest"]
                [super::super::super::stand_in_proposal_continuations::OWNER],
        );
        let metadata = delegation_metadata(&actor, "@owner", "@primary").unwrap();
        let id = super::super::super::stand_in_tasks::primary_task_id(7, source_id, "request");
        let owner = &actor.runtime_handle["executionRequest"]
            [super::super::super::stand_in_proposal_continuations::OWNER];
        let intent = json!({
            "userId":7,"sourceTaskId":source_id,"sourceDevice":"source","sourceRoute":"source",
            "targetDevice":"target","backendUrl":"http://192.0.2.1","roleId":"@primary",
            "requestId":"request","title":"Review","message":"Review the changes",
            "ownerRequest":owner,"roleDelegation":metadata,
            "execution":{"deviceId":"target","modelName":"chosen-model","projectKey":"chosen-project"}
        });
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        store
            .reserve_stand_in_role_request(
                &id,
                7,
                metadata["root"].as_str().unwrap(),
                &intent,
                MAX_ROLE_TASKS,
            )
            .unwrap();
        let request = json!({"userId":7,"taskId":id,"intent":intent});
        assert_eq!(
            handler.verify_remote_role_task(&request).await.unwrap()["verified"],
            true
        );
        let mut forged = request.clone();
        forged["intent"]["execution"]["modelName"] = json!("other-model");
        assert_eq!(
            handler.verify_remote_role_task(&forged).await.unwrap()["verified"],
            false
        );
        handler
            .invalidate_stand_in_owner_request(source_id)
            .unwrap();
        assert_eq!(
            handler.verify_remote_role_task(&request).await.unwrap()["verified"],
            false
        );

        store
            .record_stand_in_role_task_address(&id, 7, 0, "target")
            .unwrap();
        store
            .record_remote_stand_in_role_result(&id, 7, 0, "done", Some("first-result"))
            .unwrap();
        let next_owner = |execution: &mut ExecutionRequest, command| {
            execution
                .extra
                .insert("runtime_command_id".into(), json!(command));
            handler
                .stamp_stand_in_owner_request(source_id, execution, false, true)
                .unwrap();
            let owner = execution.extra
                [super::super::super::stand_in_proposal_continuations::OWNER]
                .clone();
            handler.record_stand_in_owner_admission(source_id, &owner);
            owner
        };
        let owner = next_owner(&mut execution, "followup-command");
        let mut followup = request["intent"].clone();
        followup["followupRequestId"] = json!("followup");
        followup["followupOwnerRequest"] = owner.clone();
        followup["message"] = json!("Continue the review");
        let (admitted, _) = store
            .continue_stand_in_role_request(
                &id,
                7,
                metadata["root"].as_str().unwrap(),
                &followup,
                Some(0),
            )
            .unwrap();
        let verify = json!({"userId":7,"taskId":id,"intent":admitted["intent"],
            "attempt":admitted["attempt"],"resumeExistingTask":true});
        assert_eq!(
            handler.verify_remote_role_task(&verify).await.unwrap()["verified"],
            true
        );
        let stopped = next_owner(&mut execution, "ordinary-command");
        assert_eq!(
            handler.verify_remote_role_task(&verify).await.unwrap()["verified"],
            true
        );
        handler
            .invalidate_stand_in_owner_request(source_id)
            .unwrap();
        let latest = next_owner(&mut execution, "after-stop-command");
        handler.store = crate::runtime_work::store::RuntimeWorkStore::new(
            handler.store.index_path().to_path_buf(),
        );
        assert!(admitted_primary_followup(&owner, &latest));
        assert_eq!(
            handler.current_stand_in_owner_request(source_id),
            Some(latest.clone())
        );
        assert_eq!(
            handler.verify_remote_role_task(&verify).await.unwrap()["verified"],
            false
        );
        // A late cancellation of an older preparation cannot lower the stop boundary.
        handler
            .cancel_stand_in_owner_request(source_id, &owner)
            .unwrap();
        assert!(!handler.stand_in_followup_is_after_last_stop(source_id, &stopped));
        assert!(handler.stand_in_followup_is_after_last_stop(source_id, &latest));
    }
}
