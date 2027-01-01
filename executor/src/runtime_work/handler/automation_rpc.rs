// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::turns::{ControlAccountScope, StandInPermissionSource};
use chrono::Utc;

use super::*;
use crate::runtime_work::automations::{Automation, ConversationMode};
use crate::task_runtime::mcp::StandInMcpIdentity;

const AUTOMATION_SCHEDULER_INTERVAL_SECONDS: u64 = 30;

pub(super) fn reconcile_interrupted_runs(
    store: &AutomationStore,
    queued_turns: &VecDeque<SpawnTurnRequest>,
    active_goal_turns: &HashMap<String, SpawnTurnRequest>,
) {
    let resumable_run_ids = queued_turns
        .iter()
        .chain(active_goal_turns.values())
        .filter_map(|turn| turn.request.extra.get("automation_info")?["runId"].as_str())
        .collect::<HashSet<_>>();
    let resumable_goal_task_ids = active_goal_turns.keys().map(String::as_str).collect();
    match store.reconcile_interrupted_runs(&resumable_run_ids, &resumable_goal_task_ids) {
        Ok(0) => {}
        Ok(count) => log_executor_event(
            "interrupted automation runs reconciled",
            &[("count", count.to_string())],
        ),
        Err(error) => {
            log_executor_event("automation run reconciliation failed", &[("error", error)])
        }
    }
}

pub(super) fn automation_for_client(mut automation: Automation) -> Automation {
    remove_schedule_account_scope(&mut automation);
    automation
}

fn remove_schedule_account_scope(automation: &mut Automation) {
    if let Some(owner) = automation
        .task_request
        .get_mut("standInOwner")
        .and_then(Value::as_object_mut)
    {
        owner.remove("accountScope");
    }
}

fn has_calendar_history(entry: &Automation) -> bool {
    has_rolling_grant(entry)
        || entry.task_request["standInCalendar"]
            .get("historyTaskIds")
            .is_some()
}

pub(super) fn has_rolling_grant(entry: &Automation) -> bool {
    let calendar = &entry.task_request["standInCalendar"];
    calendar.get("historyWindowHours").is_some()
        || crate::task_runtime::memory_policy::PersonalReviewGrant::has_destination(calendar)
}

// The authenticated primary assistant may still edit its fixed history arrangements.
// Neither the generic IPC payload nor the assistant can introduce a rolling grant.
fn fixed_history_edit(
    identity: &StandInMcpIdentity,
    current: &Automation,
    next: &Automation,
    device: &str,
) -> bool {
    let request = &current.task_request;
    !has_rolling_grant(current)
        && request["standInCalendar"]["historyTaskIds"].is_array()
        && request["standInCalendar"] == next.task_request["standInCalendar"]
        && request["standInOwner"] == next.task_request["standInOwner"]
        && request["standInOwner"]["userId"] == identity.user
        && request["deviceId"] == device
        && next.task_request["deviceId"] == device
        && identity.device == device
        && identity.work.is_none()
        && !identity.readonly_worker
        && matches!(identity.role.as_deref(), None | Some("@primary"))
}

pub(super) fn calendar_approval_required() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "Use the assistant calendar's native approval to grant or change access to personal history",
    )
}

// A generic editor may stop a history reader but cannot alter what it reads or executes.
fn unchanged_pause(current: &Automation, next: &Automation) -> bool {
    !next.enabled
        && current.name == next.name
        && current.description == next.description
        && current.prompt == next.prompt
        && current.schedule == next.schedule
        && current.timezone == next.timezone
        && std::mem::discriminant(&current.conversation_mode)
            == std::mem::discriminant(&next.conversation_mode)
        && std::mem::discriminant(&current.notification_policy)
            == std::mem::discriminant(&next.notification_policy)
        && current.task_request == next.task_request
        && current.task_payload == next.task_payload
        && current.continuation_payload == next.continuation_payload
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn list_automations(&self) -> Result<Value, AppIpcError> {
        let mut items = self.automation_store.list();
        for automation in &mut items {
            remove_schedule_account_scope(automation);
        }
        Ok(json!({"items": items}))
    }

    pub(super) async fn get_automation(&self, payload: Value) -> Result<Value, AppIpcError> {
        let automation_id = automation_id(&payload)?;
        let automation = self
            .automation_store
            .get(&automation_id)
            .ok_or_else(|| AppIpcError::new("not_found", "automation not found"))?;
        Ok(json!({"automation": automation_for_client(automation)}))
    }

    pub(super) async fn create_automation(&self, payload: Value) -> Result<Value, AppIpcError> {
        let automation = automation_from_payload(&payload)?;
        if has_calendar_history(&automation) {
            return Err(calendar_approval_required());
        }
        self.create_prepared_automation(automation).await
    }

    /// Fixed history selections have already been authorized in the primary assistant.
    /// A rolling review is written only by the direct owner confirmation path.
    pub(super) async fn create_prepared_automation(
        &self,
        mut automation: Automation,
    ) -> Result<Value, AppIpcError> {
        if has_rolling_grant(&automation) {
            return Err(calendar_approval_required());
        }
        if let Some(owner) = automation
            .task_request
            .get_mut("standInOwner")
            .and_then(Value::as_object_mut)
        {
            owner.remove("accountScope");
            if let Some(user) = owner.get("userId").and_then(Value::as_i64) {
                if let Some(scope) = self
                    .verified_grant_connection()
                    .await?
                    .as_ref()
                    .and_then(ControlAccountScope::from_connection)
                    .filter(|scope| scope.user == user)
                {
                    owner.insert(
                        "accountScope".into(),
                        StandInPermissionSource::ControlSavedTask(scope)
                            .queued_value()
                            .expect("account scope is serializable"),
                    );
                }
            }
        }
        let automation = self
            .automation_store
            .create(automation)
            .map_err(automation_store_error)?;
        self.emit_automations_changed(&automation.id, "created");
        Ok(json!({"automation": automation_for_client(automation)}))
    }

    pub(super) async fn verified_schedule_account(
        &self,
        automation: &Automation,
    ) -> Result<Option<ControlAccountScope>, AppIpcError> {
        let owner = &automation.task_request["standInOwner"];
        let Some(saved) = owner.get("accountScope") else {
            return Ok(None);
        };
        let StandInPermissionSource::ControlSavedTask(scope) =
            StandInPermissionSource::from_queued_value(Some(saved))
        else {
            return Err(AppIpcError::new(
                "permission_denied",
                "Invalid arrangement account",
            ));
        };
        if owner["userId"] == scope.user
            && self
                .verified_grant_connection()
                .await?
                .as_ref()
                .and_then(ControlAccountScope::from_connection)
                .as_ref()
                == Some(&scope)
        {
            Ok(Some(scope))
        } else {
            Err(AppIpcError::new(
                "permission_denied",
                "Sign in with the account that created this arrangement",
            ))
        }
    }

    pub(super) async fn update_automation(&self, payload: Value) -> Result<Value, AppIpcError> {
        self.update_prepared_automation(automation_from_payload(&payload)?, None)
            .await
    }

    pub(super) async fn update_prepared_automation(
        &self,
        mut automation: Automation,
        editor: Option<&StandInMcpIdentity>,
    ) -> Result<Value, AppIpcError> {
        let gate = self.task_send_gate(&format!("automation-operation:{}", automation.id));
        let _guard = gate.lock().await;
        let current = self
            .automation_store
            .get(&automation.id)
            .ok_or_else(|| AppIpcError::new("not_found", "automation not found"))?;
        let protected = (has_calendar_history(&current) || has_calendar_history(&automation))
            && !editor.is_some_and(|owner| {
                fixed_history_edit(owner, &current, &automation, &self.device_id)
            });
        remove_schedule_account_scope(&mut automation);
        if protected && !unchanged_pause(&automation_for_client(current.clone()), &automation) {
            return Err(calendar_approval_required());
        }
        let verified = self.verified_schedule_account(&current).await?;
        if protected {
            // Ignore all client-supplied metadata, including the last run and account.
            let expected = automation.version;
            automation = current;
            automation.version = expected;
            automation.enabled = false;
        } else if verified.is_some() {
            automation
                .task_request
                .as_object_mut()
                .ok_or_else(|| {
                    AppIpcError::new("bad_request", "Expected an arrangement task request")
                })?
                .insert(
                    "standInOwner".into(),
                    current.task_request["standInOwner"].clone(),
                );
        }
        let automation = self
            .automation_store
            .update(automation)
            .map_err(automation_store_error)?;
        self.emit_automations_changed(&automation.id, "updated");
        Ok(json!({"automation": automation_for_client(automation)}))
    }

    pub(super) async fn delete_automation(&self, payload: Value) -> Result<Value, AppIpcError> {
        let automation_id = automation_id(&payload)?;
        let gate = self.task_send_gate(&format!("automation-operation:{automation_id}"));
        let _guard = gate.lock().await;
        if let Some(current) = self.automation_store.get(&automation_id) {
            self.verified_schedule_account(&current).await?;
        }
        let deleted = self
            .automation_store
            .delete(&automation_id)
            .map_err(automation_store_error)?;
        if deleted {
            self.emit_automations_changed(&automation_id, "deleted");
        }
        Ok(json!({"deleted": deleted, "automationId": automation_id}))
    }

    pub(super) async fn toggle_automation(&self, payload: Value) -> Result<Value, AppIpcError> {
        let automation_id = automation_id(&payload)?;
        let enabled = bool_field(&payload, "enabled")
            .ok_or_else(|| AppIpcError::new("bad_request", "enabled is required"))?;
        let gate = self.task_send_gate(&format!("automation-operation:{automation_id}"));
        let _guard = gate.lock().await;
        if let Some(current) = self.automation_store.get(&automation_id) {
            self.verified_schedule_account(&current).await?;
            if enabled && has_calendar_history(&current) {
                return Err(calendar_approval_required());
            }
        }
        let automation = self
            .automation_store
            .toggle(&automation_id, enabled)
            .map_err(automation_store_error)?;
        self.emit_automations_changed(&automation.id, "updated");
        Ok(json!({"automation": automation_for_client(automation)}))
    }

    pub(super) async fn run_automation_now(&self, payload: Value) -> Result<Value, AppIpcError> {
        let automation_id = automation_id(&payload)?;
        let (automation, run) = {
            let gate = self.task_send_gate(&format!("automation-operation:{automation_id}"));
            let _guard = gate.lock().await;
            if let Some(current) = self.automation_store.get(&automation_id) {
                self.verified_schedule_account(&current).await?;
                if has_rolling_grant(&current) {
                    return Err(calendar_approval_required());
                }
            }
            self.automation_store
                .start_manual_run(&automation_id)
                .map_err(automation_store_error)?
        };
        let run_id = run.id.clone();
        if run.status == AutomationRunStatus::Pending {
            self.handoff_automation(automation, run).await;
        }
        let updated = self
            .automation_store
            .get_run(&run_id)
            .filter(|item| item.automation_id == automation_id);
        Ok(json!({"run": updated}))
    }

    pub(super) async fn list_automation_runs(&self, payload: Value) -> Result<Value, AppIpcError> {
        let automation_id = string_field(&payload, "automationId")
            .or_else(|| string_field(&payload, "automation_id"));
        Ok(json!({
            "items": self.automation_store.list_runs(automation_id.as_deref())
        }))
    }

    pub(super) async fn list_missed_schedules(&self, payload: Value) -> Result<Value, AppIpcError> {
        // A client without a read position starts from this launch, however late it asks.
        let since = match string_field(&payload, "since") {
            Some(value) => value
                .parse::<chrono::DateTime<Utc>>()
                .map_err(|_| AppIpcError::new("bad_request", "since must be a timestamp"))?,
            None => self.automation_store.opened_at(),
        };
        Ok(json!({ "since": since, "items": self.automation_store.missed_since(since) }))
    }

    pub(super) fn start_automation_scheduler(&self) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let handler = self.clone();
        handle.spawn(async move {
            let period = Duration::from_secs(AUTOMATION_SCHEDULER_INTERVAL_SECONDS);
            let mut interval =
                tokio::time::interval_at(tokio::time::Instant::now() + period, period);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut checked_at = Utc::now();
            loop {
                interval.tick().await;
                if let Err(error) = handler.ensure_memory_review_arrangements() {
                    log_executor_event(
                        "memory review provisioning failed",
                        &[("code", error.code)],
                    );
                }
                handler
                    .maybe_run_scheduled_reply_prediction_learning()
                    .await;
                let now = Utc::now();
                let due = match handler.automation_store.due(now) {
                    Ok(due) => due,
                    Err(error) => {
                        log_executor_event("automation scheduler store error", &[("error", error)]);
                        continue;
                    }
                };
                if !handler.automation_store.missed_since(checked_at).is_empty() {
                    handler.emit_missed_schedules();
                }
                checked_at = now;
                for (automation, run) in due {
                    let run_handler = handler.clone();
                    tokio::spawn(async move {
                        run_handler.handoff_automation(automation, run).await;
                    });
                }
            }
        });
    }

    async fn handoff_automation(
        &self,
        automation: Automation,
        run: crate::runtime_work::automations::AutomationRun,
    ) {
        if automation.task_request["standInOwner"].is_object() {
            if run.coordination.is_none() {
                let _ = self.automation_store.mark_needs_attention(
                    &run.id,
                    "The arrangement has no valid execution identity".into(),
                );
            }
            self.emit_automation_runs_changed(&automation.id, &run.id);
            return;
        }
        self.execute_unowned_automation(automation, run).await;
    }

    async fn execute_unowned_automation(
        &self,
        automation: Automation,
        run: crate::runtime_work::automations::AutomationRun,
    ) {
        let operation_gate =
            self.task_send_gate(&format!("automation-operation:{}", automation.id));
        let _operation_guard = operation_gate.lock().await;
        if !self
            .automation_store
            .allow_dispatch(&automation, &run, Utc::now())
            .unwrap_or(false)
        {
            self.emit_automation_runs_changed(&automation.id, &run.id);
            return;
        }
        let payload = if automation.task_request["type"] == "wework_control" {
            self.control_automation_payload(&automation).await
        } else {
            let mut payload = match automation.conversation_mode {
                ConversationMode::Independent => automation.task_payload.clone(),
                ConversationMode::ContinueThread => automation
                    .continuation_payload
                    .clone()
                    .unwrap_or_else(|| automation.task_payload.clone()),
            };
            self.refresh_automation_model(&mut payload)
                .await
                .map(|()| payload)
        };
        let mut payload = match payload {
            Ok(payload) => payload,
            Err(error) => {
                let _ = self.automation_store.mark_failed(&run.id, error.message);
                self.emit_automation_runs_changed(&automation.id, &run.id);
                return;
            }
        };
        let task_id = match automation.conversation_mode {
            ConversationMode::Independent => {
                let task_id = run.independent_task_id(Utc::now());
                set_payload_string(&mut payload, "taskId", &task_id);
                set_payload_string(&mut payload, "title", &automation.name);
                task_id
            }
            ConversationMode::ContinueThread => string_field(&payload, "taskId")
                .or_else(|| string_field(&payload, "task_id"))
                .unwrap_or_else(|| format!("automation-{}", automation.id)),
        };
        if automation.task_request["type"] == "wework_control" {
            payload["executionRequest"]["task_id"] = json!(task_id);
            payload["executionRequest"]["new_session"] = json!(matches!(
                automation.conversation_mode,
                ConversationMode::Independent
            ));
            if matches!(automation.conversation_mode, ConversationMode::Independent) {
                // Extra request fields are flattened when an ExecutionRequest is serialized.
                if let Some(request) = payload["executionRequest"].as_object_mut() {
                    for key in [
                        "origin",
                        "cloudProjectId",
                        "cloud_project_id",
                        "automation_info",
                    ] {
                        request.remove(key);
                    }
                }
            }
        }
        set_payload_string(&mut payload, "message", &automation.prompt);
        add_automation_context(&mut payload, &automation.id, &run.id, run.scheduled_for);
        if !self
            .automation_store
            .allow_dispatch(&automation, &run, Utc::now())
            .unwrap_or(false)
        {
            self.emit_automation_runs_changed(&automation.id, &run.id);
            return;
        }
        let _ = self.automation_store.mark_running(&run.id, task_id.clone());

        let result = match automation.conversation_mode {
            ConversationMode::Independent => self.create_task(payload).await,
            ConversationMode::ContinueThread => self.send_message(payload).await,
        };
        match result {
            Ok(response)
                if response.get("accepted").and_then(Value::as_bool) != Some(false)
                    && response.get("success").and_then(Value::as_bool) != Some(false) =>
            {
                let response_task_id = string_field(&response, "taskId").unwrap_or(task_id);
                let _ = self
                    .automation_store
                    .mark_running(&run.id, response_task_id.clone());
                self.emit_automation_runs_changed(&automation.id, &run.id);
                // No client started this task, so clients must be told to list it.
                emit_runtime_work_changed(&self.event_tx, &self.device_id, &response_task_id);
            }
            Ok(response) => {
                let error = string_field(&response, "error")
                    .unwrap_or_else(|| "automation task was rejected".to_owned());
                let _ = self.automation_store.mark_failed(&run.id, error);
                self.emit_automation_runs_changed(&automation.id, &run.id);
            }
            Err(error) => {
                let _ = self
                    .automation_store
                    .mark_failed(&run.id, error.message.clone());
                self.emit_automation_runs_changed(&automation.id, &run.id);
            }
        }
    }

    async fn refresh_automation_model(&self, payload: &mut Value) -> Result<(), AppIpcError> {
        self.refresh_persisted_model_credentials(payload).await?;
        for path in [
            "/runtimeHandle/collaborationMemberRuntimeProfiles",
            "/runtime_handle/collaborationMemberRuntimeProfiles",
        ] {
            let Some(profiles) = payload.pointer_mut(path).and_then(Value::as_array_mut) else {
                continue;
            };
            for profile in profiles {
                if let Some(member) = profile.get_mut("runtimePayload") {
                    self.refresh_persisted_model_credentials(member).await?;
                }
                if let Some(variants) = profile
                    .get_mut("modelRuntimeProfiles")
                    .and_then(Value::as_array_mut)
                {
                    for variant in variants {
                        if let Some(member) = variant.get_mut("runtimePayload") {
                            self.refresh_persisted_model_credentials(member).await?;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    pub(super) fn finish_automation_run(
        &self,
        local_task_id: &str,
        request: &ExecutionRequest,
        status: AutomationRunStatus,
        error: Option<String>,
    ) {
        if super::super::util::is_private_discussion(request) {
            return;
        }
        if let Some(automation_id) =
            self.automation_store
                .complete_task(local_task_id, status, error)
        {
            self.emit_automation_runs_changed(&automation_id, "");
        }
    }

    pub(super) fn emit_automations_changed(&self, automation_id: &str, action: &str) {
        let Some(sender) = &self.event_tx else {
            return;
        };
        let _ = sender.send(json!({
            "type": "event",
            "event": "runtime.automations.changed",
            "payload": {
                "event_type": "runtime.automations.changed",
                "automationId": automation_id,
                "action": action,
                "deviceId": self.device_id,
            }
        }));
    }

    fn emit_missed_schedules(&self) {
        let Some(sender) = &self.event_tx else {
            return;
        };
        let _ = sender.send(json!({
            "type": "event",
            "event": "runtime.automation_runs.missed",
            "payload": {
                "event_type": "runtime.automation_runs.missed",
                "deviceId": self.device_id,
            }
        }));
    }

    pub(super) fn emit_automation_runs_changed(&self, automation_id: &str, run_id: &str) {
        let Some(sender) = &self.event_tx else {
            return;
        };
        let _ = sender.send(json!({
            "type": "event",
            "event": "runtime.automation_runs.changed",
            "payload": {
                "event_type": "runtime.automation_runs.changed",
                "automationId": automation_id,
                "runId": run_id,
                "deviceId": self.device_id,
            }
        }));
    }
}

fn automation_from_payload(payload: &Value) -> Result<Automation, AppIpcError> {
    let value = payload
        .get("automation")
        .cloned()
        .unwrap_or_else(|| payload.clone());
    serde_json::from_value(value)
        .map_err(|error| AppIpcError::new("bad_request", format!("invalid automation: {error}")))
}

fn automation_id(payload: &Value) -> Result<String, AppIpcError> {
    string_field(payload, "automationId")
        .or_else(|| string_field(payload, "automation_id"))
        .or_else(|| string_field(payload, "id"))
        .ok_or_else(|| AppIpcError::new("bad_request", "automationId is required"))
}

pub(super) fn automation_store_error(error: String) -> AppIpcError {
    let code = if error.contains("not found") {
        "not_found"
    } else if error.contains("version conflict") {
        "conflict"
    } else {
        "bad_request"
    };
    AppIpcError::new(code, error)
}

fn set_payload_string(payload: &mut Value, key: &str, value: &str) {
    if let Some(object) = payload.as_object_mut() {
        object.insert(key.to_owned(), Value::String(value.to_owned()));
    }
}

pub(super) fn add_automation_context(
    payload: &mut Value,
    automation_id: &str,
    run_id: &str,
    scheduled_for: chrono::DateTime<Utc>,
) {
    let Some(object) = payload.as_object_mut() else {
        return;
    };
    let execution_request = if object.contains_key("executionRequest") {
        object.get_mut("executionRequest")
    } else {
        object.get_mut("execution_request")
    };
    let Some(execution_request) = execution_request.and_then(Value::as_object_mut) else {
        return;
    };
    execution_request.insert(
        "automation_info".to_owned(),
        json!({
            "automationId": automation_id,
            "runId": run_id,
            "scheduledFor": scheduled_for.to_rfc3339(),
        }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stand_in_schedule_keeps_its_verified_account_across_entry_points() {
        let directory = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("device", "unused");
        handler.automation_store = AutomationStore::new(directory.path().join("automations.json"));
        let connect = |backend: &str, user| {
            let connection = ConnectionConfig {
                backend_url: backend.into(),
                auth_token: "wg-test".into(),
                authenticated_user_id: Some(user),
                ..Default::default()
            };
            *handler.verified_connection_owner.lock().unwrap() = Some((
                super::super::runtime_owner::connection_owner_key(&connection),
                Some(user),
            ));
            *handler.backend_connection.lock().unwrap() = Some(connection);
        };
        connect("https://first.example", 7);
        let created = handler.create_automation(json!({"automation":{
            "id":"scope-check","version":0,"name":"Review","prompt":"Review","taskPayload":{},
            "schedule":{"type":"cron","expression":"0 9 * * *"},
            "taskRequest":{"standInOwner":{"userId":7,"roleId":"@primary",
                "accountScope":{"controlUserId":8,"controlBackendUrl":"https://second.example"}}}
        }})).await.unwrap();
        let public_owner = json!({"userId": 7, "roleId": "@primary"});
        assert_eq!(
            created["automation"]["taskRequest"]["standInOwner"],
            public_owner
        );
        let listed = handler.list_automations().await.unwrap();
        assert_eq!(
            listed["items"][0]["taskRequest"]["standInOwner"],
            public_owner
        );
        let read = handler
            .get_automation(json!({"automationId": "scope-check"}))
            .await
            .unwrap();
        assert_eq!(
            read["automation"]["taskRequest"]["standInOwner"],
            public_owner
        );
        let saved = handler.automation_store.get("scope-check").unwrap();
        assert_eq!(
            saved.task_request["standInOwner"]["accountScope"],
            json!({"controlUserId":7})
        );
        assert!(handler
            .verified_schedule_account(&saved)
            .await
            .unwrap()
            .is_some());
        connect("https://second.example", 7);
        assert!(
            handler.verified_schedule_account(&saved).await.unwrap() == ControlAccountScope::new(7)
        );
        connect("https://second.example", 8);
        assert_eq!(
            handler
                .verified_schedule_account(&saved)
                .await
                .err()
                .unwrap()
                .code,
            "permission_denied"
        );
        assert_eq!(
            handler
                .run_automation_now(json!({"automationId":"scope-check"}))
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert!(handler
            .automation_store
            .list_runs(Some("scope-check"))
            .is_empty());
        let mut update = created["automation"].clone();
        update["taskRequest"]["standInOwner"]["accountScope"] =
            json!({"controlUserId":8,"controlBackendUrl":"https://second.example"});
        assert_eq!(
            handler
                .update_automation(json!({"automation":update.clone()}))
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        connect("https://second.example", 7);
        handler
            .update_automation(json!({"automation":update}))
            .await
            .unwrap();
        assert_eq!(
            handler
                .automation_store
                .get("scope-check")
                .unwrap()
                .task_request["standInOwner"]["accountScope"],
            saved.task_request["standInOwner"]["accountScope"]
        );
    }

    #[test]
    fn restart_releases_interrupted_automation_runs_and_preserves_recoverable_turns() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("automations.json");
        let queue_path = directory.path().join("turn-queue.json");
        let (interrupted, queued, goal, continued, coordinated, isolated) = {
            let store = AutomationStore::new(path.clone());
            let start = |id, task_id, mode, task_request: Value| {
                let automation = serde_json::from_value(json!({
                    "id": id, "name": id, "prompt": "Work on schedule",
                    "version": 0, "schedule": {"type":"interval", "value":1, "unit":"hours"},
                    "taskPayload": {}, "conversationMode": mode,
                    "taskRequest": task_request
                }))
                .unwrap();
                let automation = store.create(automation).unwrap();
                let (_, run) = store.start_manual_run(&automation.id).unwrap();
                store.mark_running(&run.id, task_id).unwrap();
                store.get_run(&run.id).unwrap()
            };
            let goal = start("goal", "goal-task".into(), "independent", json!({}));
            let continued = start(
                "continued",
                "goal-task".into(),
                "continue_thread",
                json!({}),
            );
            for (run, mode) in [
                (&goal, ConversationMode::ContinueThread),
                (&continued, ConversationMode::Independent),
            ] {
                let mut automation = store.get(&run.automation_id).unwrap();
                automation.conversation_mode = mode;
                store.update(automation).unwrap();
            }
            (
                start(
                    "interrupted",
                    "shared-task".into(),
                    "independent",
                    json!({}),
                ),
                start("queued", "shared-task".into(), "independent", json!({})),
                goal,
                continued,
                start(
                    "coordinated",
                    "stand-in-task".into(),
                    "independent",
                    json!({
                        "standInOwner": {"userId": 7, "roleId": "@primary"},
                        "standInCalendar": {},
                    }),
                ),
                start(
                    "isolated",
                    "damaged-task".into(),
                    "continue_thread",
                    json!({}),
                ),
            )
        };
        let restore_turn = |run: &crate::runtime_work::automations::AutomationRun| {
            serde_json::from_value::<SpawnTurnRequest>(json!({
                "localTaskId": run.task_id,
                "request": { "automation_info": {"automationId": run.automation_id, "runId": run.id} },
            }))
            .unwrap()
        };
        turns::write_runtime_turn_state(
            &queue_path,
            &VecDeque::from([restore_turn(&queued), restore_turn(&isolated)]),
            &HashMap::from([(
                "goal-task".to_owned(),
                serde_json::from_value::<SpawnTurnRequest>(json!({
                    "localTaskId": goal.task_id, "request": { "prompt": "Continue the goal" },
                }))
                .unwrap(),
            )]),
            &Default::default(),
        )
        .unwrap();

        let store = AutomationStore::new(path.clone());
        let damaged = rusqlite::Connection::open(&queue_path)
            .unwrap()
            .execute(
                "UPDATE records SET data = zeroblob(length(data)) WHERE position = 1",
                [],
            )
            .unwrap();
        assert_eq!(damaged, 1);
        let recovered = turns::read_runtime_turn_state(&queue_path).unwrap();
        assert!(recovered.isolation.tasks.contains("damaged-task"));
        reconcile_interrupted_runs(
            &store,
            &recovered.queued_turns,
            &recovered.active_goal_turns,
        );
        let reconciled = store.get_run(&interrupted.id).unwrap();
        assert_eq!(reconciled.status, AutomationRunStatus::NeedsAttention);
        assert_eq!(reconciled.task_id, interrupted.task_id);
        assert_eq!(
            store.get_run(&continued.id).unwrap().status,
            AutomationRunStatus::NeedsAttention
        );
        assert_eq!(
            store.get_run(&isolated.id).unwrap().status,
            AutomationRunStatus::NeedsAttention
        );
        assert_eq!(
            store
                .start_manual_run(&isolated.automation_id)
                .unwrap()
                .1
                .status,
            AutomationRunStatus::Pending
        );
        for run in [queued, goal, coordinated] {
            assert_eq!(
                store.get_run(&run.id).unwrap().status,
                AutomationRunStatus::Running
            );
            assert_eq!(
                store.start_manual_run(&run.automation_id).unwrap().1.status,
                AutomationRunStatus::Skipped,
            );
        }
        let automation = store.get(&interrupted.automation_id).unwrap();
        let next = store
            .due(automation.next_run_at.unwrap())
            .unwrap()
            .into_iter()
            .find(|(_, run)| run.automation_id == interrupted.automation_id)
            .unwrap()
            .1;
        assert_eq!(next.status, AutomationRunStatus::Pending);
        assert_eq!(next.trigger, "scheduled");
        assert!(automation.enabled);

        // Reopening a live shared store must leave runs created in this process alone.
        let second = AutomationStore::new(path);
        reconcile_interrupted_runs(
            &second,
            &recovered.queued_turns,
            &recovered.active_goal_turns,
        );
        assert_eq!(
            second.get_run(&next.id).unwrap().status,
            AutomationRunStatus::Pending
        );
    }

    #[test]
    fn scheduler_uses_the_bound_connection_and_observes_credential_rotation() {
        let _lock = crate::test_env::lock();
        let directory = tempfile::tempdir().unwrap();
        let _home = super::super::tests::ScalarEnv::set(
            "WEGENT_EXECUTOR_HOME",
            directory.path().to_str().unwrap(),
        );
        // Keep first-use migrations out of the scheduler's credential refresh deadline.
        LocalTaskStore::from_env().unwrap();
        tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true)
            .build().unwrap().block_on(async {
                use axum::{http::HeaderMap, routing::get, Json, Router};
                let router = Router::new().route("/api/models/unified", get(|headers: HeaderMap| async move {
                    assert_eq!(headers["authorization"], "Bearer rotated-token");
                    Json(json!({"data":[]}))
                }));
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let backend_url = format!("http://{}", listener.local_addr().unwrap());
                let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
                let connection = Arc::new(Mutex::new(Some(ConnectionConfig {
                    backend_url, auth_token:"initial-token".into(), ..Default::default()
                })));
                let route = Arc::new(Mutex::new(Some("runtime-route".into())));
                let (events, mut receiver) = broadcast::channel(64);
                let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                    "scheduler-device", "/bin/false", events, Some(connection.clone()), Some(route.clone()),
                );
                assert!(Arc::ptr_eq(&handler.backend_connection, &connection));
                assert!(Arc::ptr_eq(handler.backend_device_route.as_ref().unwrap(), &route));
                let automation = handler.automation_store.create(serde_json::from_value(json!({
                    "id":"bound-scheduler","version":0,"name":"Bound scheduler","prompt":"Run",
                    "schedule":{"type":"one_time","execute_at":Utc::now()-chrono::Duration::minutes(1)},
                    "taskPayload":{"runtime":"codex","modelId":"removed-model","modelType":"public",
                        "modelOptions":{"weworkCloudModelNamespace":"default","weworkCloudModelResourceUserId":"0"},
                        "executionRequest":{"model_config":{"api_key":"expired-token"}}}
                })).unwrap()).unwrap();
                connection.lock().unwrap().as_mut().unwrap().auth_token = "rotated-token".into();
                // Paused Tokio time advances when ready tasks have parked. A single yield
                // cannot guarantee that the spawned scheduler registered its first tick.
                tokio::time::sleep(Duration::from_secs(AUTOMATION_SCHEDULER_INTERVAL_SECONDS)).await;
                tokio::time::resume();
                tokio::time::timeout(Duration::from_secs(2), async {
                    loop {
                        let event = receiver.recv().await.unwrap();
                        if event["event"] == "runtime.automation_runs.changed"
                            && event["payload"]["automationId"] == automation.id { break; }
                    }
                }).await.expect("scheduler must publish a run change after the first tick with rotated credentials");
                let runs = handler.automation_store.list_runs(Some(&automation.id));
                assert_eq!(runs.len(), 1);
                assert_eq!(runs[0].status, AutomationRunStatus::Failed);
                assert!(runs[0].error.as_deref().unwrap().contains("no longer authorized"));
                server.abort();
            });
    }

    #[tokio::test]
    async fn scheduled_cloud_models_refresh_rotated_credentials_and_reject_revoked_access() {
        use axum::{http::HeaderMap, routing::get, Json, Router};

        let router = Router::new().route(
            "/api/models/unified",
            get(|headers: HeaderMap| async move {
                let authorized = headers["authorization"] == "Bearer current-token";
                Json(json!({"data": if authorized { vec![json!({
                    "name":"shared-model","type":"public","namespace":"default",
                    "resourceUserId":0,"config":{"protocol":"openai-responses"}
                }), json!({
                    "name":"member-model","type":"group","namespace":"team",
                    "resourceUserId":7,"config":{"protocol":"openai-responses"}
                })] } else { vec![] }}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let connection = Arc::new(Mutex::new(Some(ConnectionConfig {
            backend_url: backend_url.clone(),
            auth_token: "current-token".into(),
            ..Default::default()
        })));
        let mut handler = RuntimeWorkRpcHandler::new("device", "/bin/false");
        handler.backend_connection = connection.clone();
        let cloud_member = json!({
            "runtime":"codex","modelId":"member-model","modelType":"group",
            "modelOptions":{"weworkCloudModelNamespace":"team","weworkCloudModelResourceUserId":"7"},
            "executionRequest":{"model_config":{"api_key":"expired-member-token","native_tool_search":true}}
        });
        let native_member = json!({"modelId":"native-model","modelType":"runtime",
            "executionRequest":{"model_config":{"api_key":"native-key"}}});
        for key in ["runtimeHandle", "runtime_handle"] {
            let mut payload = native_member.clone();
            payload[key] = json!({"collaborationMemberRuntimeProfiles":[{
                "memberIds":["member"],"runtimePayload":cloud_member,
                "modelRuntimeProfiles":[{"runtimePayload":cloud_member},{"runtimePayload":native_member}]
            }]});
            handler
                .refresh_automation_model(&mut payload)
                .await
                .unwrap();
            let profile = &payload[key]["collaborationMemberRuntimeProfiles"][0];
            for member in [
                &profile["runtimePayload"],
                &profile["modelRuntimeProfiles"][0]["runtimePayload"],
            ] {
                let config = &member["executionRequest"]["model_config"];
                assert_eq!(config["api_key"], "current-token");
                assert_eq!(config["default_headers"]["X-Wegent-Model-User-Id"], "7");
                assert_eq!(config["default_headers"]["X-Wegent-Model-Type"], "group");
                assert_eq!(
                    config["default_headers"]["X-Wegent-Model-Namespace"],
                    "team"
                );
                assert_eq!(config["native_tool_search"], true);
            }
            assert_eq!(
                profile["modelRuntimeProfiles"][1]["runtimePayload"],
                native_member
            );
            assert_eq!(
                payload["executionRequest"],
                native_member["executionRequest"]
            );
            payload[key]["collaborationMemberRuntimeProfiles"][0]["runtimePayload"]["modelId"] =
                json!("removed-member");
            assert!(handler
                .refresh_automation_model(&mut payload)
                .await
                .is_err());
        }
        for request_key in ["executionRequest", "execution_request"] {
            let mut payload = json!({
                "schemaVersion":2,"runtime":"codex","message":"Run the scheduled work",
                "modelId":"shared-model","modelType":"public",
                "modelOptions":{"weworkCloudModelNamespace":"default","weworkCloudModelResourceUserId":"0"}
            });
            payload[request_key] = json!({"model_config":{
                "api_key":"expired-token","reasoning":{"effort":"high"},
                "native_tool_search":true,"codex_request_mode":"passthrough"
            }});
            crate::runtime_work::task_create_contract::validate_runtime_task_create_v2(&payload)
                .unwrap();
            handler
                .refresh_automation_model(&mut payload)
                .await
                .unwrap();
            assert_eq!(
                payload[request_key]["model_config"]["api_key"],
                "current-token"
            );
            assert!(payload.get("modelConfig").is_none());
            crate::runtime_work::task_create_contract::validate_runtime_task_create_v2(&payload)
                .unwrap();
            assert_eq!(
                payload[request_key]["model_config"]["native_tool_search"],
                true
            );
            assert_eq!(
                payload[request_key]["model_config"]["codex_request_mode"],
                "passthrough"
            );
            assert_eq!(
                payload[request_key]["model_config"]["reasoning"]["effort"],
                "high"
            );
            assert_eq!(
                payload[request_key]["model_config"]["base_url"],
                format!("{backend_url}/api/runtime-work/llm-responses-proxy")
            );
            payload["schemaVersion"] = json!(1);
            payload["modelConfig"] = json!({"api_key":"expired-token"});
            handler
                .refresh_automation_model(&mut payload)
                .await
                .unwrap();
            assert_eq!(payload["modelConfig"]["api_key"], "current-token");
        }
        connection.lock().unwrap().as_mut().unwrap().auth_token = "revoked-token".into();
        let mut payload = json!({"modelSelection":{"modelName":"shared-model","modelType":"public",
            "options":{"weworkCloudModelNamespace":"default","weworkCloudModelResourceUserId":"0"}},
            "executionRequest":{"model_config":{"api_key":"expired-token"}}});
        assert!(handler
            .refresh_automation_model(&mut payload)
            .await
            .is_err());
        assert_eq!(
            payload["executionRequest"]["model_config"]["api_key"],
            "expired-token"
        );
        let directory = tempfile::tempdir().unwrap();
        handler.automation_store = AutomationStore::new(directory.path().join("automations.json"));
        for mode in ["independent", "continue_thread"] {
            let automation = serde_json::from_value(json!({
                "id":mode,"version":0,"name":"Revoked model","prompt":"Run the scheduled work",
                "schedule":{"type":"interval","value":1,"unit":"hours"},
                "conversationMode":mode,"taskPayload":payload,"continuationPayload":payload
            }))
            .unwrap();
            let automation = handler.automation_store.create(automation).unwrap();
            let (automation, run) = handler
                .automation_store
                .start_manual_run(&automation.id)
                .unwrap();
            handler.handoff_automation(automation, run).await;
            let runs = handler.automation_store.list_runs(Some(mode));
            assert_eq!(runs.len(), 1);
            assert_eq!(runs[0].status, AutomationRunStatus::Failed);
            assert!(runs[0].task_id.is_none());
            assert!(runs[0]
                .error
                .as_deref()
                .unwrap()
                .contains("no longer authorized"));
        }
        server.abort();
    }

    #[tokio::test]
    async fn scheduled_native_models_keep_their_provider_credentials() {
        let handler = RuntimeWorkRpcHandler::new("device", "/bin/false");
        let mut payload = json!({"modelId":"native-model","modelType":"runtime",
            "executionRequest":{"model_config":{"api_key":"provider-key"}}});
        let original = payload.clone();
        handler
            .refresh_automation_model(&mut payload)
            .await
            .unwrap();
        assert_eq!(payload, original);
    }
}
