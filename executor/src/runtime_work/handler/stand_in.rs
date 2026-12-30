//! Device-owned personal automation. Cloud APIs only synchronize existing Issue work.
use super::stand_in_agent::apply_stand_in_agent;
use super::stand_in_workspace::{apply_stand_in_workspace_async, restore_existing_task_workspace};
use super::*;
use crate::agents::normalize_reasoning_effort_alias;
use crate::runtime_work::response::local_task_json;
use crate::task_runtime::personal_stand_in::IssueIntakeTrigger;

pub(super) fn scheduler_interval(variable: &str, default: Duration) -> Duration {
    std::env::var(variable)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .map(Duration::from_millis)
        .unwrap_or(default)
}

pub(super) fn personal_task_claimed(issue: &Value) -> bool {
    let marker = issue
        .get("personal_task_assignment_at")
        .filter(|value| value.is_string())
        .or_else(|| issue["metadata"].get("personal_task_assignment_at"));
    let history = issue
        .get("assignment_history")
        .filter(|value| value.is_array())
        .unwrap_or(&issue["metadata"]["assignment_history"]);
    marker.is_some_and(|marker| {
        marker.is_string()
            && history
                .as_array()
                .and_then(|rows| rows.last())
                .is_some_and(|assignment| assignment["at"] == *marker)
    })
}

pub(super) fn stand_in_origin_matches(config: &Value, issue: &Value, origin: &Value) -> bool {
    origin["initiatedBy"] == "stand_in"
        && origin["type"] == "issue_dispatch"
        && origin["loopItemId"] == issue["id"]
        && origin["standInId"] == config["id"]
        && origin["userId"] == config["userId"]
        && origin["projectStore"] == config["projectStore"]
        && origin["cloudProjectId"] == config["projectId"]
}

pub(super) fn stand_in_issue_identity(config: &Value, issue: &Value) -> String {
    use sha2::{Digest, Sha256};
    let identity = json!([
        config["userId"],
        config["id"],
        config["projectStore"],
        config["projectId"],
        issue["id"]
    ]);
    format!(
        "stand-in-issue-{:x}",
        Sha256::digest(identity.to_string().as_bytes())
    )
}

pub(super) fn stand_in_issue_receipt_binding(config: &Value, issue: &Value) -> Value {
    if issue["assignee_user_id"] != config["userId"] {
        return json!({});
    }
    if config["projectStore"] == "cloud" {
        return issue
            .get("human_task_binding")
            .filter(|binding| binding.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
    }
    let Some(history) = issue["metadata"]["assignment_history"].as_array() else {
        return json!({});
    };
    json!({"humanAssignmentId":format!("{}-{}", issue["id"].as_str().unwrap_or_default(), history.len())})
}

impl RuntimeWorkRpcHandler {
    /// Notification history follows assignment ownership, including archived work.
    pub(super) fn stand_in_assignment_tasks(&self, payload: Value) -> Result<Value, AppIpcError> {
        let user = payload["userId"]
            .as_i64()
            .ok_or_else(|| AppIpcError::new("bad_request", "userId is required"))?;
        let assignments = payload["assignments"]
            .as_array()
            .ok_or_else(|| AppIpcError::new("bad_request", "assignments is required"))?;
        let mut links: Vec<RuntimeTaskLink> = self
            .store
            .stand_in_assignment_task_summaries(user, assignments)
            .into_iter()
            .collect();
        self.apply_owner_issue_permissions_to_links(&mut links);
        let items: Vec<Value> = links.into_iter().map(local_task_json).collect();
        Ok(json!({"items":items}))
    }
}

/// Map persistence errors to stable settings failures while retaining version-conflict recovery.
pub(super) fn settings_error(error: crate::task_runtime::TaskRuntimeError) -> AppIpcError {
    let code = match &error {
        crate::task_runtime::TaskRuntimeError::VersionConflict => "version_conflict",
        crate::task_runtime::TaskRuntimeError::MemorySuppressed => "memory_suppressed",
        crate::task_runtime::TaskRuntimeError::StandInIncompleteDispatch => {
            "stand_in_incomplete_dispatch"
        }
        _ => "stand_in_settings",
    };
    AppIpcError::new(code, error.to_string())
}

pub(super) fn issue_assignment_event_id(binding: &Value) -> Result<&str, AppIpcError> {
    // Member work identities belong to the manager's round, not the Issue activity stream.
    let field = if binding["dispatchRoundId"]
        .as_str()
        .is_some_and(|round| round != "direct")
    {
        "issueAssignmentId"
    } else {
        "assignmentId"
    };
    binding[field]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            AppIpcError::new(
                "invalid_assignment",
                "Issue assignment event identity is missing",
            )
        })
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn stand_in_settings(
        &self,
        payload: Value,
        save: bool,
    ) -> Result<Value, AppIpcError> {
        let project = string_field(&payload, "projectId")
            .filter(|id| !id.is_empty())
            .ok_or_else(|| AppIpcError::new("bad_request", "projectId is required"))?;
        let user_id = payload["userId"]
            .as_i64()
            .ok_or_else(|| AppIpcError::new("bad_request", "userId is required"))?;
        let project_store = payload["projectStore"]
            .as_str()
            .filter(|value| matches!(*value, "local" | "cloud"))
            .ok_or_else(|| AppIpcError::new("bad_request", "projectStore is required"))?;
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        if !save {
            let mut settings = store
                .stand_in_settings(
                    &project,
                    project_store,
                    user_id,
                    payload["standInId"].as_str().unwrap_or("default"),
                )
                .map_err(settings_error)?;
            settings["executionDeviceId"] = json!(self.device_id);
            return Ok(settings);
        }
        let mut settings = payload["settings"].clone();
        settings["id"] = json!(settings["id"].as_str().unwrap_or("default").to_owned());
        if settings["executionDeviceId"].as_str() != Some(self.device_id.as_str()) {
            return Err(AppIpcError::new(
                "wrong_device",
                "Save settings on the selected Executor",
            ));
        }
        settings["projectStore"] = json!(project_store);
        settings["projectId"] = json!(project);
        settings["userId"] = json!(user_id);
        let git_settings = self.task_send_gate(&format!("stand-in-git-settings:{user_id}"));
        let _git_settings = git_settings.lock().await;
        let gate = self.task_send_gate(&format!("stand-in-processing:{user_id}"));
        let _guard = gate.lock().await;
        let previous = store
            .personal_stand_in(user_id, &self.device_id)
            .map_err(settings_error)?;
        if settings.get("connections").is_none() {
            if let Some(role) = previous["roles"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|role| role["id"] == settings["id"])
            {
                if role["connections"].is_array() {
                    settings["connections"] = role["connections"].clone();
                }
            }
        }
        let mut prepared = json!({"roles":[settings]});
        self.preflight_git_connections(&prepared, &previous).await?;
        self.prepare_connection_boundaries(&mut prepared, &previous)
            .await?;
        let settings = prepared["roles"][0].clone();
        store
            .save_stand_in_settings(&project, user_id, settings)
            .map_err(settings_error)
    }

    pub(super) async fn run_stand_in(&self, payload: Value) -> Result<Value, AppIpcError> {
        let project = string_field(&payload, "projectId")
            .ok_or_else(|| AppIpcError::new("bad_request", "projectId is required"))?;
        let issue_id = string_field(&payload, "issueId")
            .ok_or_else(|| AppIpcError::new("bad_request", "issueId is required"))?;
        let user = payload["userId"]
            .as_i64()
            .ok_or_else(|| AppIpcError::new("bad_request", "userId is required"))?;
        let local = match payload["projectStore"].as_str() {
            Some("local") => true,
            Some("cloud") => false,
            _ => return Err(AppIpcError::new("bad_request", "projectStore is required")),
        };
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let kind = if local { "local" } else { "cloud" };
        let selected = if payload["standInId"].is_string() {
            None
        } else {
            self.stand_in_project_configs(
                &[store
                    .personal_stand_in(user, &self.device_id)
                    .map_err(settings_error)?],
                &project,
                kind,
            )
            .into_iter()
            .next()
        };
        let mut config = store
            .stand_in_settings(
                &project,
                kind,
                user,
                payload["standInId"]
                    .as_str()
                    .or_else(|| selected.as_ref().and_then(|role| role["id"].as_str()))
                    .unwrap_or("default"),
            )
            .map_err(settings_error)?;
        config["projectId"] = json!(project);
        config["projectStore"] = payload["projectStore"].clone();
        config["userId"] = json!(user);
        config["manual"] = json!(true);
        if !local {
            self.verify_runtime_user(&config).await?;
        }
        let gate = self.task_send_gate(&format!("stand-in-issue:{project}:{issue_id}"));
        let _guard = gate.lock().await;
        let issue = if local {
            serde_json::to_value(
                store
                    .get_task(&project, &issue_id)
                    .map_err(settings_error)?,
            )
            .unwrap()
        } else {
            self.runtime_http(
                reqwest::Method::GET,
                &format!("/v1/loop-items/{issue_id}"),
                None,
            )
            .await?
        };
        if issue["cloud_project_id"] != project {
            return Err(AppIpcError::new(
                "permission_denied",
                "Issue does not belong to this project",
            ));
        }
        self.log_stand_in_decision(
            &config,
            &issue,
            "manual_role_selected",
            json!({
                "requestedRoleId":payload["standInId"],"enabled":config["enabled"]
            }),
        );
        if local {
            self.start_manual_stand_in_attempt(&config, &issue).await?;
        } else {
            self.start_cloud_stand_in_with_roles(std::slice::from_ref(&config), &issue)
                .await?;
        }
        let task_id = self.stand_in_task_id(&config, &issue);
        let task = self
            .local_task_link(&task_id)
            .filter(|task| !self.archived_link_is_deleted(task));
        if task.as_ref().is_some_and(|task| task.status == "failed") {
            return Err(AppIpcError::new(
                "stand_in_start_failed",
                "The Stand-in task failed; open its Runtime task to recover",
            ));
        }
        if task.is_none() {
            self.log_stand_in_decision(
                &config,
                &issue,
                "manual_task_missing",
                json!({"expectedTaskId":task_id}),
            );
            return Err(AppIpcError::new(
                "assignment_already_handled",
                "This assignment has already been handled or is no longer active",
            ));
        }
        Ok(json!({"deviceId":self.device_id,"taskId":task_id}))
    }

    pub(super) async fn start_manual_stand_in_attempt(
        &self,
        config: &Value,
        issue: &Value,
    ) -> Result<(), AppIpcError> {
        let task_id = self.stand_in_task_id(config, issue);
        if config["recoveringDispatch"] == true
            && (self.local_task_link(&task_id).is_some()
                || self.store.is_deleted_archived_task_id(&task_id))
        {
            return self
                .reconcile_accepted_stand_in_binding(
                    config,
                    issue,
                    &stand_in_issue_receipt_binding(config, issue),
                )
                .await;
        }
        if config["projectStore"] != "local" {
            let issue_id = issue["id"].as_str().unwrap_or_default();
            let existing = self
                .runtime_http(
                    reqwest::Method::GET,
                    &format!("/v1/loop-items/{issue_id}/tasks"),
                    None,
                )
                .await?;
            if !self.use_stand_in_issue_reservation(config, issue, &existing)? {
                return Err(AppIpcError::new(
                    "wrong_device",
                    "Open the existing Issue conversation on its owning device",
                ));
            }
        }
        let task_id = self.stand_in_task_id(config, issue);
        if self.local_task_link(&task_id).is_some_and(|task| {
            !self.archived_link_is_deleted(&task)
                && !matches!(task.status.as_str(), "failed" | "archived")
        }) {
            return Ok(());
        }
        self.execute_stand_in_task(
            config,
            issue,
            &stand_in_issue_receipt_binding(config, issue),
        )
        .await
    }

    pub(super) async fn list_stand_in_settings(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let user_id = payload["userId"]
            .as_i64()
            .ok_or_else(|| AppIpcError::new("bad_request", "userId is required"))?;
        let include_disabled = payload["includeDisabled"] == true;
        let rows = self
            .personal_stand_in_projects(user_id, include_disabled)
            .await?;
        Ok(json!({"items": rows}))
    }

    pub(super) fn start_local_stand_in_scheduler(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let poll_interval = scheduler_interval(
            "WEWORK_E2E_STAND_IN_POLL_INTERVAL_MS",
            Duration::from_secs(5),
        );
        let issue_poll_interval = scheduler_interval(
            "WEWORK_E2E_STAND_IN_POLL_INTERVAL_MS",
            Duration::from_millis(
                super::control::connection_events::CONNECTION_POLL_INTERVAL_MS as u64,
            ),
        );
        let maintenance_interval = scheduler_interval(
            "WEWORK_E2E_HISTORY_MAINTENANCE_INTERVAL_MS",
            Duration::from_secs(60),
        );
        let path = self.task_store_path.clone();
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(maintenance_interval);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            // Leave startup and foreground restoration ahead of maintenance.
            interval.tick().await;
            loop {
                interval.tick().await;
                let path = path.clone();
                let result = tokio::task::spawn_blocking(move || {
                    LocalTaskStore::maintain_stand_in_history(path.as_ref())
                })
                .await;
                match result {
                    Ok(Ok(0)) => {}
                    Ok(Ok(records)) => log_executor_event(
                        "stand-in history pruned",
                        &[("records", records.to_string())],
                    ),
                    result => log_executor_event(
                        "stand-in history maintenance deferred",
                        &[("result", format!("{result:?}"))],
                    ),
                }
            }
        });
        let share_handler = self.clone();
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(30));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                if let Err(error) = share_handler.flush_assistant_shares().await {
                    log_executor_event(
                        "Assistant share synchronization failed",
                        &[("code", error.code)],
                    );
                }
            }
        });
        let receipt_handler = self.clone();
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(poll_interval);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                receipt_handler.flush_stand_in_task_results().await;
                if let Err(error) = receipt_handler
                    .flush_stand_in_proposal_continuations()
                    .await
                {
                    log_executor_event(
                        "stand-in proposal continuation failed",
                        &[("code", error.code)],
                    );
                }
                if let Err(error) = receipt_handler.flush_assignment_receipts().await {
                    log_executor_event(
                        "Assignment receipt synchronization failed",
                        &[("error", error.message)],
                    );
                }
            }
        });
        let handler = self.clone();
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(poll_interval);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                if let Err(error) = handler.poll_local_stand_ins().await {
                    log_executor_event("stand-in polling failed", &[("error", error.message)]);
                }
            }
        });
        let handler = self.clone();
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(poll_interval);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                // One coalescing signal per executor. Periodic reconciliation
                // still recovers accepted work after restart or a missed signal.
                let (periodic, local_dispatch) = tokio::select! {
                    _ = interval.tick() => (true, false),
                    _ = handler.remote_role_result_wakeup.notified() => (false, false),
                    _ = handler.local_role_dispatch_wakeup.notified() => (false, true),
                };
                if periodic {
                    if let Err(error) = handler.flush_local_role_cancellations().await {
                        log_executor_event(
                            "Specialist cancellation reconciliation failed",
                            &[("code", error.code)],
                        );
                    }
                }
                if periodic || local_dispatch {
                    if let Err(error) = handler.flush_stand_in_role_dependencies().await {
                        log_executor_event(
                            "Specialist prerequisite dispatch failed",
                            &[("code", error.code)],
                        );
                    }
                }
                if local_dispatch {
                    continue;
                }
                if let Err(error) = handler.flush_remote_stand_in_role_requests(periodic).await {
                    log_executor_event(
                        "Specialist dispatch reconciliation failed",
                        &[("code", error.code)],
                    );
                }
            }
        });
        let handler = self.clone();
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(issue_poll_interval);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                // Local Issue feedback runs independently so cloud outages or
                // slow remote requests never delay local delivery.
                if let Err(error) = handler.collect_local_stand_in_issue_events().await {
                    log_executor_event(
                        "Local Stand-in Issue event collection failed",
                        &[("code", error.code)],
                    );
                }
            }
        });
        let handler = self.clone();
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(issue_poll_interval);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = interval.tick() => {},
                    _ = handler.dispatch_waits.wake.notified() => {
                        if let Err(error) = handler.resume_issue_dispatches().await {
                            log_executor_event("Stand-in dispatch wake failed", &[("code",error.code)]);
                        }
                        continue;
                    }
                }
                // Cloud outages must not delay local assignment polling or receipts.
                if let Err(error) = handler.collect_remote_stand_in_issue_events().await {
                    log_executor_event(
                        "Stand-in Issue event collection failed",
                        &[("code", error.code)],
                    );
                }
                if let Err(error) = handler.flush_stand_in_dispatches().await {
                    log_executor_event(
                        "Stand-in dispatch reconciliation failed",
                        &[("code", error.code)],
                    );
                }
            }
        });
        let handler = self.clone();
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(issue_poll_interval);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                if let Err(error) = handler.collect_assistant_message_inbox().await {
                    log_executor_event(
                        "Assistant message inbox collection failed",
                        &[("code", error.code)],
                    );
                }
            }
        });
    }

    async fn poll_local_stand_ins(&self) -> Result<(), AppIpcError> {
        let settings = self.local_stand_in_projects()?;
        let mut projects = std::collections::HashMap::<(String, String, i64), Vec<Value>>::new();
        for config in settings {
            if config["enabled"] != true || config["handlingPolicy"]["automatic"] == false {
                continue;
            }
            projects
                .entry((
                    config["projectStore"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                    config["projectId"].as_str().unwrap_or_default().to_owned(),
                    config["userId"].as_i64().unwrap_or_default(),
                ))
                .or_default()
                .push(config);
        }
        for configs in projects.values() {
            let config = &configs[0];
            let result = self.poll_local_stand_in(configs).await;
            if let Err(error) = result {
                log_executor_event(
                    "stand-in project failed",
                    &[
                        ("project_id", config["projectId"].to_string()),
                        ("error", error.message),
                    ],
                );
            }
        }
        Ok(())
    }

    async fn poll_local_stand_in(&self, configs: &[Value]) -> Result<(), AppIpcError> {
        let project = configs[0]["projectId"].as_str().unwrap_or_default();
        let user = configs[0]["userId"].as_i64().unwrap_or_default();
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(settings_error)?;
        let participant_ids = if configs
            .iter()
            .any(crate::task_runtime::personal_stand_in::role_receives_participating_issues)
        {
            store
                .participating_issue_ids(project, &[0, user])
                .map_err(settings_error)?
        } else {
            Default::default()
        };
        for issue in store.list_tasks(project).map_err(settings_error)? {
            if issue.assignee_user_id != configs[0]["userId"].as_i64() {
                continue;
            }
            let mut issue_value = serde_json::to_value(&issue).unwrap();
            if personal_task_claimed(&issue_value) {
                continue;
            }
            issue_value["tags"] = issue.metadata["tags"].clone();
            let history = issue.metadata["assignment_history"].as_array();
            let Some(assignment) = history.and_then(|rows| rows.last()) else {
                continue;
            };
            if assignment["to_type"] != "user"
                || assignment["to_id"].as_str() != Some(&configs[0]["userId"].to_string())
            {
                continue;
            }
            let eligible: Vec<Value> = configs
                .iter()
                .filter_map(|config| {
                    super::personal_stand_in::issue_role_config(
                        config,
                        user,
                        project,
                        "local",
                        participant_ids.contains(&issue.id),
                        Some(IssueIntakeTrigger::Assignment),
                    )
                })
                .filter(|config| {
                    self.stand_in_issue_runs_here(config, &issue_value)
                        && issue_after_enable(
                            &json!({"created_at":assignment["at"]}),
                            config,
                            &issue_value,
                        )
                })
                .collect();
            if eligible.is_empty() {
                continue;
            }
            let binding =
                json!({"humanAssignmentId":format!("{}-{}", issue.id, history.unwrap().len())});
            let bindings = store
                .list_task_bindings(&issue.id)
                .map_err(settings_error)?;
            let previous = format!(
                "stand-in-{}",
                binding["humanAssignmentId"].as_str().unwrap()
            );
            if bindings.iter().any(|row| row.task_id == previous) {
                continue;
            }
            for config in
                super::personal_stand_in::automatic_assignment_roles(&eligible, &issue_value)
            {
                let task_id = self.stand_in_task_id(config, &issue_value);
                if self.stand_in_assignment_is_handled(config, &task_id, &binding)
                    && !bindings
                        .iter()
                        .any(|row| row.task_id == task_id && row.stand_in_pending == Some(true))
                {
                    continue;
                }
                if let Err(error) = self
                    .start_local_stand_in(config, &issue_value, &binding)
                    .await
                {
                    log_executor_event(
                        "stand-in assignment failed",
                        &[
                            ("issue_id", issue.id.clone()),
                            ("role_id", config["id"].to_string()),
                            ("error", error.message),
                        ],
                    );
                }
            }
        }
        Ok(())
    }

    pub(super) async fn start_cloud_stand_in_with_roles(
        &self,
        configs: &[Value],
        issue: &Value,
    ) -> Result<(), AppIpcError> {
        let intents = self.queue_stand_in_dispatches(configs, issue)?;
        let result = if configs
            .first()
            .is_some_and(|config| config["manual"] == true)
        {
            let mut result = Ok(());
            for config in configs {
                if let Err(error) = self.start_manual_stand_in_attempt(config, issue).await {
                    result = Err(error);
                }
            }
            result
        } else {
            self.start_cloud_assignment_attempt(configs, issue, !intents.is_empty())
                .await
        };
        // The durable role intent now owns the retry. Retire the notification envelope.
        if !intents.is_empty()
            && configs[0]["manual"] != true
            && issue["human_task_binding"]["dispatchRoundId"] == "direct"
            && result
                .as_ref()
                .is_err_and(|error| error.code == "stand_in_busy")
        {
            return Ok(());
        }
        self.settle_stand_in_dispatches(&intents, result.as_ref().err());
        result
    }

    pub(super) async fn start_cloud_assignment_attempt(
        &self,
        configs: &[Value],
        issue: &Value,
        has_dispatch_intent: bool,
    ) -> Result<(), AppIpcError> {
        let config = &configs[0];
        let gate = self.task_send_gate(&format!(
            "stand-in-issue:{}:{}",
            config["projectId"].as_str().unwrap_or_default(),
            issue["id"].as_str().unwrap_or_default()
        ));
        let _guard = gate.lock().await;
        if personal_task_claimed(issue) {
            return Ok(());
        }
        if issue["assignee_user_id"] != config["userId"] {
            self.log_stand_in_decision(
                config,
                issue,
                "assignee_mismatch",
                json!({"actualAssigneeUserId":issue["assignee_user_id"]}),
            );
            return Ok(());
        }
        let Some(issue_id) = issue["id"].as_str() else {
            self.log_stand_in_decision(config, issue, "issue_id_missing", json!({}));
            return Ok(());
        };
        let binding = &issue["human_task_binding"];
        if binding["assignmentId"].as_str().is_none() {
            self.log_stand_in_decision(config, issue, "assignment_identity_missing", json!({}));
            return Ok(());
        }
        if binding["humanAssignmentId"].as_str().is_none() {
            self.log_stand_in_decision(
                config,
                issue,
                "human_assignment_identity_missing",
                json!({}),
            );
            return Ok(());
        }
        let matched = super::personal_stand_in::match_personal_roles(configs, issue);
        if matched.automatic_role.is_none() {
            self.log_stand_in_decision(config, issue, "no_matching_role_tags", json!({}));
            return Ok(());
        }
        // A concurrent dispatch can finish while we wait for the issue gate.
        // Check the actual owner before consulting per-role history and tombstones:
        // eligibility at assignment time can differ from today's role priority.
        let handled_role = if matched.roles.len() > 1 {
            self.store
                .accepted_matching_role(&matched.roles, issue, binding)
        } else {
            matched.automatic_role.filter(|role| {
                self.stand_in_assignment_is_handled(
                    role,
                    &self.stand_in_task_id(role, issue),
                    binding,
                )
            })
        };
        if let Some(role) = handled_role {
            self.log_stand_in_decision(config, issue, "local_tasks_already_exist", json!({}));
            // A caller that queued intent before waiting must settle its binding.
            // An already handled notification has no new intent to reconcile.
            return if has_dispatch_intent {
                self.reconcile_accepted_stand_in_binding(role, issue, binding)
                    .await
            } else {
                Ok(())
            };
        }
        let assignments = self
            .runtime_http(
                reqwest::Method::GET,
                &format!("/v1/loop-items/{issue_id}/assignments"),
                None,
            )
            .await?;
        let event_id = issue_assignment_event_id(binding)?;
        let Some(assignment) = assignments["items"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|row| row["id"] == event_id && row["status"] == "active")
        else {
            let active: Vec<Value> = assignments["items"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|row| json!({"id":row["id"],"status":row["status"]}))
                .collect();
            self.log_stand_in_decision(
                config,
                issue,
                "active_assignment_not_found",
                json!({"assignments":active}),
            );
            return Ok(());
        };
        let Some(eligible_role) = matched
            .select_automatic_role(issue, |role| issue_after_enable(assignment, role, issue))
        else {
            self.log_stand_in_decision(config, issue, "assignment_before_role_enabled", json!({
                "assignedAt":assignment["created_at"],
                "roleEnableTimes":configs.iter().map(|role|json!({"id":role["id"],"enabledAfter":role["enabledAfter"]})).collect::<Vec<_>>()
            }));
            return Ok(());
        };
        if matched.roles.len() > 1
            && self.stand_in_assignment_is_handled(
                eligible_role,
                &self.stand_in_task_id(eligible_role, issue),
                binding,
            )
        {
            self.log_stand_in_decision(config, issue, "local_tasks_already_exist", json!({}));
            return if has_dispatch_intent {
                self.reconcile_accepted_stand_in_binding(eligible_role, issue, binding)
                    .await
            } else {
                Ok(())
            };
        }
        let existing = self
            .runtime_http(
                reqwest::Method::GET,
                &format!("/v1/loop-items/{issue_id}/tasks"),
                None,
            )
            .await?;
        let previous = format!(
            "stand-in-{}",
            binding["humanAssignmentId"].as_str().unwrap()
        );
        if existing.as_array().into_iter().flatten().any(|row| {
            row["human_assignment_id"] == binding["humanAssignmentId"] && row["task_id"] == previous
        }) {
            self.log_stand_in_decision(
                config,
                issue,
                "legacy_assignment_binding_exists",
                json!({"taskId":previous}),
            );
            return Ok(());
        }
        if existing
            .as_array()
            .into_iter()
            .flatten()
            .any(|row| self.assignment_handled_by_another_role(eligible_role, issue, binding, row))
        {
            return Ok(());
        }
        self.dispatch_cloud_stand_in_roles(&[eligible_role], issue, binding, &existing)
            .await
    }

    pub(super) async fn dispatch_cloud_stand_in_roles(
        &self,
        configs: &[&Value],
        issue: &Value,
        binding: &Value,
        existing: &Value,
    ) -> Result<(), AppIpcError> {
        let mut failure = None;
        for config in configs {
            let result = self
                .dispatch_cloud_stand_in_role(config, issue, binding, existing)
                .await;
            if let Err(error) = result {
                if error.code == "stand_in_busy" {
                    failure.get_or_insert(error);
                    continue;
                }
                log_executor_event(
                    "stand-in assignment failed",
                    &[
                        (
                            "issue_id",
                            issue["id"].as_str().unwrap_or_default().to_owned(),
                        ),
                        ("role_id", config["id"].to_string()),
                        ("error", error.message.clone()),
                    ],
                );
                failure.get_or_insert(error);
            }
        }
        failure.map_or(Ok(()), Err)
    }

    async fn dispatch_cloud_stand_in_role(
        &self,
        config: &Value,
        issue: &Value,
        binding: &Value,
        existing: &Value,
    ) -> Result<(), AppIpcError> {
        if !self.use_stand_in_issue_reservation(config, issue, existing)? {
            return Ok(());
        }
        // Persist the eligible role, which may differ from the original intake hint.
        let intents = self.queue_stand_in_dispatches(std::slice::from_ref(config), issue)?;
        // Same-device reservations are not proof that a local task was accepted.
        let result = self.execute_stand_in_task(config, issue, binding).await;
        self.settle_stand_in_dispatches(&intents, result.as_ref().err());
        if binding["dispatchRoundId"] == "direct"
            && config["manual"] != true
            && result
                .as_ref()
                .is_err_and(|error| error.code == "stand_in_busy")
        {
            if let Some(id) = intents.first() {
                self.wait_for_issue_turn(
                    &self.stand_in_task_id(config, issue),
                    id,
                    issue["version"].as_u64().unwrap_or_default(),
                );
            }
        }
        result
    }

    pub(super) async fn start_local_stand_in(
        &self,
        config: &Value,
        issue: &Value,
        binding: &Value,
    ) -> Result<(), AppIpcError> {
        let gate = self.task_send_gate(&format!(
            "stand-in-issue:{}:{}",
            config["projectId"].as_str().unwrap_or_default(),
            issue["id"].as_str().unwrap_or_default()
        ));
        let manual = config["manual"] == true;
        let _guard = if manual {
            None
        } else {
            let guard = gate.lock().await;
            let store =
                LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
            let bindings = store
                .list_task_bindings(issue["id"].as_str().unwrap_or_default())
                .map_err(settings_error)?;
            if bindings.iter().any(|row| {
                self.assignment_handled_by_another_role(
                    config,
                    issue,
                    binding,
                    &serde_json::to_value(row).unwrap(),
                )
            }) {
                return Ok(());
            }
            Some(guard)
        };
        self.execute_stand_in_task(config, issue, binding).await
    }

    /// Prepare an independent stand-in profile using its model policy.
    pub(super) async fn prepare_stand_in_execution(
        &self,
        payload: Value,
        config: &Value,
    ) -> Result<Value, AppIpcError> {
        self.prepare_stand_in_execution_mode(payload, config, false)
            .await
    }

    pub(super) async fn prepare_stand_in_execution_mode(
        &self,
        payload: Value,
        config: &Value,
        background: bool,
    ) -> Result<Value, AppIpcError> {
        self.prepare_stand_in_execution_from_catalog(payload, config, background, None)
            .await
    }

    pub(super) async fn prepare_stand_in_execution_from_catalog(
        &self,
        payload: Value,
        config: &Value,
        background: bool,
        native_catalog: Option<Value>,
    ) -> Result<Value, AppIpcError> {
        let agent = self.load_stand_in_team(config)?;
        self.prepare_stand_in_execution_for_team(payload, config, agent, background, native_catalog)
            .await
    }

    pub(super) fn load_stand_in_team(&self, config: &Value) -> Result<Value, AppIpcError> {
        let user = config["userId"]
            .as_i64()
            .ok_or_else(|| AppIpcError::new("bad_request", "Stand-in owner is missing"))?;
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let reference = config["teamRef"].as_str().ok_or_else(|| {
            AppIpcError::new(
                "stand_in_team_missing",
                "Stand-in has no saved Team binding",
            )
        })?;
        store
            .personal_execution_team(user, reference)
            .map_err(settings_error)
    }

    pub(super) async fn prepare_stand_in_execution_for_team(
        &self,
        mut payload: Value,
        config: &Value,
        mut agent: Value,
        background: bool,
        native_catalog: Option<Value>,
    ) -> Result<Value, AppIpcError> {
        let choose_primary_runtime = payload
            .as_object_mut()
            .and_then(|fields| fields.remove("choosePrimaryRuntime"))
            == Some(Value::Bool(true));
        if choose_primary_runtime
            && agent["id"]
                .as_str()
                .is_some_and(|reference| reference.starts_with("stand-in-team-"))
            && agent["collaboration_model"] == "solo"
            && agent["imported"] != true
            && agent["execution_policy"].is_null()
            && agent["model_policy"].is_null()
        {
            let selected_runtime = config["model"]["runtime"].as_str().unwrap_or_default();
            let shell = match selected_runtime {
                "codex" => "Codex",
                "claude_code" => "ClaudeCode",
                "acp" => "ACP",
                _ => {
                    return Err(AppIpcError::new(
                        "model_unavailable",
                        "Choose an execution model",
                    ));
                }
            };
            agent["runtime"] = json!(selected_runtime);
            if let Some(bot) = agent["bot"]
                .as_array_mut()
                .and_then(|bots| bots.first_mut())
            {
                bot["shell_type"] = json!(shell);
            }
        }
        if agent["execution_policy"].is_object() || agent["model_policy"].is_object() {
            agent = self.normalize_stand_in_agent(agent).await?;
        } else {
            agent["execution_policy"] = json!({"mode":"fixed","environment_id":self.device_id});
            agent["model_policy"] = json!({"mode":"user_select"});
        }
        let mut resolved_config;
        let config = if let Some(name) = config["taskModelName"].as_str() {
            let user = config["userId"]
                .as_i64()
                .ok_or_else(|| AppIpcError::new("bad_request", "Stand-in owner is missing"))?;
            resolved_config = config.clone();
            resolved_config["model"] = super::dispatch::boxed_rpc(|| {
                self.resolve_assistant_task_model(
                    user,
                    name,
                    config["taskModelProvider"].as_str(),
                    agent["runtime"].as_str().unwrap_or("codex"),
                )
            })
            .await?;
            &resolved_config
        } else {
            config
        };
        super::dispatch::boxed_rpc(|| {
            self.prepare_stand_in_agent_turn(payload, config, agent, background, native_catalog)
        })
        .await
    }

    pub(super) async fn prepare_stand_in_execution_with_agent(
        &self,
        payload: Value,
        config: &Value,
        agent: Value,
        native_catalog: Option<Value>,
    ) -> Result<Value, AppIpcError> {
        self.prepare_stand_in_agent_turn(payload, config, agent, false, native_catalog)
            .await
    }

    async fn prepare_stand_in_agent_turn(
        &self,
        mut payload: Value,
        config: &Value,
        agent: Value,
        background: bool,
        native_catalog: Option<Value>,
    ) -> Result<Value, AppIpcError> {
        payload["runtime"] = agent["runtime"].clone();
        if background && payload["runtime"] != "codex" {
            return Err(AppIpcError::new(
                "model_unavailable",
                "Configure an available Codex model for the primary stand-in",
            ));
        }
        let mut options = config
            .get("modelOptions")
            .map(super::creation::normalized_model_options)
            .unwrap_or_default();
        // Provider identity comes from runner routing, never from saved user options.
        options.remove("runnerModelProvider");
        if let Some(effort) = options
            .get_mut("reasoning")
            .filter(|value| value.is_string())
        {
            *effort = json!(normalize_reasoning_effort_alias(effort.as_str().unwrap()));
        }
        let needs_routing = background
            || config["model"].is_object()
            || options.contains_key("reasoning")
            || agent["model_policy"]["mode"] == "fixed"
            || payload["origin"]["type"] == "project_coordinator";
        let can_use_cloud_codex_default = config["model"].is_null()
            && agent["model_policy"]["mode"] != "fixed"
            && agent["runtime"].as_str().unwrap_or("codex") == "codex";

        let cloud = if can_use_cloud_codex_default {
            self.stand_in_cloud_catalog().await
        } else {
            None
        };
        let cloud_default = cloud.as_ref().and_then(|catalog| catalog.preferred_model());
        if needs_routing || cloud_default.is_some() {
            let mut selected = config
                .get("model")
                .filter(|model| model.is_object())
                .or(cloud_default.as_ref());
            let effective_model = if agent["model_policy"]["mode"] == "fixed" {
                agent.pointer("/model_policy/model")
            } else {
                selected
            };
            let catalog = if effective_model
                .is_some_and(|model| model["source"] == "cloud" && model["runtime"] == "codex")
            {
                let available = self.codex_app_server.binary_available().await;
                json!({"runtimes":if available { vec!["codex"] } else { Vec::new() }})
            } else if let Some(catalog) = native_catalog {
                catalog
            } else if let Some(model) =
                super::providers::pinned_stand_in_model(&payload, config, &agent)
            {
                let provider = model["provider"].as_str().unwrap_or_default().to_owned();
                let model_id = model["model_id"].as_str().unwrap_or_default().to_owned();
                let model = tokio::task::spawn_blocking(move || {
                    super::providers::pinned_model(&provider, &model_id)
                })
                .await
                .ok()
                .and_then(Result::ok)
                .flatten();
                json!({"models":model.into_iter().collect::<Vec<_>>()})
            } else {
                self.runner_catalog_snapshot(is_codex_runtime(
                    agent["runtime"].as_str().unwrap_or("codex"),
                ))
                .await?
            };
            let background_model;
            if background && agent["model_policy"]["mode"] != "fixed" && cloud_default.is_none() {
                background_model =
                    super::stand_in_agent::background_stand_in_model(config, &catalog, "codex")?;
                if selected.is_none()
                    && self.active_backend_connection().is_some()
                    && !self
                        .native_codex_default_is_usable_async(&background_model)
                        .await
                {
                    return Err(AppIpcError::new(
                        "model_unavailable",
                        "Configure an available Codex model for the primary stand-in",
                    ));
                }
                selected = Some(&background_model);
            }
            apply_stand_in_agent(&mut payload, &agent, &catalog, &self.device_id, selected)?;
            if let Some(effort) = options.get("reasoning").and_then(Value::as_str) {
                let selected = &payload["runnerRouting"]["model"];
                let model = catalog["models"].as_array().and_then(|models| {
                    models.iter().find(|model| {
                        ["runtime", "provider", "model_id"]
                            .iter()
                            .all(|key| model.get(key) == selected.get(key))
                    })
                });
                let is_default = model
                    .and_then(|model| model["default_reasoning_effort"].as_str())
                    .is_some_and(|value| normalize_reasoning_effort_alias(value) == effort);
                let supported =
                    model.and_then(|model| model["supported_reasoning_efforts"].as_array());
                if !is_default
                    && supported.is_some_and(|efforts| {
                        !efforts.iter().any(|value| {
                            value.as_str().is_some_and(|value| {
                                normalize_reasoning_effort_alias(value) == effort
                            })
                        })
                    })
                {
                    return Err(AppIpcError::new(
                        "model_reasoning_unavailable",
                        "The selected model does not support the saved reasoning effort; update the stand-in model settings",
                    ));
                }
            }
            self.materialize_runner_cloud_models_from(&mut payload, cloud.as_ref())
                .await?;
        } else {
            super::stand_in_agent::copy_stand_in_team(&mut payload, &agent)?;
            crate::task_runtime::runner_routing::resolve_pending(
                &mut payload,
                None,
                &self.device_id,
            )
            .map_err(settings_error)?;
        }
        if !options.is_empty() {
            let target = payload
                .as_object_mut()
                .unwrap()
                .entry("modelOptions")
                .or_insert_with(|| json!({}));
            target.as_object_mut().unwrap().extend(options);
        }
        if let Some(effort) = payload["modelOptions"]
            .get_mut("reasoning")
            .filter(|value| value.is_string())
        {
            *effort = json!(normalize_reasoning_effort_alias(effort.as_str().unwrap()));
        }
        if payload["modelId"].is_string() {
            payload["modelSelection"] = json!({"modelName":payload["modelId"],"modelType":payload["modelType"],"options":payload["modelOptions"]});
        }
        let mut request = execution_request(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "Invalid stand-in execution request"))?;
        super::creation::apply_creation_options(&mut request, &payload)?;
        payload["executionRequest"] = json!(request);
        payload["executionRequest"]["team_ref"] = agent["id"].clone();
        if let Some(mode) = agent["collaboration_model"].as_str() {
            payload["executionRequest"]["collaboration_model"] = json!(mode);
        }
        payload["executionRequest"]["user_id"] = config["userId"].clone();
        if matches!(
            payload["origin"]["type"].as_str(),
            Some("connection_work" | "dingtalk_work" | "stand_in_schedule")
        ) || crate::task_runtime::personal_stand_in::supports_issue_role_delegation(
            &payload["origin"],
        ) {
            if let Some(user) = config["userId"].as_i64() {
                let (identity, _) =
                    super::stand_in_task_results::automatic_result_target(user, &payload["origin"]);
                let target = self.store.identity_conversation_target(&identity);
                let pending = self.local_task_link(&target).is_none();
                payload["executionRequest"]["standInReportTo"] = json!({
                    "userId":user,"taskId":if pending { identity } else { target },
                    "resolveIdentityConversation":pending
                });
            }
        }
        if config["handlingPolicy"]["askBeforeAct"] == true
            && payload["runtime"] != "claude_code"
            && payload["origin"]["type"] != "issue_dispatch"
            && !super::super::util::private_stand_in_chat(&payload["origin"])
        {
            payload["executionRequest"]["runtime_permission_profile"] = json!(":read-only");
        }
        if let Some(existing) = runtime_task_id(&payload)
            .and_then(|task_id| self.local_task_link(&task_id))
            .filter(|link| !link.workspace_path.trim().is_empty())
        {
            // Established conversations and tasks keep their original workspace even after
            // the assistant's configured project changes or becomes unavailable.
            restore_existing_task_workspace(&mut payload, &existing);
            return Ok(payload);
        }
        if config
            .get("workspace")
            .is_some_and(|workspace| !workspace.is_null())
        {
            apply_stand_in_workspace_async(&mut payload, config).await?;
            return Ok(payload);
        }
        payload["executionRequest"]["standaloneChatWorkspace"] = json!(true);
        Ok(payload)
    }
}

pub(super) fn assignment_after_enable(assignment: &Value, config: &Value) -> bool {
    event_after_enable(
        &assignment["created_at"],
        &config["enabledAfter"],
        config["projectStore"] == "cloud",
    )
}

pub(super) fn issue_after_enable(event: &Value, config: &Value, issue: &Value) -> bool {
    match config["issueScopeTags"].as_array() {
        Some(scopes) => scopes.iter().any(|scope| {
            super::personal_stand_in::issue_tags_match(scope, issue)
                && event_after_enable(
                    &event["created_at"],
                    &scope["enabledAfter"],
                    config["projectStore"] == "cloud",
                )
        }),
        None => assignment_after_enable(event, config),
    }
}

fn event_after_enable(event: &Value, boundary: &Value, cloud: bool) -> bool {
    let parse = |value: &Value| {
        value
            .as_str()
            .and_then(|text| chrono::DateTime::parse_from_rfc3339(text).ok())
    };
    match (parse(event), parse(boundary)) {
        (Some(assigned), Some(enabled)) if cloud => {
            // MySQL assignment records have second precision; compare the same precision.
            assigned.timestamp() >= enabled.timestamp()
        }
        (Some(assigned), Some(enabled)) => assigned >= enabled,
        _ => false,
    }
}

#[cfg(test)]
#[path = "stand_in_tests.rs"]
mod tests;
