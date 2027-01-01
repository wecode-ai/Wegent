//! Only final or unphased replies from the owning public Issue conversation become comments.
use super::stand_in::settings_error;
use super::*;
use crate::codex_phase::{codex_phase_is_final, codex_phase_name};
use sha2::{Digest, Sha256};

use crate::runtime_work::store::issue_publications::{self, PUBLIC_REPLIES};

fn is_cloud_collaboration_issue_origin(origin: &Value) -> bool {
    matches!(
        origin["type"].as_str(),
        Some("board_task" | "board_comment" | "issue_dispatch" | "project_automation")
    ) && matches!(origin["dispatchRole"].as_str(), Some("manager" | "member"))
        && origin["initiatedBy"] != "stand_in"
        && origin["projectStore"] != "local"
        && origin["dispatchId"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
        && ["cloudProjectId", "loopItemId"]
            .into_iter()
            .all(|key| id_field(origin, key).is_some_and(|id| !id.is_empty()))
}

fn is_public_issue_origin(origin: &Value) -> bool {
    (origin["type"] == "issue_dispatch"
        && origin["initiatedBy"] == "stand_in"
        && origin["publicConversation"] != false)
        || is_cloud_collaboration_issue_origin(origin)
}

fn issue_reply_role<'a>(roles: &'a [Value], origin: &Value) -> Option<&'a Value> {
    roles.iter().find(|role| role["id"] == origin["standInId"])
}

impl RuntimeWorkRpcHandler {
    pub(super) fn set_public_issue_guidance_target(
        &self,
        task: &str,
        turn: &str,
        comment: &str,
        pending: bool,
    ) {
        self.store.update_task(task, |link| {
            let public_turn = &mut link.runtime_handle["standInPublicTurn"];
            if public_turn["turn"] != turn
                || !is_cloud_collaboration_issue_origin(&public_turn["origin"])
            {
                return;
            }
            if !public_turn["guidanceCommentIds"].is_array() {
                public_turn["guidanceCommentIds"] = json!([]);
            }
            let targets = public_turn["guidanceCommentIds"].as_array_mut().unwrap();
            if pending {
                if !targets.iter().any(|target| target == comment) {
                    targets.push(json!(comment));
                }
            } else {
                targets.retain(|target| target != comment);
            }
        });
    }

    pub(super) async fn read_stand_in_issue(
        &self,
        store: &LocalTaskStore,
        user: i64,
        origin: &Value,
    ) -> Result<Value, AppIpcError> {
        let project = origin["cloudProjectId"].as_str().unwrap_or_default();
        let issue_id = origin["loopItemId"].as_str().unwrap_or_default();
        if origin["projectStore"] == super::stand_in_personal_issues::INDEPENDENT {
            if origin["triggerCommentId"].is_string() && origin["publicConversation"] == false {
                let path = super::stand_in_issue_training::issue_path(&[
                    "v1",
                    "personal-issues",
                    issue_id,
                ])?;
                let response = self.get_cloud_issue_as(user, &path).await?;
                if matches!(response.status().as_u16(), 403 | 404) {
                    return Err(AppIpcError::new(
                        "source_removed",
                        "Independent Issue is unavailable",
                    ));
                }
                return Self::read_runtime_response(reqwest::Method::GET, &path, response).await;
            }
            return self
                .current_personal_issue(
                    user,
                    issue_id,
                    origin["assignmentId"].as_str().unwrap_or_default(),
                )
                .await;
        }
        let issue = if origin["projectStore"] == "local" {
            serde_json::to_value(store.get_task(project, issue_id).map_err(settings_error)?)
                .unwrap()
        } else {
            self.read_cloud_project_issue(user, issue_id).await?
        };
        if issue["cloud_project_id"] != project {
            return Err(AppIpcError::new(
                "permission_denied",
                "Issue does not belong to this project",
            ));
        }
        Ok(issue)
    }

    pub(super) async fn read_cloud_project_issue(
        &self,
        user: i64,
        issue_id: &str,
    ) -> Result<Value, AppIpcError> {
        let path = super::stand_in_issue_training::issue_path(&["v1", "loop-items", issue_id])?;
        let response = self.get_cloud_issue_as(user, &path).await?;
        if response.status() == reqwest::StatusCode::FORBIDDEN {
            return Err(AppIpcError::new(
                "permission_denied",
                "Issue access was revoked",
            ));
        }
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Err(AppIpcError::new(
                "not_found",
                "Issue is no longer available",
            ));
        }
        Self::read_runtime_response(reqwest::Method::GET, &path, response).await
    }

    pub(super) async fn get_cloud_issue_as(
        &self,
        user: i64,
        path: &str,
    ) -> Result<reqwest::Response, AppIpcError> {
        let connection = self.require_runtime_connection()?;
        if self.connected_runtime_user(&connection).await? != user {
            return Err(AppIpcError::new(
                "permission_denied",
                "Issue account changed",
            ));
        }
        let response =
            Self::runtime_request_on(&connection, reqwest::Method::GET, path, None).await?;
        let current = self.require_runtime_connection()?;
        if connection.authenticated_user_id != current.authenticated_user_id
            || connection.backend_url != current.backend_url
            || connection.auth_token != current.auth_token
        {
            return Err(AppIpcError::new(
                "permission_denied",
                "Issue connection changed",
            ));
        }
        Ok(response)
    }

    pub(super) async fn validate_stand_in_issue_request(
        &self,
        request: &ExecutionRequest,
    ) -> Result<(), String> {
        let Some(origin) = request.extra.get("origin").filter(|origin| {
            origin["publicConversation"] == true
                || (origin["type"] == "issue_dispatch" && origin["feedbackScope"].is_string())
        }) else {
            return Ok(());
        };
        let task = origin["runtimeTaskId"]
            .as_str()
            .ok_or("Missing Issue conversation")?;
        let user = origin["userId"]
            .as_i64()
            .ok_or("Missing Issue conversation owner")?;
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(|error| error.to_string())?;
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(|error| error.to_string())?;
        let roles = crate::task_runtime::personal_stand_in::stand_in_identities(&settings);
        let link = self
            .local_task_link(task)
            .ok_or("Issue conversation is unavailable")?;
        if [
            "type",
            "initiatedBy",
            "userId",
            "standInId",
            "projectStore",
            "cloudProjectId",
            "loopItemId",
            "trigger",
            "humanAssignmentId",
            "triggerCommentId",
            "feedbackScope",
        ]
        .iter()
        .any(|key| link.runtime_handle["origin"][key] != origin[key])
        {
            return Err("Issue conversation owner does not match".into());
        }
        let role = issue_reply_role(&roles, origin).ok_or("Issue stand-in is unavailable")?;
        let mut issue = self
            .read_stand_in_issue(&store, user, origin)
            .await
            .map_err(|error| error.message)?;
        if origin["feedbackScope"].is_string() {
            if origin["projectStore"] == "local" {
                issue["tags"] = issue["metadata"]["tags"].clone();
            }
            if !settings["lifecycle"]["status"].is_null() {
                return Err("Issue comment handling is stopped".into());
            }
            self.validate_passive_comment_origin(&store, user, role, origin, &issue)
                .await
                .map_err(|error| error.message)?;
        } else if origin["projectStore"] == super::stand_in_personal_issues::INDEPENDENT {
            let config = super::stand_in_personal_issues::personal_issue_role(role, user)
                .ok_or("Independent Issues are no longer connected to this assistant")?;
            if !settings["lifecycle"]["status"].is_null()
                || !self.stand_in_role_runs_here(&config)
                || !super::stand_in_personal_issues::personal_assignment_after_enable(
                    &issue, &config,
                )
            {
                return Err("Independent Issue execution permission is unavailable".into());
            }
        } else if origin["projectStore"] != "local" && issue["permissions"]["execute"] != true {
            return Err("Issue execution permission is unavailable".into());
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn persist_public_issue_reply(&self, task: &str, message: &CodexNotification) {
        self.persist_public_issue_reply_for_request(task, message, None, &Mutex::default())
    }

    pub(super) fn persist_public_issue_reply_for_request(
        &self,
        task: &str,
        message: &CodexNotification,
        request: Option<&ExecutionRequest>,
        event_mapper: &Mutex<CodexNotificationEventMapper>,
    ) {
        let notification = codex_notification(message);
        let item = &notification.params["item"];
        let phase = match notification.method.as_str() {
            "turn/started" => None,
            "item/completed" if item["type"] == "agentMessage" => {
                // An item can carry its phase only at start. Read it before map forgets it.
                let phase = codex_phase_name(item).or_else(|| {
                    event_mapper
                        .lock()
                        .expect("thread event mapper lock should not be poisoned")
                        .agent_message_phase(notification.params)
                });
                if phase.is_some() && !codex_phase_is_final(phase.as_deref()) {
                    return;
                }
                phase
            }
            _ => return,
        };
        let Some((eligible, stand_in, unprompted, local)) = self.store.read_task(task, |link| {
            let public = is_public_issue_origin(&link.runtime_handle["origin"])
                && !super::super::util::stored_private_discussion(&link.runtime_handle);
            let local = link.runtime_handle["origin"]["projectStore"] == "local"
                && notification.method == "item/completed";
            let current = (public || local)
                && crate::runtime_work::lifecycle::native_execution_state(link).is_none_or(
                    |state| {
                        state.latest_turn_id == codex_notification_turn_id(message)
                            && state.process_generation == Some(message.process_generation())
                            && (notification.method != "turn/started"
                                || state.native_sequence == message.sequence())
                    },
                );
            (
                public && current,
                link.runtime_handle["origin"]["initiatedBy"] == "stand_in",
                link.runtime_handle["standInPublicTurn"]["triggerCommentId"].is_null(),
                local && current,
            )
        }) else {
            return;
        };
        if local {
            self.project_local_issue_reply(task, message, item);
        }
        if !eligible {
            return;
        }
        if notification.method == "turn/started" {
            let trigger_comment_id = self
                .active_local_executions
                .lock()
                .expect("active local execution map lock should not be poisoned")
                .get(task)
                .and_then(|execution| execution.request.as_ref())
                .and_then(|request| request.extra.get("issue_comment_trigger_id"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let result = self.store.try_update_task(task, |link| {
                if is_public_issue_origin(&link.runtime_handle["origin"])
                    && codex_notification_thread_id(message).as_deref() == link.thread_id.as_deref()
                {
                    link.runtime_handle["standInPublicTurn"] = json!({
                        "thread":codex_notification_thread_id(message),
                        "turn":codex_notification_turn_id(message),
                        "generation":message.process_generation(),
                        "origin":link.runtime_handle["origin"],
                        "triggerCommentId":trigger_comment_id
                    });
                    if trigger_comment_id.is_none()
                        && is_cloud_collaboration_issue_origin(&link.runtime_handle["origin"])
                    {
                        if let Some(turn) = codex_notification_turn_id(message) {
                            link.runtime_handle["standInPublicTurn"]["reportOutcome"] = json!(true);
                            let public_turn = link.runtime_handle["standInPublicTurn"].clone();
                            queue_public_issue_reply(
                                link,
                                &turn,
                                "开始处理",
                                None,
                                &public_turn,
                                Some("start"),
                                message,
                            );
                        }
                    }
                }
            });
            if let Err(error) = result {
                log_executor_event(
                    "Issue public turn persistence failed",
                    &[("error", error.to_string())],
                );
            } else {
                self.sync_public_issue_replies(task);
            }
            return;
        }
        let Some((item_id, text)) = item["id"].as_str().zip(item["text"].as_str()) else {
            return;
        };
        let Some((thread, turn)) =
            codex_notification_thread_id(message).zip(codex_notification_turn_id(message))
        else {
            return;
        };
        let text = if stand_in {
            super::stand_in_outcome::Outcome::public_body(text)
        } else {
            text
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return;
        }
        let key = format!(
            "{:x}",
            Sha256::digest(json!([thread, turn, item_id]).to_string().as_bytes())
        );
        // Prepare before the write lock. Decisions trim their public comment,
        // so fingerprint the same text. Recheck the turn before using it.
        let preview = (!stand_in && unprompted)
            .then(|| wegent_protocol::collaboration::activity_preview(trimmed));
        let digest = preview
            .as_deref()
            .filter(|body| *body != trimmed)
            .map(|_| format!("{:x}", Sha256::digest(trimmed.as_bytes())));
        let result = self.store.try_update_task(task, |link| {
            let public_turn = &link.runtime_handle["standInPublicTurn"];
            let origin = &public_turn["origin"];
            if !is_public_issue_origin(origin)
                || !is_public_issue_origin(&link.runtime_handle["origin"])
                || (origin["initiatedBy"] == "stand_in") != stand_in
                || (link.runtime_handle["origin"]["initiatedBy"] == "stand_in") != stand_in
                || link.thread_id.as_deref() != Some(&thread)
                || link.runtime_handle["lastTurnId"].as_str() != Some(&turn)
                || public_turn["thread"] != thread
                || public_turn["turn"] != turn
                || public_turn["generation"] != message.process_generation()
            {
                return;
            }
            let autonomous_collaboration = is_cloud_collaboration_issue_origin(origin)
                && public_turn["triggerCommentId"].is_null();
            let (body, output_digest) = if autonomous_collaboration {
                (preview.as_deref().unwrap_or(text), digest.as_deref())
            } else {
                (text, None)
            };
            let mut public_turn = public_turn.clone();
            if codex_phase_is_final(phase.as_deref()) {
                if let Some(delivery) = request.and_then(|request| {
                    super::stand_in_issue_training::issue_delivery_at_completion(
                        link,
                        &public_turn,
                        request,
                    )
                }) {
                    public_turn["trainingDelivery"] = delivery;
                }
            }
            queue_public_issue_reply(
                link,
                &key,
                body,
                output_digest,
                &public_turn,
                autonomous_collaboration.then_some("output"),
                message,
            );
        });
        if let Err(error) = result {
            log_executor_event(
                "Issue public reply persistence failed",
                &[("error", error.to_string())],
            );
            return;
        }
        self.sync_public_issue_replies(task);
    }

    fn project_local_issue_reply(&self, task: &str, message: &CodexNotification, item: &Value) {
        let Some(text) = item["text"].as_str().filter(|text| !text.trim().is_empty()) else {
            return;
        };
        let Some((thread, turn)) =
            codex_notification_thread_id(message).zip(codex_notification_turn_id(message))
        else {
            return;
        };
        // Use the privacy of the originating turn even if a follow-up is already admitted.
        let private = self
            .active_codex_transcript_items
            .lock()
            .ok()
            .and_then(|items| {
                let active = items.get(task)?;
                (active.thread_id == thread
                    && active.turn_id == turn
                    && active.item(item["id"].as_str()?).is_some())
                .then_some(active.private_discussion)
            });
        if let Some(private) = private {
            self.project_queue_progress(task, text, private);
        }
    }

    pub(super) fn sync_public_issue_replies(&self, task: &str) {
        if self.store.read_task(task, |link| {
            issue_publications::has_pending(link, PUBLIC_REPLIES)
        }) != Some(true)
        {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let handler = self.clone();
        let task = task.to_owned();
        runtime.spawn(async move {
            let gate = handler.task_send_gate(&format!("stand-in-public-replies:{task}"));
            let Ok(_guard) = gate.try_lock() else {
                return;
            };
            for _ in 0..32 {
                let Some((key, report)) = handler
                    .store
                    .read_task(&task, issue_publications::next_reply)
                    .flatten()
                else {
                    return;
                };
                match handler.publish_public_issue_reply(&task, &report).await {
                    Ok(start_id) => {
                        let origin = &report["origin"];
                        if origin["initiatedBy"] == "stand_in" {
                            if let Some(user) = origin["userId"].as_i64() {
                                handler.record_message(
                                    user,
                                    crate::task_runtime::stand_in_telemetry::MessageDirection::Sent,
                                    "project_comment",
                                    json!([task, key]),
                                );
                            }
                        }
                        if let Err(error) = handler.store.try_update_task(&task, |link| {
                            issue_publications::acknowledge(
                                &mut link.runtime_handle,
                                &key,
                                &report,
                                start_id.as_deref(),
                            );
                        }) {
                            log_executor_event(
                                "Issue public receipt persistence failed",
                                &[("error", error.to_string())],
                            );
                            return;
                        }
                    }
                    Err(error) => {
                        if matches!(
                            error.code.as_str(),
                            "permission_denied"
                                | "invalid_assignment"
                                | "source_removed"
                                | "public_reply_rejected"
                        ) {
                            if let Err(error) = handler.store.try_update_task(&task, |link| {
                                issue_publications::update(
                                    &mut link.runtime_handle,
                                    PUBLIC_REPLIES,
                                    &key,
                                    Some(json!({"rejected":true})),
                                    false,
                                );
                            }) {
                                log_executor_event(
                                    "Issue public rejection persistence failed",
                                    &[("error", error.to_string())],
                                );
                                return;
                            }
                            continue;
                        }
                        log_executor_event(
                            "Issue public reply synchronization failed",
                            &[("task_id", task.clone()), ("code", error.code)],
                        );
                        return;
                    }
                }
            }
        });
    }

    async fn publish_public_issue_reply(
        &self,
        task: &str,
        report: &Value,
    ) -> Result<Option<String>, AppIpcError> {
        let origin = &report["origin"];
        if is_cloud_collaboration_issue_origin(origin) {
            // A permanently rejected start has no server record to settle.
            // This also covers a terminal queued before the rejection arrived.
            if report["phase"] == "terminal" && !report["startId"].is_string() {
                return Err(AppIpcError::new(
                    "public_reply_rejected",
                    "Cannot settle an unacknowledged Issue turn",
                ));
            }
            let public_turn = &report["publicTurn"];
            let trigger = &public_turn["triggerCommentId"];
            let has_other_targets = public_turn["guidanceCommentIds"]
                .as_array()
                .is_some_and(|targets| targets.iter().any(|target| target != trigger));
            let source = json!({
                "device_id": self.cloud_device_id()?,
                "task_id": task,
                "dispatch_id": origin["dispatchId"],
                "message_id": report["messageId"],
                "turn_start_id":report["startId"],
                "turn_status": if report["phase"] == "start" && public_turn["reportOutcome"] == true { json!("running") } else { public_turn["terminalStatus"].clone() },
                "output_sha256": report["outputSha256"],
                "turn_id": public_turn["turn"],
                "phase": report["phase"],
                "execution_trigger_comment_id": trigger,
                "trigger_comment_id": if has_other_targets { &Value::Null } else { trigger },
            });
            let id = self
                .send_cloud_issue_reply(
                    origin,
                    json!({
                        "body": report["body"],
                        "collaboration": source,
                    }),
                )
                .await?;
            if report["phase"] == "start" && public_turn["reportOutcome"] == true {
                // A lost response is safe to retry with the same client key.
                return id.map(Some).ok_or_else(|| {
                    AppIpcError::new(
                        "cloud_request_failed",
                        "Missing Issue turn start acknowledgement",
                    )
                });
            }
            return Ok(None);
        }
        let user = origin["userId"]
            .as_i64()
            .ok_or_else(|| AppIpcError::new("permission_denied", "Missing reply owner"))?;
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let roles = crate::task_runtime::personal_stand_in::stand_in_identities(&settings);
        issue_reply_role(&roles, origin)
            .ok_or_else(|| AppIpcError::new("source_removed", "Stand-in is no longer available"))?;
        self.local_task_link(task)
            .ok_or_else(|| AppIpcError::new("source_removed", "Conversation no longer exists"))?;
        self.read_stand_in_issue(&store, user, origin).await?;
        if origin["projectStore"] == super::stand_in_personal_issues::INDEPENDENT {
            let id = origin["loopItemId"].as_str().unwrap_or_default();
            return self
                .send_issue_reply(
                    &format!("/v1/personal-issues/{id}/assistant-replies"),
                    json!({
                        "assignment": self.personal_issue_assignment_address(origin)?,
                        "message_id":report["messageId"],"body":report["body"],
                    }),
                )
                .await
                .map(|_| None);
        }
        if origin["projectStore"] == "local" {
            let comment = store
                .publish_stand_in_reply(
                    &self.device_id,
                    task,
                    user,
                    origin,
                    report["messageId"].as_str().unwrap_or_default(),
                    report["body"].as_str().unwrap_or_default(),
                )
                .map_err(|error| AppIpcError::new("public_reply_rejected", error.to_string()))?;
            self.record_issue_training_delivery(&store, user, report, Some(&comment.message_id));
            emit_runtime_work_changed(&self.event_tx, &self.device_id, task);
            return Ok(None);
        }
        let native_id = self.send_cloud_issue_reply(origin, json!({
            "body":report["body"],"stand_in":{
                "device_id":self.cloud_device_id()?,"task_id":task,"role_id":origin["standInId"],
                "role_name":origin["roleName"].as_str().filter(|name| !name.trim().is_empty()).unwrap_or("Stand-in"),
                "message_id":report["messageId"],"human_assignment_id":if origin["trigger"] == "mention" {Value::Null} else {origin["humanAssignmentId"].clone()},
                "trigger_comment_id":origin["triggerCommentId"]
            }
        })).await?;
        self.record_issue_training_delivery(&store, user, report, native_id.as_deref());
        Ok(None)
    }

    async fn send_cloud_issue_reply(
        &self,
        origin: &Value,
        body: Value,
    ) -> Result<Option<String>, AppIpcError> {
        let path = super::stand_in_issue_training::issue_path(&[
            "v1",
            "cloud-projects",
            origin["cloudProjectId"].as_str().unwrap_or_default(),
            "loop-items",
            origin["loopItemId"].as_str().unwrap_or_default(),
            "activity-comments",
        ])?;
        self.send_issue_reply(&path, body).await
    }

    async fn send_issue_reply(
        &self,
        path: &str,
        body: Value,
    ) -> Result<Option<String>, AppIpcError> {
        let response = self
            .runtime_request(reqwest::Method::POST, path, Some(&body))
            .await?;
        if !response.status().is_success() {
            let permanent = matches!(response.status().as_u16(), 400 | 403 | 404 | 409 | 422);
            return Err(AppIpcError::new(
                if permanent {
                    "public_reply_rejected"
                } else {
                    "cloud_request_failed"
                },
                format!("Public reply returned {}", response.status()),
            ));
        }
        // A successful remote publication must never be retried solely for analytics.
        Ok(response.json::<Value>().await.ok().and_then(|row| {
            row["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
        }))
    }
}

fn queue_public_issue_reply(
    link: &mut RuntimeTaskLink,
    key: &str,
    body: &str,
    digest: Option<&str>,
    public_turn: &Value,
    phase: Option<&str>,
    message: &CodexNotification,
) {
    issue_publications::update(
        &mut link.runtime_handle,
        PUBLIC_REPLIES,
        key,
        Some(json!({
            "origin": public_turn["origin"],
            "body": body,
            "outputSha256": digest,
            "messageId": key,
            "publicTurn": public_turn,
            "phase": phase,
            "sequence": message.sequence(),
        })),
        true,
    );
}

#[cfg(test)]
#[path = "stand_in_issue_replies_tests.rs"]
mod tests;
