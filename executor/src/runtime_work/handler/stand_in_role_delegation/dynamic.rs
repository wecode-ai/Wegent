//! A verified Issue result may select another authorized direct assignment.
//! The model supplies a brief, never a grant, a device, or a result identity.
use super::super::stand_in::settings_error;
use super::super::stand_in_task_results::role_result_ready_for_continuation;
use super::coordination::TriggerUse;
use super::*;

pub(super) struct ContinuationTarget {
    pub(super) record: Value,
    pub(super) coordinated_creation: Option<String>,
}

impl From<Value> for ContinuationTarget {
    fn from(record: Value) -> Self {
        Self {
            record,
            coordinated_creation: None,
        }
    }
}

pub(super) fn issue_result_target(
    store: &LocalTaskStore,
    actor: &RuntimeTaskLink,
    user: i64,
    id: &str,
    root: &str,
) -> Result<ContinuationTarget, AppIpcError> {
    let request = &actor.runtime_handle["executionRequest"];
    let attempt = match &request["standInRoleResultAttempt"] {
        Value::Null => None,
        value => Some(value.as_u64().ok_or_else(denied)?),
    };
    let (record, created, coordinated) = store
        .issue_role_result_target(
            id,
            user,
            root,
            request["standInRoleResultTaskId"].as_str(),
            attempt,
            &actor.runtime_handle[ISSUE_GRANT],
        )
        .map_err(settings_error)?
        // Unknown and out-of-scope task IDs must be indistinguishable.
        .ok_or_else(|| AppIpcError::new(
            "permission_denied",
            "This Issue result cannot resume the requested task. Do not retry this task from the same result. For cross-batch work, select authorized tasks from list_role_tasks with scope=conversation.",
        ))?;
    Ok(ContinuationTarget {
        record,
        coordinated_creation: coordinated.then_some(created),
    })
}

impl RuntimeWorkRpcHandler {
    fn current_issue_result(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        command: Option<&str>,
        authority: &Value,
        purpose: TriggerUse,
    ) -> Result<(Value, bool), AppIpcError> {
        let (action, source, created) =
            self.verified_coordination_trigger(store, actor, purpose)?;
        let trigger = required(&action, "triggerTaskId")?;
        if command != action["receipt"].as_str()
            || authority["scope"] != action["scope"]
            || !LocalTaskStore::issue_role_member(trigger, &source, authority, "status", &created)
        {
            return Err(denied());
        }
        let consumed = self
            .store
            .read_task(&actor.local_task_id, |current| {
                (current.runtime_handle[ISSUE_GRANT] == actor.runtime_handle[ISSUE_GRANT])
                    .then(|| self.result_was_consumed(current, &source, &action["receipt"]))
            })
            .flatten()
            .ok_or_else(denied)?;
        let advanced = action["triggerAttempt"] != source["attempt"].as_u64().unwrap_or_default();
        Ok((action, consumed || advanced))
    }

    pub(super) async fn continue_issue_result(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        command: Option<&str>,
        (saved, created): (&Value, &str),
        intent: &Value,
        processing: &tokio::sync::Mutex<()>,
    ) -> Result<Value, AppIpcError> {
        let grant = &intent[ISSUE_GRANT];
        let id = required(&grant["coordination"], "taskId")?;
        let user = grant["userId"].as_i64().ok_or_else(denied)?;
        let device = required(intent, "targetDevice")?;
        let attempt = saved["attempt"].as_u64().unwrap_or_default();
        let next = attempt.checked_add(1).ok_or_else(denied)?;
        let local = intent["sourceRoute"].is_null();
        let (_guard, _queue, settings, authority, _issue) = self
            .lock_issue_coordination(store, actor, device, processing)
            .await?;
        if !LocalTaskStore::issue_role_member(id, saved, &authority, "continue", created) {
            return Err(denied());
        }
        self.validate_coordination_target(actor, intent, &settings)?;
        // A replay may arrive while the worker is already running. In that
        // case the transaction can return a receipt but cannot admit a turn.
        let ready = !local
            || self
                .store
                .read_task(id, RuntimeTaskLink::shell_execution_snapshot)
                .is_some_and(|link| {
                    role_result_ready_for_continuation(&link)
                        && role_attempt(&link) == attempt
                        && self
                            .validate_local_role_attempt_binding(&link, intent, user)
                            .is_ok()
                        && self
                            .validate_role_attempt_state_with_store(
                                Some(store),
                                Some(&link),
                                intent,
                                user,
                                next,
                                false,
                            )
                            .is_ok()
                });
        let response = self.with_locked_delegation_command(actor, command, false, || {
            let (action, consumed) =
                self.current_issue_result(store, actor, command, &authority, TriggerUse::Handoff)?;
            store
                .continue_issue_role_from_result(
                    id,
                    user,
                    intent,
                    &authority,
                    &action,
                    (ready && !consumed).then_some(attempt),
                )
                .map_err(reservation_error)
        })?;
        if local && response["alreadyAccepted"] == false {
            self.local_role_dispatch_wakeup.notify_one();
        }
        Ok(response)
    }

    /// After an unlocked cloud check, exclude work that was cancelled, claimed,
    /// or superseded while the request was in flight.
    pub(in crate::runtime_work::handler) fn recheck_pending_issue_result(
        &self,
        store: &LocalTaskStore,
        id: &str,
        request: &Value,
        actor: &RuntimeTaskLink,
        settings: &Value,
    ) -> Result<(), AppIpcError> {
        let user = request["userId"].as_i64().ok_or_else(denied)?;
        let intent = &request["intent"];
        let pending = store
            .matching_stand_in_role_request(id, user, intent, Some(false))
            .map_err(settings_error)?
            .is_some_and(|row| {
                row["attempt"] == request["attempt"]
                    && row["taskAddress"].is_null()
                    && row["coordinatedResult"] == request["coordinatedResult"]
                    && row["preparedCoordination"] == request["preparedCoordination"]
            });
        if !pending {
            return Err(denied());
        }
        let current = self
            .store
            .read_task(
                &actor.local_task_id,
                RuntimeTaskLink::shell_execution_snapshot,
            )
            .ok_or_else(denied)?;
        let refreshed = store
            .read_personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        if settings["version"] != refreshed["version"] {
            return Err(role_settings_changed());
        }
        if matches!(current.status.as_str(), "archived" | "cancelled")
            || current.runtime_handle["origin"] != actor.runtime_handle["origin"]
            || !self.role_grant_is_authorized(&current, intent)
        {
            return Err(denied());
        }
        self.validate_issue_delegation_source(&current, &refreshed, user)?;
        Ok(())
    }

    pub(super) async fn issue_role_history(
        &self,
        actor: &RuntimeTaskLink,
        identity: &StandInMcpIdentity,
        command: Option<&str>,
        before: Option<(&str, &str)>,
    ) -> Result<Value, AppIpcError> {
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(settings_error)?;
        let result = actor.runtime_handle["executionRequest"]["standInRoleResultRoot"].is_string();
        let authority = if result {
            let settings = store
                .read_personal_stand_in(identity.user, &self.device_id)
                .map_err(settings_error)?;
            let (issue, _) = self
                .validate_issue_task_source(&store, actor, &settings, identity.user, None)
                .await?;
            validate_coordination_assignment(actor, &issue)?;
            issue_scope::history_authority(actor, &issue)
        } else {
            Value::Null
        };
        let (mut page, details) = self
            .with_current_delegation_command(actor, command, !result, || {
                if result {
                    let (_, consumed) = self.current_issue_result(
                        &store,
                        actor,
                        command,
                        &authority,
                        TriggerUse::Current,
                    )?;
                    if consumed {
                        return Err(coordination::result_consumed());
                    }
                }
                store
                    .direct_role_request_details_page(
                        identity.user,
                        &identity.device,
                        &identity.task_id,
                        before,
                    )
                    .map_err(settings_error)
            })
            .await?;
        let mut visible = Vec::with_capacity(details.len());
        let mut records = Vec::with_capacity(details.len());
        // Advance by the raw indexed page, including when every item is hidden.
        let tasks = page["tasks"].as_array_mut().ok_or_else(denied)?;
        for (task, raw) in tasks.drain(..).zip(details) {
            let record: Value = serde_json::from_str(&raw)
                .map_err(|error| settings_error(TaskRuntimeError::Invalid(error.to_string())))?;
            if result
                && (!LocalTaskStore::issue_role_member(
                    required(&task, "taskId")?,
                    &record,
                    &authority,
                    "status",
                    required(&task, "createdAt")?,
                ) || !self.role_grant_is_authorized(actor, &record["intent"]))
            {
                continue;
            }
            visible.push(task);
            records.push(record);
        }
        *tasks = visible;
        self.project_issue_role_history(&store, identity.user, &mut page, &records);
        Ok(page)
    }
}
