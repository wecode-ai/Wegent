//! Build a proposed write from trusted state. Build it again after owner approval.
use super::*;
use crate::task_runtime::memory_policy::personal_review_hours;

pub(super) enum Decision {
    Complete(Value),
    Write(Box<CalendarWrite>),
}

pub(super) struct CalendarWrite {
    pub(super) entry: Automation,
    pub(super) review: Review,
}

#[derive(PartialEq)]
pub(super) struct Review {
    pub(super) detail: Value,
    settings_version: i64,
    created_at: chrono::DateTime<chrono::Utc>,
    bindings: Vec<(String, Option<String>, i64)>,
    review_team: Option<Value>,
}

impl RuntimeWorkRpcHandler {
    pub(super) fn calendar_decision(
        &self,
        calendar: &AssistantCalendar<'_>,
        operation: &str,
        args: &Value,
    ) -> Result<Decision, AppIpcError> {
        let entry = match operation {
            "list_assistant_schedules" => return calendar.list(args).map(Decision::Complete),
            "list_assistant_schedule_runs" => return calendar.runs(args).map(Decision::Complete),
            "create_assistant_schedule" => {
                let id = calendar.creation_id(required(args, "request_key")?);
                let existing = calendar.store.get(&id);
                let candidate = self.new_calendar_arrangement(
                    calendar.user,
                    calendar.role_id,
                    &id,
                    // An exact replay of a completed one-time entry cannot schedule new work.
                    calendar_trigger(args, existing.is_none())?,
                    self.history_selection(args)?,
                    args,
                )?;
                if let Some(existing) = existing {
                    if !calendar.owns(&existing) {
                        return Err(missing());
                    }
                    return replay(&existing, &candidate);
                }
                if !calendar.enabled {
                    return Err(paused());
                }
                candidate
            }
            "update_assistant_schedule" => {
                if [
                    "review_project_id",
                    "history_window_hours",
                    "history_conversation_ids",
                ]
                .iter()
                .any(|key| args.get(*key).is_some())
                    || REVIEW_ROUTE_FIELDS
                        .iter()
                        .any(|(name, _)| args.get(*name).is_some())
                {
                    return Err(denied());
                }
                let existing = calendar.entry(required(args, "schedule_id")?)?;
                if args["version"].as_u64() != Some(existing.version) {
                    return Err(changed());
                }
                if args["enabled"] == true && !calendar.enabled {
                    return Err(paused());
                }
                Self::edited_calendar_arrangement(existing, args)?
            }
            _ => {
                return Err(AppIpcError::new(
                    "not_found",
                    "Unknown assistant calendar operation",
                ))
            }
        };
        let change = self.calendar_write(calendar, entry)?;
        Ok(Decision::Write(Box::new(change)))
    }

    fn history_selection(&self, args: &Value) -> Result<Value, AppIpcError> {
        if args.get("review_project_id").is_none()
            && REVIEW_ROUTE_FIELDS
                .iter()
                .any(|(key, _)| args.get(*key).is_some())
        {
            return Err(AppIpcError::new(
                "bad_request",
                "Review classification, language and automation require an approved project",
            ));
        }
        if args.get("review_project_id").is_some() && args.get("history_window_hours").is_none() {
            return Err(AppIpcError::new(
                "bad_request",
                "review_project_id requires an explicit personal review window",
            ));
        }
        match (
            args.get("history_conversation_ids"),
            args.get("history_window_hours"),
        ) {
            (None, None) => Ok(json!({})),
            (None, Some(hours)) if personal_review_hours(hours).is_some() => {
                let mut review = json!({"historyWindowHours":hours});
                if let Some(target) = args.get("review_project_id") {
                    review["reviewProjectId"] =
                        json!(review_project_id(target.as_str().unwrap_or_default())?);
                    for (name, field) in REVIEW_ROUTE_FIELDS {
                        if let Some(value) = args.get(name) {
                            review[field] = value.clone();
                        }
                    }
                    if PersonalReviewGrant::from_calendar(&review).is_none() {
                        return Err(AppIpcError::new(
                            "bad_request",
                            "Invalid review destination settings",
                        ));
                    }
                }
                Ok(review)
            }
            (Some(ids), None) => {
                let ids = ids
                    .as_array()
                    .filter(|ids| !ids.is_empty() && ids.len() <= 50)
                    .ok_or_else(denied)?;
                let mut selected = std::collections::BTreeSet::new();
                for id in ids {
                    let (device, task) =
                        workbench_control::conversation_address(id.as_str().ok_or_else(denied)?)?;
                    if device != self.device_id || !selected.insert(task) {
                        return Err(denied());
                    }
                }
                Ok(json!({"historyTaskIds":selected}))
            }
            _ => Err(AppIpcError::new(
                "bad_request",
                "Select either exact personal conversations or a bounded personal review window",
            )),
        }
    }

    fn calendar_write(
        &self,
        calendar: &AssistantCalendar<'_>,
        mut entry: Automation,
    ) -> Result<CalendarWrite, AppIpcError> {
        let account = ControlAccountScope::new(calendar.user).ok_or_else(denied)?;
        entry.task_request["standInOwner"]["accountScope"] =
            StandInPermissionSource::ControlSavedTask(account)
                .queued_value()
                .ok_or_else(denied)?;
        let policy = &entry.task_request["standInCalendar"];
        let grant = personal_review_policy(&entry)?;
        let target = grant.as_ref().and_then(|grant| grant.project_id);
        let review_team = if entry.enabled && grant.is_some() {
            let store = self
                .issue_store_pool
                .open(&self.task_store_path)
                .map_err(settings_error)?;
            let team = store
                .personal_execution_team(calendar.user, required(&calendar.role, "teamRef")?)
                .map_err(settings_error)?;
            validate_personal_review_runtime(&calendar.role, &team)?;
            Some(team)
        } else {
            None
        };
        if entry.enabled {
            entry
                .timezone
                .parse::<chrono_tz::Tz>()
                .map_err(|_| AppIpcError::new("bad_request", "Invalid IANA timezone"))?;
            wegent_automation::next_run_after_checked(
                &entry.schedule,
                &entry.timezone,
                chrono::Utc::now(),
            )
            .map_err(automation_store_error)?
            .ok_or_else(|| {
                AppIpcError::new("bad_request", "Choose a schedule with a future occurrence")
            })?;
        }
        let mut bindings = Vec::new();
        let mut history = Vec::new();
        if let Some(tasks) = policy.get("historyTaskIds") {
            for item in tasks
                .as_array()
                .filter(|ids| !ids.is_empty() && ids.len() <= 50)
                .ok_or_else(denied)?
            {
                let task = item.as_str().ok_or_else(denied)?;
                let selected = self
                    .store
                    .read_retained_task(task, |link| {
                        personal_review_source(link, calendar.user).then(|| {
                            (
                                link.title.clone(),
                                (task.to_owned(), link.thread_id.clone(), link.created_at),
                            )
                        })
                    })
                    .flatten();
                match selected {
                    Some((title, binding)) => {
                        bindings.push(binding);
                        history.push(json!({"title":title,"conversationId":workbench_control::conversation_id(&self.device_id,task)}));
                    }
                    None if !entry.enabled => history.push(Value::Null),
                    None => return Err(denied()),
                }
            }
        }
        let mut detail = json!({
            "operation":if entry.version==0 {"create"} else {"update"},"version":entry.version,
            "deviceId":calendar.device,"roleId":calendar.role_id,"roleName":calendar.role_name,
            "title":entry.name,"message":entry.prompt,"schedule":entry.schedule,"timezone":entry.timezone,
            "enabled":entry.enabled,"automatic":calendar.automatic,"askBeforeAct":calendar.ask_before_act,
            "assistantEnabled":calendar.enabled,"historyWindowHours":policy["historyWindowHours"],"historyConversations":history,
            "reviewProjectId":target
        });
        for (_, field, value) in review_route_fields(policy) {
            detail[field] = json!(value);
        }
        let review = Review {
            detail,
            settings_version: calendar.settings_version,
            created_at: entry.created_at,
            bindings,
            review_team,
        };
        Ok(CalendarWrite { entry, review })
    }
}

fn replay(existing: &Automation, candidate: &Automation) -> Result<Decision, AppIpcError> {
    if existing.schedule != candidate.schedule
        || existing.name != candidate.name
        || existing.prompt != candidate.prompt
        || existing.timezone != candidate.timezone
        || existing.task_request["standInCalendar"] != candidate.task_request["standInCalendar"]
    {
        return Err(AppIpcError::new(
            "request_key_conflict",
            "This request_key already identifies another arrangement. Read it before editing.",
        ));
    }
    Ok(Decision::Complete(write_result(existing, true)))
}
