//! Direct owner access to one independent assistant's local calendar.
//! Never borrow the assistant's identity or expose the underlying execution request.
use super::super::{
    automation_rpc::automation_store_error,
    runtime_owner::connection_owner_key,
    stand_in::settings_error,
    stand_in_history::{personal_review_source, valid_personal_review},
    stand_in_schedules::{
        calendar_trigger, review_project_id, selected_review_project,
        validate_personal_review_runtime,
    },
    stand_in_tasks::required,
    turns::{ControlAccountScope, StandInPermissionSource},
};
use super::*;
use crate::runtime_work::automations::{Automation, AutomationStore};

mod change;
mod project;
use change::Decision;

#[cfg(test)]
mod tests;

fn missing() -> AppIpcError {
    AppIpcError::new(
        "not_found",
        "Assistant calendar entry not found on this device",
    )
}

struct AssistantCalendar<'a> {
    store: AutomationStore,
    user: i64,
    role_id: &'a str,
    role_name: String,
    role: Value,
    settings_version: i64,
    device: &'a str,
    enabled: bool,
    automatic: bool,
    ask_before_act: bool,
}

impl AssistantCalendar<'_> {
    fn owns(&self, entry: &Automation) -> bool {
        let request = &entry.task_request;
        let owner = &request["standInOwner"];
        let policy = &request["standInCalendar"];
        owner["userId"] == self.user
            && owner["roleId"] == self.role_id
            && request["deviceId"] == self.device
            && policy.is_object()
            && selected_review_project(policy).is_ok()
            && (policy.get("historyWindowHours").is_none() || valid_personal_review(entry))
            && owner.get("accountScope").is_none_or(|scope| {
                matches!(StandInPermissionSource::from_queued_value(Some(scope)),
                    StandInPermissionSource::ControlSavedTask(account) if account.user == self.user)
            })
    }

    fn entry(&self, id: &str) -> Result<Automation, AppIpcError> {
        self.store
            .get(id)
            .filter(|entry| self.owns(entry))
            .ok_or_else(missing)
    }

    fn list(&self, args: &Value) -> Result<Value, AppIpcError> {
        let items = if let Some(id) = args["schedule_id"].as_str() {
            vec![public_entry(&self.entry(id)?, true)]
        } else {
            self.store
                .list()
                .into_iter()
                .filter(|entry| self.owns(entry))
                .map(|entry| public_entry(&entry, false))
                .collect()
        };
        Ok(
            json!({"assistant_enabled":self.enabled,"automatic":self.automatic,
            "ask_before_act":self.ask_before_act,"items":items}),
        )
    }

    fn runs(&self, args: &Value) -> Result<Value, AppIpcError> {
        let entry = self.entry(required(args, "schedule_id")?)?;
        let count = args["count"].as_u64().unwrap_or(20).min(100) as usize;
        let items: Vec<_> = self
            .store
            .list_runs(Some(&entry.id))
            .into_iter()
            .filter(|run| {
                run.coordination.as_ref().is_some_and(|binding| {
                    binding.user_id == self.user && binding.role_id == self.role_id
                })
            })
            .take(count)
            .map(|run| {
                json!({"run_id":run.id,"scheduled_for":run.scheduled_for,
                "updated_at":run.updated_at,"status":run.status})
            })
            .collect();
        Ok(json!({"items":items}))
    }

    fn creation_id(&self, key: &str) -> String {
        let key = json!([
            "assistant-calendar",
            self.user,
            self.device,
            self.role_id,
            key
        ]);
        format!("stand-in-schedule-{:x}", Sha256::digest(key.to_string()))
    }
}

fn public_entry(entry: &Automation, detail: bool) -> Value {
    let count = entry.task_request["standInCalendar"]["historyTaskIds"]
        .as_array()
        .map_or(0, Vec::len);
    let mut value = json!({
        "schedule_id":entry.id,"version":entry.version,
        "role_id":entry.task_request["standInOwner"]["roleId"],
        "title":entry.name,"schedule":entry.schedule,"enabled":entry.enabled,
        "timezone":entry.timezone,"next_run_at":entry.next_run_at,
        "last_run_at":entry.last_run_at,"history_conversation_count":count,
        "history_window_hours":entry.task_request["standInCalendar"]["historyWindowHours"],
        "review_project_id":entry.task_request["standInCalendar"]["reviewProjectId"],
    });
    if detail {
        value["message"] = json!(entry.prompt);
    }
    value
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn control_assistant_calendar(
        &self,
        context: &ControlContext,
        operation: &str,
        mut args: Value,
    ) -> Result<Value, AppIpcError> {
        normalize_trigger(&mut args)?;
        let (user, owner) = self.calendar_owner(context).await?;
        let role = required(&args, "role_id")?;
        let gate = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let proposed = {
            let _guard = gate.lock().await;
            self.validate_calendar_caller(context, user, &owner)?;
            let calendar = self.assistant_calendar(user, role)?;
            match self.calendar_decision(&calendar, operation, &args)? {
                Decision::Complete(value) => return Ok(value),
                Decision::Write(draft) => draft,
            }
        };

        // No processing or arrangement lock may be held during owner review.
        let project_name = self
            .check_calendar_project(user, &owner, &proposed.entry)
            .await?;
        self.validate_calendar_caller(context, user, &owner)?;
        let mut preview = proposed.review.detail.clone();
        if let Some(name) = project_name.as_deref() {
            preview["reviewProjectName"] = json!(name);
        }
        self.request_assistant_approval(context, user, preview)
            .await?;
        if self
            .check_calendar_project(user, &owner, &proposed.entry)
            .await?
            != project_name
        {
            return Err(changed());
        }
        if self.calendar_owner(context).await? != (user, owner) {
            return Err(denied());
        }
        let writes = self.task_send_gate(&format!("automation-operation:{}", proposed.entry.id));
        let _guard = gate.lock().await;
        let _write = writes.lock().await;
        self.validate_calendar_caller(context, user, &owner)?;
        let calendar = self.assistant_calendar(user, role)?;
        match self.calendar_decision(&calendar, operation, &args)? {
            Decision::Complete(replay) => Ok(replay),
            Decision::Write(current) if current.review == proposed.review => {
                let (saved, action) = if current.entry.version == 0 {
                    (calendar.store.create(current.entry), "created")
                } else {
                    (calendar.store.update(current.entry), "updated")
                };
                let saved = saved.map_err(automation_store_error)?;
                self.emit_automations_changed(&saved.id, action);
                Ok(write_result(&saved, false))
            }
            Decision::Write(_) => Err(changed()),
        }
    }

    async fn calendar_owner(
        &self,
        context: &ControlContext,
    ) -> Result<(i64, [u8; 32]), AppIpcError> {
        self.validate_control_origin(context, true)?;
        let user = self
            .trusted_control_account_scope(context)
            .await?
            .ok_or_else(denied)?
            .user;
        let connection = self
            .verified_grant_connection()
            .await?
            .filter(|connection| connection.authenticated_user_id == Some(user))
            .ok_or_else(denied)?;
        Ok((user, connection_owner_key(&connection)))
    }

    fn validate_calendar_caller(
        &self,
        context: &ControlContext,
        user: i64,
        owner: &[u8; 32],
    ) -> Result<(), AppIpcError> {
        self.validate_control_origin(context, true)?;
        let still_authorized = self.store.read_loaded_task(&context.task_id,|caller| {
            let handle = &caller.runtime_handle;
            !caller.ephemeral && !matches!(caller.status.as_str(), "archived" | "cancelled")
                && handle["personalRuntimeControl"] == true
                && handle["executionRequest"]["user_id"] == user
                && matches!(StandInPermissionSource::from_queued_value(handle.get("personalRuntimeControlScope")),
                    StandInPermissionSource::ControlSavedTask(scope) if scope.user == user)
        }).unwrap_or(false);
        if !still_authorized
            || self
                .backend_connection_snapshot()?
                .is_none_or(|connection| &connection_owner_key(&connection) != owner)
        {
            return Err(denied());
        }
        Ok(())
    }

    fn assistant_calendar<'a>(
        &'a self,
        user: i64,
        role_id: &'a str,
    ) -> Result<AssistantCalendar<'a>, AppIpcError> {
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(settings_error)?;
        let mut settings = store
            .configured_personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        if settings["userId"] != user {
            return Err(denied());
        }
        let default_device = settings["executionDeviceId"].as_str().map(str::to_owned);
        let role = settings["roles"]
            .as_array_mut()
            .into_iter()
            .flatten()
            .find(|role| {
                role["id"] == role_id
                    && role_id != "@primary"
                    && role["executionDeviceId"]
                        .as_str()
                        .or(default_device.as_deref())
                        .is_some_and(|device| {
                            !device.is_empty() && self.stand_in_device_runs_here(device)
                        })
            })
            .map(Value::take)
            .ok_or_else(|| {
                AppIpcError::new(
                    "not_found",
                    "Independent assistant not found on this device",
                )
            })?;
        let policy = &role["calendar"]["policy"];
        Ok(AssistantCalendar {
            store: self.automation_store.for_assistant_calendar(user),
            user,
            role_id,
            role_name: required(&role, "name")?.to_owned(),
            settings_version: settings["version"].as_i64().ok_or_else(denied)?,
            device: &self.device_id,
            enabled: role["enabled"] == true
                && !store
                    .assistant_is_stopped(user, role_id)
                    .map_err(settings_error)?,
            automatic: policy["automatic"] != false,
            ask_before_act: policy["askBeforeAct"] == true,
            role,
        })
    }
}

fn denied() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "A verified personal owner on this device is required",
    )
}

fn changed() -> AppIpcError {
    AppIpcError::new(
        "conflict",
        "The assistant or calendar changed. Review the current settings before editing.",
    )
}

fn paused() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "Choose an enabled assistant on this device",
    )
}

fn write_result(entry: &Automation, already_exists: bool) -> Value {
    json!({"arrangement":public_entry(entry,true),"already_exists":already_exists})
}

fn normalize_trigger(args: &mut Value) -> Result<(), AppIpcError> {
    if let Some(only) = args
        .as_object_mut()
        .and_then(|args| args.remove("workday_only"))
    {
        if args.get("at").is_some() {
            return Err(AppIpcError::new(
                "bad_request",
                "workday_only requires a recurring schedule",
            ));
        }
        args["workdayOnly"] = only;
    }
    Ok(())
}
