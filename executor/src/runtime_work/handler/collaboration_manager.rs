// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use sha2::{Digest, Sha256};

impl RuntimeWorkRpcHandler {
    pub(super) async fn launch_fresh_cloud_manager(
        &self,
        command: &CloudCollaborationRoundCommand,
        outcomes: Vec<Value>,
    ) -> Result<(), String> {
        let task_id = &command.manager_runtime_task_id;
        let legacy_task_id = fresh_cloud_manager_task_id(command);
        let turn_id = cloud_manager_round_turn_id(&command.dispatch_id, &command.round_id);
        let mut failures = 0;
        loop {
            self.ensure_current_round(command)?;
            if self
                .local_task_link(&legacy_task_id)
                .is_some_and(|link| fresh_cloud_manager_task_started(&link))
            {
                self.publish_fresh_cloud_manager(command, &legacy_task_id, false)
                    .await?;
                self.clear_cloud_collaboration_round(command);
                return Ok(());
            }

            let Some(source_link) = self.local_task_link(task_id) else {
                return Err("Collaboration manager Runtime task was not found".to_owned());
            };
            if self.manager_round_accepted(&source_link, &turn_id) {
                self.clear_cloud_collaboration_round(command);
                return Ok(());
            }
            let mut payload = self.prepare_fresh_cloud_manager(&source_link, command, &outcomes)?;
            // Publish ownership and transcript access before the next turn can
            // ask a blocking question or submit its next round.
            let profiles = self
                .publish_fresh_cloud_manager(command, task_id, true)
                .await?;
            apply_fresh_cloud_manager_profiles(&mut payload, profiles)?;

            match self.send_cloud_manager_message(payload, command).await {
                Ok(value)
                    if value.get("success").and_then(Value::as_bool) == Some(true)
                        && value.get("accepted").and_then(Value::as_bool) == Some(true) =>
                {
                    self.clear_cloud_collaboration_round(command);
                    log_executor_event(
                        "cloud collaboration manager continuation accepted",
                        &[
                            ("round_id", command.round_id.clone()),
                            ("manager_task_id", task_id.clone()),
                        ],
                    );
                    return Ok(());
                }
                Ok(value) => {
                    log_executor_event(
                        "cloud collaboration manager continuation rejected",
                        &[
                            ("round_id", command.round_id.clone()),
                            ("response", value.to_string()),
                        ],
                    );
                }
                Err(error) if error.code == "cancelled" => return Err(error.message),
                Err(error) => {
                    log_executor_event(
                        "cloud collaboration manager continuation failed",
                        &[
                            ("round_id", command.round_id.clone()),
                            ("error", error.message),
                        ],
                    );
                }
            }
            self.ensure_current_round(command)?;
            self.delay_round_retry(command, Stage::Continuation, &mut failures)
                .await;
        }
    }

    fn manager_round_accepted(&self, link: &RuntimeTaskLink, turn_id: &str) -> bool {
        crate::runtime_work::runtime_handle_messages::user_message_presentations(link)
            .iter()
            .any(|message| message["clientUserMessageId"] == turn_id)
            || self
                .turn_scheduler
                .lock()
                .expect("turn scheduler poisoned")
                .queued_turns
                .iter()
                .any(|turn| {
                    turn.local_task_id == link.local_task_id
                        && turn.request.extra.get("client_user_message_id") == Some(&json!(turn_id))
                })
    }

    pub(super) async fn publish_fresh_cloud_manager(
        &self,
        command: &CloudCollaborationRoundCommand,
        task_id: &str,
        refresh_profiles: bool,
    ) -> Result<Value, String> {
        let mut payload = json!({
            "role": "manager",
            "loop_item_id": command.item_id,
            "dispatch_id": command.dispatch_id,
            "round_id": command.round_id,
            "runtime_task_id": task_id,
        });
        let connection = self
            .backend_connection_snapshot()
            .map_err(|e| e.message)?
            .ok_or_else(|| "Backend connection is unavailable".to_owned())?;
        let device_refresh = refresh_profiles && connection.auth_token.trim().starts_with("wg-");
        if refresh_profiles && !device_refresh {
            payload["refresh_runtime_profiles"] = json!(true);
        }
        let mut failures = 0;
        loop {
            let permit = recovery::ROUND_REQUESTS
                .acquire()
                .await
                .map_err(|e| e.to_string())?;
            self.ensure_current_round(command)?;
            if self
                .backend_connection_snapshot()
                .map_err(|e| e.message)?
                .as_ref()
                != Some(&connection)
            {
                return Err("Manager connection changed".into());
            }
            match self
                .report_cloud_collaboration_activity(command, &mut payload)
                .await
            {
                Ok(response) => {
                    if !refresh_profiles {
                        return Ok(Value::Null);
                    }
                    if device_refresh {
                        drop(permit);
                        drop(response);
                        return self.refresh_on_device(command, task_id, &connection).await;
                    }
                    match response.bytes().await {
                        Ok(body) => {
                            let mut envelope: Value =
                                serde_json::from_slice(&body).map_err(|_| {
                                    "Backend returned invalid collaboration Runtime profiles"
                                        .to_owned()
                                })?;
                            return Ok(envelope
                                .get_mut("runtime_profiles")
                                .map(Value::take)
                                .unwrap_or_default());
                        }
                        Err(_) => log_executor_event(
                            "cloud collaboration manager profile response interrupted",
                            &[("manager_task_id", task_id.to_owned())],
                        ),
                    }
                }
                Err(error) => {
                    log_executor_event(
                        "cloud collaboration manager publication failed",
                        &[
                            ("manager_task_id", task_id.to_owned()),
                            ("error", error.message.clone()),
                        ],
                    );
                    if error.status == Some(reqwest::StatusCode::GONE) {
                        // The continuation is obsolete. This says nothing about a running turn.
                        self.clear_cloud_collaboration_round(command);
                    }
                    if !error.retryable() {
                        return Err(error.message);
                    }
                }
            }
            drop(permit);
            self.delay_round_retry(command, Stage::Publication, &mut failures)
                .await;
        }
    }

    async fn refresh_on_device(
        &self,
        command: &CloudCollaborationRoundCommand,
        task_id: &str,
        connection: &ConnectionConfig,
    ) -> Result<Value, String> {
        static REFRESH: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
        let mut failures = 0;
        let params = json!({"device_model_auth":true, "project_id":command.project_id,"loop_item_id":command.item_id,
            "dispatch_id":command.dispatch_id,"round_id":command.round_id,
            "runtime_task_id":task_id,"dispatch_task_id":self.collaboration_dispatch_task_id(command)?});
        let current = || {
            self.ensure_current_round(command)?;
            if self
                .backend_connection_snapshot()
                .map_err(|e| e.message)?
                .as_ref()
                != Some(connection)
            {
                return Err("Manager connection changed".to_owned());
            }
            Ok(())
        };
        loop {
            let permit = REFRESH.acquire().await.map_err(|e| e.to_string())?;
            current()?;
            let relay = self
                .device_role_relay
                .lock()
                .map_err(|_| "Device connection unavailable")?
                .clone()
                .filter(|c| c.backend == connection.backend_url);
            if let Some((relay, Ok(device))) = relay.map(|relay| (relay, self.cloud_device_id())) {
                let budget =
                    crate::workbench_control::read_budget::ReadBudget::new(Duration::from_secs(30));
                let reader = crate::runtime_work::reader::RuntimeReader::on_device(relay, budget);
                let result = reader.manager_profiles(&device, params.clone()).await;
                current()?;
                match result {
                    Ok(profiles) => return Ok(profiles),
                    Err(e) if e.code.eq_ignore_ascii_case("permission_denied") => {
                        return Err("Manager profile refresh denied".into())
                    }
                    Err(e) => log_executor_event(
                        "cloud manager profile refresh unavailable",
                        &[("code", e.code)],
                    ),
                }
            }
            drop(permit);
            self.delay_round_retry(command, Stage::Profiles, &mut failures)
                .await;
        }
    }

    pub(super) fn prepare_fresh_cloud_manager(
        &self,
        source: &RuntimeTaskLink,
        command: &CloudCollaborationRoundCommand,
        outcomes: &[Value],
    ) -> Result<Value, String> {
        let (mut request, mut payload) = fresh_cloud_manager_payload(source, command, outcomes)?;
        super::super::project_coordination_execution::restore_identity(
            &mut request,
            &source.runtime_handle,
        )?;
        // Model credentials are fetched when publishing this manager's Issue session.
        request.model_config = json!({});
        self.apply_backend_connection(&mut request);
        payload["executionRequest"] =
            serde_json::to_value(request).map_err(|error| error.to_string())?;
        Ok(payload)
    }
}

pub(super) fn apply_fresh_cloud_manager_profiles(
    payload: &mut Value,
    profiles: Value,
) -> Result<(), String> {
    #[derive(serde::Deserialize)]
    struct RuntimeProfiles {
        manager_model_config: serde_json::Map<String, Value>,
        manager_callback_token: Option<String>,
        manager_runtime_auth_token: Option<String>,
        manager_model_selection: Option<serde_json::Map<String, Value>>,
        member_runtime_profiles: Option<Vec<Value>>,
    }
    let clear_runtime = profiles
        .get("manager_runtime_auth_token")
        .is_some_and(Value::is_null);
    let profiles: RuntimeProfiles = serde_json::from_value(profiles)
        .map_err(|_| "Backend did not return collaboration Runtime profiles".to_owned())?;
    if let Some(token) = profiles.manager_runtime_auth_token {
        payload["executionRequest"]["runtime_auth_token"] = Value::String(token);
    } else if clear_runtime {
        if let Some(request) = payload["executionRequest"].as_object_mut() {
            request.remove("runtime_auth_token");
        }
    }
    if let Some(token) = profiles.manager_callback_token {
        payload["executionRequest"]["auth_token"] = Value::String(token);
    }
    payload["executionRequest"]["model_config"] = Value::Object(profiles.manager_model_config);
    if let Some(selection) = profiles.manager_model_selection {
        payload["modelSelection"] = Value::Object(selection);
    }
    if let Some(members) = profiles.member_runtime_profiles {
        payload["runtimeHandle"]["collaborationMemberRuntimeProfiles"] = Value::Array(members);
    }
    Ok(())
}

pub(super) fn fresh_cloud_manager_task_id(command: &CloudCollaborationRoundCommand) -> String {
    resumed_manager_task_id(&command.manager_runtime_task_id, &command.round_id)
}

pub(in crate::runtime_work::handler) fn cloud_manager_round_turn_id(
    dispatch: &str,
    round: &str,
) -> String {
    let identity = json!([dispatch, round]).to_string();
    format!("{:x}", Sha256::digest(identity.as_bytes()))
}

fn resumed_manager_task_id(manager_task_id: &str, round_id: &str) -> String {
    let candidate = format!("{manager_task_id}-manager-after-{round_id}");
    if candidate.chars().count() <= 255 {
        return candidate;
    }
    let identity = json!([manager_task_id, round_id]).to_string();
    format!(
        "collaboration-manager-{:x}",
        Sha256::digest(identity.as_bytes())
    )
}

pub(super) fn fresh_cloud_manager_task_started(link: &RuntimeTaskLink) -> bool {
    link.thread_id.is_some()
        || link.running
        || link.turn_status.is_some()
        || link
            .runtime_handle
            .get("queuePosition")
            .is_some_and(|value| !value.is_null())
}

pub(super) fn fresh_cloud_manager_payload(
    source_link: &RuntimeTaskLink,
    command: &CloudCollaborationRoundCommand,
    outcomes: &[Value],
) -> Result<(ExecutionRequest, Value), String> {
    let task_id = command.manager_runtime_task_id.clone();
    let turn_id = cloud_manager_round_turn_id(&command.dispatch_id, &command.round_id);
    let manager_context = source_link
        .runtime_handle
        .get(COLLABORATION_MANAGER_CONTEXT_KEY)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Collaboration manager context is unavailable".to_owned())?;
    let results = serde_json::to_string(outcomes)
        .map_err(|error| format!("Cannot encode collaboration results: {error}"))?;
    let prompt = format!(
        "{manager_context}\n\n<collaboration_round_results>\n上一轮任务已经全部结束。若成员取消或失败，请核对原因和已有交付并在当前 Issue 说明阻塞，不得将取消视为验收通过，也不得自动重启人工停止的任务。请结合以下结果自主安排未完成的工作。若中途确需他人决策，用 add_board_item_comment 在新讨论中以 mentions 指定用户并设置 wait_for_reply=true，推进独立工作后等待该用户回复，再从阻塞步骤接续。不要为中途提问转入 in_review。到达最终验收或完成条件时，请显式调用 update_issue_status。不要直接执行成员工作。\n\n{results}\n</collaboration_round_results>",
    );
    let mut request = runtime_event_request_from_link(source_link);
    request.task_id = task_id.clone();
    request.subtask_id = turn_id.clone();
    request.prompt = Value::String(prompt.clone());
    request.history.clear();
    request.message_id = None;
    request.new_session = false;
    // A new round publishes its own progress, even when a comment resumed the previous turn.
    request.extra.remove("issue_comment_trigger_id");
    if let Some(origin) = request
        .extra
        .get_mut("origin")
        .and_then(Value::as_object_mut)
    {
        origin.remove("executionId");
        origin.remove("execution_id");
        origin.remove("comment_trigger_message_id");
    }

    let mut payload = json!({
        "schemaVersion": 1,
        "taskId": task_id,
        "clientUserMessageId": turn_id,
        "queueIfBusy": true,
        "runtime": source_link.runtime,
        "collaboration_model": "single",
        "title": source_link.title,
        "message": prompt,
        "workspacePath": source_link.workspace_path,
        "executionRequest": request,
        "runtimeHandle": {
            "collaborationManagerContext": manager_context,
            "collaborationDispatchTaskId": source_link
                .runtime_handle
                .get("collaborationDispatchTaskId")
                .cloned()
                .unwrap_or(Value::Null),
        },
    });
    if let Some(model_selection) = source_link
        .runtime_handle
        .get("modelSelection")
        .or_else(|| source_link.runtime_handle.get("model_selection"))
    {
        payload["modelSelection"] = model_selection.clone();
    }
    if let Some(origin) = request.extra.get("origin") {
        payload["origin"] = origin.clone();
    }
    let identity_key = super::super::project_coordination_execution::IDENTITY_KEY;
    if let Some(identity) = source_link.runtime_handle.get(identity_key) {
        payload["runtimeHandle"][identity_key] = identity.clone();
    }
    Ok((request, payload))
}

#[cfg(test)]
mod task_id_tests {
    use super::resumed_manager_task_id;

    #[test]
    fn manager_lineage_stays_within_the_persisted_id_limit() {
        assert_eq!(
            resumed_manager_task_id("manager-task-1", "round-1"),
            "manager-task-1-manager-after-round-1"
        );
        assert_eq!(
            resumed_manager_task_id(&"m".repeat(239), "r"),
            format!("{}-manager-after-r", "m".repeat(239))
        );
        assert_eq!(
            resumed_manager_task_id(&"m".repeat(255), &"r".repeat(128)),
            "collaboration-manager-b3b830da1c050c0d6d371db96a2b2820336ee1574eb99ebd3c9dc86413358186"
        );
        assert_eq!(
            resumed_manager_task_id(&"m".repeat(240), &"澄清".repeat(20)),
            "collaboration-manager-46bd8b428e70c1a5915f224e44ca0ea4cb3ec5ac484d1e3a9c6ed06caf07b0de"
        );
        let unicode = "澄".repeat(200);
        assert_eq!(
            resumed_manager_task_id(&unicode, "r"),
            format!("{unicode}-manager-after-r")
        );
        let mut current = "manager-task-1".to_owned();
        for index in 0..100 {
            current = resumed_manager_task_id(&current, &format!("{index}-{}", "r".repeat(120)));
            assert!(current.chars().count() <= 255);
        }
    }
}
