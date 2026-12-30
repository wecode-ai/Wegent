//! Release a specialist only after its declared prerequisites finish successfully.
use super::stand_in::settings_error;
use super::stand_in_role_delegation::{
    actor_role_directory, coordination_is_current, denied, owned_role_task,
    retryable_role_dispatch, role_assignment_status, role_attempt, role_intent_matches_link,
    role_request_is_retry,
};
use super::stand_in_task_permissions::{
    inherited_task_permission_inputs_match, AssistantPermissionAuthority, InitialStandInPermissions,
};
use super::*;
use crate::task_runtime::personal_stand_in::stand_in_identities;
use crate::task_runtime::personal_stand_in::supports_issue_role_delegation;

pub(super) fn role_has_native_session(link: &RuntimeTaskLink) -> bool {
    super::providers::stored_session_id(link).is_some_and(|id| !id.is_empty())
}

pub(super) fn role_attempt_waits_for_first_command(link: &RuntimeTaskLink, attempt: u64) -> bool {
    let command = super::stand_in_tasks::role_attempt_command(&link.local_task_id, attempt);
    role_attempt(link) == attempt
        && link.status == "active"
        && !link.running
        && !role_has_native_session(link)
        && link.execution_state.is_none()
        && link.runtime_handle["executionRequest"]["runtime_command_id"].as_str()
            == Some(command.as_str())
}

pub(super) struct RoleAttemptInput<'a> {
    pub user: i64,
    pub attempt: Option<u64>,
    pub retrying: bool,
    pub role_directory: &'a Value,
    pub evidence: &'a Value,
}

pub(super) struct PreparedRoleAttempt {
    pub delegation: Value,
}

pub(super) struct RoleAttemptAdmission<'a, 'lock, 'guard> {
    pub(super) store: &'a LocalTaskStore,
    pub(super) intent: &'a Value,
    pub(super) settings_version: &'a Value,
    pub(super) processing: &'lock tokio::sync::Mutex<()>,
    pub(super) guard: &'guard mut Option<tokio::sync::MutexGuard<'lock, ()>>,
}

pub(super) struct LocalRoleRequestContext<'a, 'lock, 'guard> {
    pub(super) store: &'a LocalTaskStore,
    pub(super) settings: Result<Value, AppIpcError>,
    pub(super) processing: &'lock tokio::sync::Mutex<()>,
    pub(super) guard: &'guard mut Option<tokio::sync::MutexGuard<'lock, ()>>,
}

impl RoleAttemptInput<'_> {
    pub fn prepare(self, intent: &Value, role: &mut Value) -> PreparedRoleAttempt {
        role["handlingPolicy"] = json!({"automatic":true,"askBeforeAct":true});
        let mut delegation = json!({
            "userId":self.user,"sourceTaskId":intent["sourceTaskId"],"askBeforeAct":true,"readSources":[],
            "roleDelegation":intent["roleDelegation"],"roleDirectory":self.role_directory,
        });
        if let Some(attempt) = self.attempt {
            delegation["attempt"] = json!(attempt);
        }
        if let Some(followup) = intent["followupRequestId"].as_str() {
            delegation["followupRequestId"] = json!(followup);
            delegation["retrying"] = json!(self.retrying);
            if intent["followupSourcePolicy"] == true {
                delegation["followupSourcePolicy"] = json!(true);
            }
        }
        if self
            .evidence
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
        {
            delegation["dependencyEvidence"] = self.evidence.clone();
        }
        PreparedRoleAttempt { delegation }
    }
}

impl PreparedRoleAttempt {
    pub async fn start(
        self,
        handler: &RuntimeWorkRpcHandler,
        id: &str,
        role: &Value,
        owner_request: Option<&RuntimeTaskLink>,
        authority: AssistantPermissionAuthority,
        admission: RoleAttemptAdmission<'_, '_, '_>,
    ) -> Result<Value, AppIpcError> {
        let RoleAttemptAdmission {
            store,
            intent,
            settings_version,
            processing,
            guard,
        } = admission;
        guard.as_ref().ok_or_else(denied)?;
        let user = self.delegation["userId"].as_i64().ok_or_else(denied)?;
        let attempt = self.delegation["attempt"].as_u64().unwrap_or(0);
        let continuing = handler.is_role_attempt_continuation(id, attempt, intent);
        let primary = role["id"] == "@primary";
        let authority = if (user > 0 || primary)
            && !continuing
            && matches!(authority, AssistantPermissionAuthority::LocalRoleGrant)
        {
            let connection = (user > 0)
                .then(|| handler.require_runtime_connection())
                .transpose()?;
            // The account lookup can call through the current Executor. Release
            // processing for it, then restore the caller's guard before adjudicating
            // the outcome or updating the durable attempt.
            drop(guard.take());
            let lookup = super::dispatch::boxed_rpc(|| async {
                let actor = required_source_actor(handler, intent, user)?;
                let grant = if primary {
                    let verified = match connection.as_ref() {
                        Some(connection) => Some(
                            handler
                                .verify_role_grant_connection(connection, user)
                                .await?,
                        ),
                        None => None,
                    };
                    super::dispatch::boxed_rpc(|| {
                        handler.inherited_task_permissions(&actor, verified.as_ref())
                    })
                    .await
                    .map(Some)
                } else {
                    let connection = connection.as_ref().ok_or_else(denied)?;
                    handler
                        .account_role_permissions_for_user(
                            connection,
                            user,
                            role["id"].as_str().ok_or_else(denied)?,
                        )
                        .await
                        .map(|grant| {
                            Some(InitialStandInPermissions::from_account(
                                grant.unwrap_or_default(),
                                user,
                            ))
                        })
                };
                if grant.is_ok() && supports_issue_role_delegation(&actor.runtime_handle["origin"])
                {
                    let settings = store
                        .read_personal_stand_in(user, &handler.device_id)
                        .map_err(settings_error)?;
                    if settings["version"] != *settings_version {
                        return Err(role_settings_changed());
                    }
                    handler
                        .validate_issue_delegation_context(store, &actor, &settings, user)
                        .await?;
                }
                handler
                    .revalidate_inherited_issue_grant(&actor, intent)
                    .await?;
                Ok::<_, AppIpcError>((actor, grant))
            })
            .await;
            *guard = Some(processing.lock().await);
            let row = store
                .matching_stand_in_role_request(id, user, intent, Some(false))
                .map_err(settings_error)?
                .filter(|row| row["attempt"].as_u64().unwrap_or(0) == attempt)
                .ok_or_else(denied)?;
            if row["taskAddress"].is_object() {
                return Ok(json!({"accepted":true,"taskId":id,"alreadyExists":true}));
            }
            if let Some(connection) = connection {
                let current = handler.require_runtime_connection()?;
                if current.backend_url != connection.backend_url
                    || current.auth_token != connection.auth_token
                    || super::runtime_owner::cached_connection_owner(
                        &handler.verified_connection_owner,
                        &current,
                    ) != Some(Some(user))
                {
                    return Err(denied());
                }
            }
            let (actor, grant) = lookup?;
            let current_actor = required_source_actor(handler, intent, user)?;
            let settings = store
                .read_personal_stand_in(user, &handler.device_id)
                .map_err(settings_error)?;
            if settings["version"] != *settings_version
                || current_actor.runtime_handle["origin"] != actor.runtime_handle["origin"]
                || (primary && !inherited_task_permission_inputs_match(&actor, &current_actor))
            {
                return Err(role_settings_changed());
            }
            enabled_role_attempt_target(&settings, &role["id"], &handler.device_id)?;
            if supports_issue_role_delegation(&current_actor.runtime_handle["origin"]) {
                handler.validate_issue_delegation_source(&current_actor, &settings, user)?;
            }
            let grant = if handler.role_grant_is_authorized(&current_actor, intent) {
                grant?.map(|mut grant| {
                    if primary {
                        grant.source = Some(Box::new(actor));
                    }
                    grant
                })
            } else if role["id"] == "@primary"
                || super::stand_in_role_delegation::has_bound_role_grant(intent)
            {
                return Err(denied());
            } else {
                None
            };
            AssistantPermissionAuthority::Resolved(grant)
        } else {
            authority
        };
        super::dispatch::boxed_rpc(|| {
            handler.start_delegated_task(
                intent,
                id,
                role,
                self.delegation,
                authority,
                owner_request,
            )
        })
        .await
    }
}

pub(super) fn role_settings_changed() -> AppIpcError {
    AppIpcError::new(
        "stand_in_busy",
        "Assistant settings changed during delegation admission",
    )
}

fn required_source_actor(
    handler: &RuntimeWorkRpcHandler,
    intent: &Value,
    user: i64,
) -> Result<RuntimeTaskLink, AppIpcError> {
    intent["sourceTaskId"]
        .as_str()
        .and_then(|source| handler.local_task_link(source))
        .filter(|actor| {
            owned_role_task(actor, user, &handler.device_id)
                && !matches!(actor.status.as_str(), "archived" | "cancelled")
        })
        .ok_or_else(denied)
}

pub(super) fn enabled_role_attempt_target(
    settings: &Value,
    role_id: &Value,
    device_id: &str,
) -> Result<Value, AppIpcError> {
    settings["lifecycle"]["status"]
        .is_null()
        .then(|| {
            stand_in_identities(settings).into_iter().find(|role| {
                role["id"] == *role_id
                    && role["enabled"] == true
                    && (role["id"] == "@primary" || role["executionDeviceId"] == device_id)
            })
        })
        .flatten()
        .ok_or_else(|| {
            AppIpcError::new(
                "role_unavailable",
                "The specialist role is unavailable on this execution device",
            )
        })
}

impl RuntimeWorkRpcHandler {
    pub(super) fn record_local_role_attempt_outcome(
        &self,
        store: &LocalTaskStore,
        id: &str,
        user: i64,
        attempt: u64,
        intent: &Value,
        outcome: Result<(), &str>,
    ) -> Result<(), AppIpcError> {
        if let Err(code) = outcome {
            // An attempt may have changed while account permissions were read.
            if store
                .matching_stand_in_role_request(id, user, intent, Some(false))
                .map_err(settings_error)?
                .is_some_and(|row| row["attempt"].as_u64().unwrap_or(0) == attempt)
            {
                store
                    .record_stand_in_role_route_failure(
                        id,
                        user,
                        attempt,
                        code,
                        retryable_role_dispatch(code),
                    )
                    .map_err(settings_error)?;
            }
            return Ok(());
        }
        store
            .record_stand_in_role_task_address(id, user, attempt, &self.device_id)
            .map_err(settings_error)
    }

    pub(super) fn role_attempt_is_admitted(
        &self,
        link: &RuntimeTaskLink,
        user: i64,
        attempt: u64,
    ) -> bool {
        if !owned_role_task(link, user, &self.device_id) {
            return false;
        }
        let persisted_attempt = role_attempt(link);
        match persisted_attempt.cmp(&attempt) {
            std::cmp::Ordering::Equal if !role_attempt_waits_for_first_command(link, attempt) => {
                return true;
            }
            std::cmp::Ordering::Greater => return false,
            _ => {}
        }
        // A new task can be materialized before its first command is committed.
        // For a subsequent attempt the queue commit can precede its projection.
        let id = &link.local_task_id;
        let command = super::stand_in_tasks::role_attempt_command(id, attempt);
        self.command_journal
            .lock()
            .expect("command journal poisoned")
            .get(&super::command_journal::key(id, &command))
            .is_some_and(|command| {
                let Some(delegation) = command.turn.request.extra.get("standInDelegation") else {
                    return false;
                };
                delegation["attempt"].as_u64().unwrap_or_default() == attempt
                    && delegation["userId"] == user
                    && delegation["sourceTaskId"] == link.runtime_handle["origin"]["sourceTaskId"]
                    && delegation["roleDelegation"]
                        == link.runtime_handle["origin"]["roleDelegation"]
                    && (persisted_attempt == attempt
                        || matches!(
                            command.state,
                            super::command_journal::CommandState::Queued
                                | super::command_journal::CommandState::Dispatching
                        ))
            })
    }

    pub(super) fn is_role_attempt_continuation(
        &self,
        id: &str,
        attempt: u64,
        args: &Value,
    ) -> bool {
        attempt > 0
            && (args["followupRequestId"].is_string()
                || self
                    .local_task_link(id)
                    .is_some_and(|link| !role_attempt_waits_for_first_command(&link, attempt)))
    }

    pub(super) fn validate_local_role_attempt_binding(
        &self,
        link: &RuntimeTaskLink,
        intent: &Value,
        user: i64,
    ) -> Result<(), AppIpcError> {
        if !owned_role_task(link, user, &self.device_id) || !role_intent_matches_link(link, intent)
        {
            return Err(denied());
        }
        Ok(())
    }

    pub(super) fn local_role_attempt_is_admitted(
        &self,
        link: &RuntimeTaskLink,
        intent: &Value,
        user: i64,
        attempt: u64,
    ) -> Result<bool, AppIpcError> {
        let source_device = &link.runtime_handle["origin"]["sourceDeviceId"];
        if intent["sourceDevice"] != self.device_id
            || intent["targetDevice"] != self.device_id
            || (!source_device.is_null() && *source_device != self.device_id)
        {
            return Err(denied());
        }
        self.validate_local_role_attempt_binding(link, intent, user)?;
        Ok(self.role_attempt_is_admitted(link, user, attempt))
    }

    // Admission checks ownership and source binding before returning a replay.
    pub(super) fn validate_role_attempt_state(
        &self,
        link: Option<&RuntimeTaskLink>,
        intent: &Value,
        user: i64,
        attempt: u64,
        retrying: bool,
    ) -> Result<(), AppIpcError> {
        self.validate_role_attempt_state_with_store(None, link, intent, user, attempt, retrying)
    }

    pub(super) fn validate_role_attempt_state_with_store(
        &self,
        store: Option<&LocalTaskStore>,
        link: Option<&RuntimeTaskLink>,
        intent: &Value,
        user: i64,
        attempt: u64,
        retrying: bool,
    ) -> Result<(), AppIpcError> {
        let followup = intent["followupRequestId"].is_string();
        let Some(link) = link else {
            // A failed first dispatch may be retried before any local task exists.
            return if followup {
                Err(AppIpcError::new(
                    "task_not_found",
                    "The specialist task no longer exists",
                ))
            } else {
                Ok(())
            };
        };
        if followup && !role_has_native_session(link) {
            return Err(AppIpcError::new(
                "conflict",
                "The specialist conversation is unavailable",
            ));
        }
        let busy = self.is_busy_local_task(&link.local_task_id);
        if !followup
            && role_attempt_waits_for_first_command(link, attempt)
            && link.interaction_status.is_none()
            && !busy
        {
            return Ok(());
        }
        let completed = followup
            && link.status == "done"
            && self.role_execution_status_with_busy(link, true, || busy) == "done"
            && !self.role_task_has_unprocessed_children_with_store(store, link, user);
        if role_attempt(link) < attempt
            && link.interaction_status.is_none()
            && !busy
            && (completed || (retrying && role_assignment_status(link) == "failed"))
        {
            return Ok(());
        }
        Err(AppIpcError::new(
            "conflict",
            "The specialist task cannot start this attempt",
        ))
    }

    pub(super) async fn flush_stand_in_role_dependencies(&self) -> Result<(), AppIpcError> {
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(settings_error)?;
        for (id, request) in store
            .pending_stand_in_role_dependencies(&self.device_id)
            .map_err(settings_error)?
        {
            if let Err(error) = self.release_dependent_role(&store, &id, &request).await {
                let Some(user) = request["userId"].as_i64() else {
                    continue;
                };
                store
                    .record_stand_in_role_dependency_state(
                        &id,
                        user,
                        request["attempt"].as_u64().unwrap_or(0),
                        "waiting_for_dependencies",
                        None,
                    )
                    .map_err(settings_error)?;
                log_executor_event(
                    "Specialist prerequisite reconciliation failed",
                    &[("code", error.code)],
                );
            }
        }
        Ok(())
    }

    pub(super) async fn release_dependent_role(
        &self,
        store: &LocalTaskStore,
        id: &str,
        request: &Value,
    ) -> Result<(), AppIpcError> {
        let user = request["userId"].as_i64().ok_or_else(denied)?;
        let attempt = request["attempt"].as_u64().unwrap_or(0);
        let gate = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let mut guard = Some(gate.lock().await);
        let request = store
            .stand_in_role_request(id, user)
            .map_err(settings_error)?
            .ok_or_else(denied)?;
        if request["attempt"].as_u64().unwrap_or(0) != attempt
            || request["cancelRequested"] == true
            || request["taskAddress"].is_object()
        {
            return Ok(());
        }
        if request["terminalError"].is_string() {
            return self
                .publish_role_dispatch_failure(store, user, id, &request)
                .await;
        }
        let intent = &request["intent"];
        let source = intent["sourceTaskId"].as_str().ok_or_else(denied)?;
        let Some(actor) = self
            .store
            .read_task(source, RuntimeTaskLink::shell_execution_snapshot)
            .filter(|link| {
                owned_role_task(link, user, &self.device_id)
                    && !matches!(link.status.as_str(), "archived" | "cancelled")
            })
        else {
            return store
                .record_stand_in_role_route_failure(id, user, attempt, "source_unavailable", false)
                .map_err(settings_error);
        };
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        if !settings["lifecycle"]["status"].is_null() {
            return Ok(());
        }
        if !coordination_is_current(&actor, &request) {
            return store
                .record_stand_in_role_route_failure(id, user, attempt, "permission_denied", false)
                .map_err(settings_error);
        }
        if intent["sourceRoute"].is_null() {
            if let Some(link) = self
                .store
                .read_task(id, RuntimeTaskLink::shell_execution_snapshot)
            {
                let outcome =
                    match self.local_role_attempt_is_admitted(&link, intent, user, attempt) {
                        Ok(true) => {
                            let unlock = actor.runtime_handle["origin"]["projectStore"] == "cloud";
                            if unlock {
                                drop(guard.take());
                            }
                            let mut validated = self
                                .validate_local_role_request_source(
                                    store, &actor, &settings, &request, intent, user,
                                )
                                .await;
                            if unlock {
                                guard = Some(gate.lock().await);
                                let still_pending = store
                                    .stand_in_role_request(id, user)
                                    .map_err(settings_error)?
                                    .is_some_and(|row| {
                                        row["attempt"].as_u64().unwrap_or(0) == attempt
                                            && row["cancelRequested"] != true
                                            && row["cancelGroup"] != true
                                            && row["terminalError"].is_null()
                                            && row["taskAddress"].is_null()
                                    });
                                if !still_pending {
                                    return Ok(());
                                }
                                if validated.is_ok() {
                                    if let Err(error) = self.recheck_pending_issue_result(
                                        store, id, &request, &actor, &settings,
                                    ) {
                                        if error.code == "stand_in_busy" {
                                            return Ok(());
                                        }
                                        validated = Err(error);
                                    }
                                }
                            }
                            Some(validated)
                        }
                        Ok(false) => None,
                        Err(error) => Some(Err(error)),
                    };
                if let Some(outcome) = outcome {
                    return self.record_local_role_attempt_outcome(
                        store,
                        id,
                        user,
                        attempt,
                        intent,
                        outcome
                            .as_ref()
                            .copied()
                            .map_err(|error| error.code.as_str()),
                    );
                }
            }
        }
        if intent["roleDelegation"]["team"] == true
            && !actor_role_directory(&actor, &settings, &Value::Null)
                .iter()
                .any(|role| role["id"] == intent["roleId"])
        {
            return store
                .record_stand_in_role_route_failure(id, user, attempt, "role_unavailable", false)
                .map_err(settings_error);
        }
        let evidence = match request["dependencyEvidence"].as_array() {
            Some(_) => request["dependencyEvidence"].clone(),
            None if intent["dependsOn"].is_null() => Value::Null,
            None => {
                let (status, evidence) = self.prerequisite_evidence(store, user, &request).await?;
                if !store
                    .record_stand_in_role_dependency_state(
                        id,
                        user,
                        attempt,
                        status,
                        evidence.as_ref(),
                    )
                    .map_err(settings_error)?
                {
                    return Ok(());
                }
                let Some(evidence) = evidence else {
                    return Ok(());
                };
                evidence
            }
        };
        if !intent["sourceRoute"].is_null() {
            return Ok(());
        }
        self.start_and_record_local_role_request(
            id,
            &request,
            &actor,
            &evidence,
            LocalRoleRequestContext {
                store,
                settings: Ok(settings),
                processing: &gate,
                guard: &mut guard,
            },
        )
        .await
    }

    pub(super) async fn start_and_record_local_role_request(
        &self,
        id: &str,
        request: &Value,
        actor: &RuntimeTaskLink,
        evidence: &Value,
        context: LocalRoleRequestContext<'_, '_, '_>,
    ) -> Result<(), AppIpcError> {
        let LocalRoleRequestContext {
            store,
            settings,
            processing,
            guard,
        } = context;
        let user = request["userId"].as_i64().ok_or_else(denied)?;
        let attempt = request["attempt"].as_u64().unwrap_or(0);
        let intent = &request["intent"];
        let outcome = async {
            if !coordination_is_current(actor, request) {
                return Err(denied());
            }
            let settings = settings?;
            // A cloud Issue lookup can stall every other dispatch for this account.
            // The durable reservation owns the turn while its grant is checked.
            let verify_unlocked = (request["coordinatedResult"].is_object()
                || request["preparedCoordination"].is_object())
                && actor.runtime_handle["origin"]["projectStore"] == "cloud";
            if verify_unlocked {
                drop(guard.take());
            }
            let validation = self
                .validate_local_role_request_source(store, actor, &settings, request, intent, user)
                .await;
            if verify_unlocked {
                *guard = Some(processing.lock().await);
                self.recheck_pending_issue_result(store, id, request, actor, &settings)?;
            }
            validation?;
            let link = self
                .store
                .read_task(id, RuntimeTaskLink::shell_execution_snapshot);
            if let Some(link) = link.as_ref() {
                if self.local_role_attempt_is_admitted(link, intent, user, attempt)? {
                    return Ok(());
                }
            }
            let mut role =
                enabled_role_attempt_target(&settings, &intent["roleId"], &self.device_id)?;
            self.validate_local_primary_followup(intent)?;
            let retrying = role_request_is_retry(request);
            self.validate_role_attempt_state_with_store(
                Some(store),
                link.as_ref(),
                intent,
                user,
                attempt,
                retrying,
            )?;
            let mut prepared = RoleAttemptInput {
                user,
                attempt: Some(attempt),
                retrying,
                role_directory: &actor.runtime_handle["executionRequest"]["standInDelegation"]
                    ["roleDirectory"],
                evidence,
            }
            .prepare(intent, &mut role);
            if role["id"] == "@primary" {
                prepared.delegation["readSources"] = intent["readSources"].clone();
            }
            let owner_request = (role["id"] == "@primary"
                && intent["followupRequestId"].is_null()
                && actor.runtime_handle["origin"]["type"] == "stand_in_identity")
                .then_some(actor);
            let response = super::dispatch::boxed_rpc(|| {
                prepared.start(
                    self,
                    id,
                    &role,
                    owner_request,
                    self.local_role_permission_authority(actor, intent),
                    RoleAttemptAdmission {
                        store,
                        intent,
                        settings_version: &settings["version"],
                        processing,
                        guard,
                    },
                )
            })
            .await?;
            if response["accepted"] == true {
                Ok(())
            } else {
                Err(AppIpcError::new(
                    "dispatch_rejected",
                    "The specialist task was not accepted",
                ))
            }
        }
        .await;
        self.record_local_role_attempt_outcome(
            store,
            id,
            user,
            attempt,
            intent,
            outcome
                .as_ref()
                .copied()
                .map_err(|error| error.code.as_str()),
        )
    }

    async fn validate_local_role_request_source(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        settings: &Value,
        request: &Value,
        intent: &Value,
        user: i64,
    ) -> Result<(), AppIpcError> {
        if supports_issue_role_delegation(&actor.runtime_handle["origin"]) {
            let target = (intent["roleId"] == "@primary")
                .then(|| intent["targetDevice"].as_str())
                .flatten();
            let (issue, _) = self
                .validate_issue_task_source(store, actor, settings, user, target)
                .await?;
            if request["preparedCoordination"].is_object()
                || request["coordinatedResult"].is_object()
            {
                super::stand_in_role_delegation::validate_coordination_assignment(actor, &issue)?;
            }
        }
        let authorized = if intent["roleId"] == "@primary" {
            self.assistant_task_intent_is_authorized(actor, intent)
        } else {
            !super::stand_in_role_delegation::has_bound_role_grant(intent)
                || self.role_grant_is_authorized(actor, intent)
        };
        if !authorized {
            return Err(denied());
        }
        Ok(())
    }

    async fn prerequisite_evidence(
        &self,
        store: &LocalTaskStore,
        user: i64,
        request: &Value,
    ) -> Result<(&'static str, Option<Value>), AppIpcError> {
        let mut results = Vec::new();
        let mut pending = false;
        for predecessor in request["intent"]["dependsOn"]
            .as_array()
            .ok_or_else(denied)?
        {
            let id = predecessor.as_str().ok_or_else(denied)?;
            let record = store
                .stand_in_role_request(id, user)
                .map_err(settings_error)?
                .ok_or_else(denied)?;
            let attempt = record["attempt"].as_u64().unwrap_or(0);
            if attempt < request["dependencyBounds"][id].as_u64().unwrap_or(0) {
                pending = true;
                continue;
            }
            let result = if record["intent"]["sourceRoute"].is_null() {
                match self
                    .local_task_link(id)
                    .filter(|link| owned_role_task(link, user, &self.device_id))
                {
                    Some(link) if role_attempt(&link) == attempt => {
                        self.role_completion(&link, user).await?
                    }
                    _ => Value::Null,
                }
            } else {
                record["resolvedResult"].clone()
            };
            if result["attempt"]
                .as_u64()
                .is_some_and(|completed| completed != attempt)
            {
                pending = true;
                continue;
            }
            match result["status"].as_str() {
                Some("done") => results.push(json!({"taskId":id,"attempt":attempt,"title":record["intent"]["title"],"conclusion":result["conclusion"]})),
                Some("failed" | "cancelled") => return Ok(("blocked_by_dependency", None)),
                _ if record["terminalError"].is_string() || record["resultStatus"] == "cancelled" || record["resultStatus"] == "failed" =>
                    return Ok(("blocked_by_dependency", None)),
                _ => pending = true,
            }
        }
        if pending {
            Ok(("waiting_for_dependencies", None))
        } else {
            Ok(("ready", Some(json!(results))))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_followup_requires_the_session_used_by_its_provider() {
        let (handler, _root) =
            super::super::tests::isolated_runtime_work_handler("native-role-followup");
        let intent = json!({"followupRequestId":"followup"});
        for (runtime, native_field) in [
            (
                "claude_code",
                super::super::claude_turns::PROTECTED_CLAUDE_SESSION,
            ),
            ("acp", super::super::acp_turns::PROTECTED_SESSION_KEY),
        ] {
            let mut link = RuntimeTaskLink::new_pending_with_runtime(
                "role".into(),
                "/tmp".into(),
                "Protected role".into(),
                runtime,
            );
            link.status = "done".into();
            link.completed_at = Some(1);
            link.runtime_handle = json!({
                "origin":{"type":"stand_in_task","initiatedBy":"stand_in","askBeforeAct":true},
                "executorSession":{"sessionId":"ordinary-session"}
            });
            if runtime == "acp" {
                link.runtime_handle[super::super::acp_turns::CLOUD_MODEL_KEY] =
                    json!({"name":"model"});
            }
            assert_eq!(
                handler
                    .validate_role_attempt_state(Some(&link), &intent, 0, 1, false)
                    .unwrap_err()
                    .code,
                "conflict",
            );
            link.runtime_handle[native_field] = json!("protected-session");
            assert!(link.thread_id.is_none());
            handler
                .validate_role_attempt_state(Some(&link), &intent, 0, 1, false)
                .unwrap();
        }
    }

    #[tokio::test]
    async fn reopened_primary_materialization_needs_the_durable_command() {
        let (mut handler, root) =
            super::super::tests::isolated_runtime_work_handler("role-first-admission");
        let id = "primary-work";
        let command = super::super::stand_in_tasks::role_attempt_command(id, 0);
        let ancestry = json!({"root":"root","branch":"worker"});
        let delegation =
            json!({"userId":7,"sourceTaskId":"owner","roleDelegation":ancestry,"attempt":0});
        let intent = json!({"roleId":"@primary","sourceTaskId":"owner","roleDelegation":ancestry});
        let mut link = RuntimeTaskLink::new_pending(id.into(), "/tmp/role".into(), "Role".into());
        link.runtime_handle = json!({
            "origin":{"type":"stand_in_task","standInId":"@primary","sourceTaskId":"owner",
                "deviceId":handler.device_id,"userId":7,"roleDelegation":ancestry},
            "executionRequest":{"user_id":7,"runtime_command_id":command,"standInDelegation":delegation}
        });
        handler.store.try_upsert_task(link).unwrap();
        handler.store = RuntimeWorkStore::new(handler.store.index_path().to_path_buf());
        let link = handler.local_task_link(id).unwrap();
        assert!(!handler.role_attempt_is_admitted(&link, 7, 0));
        handler
            .validate_local_role_attempt_binding(&link, &intent, 7)
            .unwrap();
        handler
            .validate_role_attempt_state(Some(&link), &intent, 7, 0, false)
            .unwrap();

        let mut request = ExecutionRequest::default();
        request.extra.extend([
            ("runtime_command_id".into(), json!(command)),
            (
                "runtime_command_input".into(),
                json!({"message":"Start work"}),
            ),
            ("user_id".into(), json!(7)),
            ("standInDelegation".into(), delegation),
        ]);
        let turn = SpawnTurnRequest::new(id.into(), "codex".into(), request);
        handler
            .persist_turn_queue(std::collections::VecDeque::from([turn]), None, &[])
            .await
            .unwrap();
        *handler.command_journal.lock().unwrap() =
            super::super::turns::read_runtime_turn_state(handler.turn_queue_path.as_ref())
                .unwrap()
                .commands;
        assert!(handler.role_attempt_is_admitted(&link, 7, 0));
        assert!(!handler.role_attempt_is_admitted(&link, 8, 0));
        fs::remove_dir_all(root).unwrap();
    }
}
