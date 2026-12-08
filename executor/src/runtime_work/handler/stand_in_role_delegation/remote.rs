//! Route specialist attempts between their two owning Executors.
use super::super::runtime_owner::runtime_user;
use super::super::stand_in::settings_error;
use super::super::stand_in_role_dependencies::{
    enabled_role_attempt_target, role_settings_changed,
};
use super::super::stand_in_role_results::matches_role_reply;
use super::super::stand_in_task_permissions::{
    inherited_task_permission_inputs_match, InitialStandInPermissions,
};
use super::super::stand_in_tasks::required;
use super::*;
use std::sync::atomic::Ordering;

// Snapshot the admission fields so checking the command journal does not hold
// the task index lock or project conversation history.
fn role_attempt_admission_link(link: &RuntimeTaskLink) -> RuntimeTaskLink {
    let request = &link.runtime_handle["executionRequest"];
    RuntimeTaskLink {
        local_task_id: link.local_task_id.clone(),
        status: link.status.clone(),
        ephemeral: link.ephemeral,
        running: link.running,
        thread_id: link.thread_id.clone(),
        execution_state: link.execution_state.clone(),
        runtime_handle: json!({
            "origin":link.runtime_handle["origin"],
            "executionRequest":{
                "user_id":request["user_id"],
                "runtime_command_id":request["runtime_command_id"],
                "standInDelegation":{"attempt":request["standInDelegation"]["attempt"]}
            }
        }),
        ..Default::default()
    }
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn flush_remote_stand_in_role_requests(
        &self,
        periodic: bool,
    ) -> Result<(), AppIpcError> {
        const ROLE_RESULTS_PER_PASS: usize = 4;
        let hints = {
            let mut pending = self
                .remote_role_result_hints
                .lock()
                .expect("role result hints lock");
            let hint_limit = if periodic {
                ROLE_RESULTS_PER_PASS - 1
            } else {
                ROLE_RESULTS_PER_PASS
            };
            let budget = pending.len().min(hint_limit);
            let hints = pending.drain(..budget).collect::<Vec<_>>();
            if !pending.is_empty() {
                self.remote_role_result_wakeup.notify_one();
            }
            hints
        };
        if !periodic && hints.is_empty() {
            return Ok(());
        }
        let Some(connection) = self.backend_connection_snapshot()? else {
            return Ok(());
        };
        if connection.auth_token.is_empty() || connection.backend_url.is_empty() {
            return Ok(());
        }
        // The connection owner scopes the local read. A periodic pass with no due
        // work does not need cloud authorization. Verify it live before processing
        // any queued work or mutating a receipt.
        let local_queue_owner = if periodic && hints.is_empty() {
            connection.authenticated_user_id.filter(|user| *user > 0)
        } else {
            None
        };
        let user = match local_queue_owner {
            Some(user) => user,
            None => self.connected_runtime_user(&connection).await?,
        };
        let gate = self.task_send_gate(&format!("stand-in-role-relay:{user}"));
        let mut guard = gate.lock().await;
        let retry_revision = self.remote_role_retry_revision.load(Ordering::Relaxed);
        if self.backend_connection_snapshot()?.as_ref() != Some(&connection) {
            return Ok(());
        }
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(settings_error)?;
        // Keep the oldest due request ahead of hints, before a hint clears its backoff.
        let due = if periodic {
            store
                .due_remote_stand_in_role_results(user, &self.device_id, &connection.backend_url)
                .map_err(settings_error)?
        } else {
            Vec::new()
        };
        let pending = if periodic {
            store
                .pending_remote_stand_in_role_requests(
                    user,
                    &self.device_id,
                    &connection.backend_url,
                )
                .map_err(settings_error)?
        } else {
            Vec::new()
        };
        if local_queue_owner.is_some() {
            if pending.is_empty() && due.is_empty() {
                return Ok(());
            }
            // Keep the live lookup outside the local retry gate. If a retry
            // changed a queued attempt, let the next pass load it again.
            drop(guard);
            if self.connected_runtime_user(&connection).await? != user {
                return Err(AppIpcError::new(
                    "permission_denied",
                    "The requested owner must match the connected account",
                ));
            }
            guard = gate.lock().await;
            if self.remote_role_retry_revision.load(Ordering::Relaxed) != retry_revision
                || self.backend_connection_snapshot()?.as_ref() != Some(&connection)
            {
                return Ok(());
            }
        }
        let _guard = guard;
        let mut due = due.into_iter();
        let mut results: Vec<_> = due.next().into_iter().collect();
        for hint in hints
            .into_iter()
            .filter(|hint| hint.user == user && hint.connection == connection && (hint.binding)())
        {
            if results.iter().any(|(claimed, _)| claimed == &hint.task) {
                continue;
            }
            // A status read started before completion may return running. A terminal hint
            // can bring forward the next read once per attempt.
            if let Some(row) = store
                .wake_remote_stand_in_role_result(
                    &hint.task,
                    user,
                    &self.device_id,
                    &connection.backend_url,
                    [&hint.sender[0], &hint.sender[1]],
                    hint.attempt,
                )
                .map_err(settings_error)?
            {
                results.push((hint.task, row));
            }
        }
        for (id, row) in due {
            if results.len() == ROLE_RESULTS_PER_PASS {
                break;
            }
            if !results.iter().any(|(claimed, _)| claimed == &id) {
                results.push((id, row));
            }
        }
        if pending.is_empty() && results.is_empty() {
            return Ok(());
        }
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let stopped = !settings["lifecycle"]["status"].is_null();
        let relay = self
            .open_role_relay(&connection, role_issue_budget(None))
            .await?;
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
        let connection = self.require_runtime_connection()?;
        let id = required(payload, "taskId")?;
        let intent = &payload["intent"];
        let attempt = payload["attempt"].as_u64().unwrap_or(0);
        let root = validate_remote_intent(intent, id)?;
        let target = intent["targetDevice"].as_str().ok_or_else(denied)?;
        if target != self.device_id && self.cloud_device_id()?.as_str() != target {
            return Err(denied());
        }
        let record_reply =
            |store: &LocalTaskStore, accepted: &Value, status: &Value, replayed: bool| {
                if accepted == true {
                    store
                        .record_stand_in_role_task_address(id, user, attempt, target)
                        .map_err(settings_error)?;
                }
                let mut reply = json!({"accepted":accepted,"taskId":id,"deviceId":target,
                    "status":status,"attempt":attempt});
                if replayed {
                    reply["alreadyExists"] = json!(true);
                }
                Ok(reply)
            };
        let source_route = intent["sourceRoute"].as_str().ok_or_else(denied)?;
        let role_id = required(intent, "roleId")?;
        let primary_task = role_id == "@primary";
        let task_exists = self.store.read_task(id, |_| ()).is_some();
        let needs_new_grant = intent["followupRequestId"].is_null() && !task_exists;
        let connection = if has_bound_role_grant(intent) {
            self.verify_role_grant_connection(&connection, user).await?
        } else {
            if self.connected_runtime_user(&connection).await? != user {
                return Err(denied());
            }
            connection
        };
        let gate = self.task_send_gate(&format!("stand-in-processing:{user}"));
        if intent.get(ISSUE_GRANT).is_some() && task_exists {
            let _guard = gate.lock().await;
            if self.backend_connection_snapshot()?.as_ref() != Some(&connection)
                || intent["backendUrl"] != connection.backend_url
            {
                return Err(denied());
            }
            // Only acknowledge the exact already-committed attempt locally. If
            // the relay lost its response, no new source grant or command is needed.
            if let Some(link) = self
                .store
                .read_task(id, |link| {
                    remote_role_intent_matches_link(link, intent)
                        .then(|| role_attempt_admission_link(link))
                })
                .flatten()
                .filter(|link| self.role_attempt_is_admitted(link, user, attempt))
            {
                let store =
                    LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
                if store
                    .matching_verified_stand_in_role_request(id, user, intent)
                    .map_err(settings_error)?
                    .is_some_and(|row| {
                        row["root"] == root
                            && row["attempt"].as_u64().unwrap_or(0) == attempt
                            && row["cancelGroup"] != true
                    })
                {
                    return record_reply(&store, &json!(true), &json!(link.status), true);
                }
            }
        }
        let grant = if needs_new_grant && !primary_task {
            self.verified_account_role_permissions_on(&connection, role_id)
                .await
        } else {
            Ok(None)
        };
        let relay = self
            .open_role_relay(&connection, role_issue_budget(None))
            .await?;
        let mut verification = json!({"userId":user,"taskId":id,"intent":intent,"attempt":attempt});
        if needs_new_grant && primary_task {
            verification["resolveTaskPermissions"] = json!(true);
        }
        if intent["followupRequestId"].is_string() {
            verification["resumeExistingTask"] = json!(true);
        }
        let verified = relay.verify_role_task(source_route, verification).await;
        relay.close().await;
        let verified = verified?;
        if verified["verified"] != true {
            return Err(denied());
        }
        let mut guard = Some(gate.lock().await);
        if self.backend_connection_snapshot()?.as_ref() != Some(&connection) {
            return Err(denied());
        }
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
                return record_reply(&store, &json!(true), &json!(link.status), true);
            }
        }
        self.validate_role_attempt_state(link.as_ref(), intent, user, attempt, retrying)?;
        if primary_task && link.is_none() {
            store
                .materialize_implicit_primary(user, &self.device_id)
                .map_err(settings_error)?;
        }
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let mut role = enabled_role_attempt_target(&settings, &intent["roleId"], &self.device_id)?;
        reserve()?;
        role["userId"] = json!(user);
        let mut prepared = RoleAttemptInput {
            user,
            attempt: Some(attempt),
            retrying,
            role_directory: &verified["roleDirectory"],
            evidence: &verified["dependencyEvidence"],
        }
        .prepare(intent, &mut role);
        prepared.delegation["sourceDeviceId"] = intent["sourceDevice"].clone();
        prepared.delegation["sourceRoute"] = intent["sourceRoute"].clone();
        prepared.delegation["sourceBackendUrl"] = json!(connection.backend_url);
        let result = prepared
            .start(
                self,
                id,
                &role,
                None,
                if needs_new_grant && primary_task {
                    AssistantPermissionAuthority::Resolved(Some(
                        InitialStandInPermissions::from_backend(
                            serde_json::from_value(verified["taskPermissions"].clone())
                                .map_err(|_| denied())?,
                            user,
                            &connection.backend_url,
                        ),
                    ))
                } else if needs_new_grant && verified["roleGrantAuthorized"] == true {
                    AssistantPermissionAuthority::Resolved(Some(
                        InitialStandInPermissions::from_backend(
                            grant?.unwrap_or_default(),
                            user,
                            &connection.backend_url,
                        ),
                    ))
                } else {
                    AssistantPermissionAuthority::SourcePolicy
                },
                RoleAttemptAdmission {
                    store: &store,
                    intent,
                    settings_version: &settings["version"],
                    processing: &gate,
                    guard: &mut guard,
                },
            )
            .await?;
        record_reply(&store, &result["accepted"], &result["status"], false)
    }

    pub(in crate::runtime_work::handler) async fn verify_remote_role_task(
        &self,
        payload: &Value,
    ) -> Result<Value, AppIpcError> {
        let issue_budget = role_issue_budget(payload["issueGrantTimeoutMs"].as_u64());
        issue_budget
            .read(
                &self.device_id,
                "verify_remote_role_task",
                self.verify_remote_role_task_within(payload, issue_budget),
            )
            .await
    }

    async fn verify_remote_role_task_within(
        &self,
        payload: &Value,
        issue_budget: ReadBudget,
    ) -> Result<Value, AppIpcError> {
        let user = runtime_user(payload)?;
        let connection = self.require_runtime_connection()?;
        let id = required(payload, "taskId")?;
        let intent = &payload["intent"];
        validate_remote_intent(intent, id)?;
        let source = intent["sourceTaskId"].as_str().ok_or_else(denied)?;
        let log_denial = |stage: &str, error: AppIpcError| {
            log_executor_event(
                "remote stand-in role verification rejected",
                &[
                    ("source_task_id", source.to_owned()),
                    ("stage", stage.to_owned()),
                    ("code", error.code.clone()),
                ],
            );
            error
        };
        let cancelling = payload["cancel"] == true;
        let bound_grant = has_bound_role_grant(intent) && !cancelling;
        let connection = if bound_grant {
            self.verify_role_grant_connection(&connection, user)
                .await
                .map_err(|error| log_denial("grant_connection", error))?
        } else {
            if self.connected_runtime_user(&connection).await? != user {
                return Err(denied());
            }
            connection
        };
        let actor = self
            .local_task_link(source)
            .filter(|link| {
                owned_role_task(link, user, &self.device_id)
                    && (cancelling || !matches!(link.status.as_str(), "archived" | "cancelled"))
            })
            .ok_or_else(|| log_denial("source_task", denied()))?;
        if intent["sourceDevice"] != self.device_id
            || intent["backendUrl"] != connection.backend_url
            || self.backend_connection_snapshot()?.as_ref() != Some(&connection)
        {
            return Err(log_denial("source_connection", denied()));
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
        let issue_delegation = supports_issue_role_delegation(&actor.runtime_handle["origin"]);
        let target = intent["targetDevice"].as_str();
        let require_cross_device =
            payload["requireIssueCrossDevice"]
                .as_bool()
                .unwrap_or_else(|| {
                    target.is_some_and(|device| !self.stand_in_device_runs_here(device))
                });
        if issue_delegation {
            // Descendants verify the provenance of a historical route. For
            // same-device work, that ancestor route is not a new dispatch.
            let (_, allowed) = self
                .validate_issue_task_source(
                    &store,
                    &actor,
                    &settings,
                    user,
                    target.filter(|_| require_cross_device),
                )
                .await
                .map_err(|error| log_denial("issue_context", error))?;
            if require_cross_device && !allowed {
                return Ok(json!({"verified":false,"issueChannelCrossDeviceAllowed":false}));
            }
        }
        let primary = intent["roleId"] == "@primary";
        let origin = &actor.runtime_handle["origin"];
        let resolve_permissions = primary
            && !intent["followupRequestId"].is_string()
            && payload["resolveTaskPermissions"] == true;
        let routes: Vec<Value> = if primary {
            if super::super::stand_in_tasks::validate_task_execution_selection(intent).is_err()
                || intent["userId"] != user
                || !self.assistant_task_intent_is_authorized(&actor, intent)
                || intent["execution"]["deviceId"] != intent["targetDevice"]
            {
                return Ok(json!({"verified":false}));
            }
            Vec::new()
        } else {
            let directory = actor_role_directory(
                &actor,
                &settings,
                &actor.runtime_handle["executionRequest"]["standInDelegation"]["roleDirectory"],
            );
            if (issue_delegation
                || intent["followupRequestId"].is_string()
                || team_scope_id(&origin["conversationScope"]).is_some())
                && !directory.iter().any(|role| {
                    role["id"] == intent["roleId"]
                        && role["executionDeviceId"] == intent["targetDevice"]
                        && role["enabled"] == true
                })
            {
                return Ok(json!({"verified":false}));
            }
            directory
                .into_iter()
                .filter(|_| intent["roleDelegation"]["team"] != true)
                .filter(|role| role["id"] != "@primary")
                .map(|role| {
                    json!({"id":role["id"],"name":role["name"],"prompt":role["prompt"],
                        "enabled":role["enabled"],"executionDeviceId":role["executionDeviceId"]})
                })
                .collect()
        };
        let role_grant_authorized = self.role_grant_is_authorized(&actor, intent);
        if !primary && bound_grant && !role_grant_authorized {
            return Ok(json!({"verified":false}));
        }
        let mut result = json!({"verified":true,"roleDirectory":routes,"retrying":role_request_is_retry(&request),
            "roleGrantAuthorized":role_grant_authorized});
        if !primary {
            result["dependencyEvidence"] = request["dependencyEvidence"].clone();
        }
        Box::pin(self.revalidate_issue_grant_within(
            &actor,
            intent,
            issue_budget,
            require_cross_device,
        ))
        .await?;
        // Make the account grant the last external read before signing.
        if resolve_permissions {
            result["taskPermissions"] = json!(
                self.inherited_task_permissions(&actor, Some(&connection))
                    .await?
                    .permissions
            );
        }
        if primary || bound_grant || issue_delegation {
            let source_matches = |current: &RuntimeTaskLink| {
                current.runtime_handle["origin"] == *origin
                    && !matches!(current.status.as_str(), "archived" | "cancelled")
            };
            let source_is_current = if primary {
                let issue_identity = issue_delegation.then(|| {
                    super::super::stand_in_task_permissions::issue_conversation_identity(origin)
                });
                let current = self
                    .store
                    .read_task_with_conversation_bindings(source, |link, bindings, _| {
                        issue_identity
                            .as_ref()
                            .is_none_or(|identity| {
                                bindings.get(identity) == Some(&link.local_task_id)
                            })
                            .then(|| link.list_summary())
                    })
                    .flatten();
                if resolve_permissions
                    && current.as_ref().is_some_and(|current| {
                        !inherited_task_permission_inputs_match(&actor, current)
                    })
                {
                    return Err(role_settings_changed());
                }
                current.is_some_and(|current| {
                    source_matches(&current)
                        && self.assistant_task_intent_is_authorized(&current, intent)
                })
            } else {
                self.store
                    .read_task(source, source_matches)
                    .unwrap_or(false)
            };
            if self.backend_connection_snapshot()?.as_ref() != Some(&connection)
                || !source_is_current
                || !store
                    .matching_stand_in_role_request(id, user, intent, Some(false))
                    .map_err(settings_error)?
                    .is_some_and(|current| {
                        current["attempt"].as_u64().unwrap_or(0) == attempt
                            && current["cancelGroup"] != true
                            && (primary
                                || current["dependencyEvidence"] == request["dependencyEvidence"])
                    })
            {
                return Ok(json!({"verified":false}));
            }
        }
        if issue_delegation {
            self.recheck_remote_issue_policy(&store, &actor, &settings, user)?;
        }
        Ok(result)
    }

    fn recheck_remote_issue_policy(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        checked_settings: &Value,
        user: i64,
    ) -> Result<(), AppIpcError> {
        self.validate_issue_delegation_source(actor, checked_settings, user)?;
        // The final committed settings read is the policy admission point.
        // No external call separates this check from the verification receipt.
        let current_settings = store
            .read_personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        if current_settings["version"] != checked_settings["version"] {
            return Err(role_settings_changed());
        }
        Ok(())
    }
}

#[cfg(test)]
mod primary_task_tests {
    use super::super::continuation::admitted_primary_followup;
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
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_url = format!("http://{}", listener.local_addr().unwrap());
        let account = axum::Router::new().route(
            "/api/v1/personal-assistant",
            axum::routing::get(|| async {
                axum::Json(json!({
                    "roleId":"@primary",
                    "taskPermissions":{"permissionMode":"workspace-write"},
                }))
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, account).await.unwrap() });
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
            backend_url: backend_url.clone(),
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
            "targetDevice":"target","backendUrl":backend_url,"roleId":"@primary",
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
        let request = json!({"userId":7,"taskId":id,"intent":intent,"resolveTaskPermissions":true});
        let verified = handler.verify_remote_role_task(&request).await.unwrap();
        assert_eq!(verified["verified"], true);
        assert_eq!(
            verified["taskPermissions"],
            json!({"permissionMode":"workspace-write"})
        );
        server.abort();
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
        let mut local_intent = admitted["intent"].clone();
        local_intent["sourceRoute"] = Value::Null;
        local_intent["targetDevice"] = json!(handler.device_id);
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
            .validate_local_primary_followup(&local_intent)
            .unwrap();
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
        assert_eq!(
            handler
                .validate_local_primary_followup(&local_intent)
                .unwrap_err()
                .code,
            "permission_denied"
        );
        local_intent["followupOwnerRequest"] = latest.clone();
        handler
            .validate_local_primary_followup(&local_intent)
            .unwrap();
        // A late cancellation of an older preparation cannot lower the stop boundary.
        handler
            .cancel_stand_in_owner_request(source_id, &owner)
            .unwrap();
        assert!(!handler.stand_in_followup_is_after_last_stop(source_id, &stopped));
        assert!(handler.stand_in_followup_is_after_last_stop(source_id, &latest));
    }
}
