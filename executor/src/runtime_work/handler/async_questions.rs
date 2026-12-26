//! Persist async questions at the native notification publication boundary.
use super::*;
use crate::runtime_work::store::issue_publications::{self, HUMAN_REQUESTS};
use std::sync::OnceLock;

static ISSUE_QUESTION_PUBLICATIONS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

impl RuntimeWorkRpcHandler {
    pub(super) fn unanswered_async_question_reply(
        &self,
        payload: &Value,
    ) -> Result<Option<(String, String)>, AppIpcError> {
        let Some(response) =
            request_user_input_response(payload).filter(|response| response["delivery"] == "async")
        else {
            return Ok(None);
        };
        let task_id = runtime_task_id(payload)
            .map(|id| self.canonical_local_task_id(&id))
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let (key, answered) = self
            .store
            .read_task(&task_id, |link| {
                let key = async_question_key(
                    runtime_session_id_from_link(link).as_deref(),
                    &response["interactionScope"],
                    &response["itemId"],
                );
                let answered = link.runtime_handle["answeredAsyncQuestions"][&key] == true;
                (key, answered)
            })
            .unwrap_or_else(|| {
                (
                    async_question_key(None, &response["interactionScope"], &response["itemId"]),
                    false,
                )
            });
        if answered {
            return Err(AppIpcError::new(
                "stale_request_user_input",
                "This question already has an accepted answer",
            ));
        }
        Ok(Some((task_id, key)))
    }

    pub(super) fn current_async_question_seq(&self, task_id: &str) -> u64 {
        self.store
            .read_task(task_id, |link| {
                link.runtime_handle
                    .get("pendingAsyncQuestions")
                    .and_then(|index| index.get("seq"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
            })
            .unwrap_or(0)
    }

    pub(super) fn settle_pending_async_questions_through(
        &self,
        task_id: &str,
        settled_through: u64,
    ) {
        let needs_update = self.store.read_task(task_id, |link| {
            pending_async_questions_need_settlement(link, settled_through)
        }) == Some(true);
        if needs_update {
            self.store.update_task(task_id, |link| {
                settle_pending_async_questions_in_link(link, settled_through);
            });
        }
    }

    pub(super) fn settle_guidance_interaction_through(
        &self,
        task_id: &str,
        settled_through: Option<u64>,
    ) {
        let mut interaction_changed = false;
        {
            let _guard = self
                .stand_in_lifecycle_gate
                .lock()
                .expect("turn lifecycle gate poisoned");
            let needs_update = self.store.read_task(task_id, |link| {
                should_clear_guidance_interaction(link, settled_through)
                    || settled_through.is_some_and(|watermark| {
                        pending_async_questions_need_settlement(link, watermark)
                    })
            }) == Some(true);
            if needs_update {
                self.store.update_task(task_id, |link| {
                    if should_clear_guidance_interaction(link, settled_through) {
                        link.interaction_status = None;
                        link.updated_at = now_ms().max(link.updated_at);
                        interaction_changed = true;
                    }
                    if let Some(watermark) = settled_through {
                        settle_pending_async_questions_in_link(link, watermark);
                    }
                });
            }
        }
        if interaction_changed {
            emit_runtime_work_changed(&self.event_tx, &self.device_id, task_id);
        }
    }

    pub(super) async fn has_pending_async_question(
        &self,
        task_id: &str,
        response: &Value,
    ) -> Result<bool, AppIpcError> {
        let indexed = self.store.read_task(task_id, |link| {
            pending_async_question_status(link, response)
        });
        match indexed {
            None => return Ok(false),
            Some(Some(active)) => return Ok(active),
            Some(None) => {}
        }
        // Fallback only for pre-upgrade tasks or fixtures that never initialized the index.
        let transcript = self
            .transcript(json!({"taskId": task_id, "limit": 1, "includeFullContent": true}))
            .await?;
        Ok(pending_async_question(&transcript, response))
    }

    pub(super) async fn prepare_async_question_answer(
        &self,
        task_id: &str,
        response: &Value,
        payload: &Value,
    ) -> Result<PreparedQuestionReply, AppIpcError> {
        if !self.has_pending_async_question(task_id, response).await? {
            return Err(AppIpcError::new(
                "stale_request_user_input",
                "This question is answered, expired, or belongs to another turn",
            ));
        }
        let link = self
            .local_task_link(task_id)
            .ok_or_else(|| AppIpcError::new("not_found", "Task no longer exists"))?;
        let saved = link
            .runtime_handle
            .get("executionRequest")
            .or_else(|| link.runtime_handle.get("execution_request"))
            .filter(|request| request.is_object())
            .ok_or_else(|| AppIpcError::new("bad_request", "Task execution request is missing"))?;
        let mut request = async_reply_execution_request(saved, payload)?;
        self.restore_question_execution_request(task_id, &mut request, &link.runtime_handle)?;
        let prepared = crate::agents::runtime_capabilities::prepare_user_input_response(
            request,
            response.clone(),
        )
        .await
        .map_err(|error| AppIpcError::new("attachment_preparation_failed", error))?;
        Ok(PreparedQuestionReply::Async {
            session: runtime_session_id_from_link(&link),
            answer: prepared,
        })
    }

    pub(super) async fn apply_prepared_async_question_reply(
        &self,
        task_id: &str,
        response: &Value,
        payload: &mut Value,
        prepared: Option<PreparedQuestionReply>,
    ) -> Result<(), AppIpcError> {
        let Some(PreparedQuestionReply::Async {
            session,
            answer: mut prepared,
        }) = prepared
        else {
            return Err(AppIpcError::new(
                "bad_request",
                "The question reply was not prepared",
            ));
        };
        let (current_session, model_selection) = self
            .store
            .read_task(task_id, |link| {
                (
                    runtime_session_id_from_link(link),
                    link.runtime_handle
                        .get("modelSelection")
                        .or_else(|| link.runtime_handle.get("model_selection"))
                        .cloned(),
                )
            })
            .ok_or_else(|| AppIpcError::new("not_found", "Task no longer exists"))?;
        if session != current_session || !self.has_pending_async_question(task_id, response).await?
        {
            return Err(AppIpcError::new(
                "stale_request_user_input",
                "The question changed while preparing attachments",
            ));
        }
        if response["answers"].as_object().is_some_and(|answers| {
            answers.values().any(|answer| {
                answer["attachments"]
                    .as_array()
                    .is_some_and(|files| !files.is_empty())
            })
        }) {
            // Both guidance and a new turn must retain the question-to-file mapping.
            payload["message"] = json!(format!(
                "Question answers:\n{}",
                serde_json::to_string_pretty(&prepared.response["answers"])
                    .map_err(|error| AppIpcError::new("bad_request", error.to_string()))?
            ));
            prepared.request.prompt = payload["message"].clone();
        }
        // Retain only answer text and identity in the display record. The provider
        // prompt and attachment paths are not the user's answer presentation.
        payload["questionReplies"] = async_question_replies(response);
        let client_user_message_id = prepared.request.subtask_id.clone();
        payload["attachments"] = prepared.request.extra["attachments"].clone();
        payload["executionRequest"] = serde_json::to_value(prepared.request)
            .map_err(|error| AppIpcError::new("bad_request", error.to_string()))?;
        if let Some(selection) = model_selection {
            payload["modelSelection"] = selection;
        }
        let object = payload
            .as_object_mut()
            .expect("Runtime send payload is an object");
        object.remove("requestUserInputResponse");
        object.remove("request_user_input_response");
        object.insert("queueIfBusy".into(), json!(true));
        object.insert("clientUserMessageId".into(), json!(client_user_message_id));
        object.insert("clientGuidanceId".into(), json!(client_user_message_id));
        Ok(())
    }

    pub(super) fn persist_async_question_interaction(
        &self,
        task_id: &str,
        message: &CodexNotification,
    ) {
        let notification = codex_notification(message);
        if notification.method != "item/completed" {
            return;
        }
        let thread = codex_notification_thread_id(message);
        let turn = codex_notification_turn_id(message);
        let Some(payload) = crate::runtime_work::codex_user_input::async_question_payload_from_item(
            notification.params,
        ) else {
            return;
        };
        let connection = self.backend_connection_snapshot().ok().flatten();
        let mut changed = false;
        let committed = {
            let _guard = self
                .stand_in_lifecycle_gate
                .lock()
                .expect("turn lifecycle gate poisoned");
            self.store.try_update_task(task_id, |link| {
                if !question_belongs_to_current_turn(
                    link,
                    thread.as_deref(),
                    turn.as_deref(),
                    message.process_generation(),
                ) {
                    return;
                }
                record_pending_async_question(link, thread.as_deref(), turn.as_deref(), &payload);
                if link.interaction_status.as_deref() != Some(INTERACTION_AWAITING_USER_REPLY) {
                    link.interaction_status = Some(INTERACTION_AWAITING_USER_REPLY.to_owned());
                    link.updated_at = now_ms().max(link.updated_at);
                    changed = true;
                }
                let origin = &link.runtime_handle["origin"];
                let Some((project, issue)) = origin["cloudProjectId"]
                    .as_str().zip(origin["loopItemId"].as_str()) else { return; };
                let Some(item) = payload["itemId"].as_str() else { return; };
                let question = payload["questions"].as_array().into_iter().flatten()
                    .filter_map(|question| question["question"].as_str()).collect::<Vec<_>>()
                    .join("\n\n");
                let mut report = json!({"project_id":project,"issue_id":issue,"project_store":origin["projectStore"],"runtime_device_id":self.device_id,"runtime_task_id":task_id,"item_id":item,"question":question,"questions":payload["questions"]});
                if origin["projectStore"] != "local" {
                    let backend = origin["backendUrl"].as_str().or_else(|| {
                        connection.as_ref().map(|connection| connection.backend_url.as_str())
                    });
                    let owner = origin["userId"].as_i64().filter(|id| *id > 0).or_else(|| {
                        connection.as_ref().and_then(|connection| connection.authenticated_user_id)
                    });
                    report["backendUrl"] = json!(backend.map(|url| url.trim_end_matches('/')));
                    report["userId"] = json!(owner);
                }
                issue_publications::update(
                    &mut link.runtime_handle, HUMAN_REQUESTS, item, Some(report), true,
                );
            })
        };
        match committed {
            Ok(Some(_)) => {
                if changed {
                    emit_runtime_work_changed(&self.event_tx, &self.device_id, task_id);
                }
                self.sync_issue_human_requests(task_id);
            }
            Ok(None) => {}
            Err(error) => log_executor_event(
                "Issue question persistence failed",
                &[
                    ("task_id", task_id.to_owned()),
                    ("error", error.to_string()),
                ],
            ),
        }
    }

    pub(super) fn flush_issue_publications(&self) {
        match self.store.pending_issue_publications() {
            Ok(tasks) => {
                for task in tasks {
                    self.sync_public_issue_replies(&task);
                    self.sync_issue_human_requests(&task);
                }
            }
            Err(error) => log_executor_event(
                "Issue publication queue read failed",
                &[("error", error.to_string())],
            ),
        }
    }

    pub(super) fn sync_issue_human_requests(&self, task_id: &str) {
        let reports = self
            .store
            .read_task(task_id, |link| {
                if !issue_publications::has_pending(link, HUMAN_REQUESTS) {
                    return Vec::new();
                }
                link.runtime_handle[HUMAN_REQUESTS]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(|(_, report)| report.get("error").is_none())
                    .take(8)
                    .map(|(item, report)| (item.clone(), report.clone()))
                    .collect()
            })
            .unwrap_or_default();
        for (item, report) in reports {
            let handler = self.clone();
            let task = task_id.to_owned();
            let Ok(runtime) = tokio::runtime::Handle::try_current() else {
                continue;
            };
            let key = format!("{}:{task}:{item}", self.device_id);
            if !ISSUE_QUESTION_PUBLICATIONS
                .get_or_init(Default::default)
                .lock()
                .expect("Issue question publication lock")
                .insert(key.clone())
            {
                continue;
            }
            runtime.spawn(async move {
                let result: Result<(),String> = async {
                    if report["project_store"] == "local" {
                        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).map_err(|error| error.to_string())?;
                        store.report_issue_human_request(crate::task_runtime::IssueHumanRequestScope { project_id: report["project_id"].as_str().unwrap_or_default(), issue_id: report["issue_id"].as_str().unwrap_or_default() },&handler.device_id,&task,&item,report["question"].as_str().unwrap_or_default(),report["questions"].as_array().map(Vec::as_slice).unwrap_or_default()).map_err(|error| error.to_string())?;
                    } else {
                        let connection = handler.backend_connection_snapshot().map_err(|error| error.message)?.ok_or("Backend connection is unavailable")?;
                        if report["backendUrl"].as_str() != Some(connection.backend_url.trim_end_matches('/')) {
                            return Err("Question Backend identity changed".into());
                        }
                        let owner = handler.connected_runtime_user(&connection).await.map_err(|error| error.message)?;
                        if report["userId"].as_i64() != Some(owner) {
                            return Err("Question account scope changed".into());
                        }
                        let mut url = url::Url::parse(&format!("{}/api/v1/loop-items/", connection.backend_url.trim_end_matches('/'))).map_err(|error| error.to_string())?;
                        url.path_segments_mut().map_err(|_| "Invalid Backend URL")?.pop_if_empty().push(report["issue_id"].as_str().unwrap_or_default()).push("human-requests");
                        let response = crate::agents::backend_url::backend_http_client()?.post(url).bearer_auth(&connection.auth_token).json(&json!({"runtime_device_id":handler.device_id,"runtime_task_id":task,"item_id":item,"question":report["question"],"questions":report["questions"]})).send().await.map_err(|error| error.to_string())?;
                        if !response.status().is_success() {
                            if is_permanent_question_rejection(response.status()) {
                                handler.store.try_update_task(&task, |link| {
                                    if let Some(mut current) = link.runtime_handle[HUMAN_REQUESTS].get(&item).cloned() {
                                        current["error"] = json!(format!("Question publication rejected: {}",response.status()));
                                        issue_publications::update(&mut link.runtime_handle, HUMAN_REQUESTS, &item, Some(current), false);
                                    }
                                }).map_err(|error| error.to_string())?;
                            }
                            return Err(format!("Question publication rejected: {}",response.status()));
                        }
                    }
                    Ok(())
                }.await;
                match result {
                    Ok(()) => {
                        if let Err(error) = handler.store.try_update_task(&task, |link| {
                            issue_publications::update(&mut link.runtime_handle, HUMAN_REQUESTS, &item, None, false);
                        }) {
                            log_executor_event("Issue question receipt persistence failed", &[("task_id",task),("question_id",item),("error",error.to_string())]);
                        }
                    },
                    Err(error) => { log_executor_event("Issue question publication failed",&[("task_id",task),("question_id",item),("error",error)]); },
                }
                ISSUE_QUESTION_PUBLICATIONS.get_or_init(Default::default).lock().expect("Issue question publication lock").remove(&key);
            });
        }
    }
}

fn async_question_replies(response: &Value) -> Value {
    let Some(item) = string_field(response, "itemId") else {
        return json!([]);
    };
    let mut rows = Vec::new();
    if let Some(answers) = response["answers"].as_object() {
        for (id, value) in answers {
            let text = value["answers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n");
            if text.trim().is_empty()
                && !value["attachments"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
            {
                continue;
            }
            let target = &response["questionTargets"][id];
            let scope = if target.is_object() { target } else { response };
            rows.push(json!({
                "questionItemId": target.get("questionItemId").and_then(Value::as_str).unwrap_or(&item),
                "interactionScope": scope["interactionScope"],
                "questionId": target.get("questionId").and_then(Value::as_str).unwrap_or(id),
                "answer": text.trim(),
            }));
        }
    }
    Value::Array(rows)
}

fn async_reply_execution_request(
    saved: &Value,
    payload: &Value,
) -> Result<ExecutionRequest, AppIpcError> {
    // Preserve the task's model, tools and identity, but replace per-message data.
    let mut request: ExecutionRequest = serde_json::from_value(saved.clone())
        .map_err(|error| AppIpcError::new("bad_request", error.to_string()))?;
    let client_user_message_id = string_field(payload, "clientUserMessageId")
        .or_else(|| string_field(payload, "client_user_message_id"))
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    request.subtask_id = client_user_message_id.clone();
    for key in [
        "client_user_message_id",
        "clientUserMessageId",
        "runtime_generated_user_message",
    ] {
        request.extra.remove(key);
    }
    request.extra.insert(
        "client_user_message_id".into(),
        json!(client_user_message_id),
    );
    request.prompt = payload["message"].clone();
    request.history.clear();
    request.message_id = None;
    request.extra.insert(
        "attachments".into(),
        payload
            .get("attachments")
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    Ok(request)
}

fn async_question_key(session: Option<&str>, interaction_scope: &Value, item_id: &Value) -> String {
    json!([session, interaction_scope, item_id]).to_string()
}

fn pending_async_question_entry_is_active(entry: &Value, settled_seq: u64) -> bool {
    if entry == &Value::Bool(true) {
        return settled_seq == 0;
    }
    entry.as_object().is_some_and(|meta| {
        let entry_seq = meta.get("seq").and_then(Value::as_u64).unwrap_or(0);
        entry_seq > settled_seq
            && meta
                .get("expiresAtUnixMs")
                .and_then(Value::as_i64)
                .is_none_or(|deadline| deadline > now_ms())
    })
}

fn pending_async_question_status(link: &RuntimeTaskLink, response: &Value) -> Option<bool> {
    let index = link
        .runtime_handle
        .get("pendingAsyncQuestions")
        .and_then(Value::as_object)?;
    let settled_seq = index.get("settledSeq").and_then(Value::as_u64).unwrap_or(0);
    let key = async_question_key(
        runtime_session_id_from_link(link).as_deref(),
        &response["interactionScope"],
        &response["itemId"],
    );
    let entry = index
        .get("items")
        .and_then(Value::as_object)
        .and_then(|items| items.get(&key));
    Some(entry.is_some_and(|entry| pending_async_question_entry_is_active(entry, settled_seq)))
}

fn record_pending_async_question(
    link: &mut RuntimeTaskLink,
    thread: Option<&str>,
    turn: Option<&str>,
    payload: &Value,
) {
    let Some(item_id) = payload.get("itemId").filter(|id| id.is_string()) else {
        return;
    };
    let session = runtime_session_id_from_link(link).or_else(|| thread.map(str::to_owned));
    let scope = payload
        .get("interactionScope")
        .filter(|value| !value.is_null())
        .cloned()
        .or_else(|| turn.map(|turn| json!(turn)))
        .unwrap_or(Value::Null);
    let key = async_question_key(session.as_deref(), &scope, item_id);
    let next_seq = link
        .runtime_handle
        .get("pendingAsyncQuestions")
        .and_then(|index| index.get("seq"))
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .saturating_add(1);
    let settled_seq = link
        .runtime_handle
        .get("pendingAsyncQuestions")
        .and_then(|index| index.get("settledSeq"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if !link.runtime_handle["pendingAsyncQuestions"].is_object() {
        link.runtime_handle["pendingAsyncQuestions"] =
            json!({"seq": next_seq, "settledSeq": settled_seq, "items": {}});
    } else {
        link.runtime_handle["pendingAsyncQuestions"]["seq"] = json!(next_seq);
        if link.runtime_handle["pendingAsyncQuestions"]
            .get("settledSeq")
            .and_then(Value::as_u64)
            .is_none()
        {
            link.runtime_handle["pendingAsyncQuestions"]["settledSeq"] = json!(settled_seq);
        }
        if !link.runtime_handle["pendingAsyncQuestions"]["items"].is_object() {
            link.runtime_handle["pendingAsyncQuestions"]["items"] = json!({});
        }
    }
    let mut entry = json!({"seq": next_seq});
    if let Some(deadline) = payload.get("expiresAtUnixMs").and_then(Value::as_i64) {
        entry["expiresAtUnixMs"] = json!(deadline);
    }
    link.runtime_handle["pendingAsyncQuestions"]["items"][key] = entry;
}

fn pending_async_questions_need_settlement(link: &RuntimeTaskLink, settled_through: u64) -> bool {
    let Some(index) = link
        .runtime_handle
        .get("pendingAsyncQuestions")
        .and_then(Value::as_object)
    else {
        return true;
    };
    let current_seq = index.get("seq").and_then(Value::as_u64).unwrap_or(0);
    let existing_settled = index.get("settledSeq").and_then(Value::as_u64).unwrap_or(0);
    let next_settled = existing_settled.max(settled_through);
    let has_items = index
        .get("items")
        .and_then(Value::as_object)
        .is_some_and(|items| !items.is_empty());
    next_settled > existing_settled || (next_settled >= current_seq && has_items)
}

fn should_clear_guidance_interaction(link: &RuntimeTaskLink, settled_through: Option<u64>) -> bool {
    let Some(status) = link.interaction_status.as_deref() else {
        return false;
    };
    if status == INTERACTION_WAITING_FOR_USER_INPUT {
        return false;
    }
    if status == INTERACTION_AWAITING_USER_REPLY {
        let Some(watermark) = settled_through else {
            return false;
        };
        let current_seq = link
            .runtime_handle
            .get("pendingAsyncQuestions")
            .and_then(|index| index.get("seq"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        if current_seq > watermark {
            return false;
        }
    }
    true
}

fn settle_pending_async_questions_in_link(link: &mut RuntimeTaskLink, settled_through: u64) {
    let current_seq = link
        .runtime_handle
        .get("pendingAsyncQuestions")
        .and_then(|index| index.get("seq"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let existing_settled = link
        .runtime_handle
        .get("pendingAsyncQuestions")
        .and_then(|index| index.get("settledSeq"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let next_settled = existing_settled.max(settled_through);
    if !link.runtime_handle["pendingAsyncQuestions"].is_object() || next_settled >= current_seq {
        // No newer question arrived while accepting this message; reset the map in O(1).
        link.runtime_handle["pendingAsyncQuestions"] =
            json!({"seq": current_seq, "settledSeq": next_settled, "items": {}});
    } else {
        // Preserve questions published concurrently after the watermark was captured.
        link.runtime_handle["pendingAsyncQuestions"]["settledSeq"] = json!(next_settled);
    }
}

fn is_automated_source(source: &Value) -> bool {
    matches!(
        source
            .get("source")
            .or_else(|| source.get("type"))
            .and_then(Value::as_str),
        Some(
            "connection_event"
                | "connection_work"
                | "stand_in_activity"
                | "wework_control"
                | "supervisor"
        )
    )
}

pub(super) fn payload_settles_pending_async_questions(
    payload: &Value,
    from_event: bool,
    activity: bool,
) -> bool {
    if from_event
        || activity
        || payload["automaticStandIn"] == true
        || payload.get("resourceEventKeys").is_some()
        || payload.get("issueCommentId").is_some()
    {
        return false;
    }
    // Blocking approval/question responses settle a live tool call rather than a human message.
    if request_user_input_response(payload).is_some_and(|response| response["delivery"] != "async")
    {
        return false;
    }
    let automated_source = payload.get("source").is_some_and(is_automated_source)
        || payload
            .get("userMessagePresentation")
            .and_then(|presentation| presentation.get("source"))
            .is_some_and(is_automated_source);
    !automated_source
}

fn is_automated_user_message_item(item: &Value) -> bool {
    is_automated_source(&item["message"]["source"])
}

fn pending_async_question(transcript: &Value, response: &Value) -> bool {
    let mut pending = false;
    for item in transcript["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|turn| turn["items"].as_array().into_iter().flatten())
    {
        if item["type"] == "user_message" && !is_automated_user_message_item(item) {
            pending = false;
        }
        let block = &item["block"];
        let Some(question) = block
            .get("render_payload")
            .or_else(|| block.get("renderPayload"))
        else {
            continue;
        };
        if question["delivery"] != "async"
            || question["itemId"] != response["itemId"]
            || question["interactionScope"] != response["interactionScope"]
        {
            continue;
        }
        // Async answers continue the conversation even after the producing turn stops.
        pending = question["response"].is_null()
            && question["expiresAtUnixMs"]
                .as_i64()
                .is_none_or(|deadline| deadline > now_ms())
            && !matches!(
                question["interactionStatus"].as_str(),
                Some("answered" | "cancelled" | "expired")
            );
    }
    pending
}

pub(super) fn is_permanent_question_rejection(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 400 | 404 | 409 | 422)
}

fn question_belongs_to_current_turn(
    link: &RuntimeTaskLink,
    thread: Option<&str>,
    turn: Option<&str>,
    process_generation: u64,
) -> bool {
    if matches!(link.status.as_str(), "failed" | "cancelled" | "archived")
        || link
            .interaction_status
            .as_deref()
            .is_some_and(|status| status != INTERACTION_AWAITING_USER_REPLY)
        || thread
            .zip(link.thread_id.as_deref())
            .is_some_and(|(question, root)| question != root)
    {
        return false;
    }
    // Native lifecycle identity remains authoritative after RPC observers finish.
    let native = crate::runtime_work::lifecycle::native_execution_state(link);
    if native
        .as_ref()
        .and_then(|state| state.process_generation)
        .is_some_and(|current| current != process_generation)
    {
        return false;
    }
    let current_turn = native
        .as_ref()
        .and_then(|state| state.turn_id.as_deref().or(state.latest_turn_id.as_deref()))
        .or_else(|| link.runtime_handle["lastTurnId"].as_str());
    !turn.is_some_and(|turn| current_turn.is_some_and(|current| turn != current))
}

#[cfg(test)]
mod reply_tests {
    use super::*;

    #[test]
    fn async_question_group_records_only_explicit_answers_by_original_identity() {
        let rows = async_question_replies(&json!({
            "itemId":"first", "interactionScope":"a",
            "questionTargets":{"second-field":{
                "questionItemId":"second","interactionScope":"b","questionId":"question_1"
            }},
            "answers":{
                "question_1":{"answers":[]},
                "second-field":{"answers":["two\nlines"], "attachments":[{"path":"private"}]}
            }
        }));
        assert_eq!(
            rows,
            json!([{
                "questionItemId":"second","interactionScope":"b",
                "questionId":"question_1","answer":"two\nlines"
            }])
        );
    }

    fn transcript() -> Value {
        json!({"turns":[{"items":[{"type":"block","block":{"render_payload":{
            "delivery":"async","itemId":"question","interactionScope":"turn"
        }}}]}]})
    }

    #[tokio::test]
    async fn async_reply_replaces_message_files_without_replacing_the_task_identity() {
        let saved = json!({
            "task_id":"task", "subtask_id":"turn", "model_config":{"model_id":"original"},
            "system_prompt":"Keep the task permissions", "history":[{"role":"user","content":"old"}],
            "message_id":42, "attachments":[{"id":1,"original_filename":"old.txt"}]
        });
        let files = json!([
            {"id":-1,"original_filename":"brief.txt","local_path":"/tmp/brief.txt","status":"ready"}
        ]);
        let payload = json!({
            "message":"First line\nSecond line", "attachments":files,
            "executionRequest":{"model_config":{"model_id":"foreign"},"system_prompt":"foreign"}
        });
        let request = async_reply_execution_request(&saved, &payload).unwrap();
        assert_eq!(request.task_id, "task");
        assert_eq!(request.model_config["model_id"], "original");
        assert_eq!(request.system_prompt, "Keep the task permissions");
        assert_eq!(request.prompt, payload["message"]);
        assert!(request.history.is_empty());
        assert!(request.message_id.is_none());
        assert_eq!(request.extra["attachments"], files);
        let prepared = crate::agents::runtime_capabilities::prepare_user_input_response(
            request,
            json!({"answers":{"q":{"answers":["First line\nSecond line"],"attachments":[{"id":-1}]}}}),
        ).await.unwrap();
        assert_eq!(prepared.request.extra["attachments"], files);
        assert_eq!(prepared.request.prompt, payload["message"]);
        assert!(prepared.response["answers"]["q"]["answers"][1]
            .as_str()
            .unwrap()
            .contains("/tmp/brief.txt"));
        let without_files =
            async_reply_execution_request(&saved, &json!({"message":"Text only"})).unwrap();
        assert_eq!(without_files.extra["attachments"], json!([]));
    }

    #[test]
    fn async_reply_has_its_own_user_message_identity() {
        let saved = json!({
            "task_id":"task", "subtask_id":"original-subtask",
            "client_user_message_id":"original-user", "clientUserMessageId":"original-user",
            "runtime_generated_user_message":{"id":"original-user", "message":"Original prompt"}
        });
        for client_id in [None, Some("answer-user")] {
            let mut payload = json!({"message":"STAFF\nPDF\nTomorrow"});
            if let Some(id) = client_id {
                payload["clientUserMessageId"] = json!(id);
            }
            let mut request = async_reply_execution_request(&saved, &payload).unwrap();
            apply_runtime_payload_metadata(&mut request, &payload);
            assert_ne!(request.subtask_id, "original-subtask");
            assert_ne!(request.extra["client_user_message_id"], "original-user");
            assert!(!request.extra.contains_key("clientUserMessageId"));
            assert!(!request.extra.contains_key("runtime_generated_user_message"));
            if let Some(id) = client_id {
                assert_eq!(request.subtask_id, id);
                assert_eq!(request.extra["client_user_message_id"], id);
            }
        }
    }

    #[test]
    fn async_replies_require_the_exact_pending_question_and_turn() {
        let response = json!({"itemId":"question","interactionScope":"turn"});
        assert!(pending_async_question(&transcript(), &response));
        for wrong in [
            json!({"itemId":"other","interactionScope":"turn"}),
            json!({"itemId":"question","interactionScope":"other"}),
        ] {
            assert!(!pending_async_question(&transcript(), &wrong));
        }
        let mut answered = transcript();
        answered["turns"][0]["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type":"user_message"}));
        assert!(!pending_async_question(&answered, &response));
        for status in ["answered", "cancelled", "expired"] {
            let mut settled = transcript();
            settled["turns"][0]["items"][0]["block"]["render_payload"]["interactionStatus"] =
                json!(status);
            assert!(!pending_async_question(&settled, &response));
        }
        let mut expired = transcript();
        expired["turns"][0]["items"][0]["block"]["render_payload"]["expiresAtUnixMs"] =
            json!(now_ms() - 1);
        assert!(!pending_async_question(&expired, &response));
        expired["turns"][0]["items"][0]["block"]["render_payload"]["expiresAtUnixMs"] =
            json!(now_ms() + 60_000);
        assert!(pending_async_question(&expired, &response));

        for source in [
            "connection_work",
            "connection_event",
            "stand_in_activity",
            "wework_control",
            "supervisor",
        ] {
            let mut with_source_followup = transcript();
            with_source_followup["turns"]
                .as_array_mut()
                .unwrap()
                .push(json!({
                    "id": "followup-turn",
                    "status": "done",
                    "items": [{
                        "type": "user_message",
                        "message": {
                            "role": "user",
                            "content": "Unrelated source event",
                            "source": {"source": source}
                        }
                    }]
                }));
            assert!(
                pending_async_question(&with_source_followup, &response),
                "Automated {source} follow-up must not settle a pending async question"
            );
            with_source_followup["turns"]
                .as_array_mut()
                .unwrap()
                .push(json!({
                    "id": "human-turn",
                    "status": "done",
                    "items": [{
                        "type": "user_message",
                        "message": {"role": "user", "content": "Real human answer"}
                    }]
                }));
            assert!(!pending_async_question(&with_source_followup, &response));
        }
    }

    #[tokio::test]
    async fn pending_async_question_index_resolves_without_history_scan_and_survives_reload() {
        let root = tempfile::tempdir().unwrap();
        let store_path = root.path().join("runtime.json");
        let mut handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
        handler.store = RuntimeWorkStore::new(store_path.clone());
        let mut link =
            RuntimeTaskLink::new_pending("task-1".into(), "/tmp/project".into(), "Task".into());
        link.thread_id = Some("thread-1".into());
        link.runtime_handle = json!({"lastTurnId": "turn-1"});
        handler.upsert_local_task(link);

        for item_id in ["q-1", "q-2"] {
            handler.persist_async_question_interaction(
                "task-1",
                &json!({
                    "method": "item/completed",
                    "params": {
                        "threadId": "thread-1",
                        "turnId": "turn-1",
                        "item": {
                            "id": item_id,
                            "type": "agentMessage",
                            "questions": [{"title": "Continue?", "options": ["Yes", "No"]}]
                        }
                    }
                })
                .into(),
            );
        }

        // An idle supervisor continuation must keep the user's unresolved form visible.
        handler.mark_task_running_for_send("task-1","thread-1",root.path().to_str().unwrap(),
            &ExecutionRequest::default(),
            &json!({"message":"Review the constraints","clientUserMessageId":"review-1","source":{"source":"supervisor"}}));
        // Reloading from disk must retain both indexed pending questions.
        let reloaded = RuntimeWorkStore::new(store_path);
        let persisted = reloaded.get_task("task-1").unwrap();
        assert_eq!(
            persisted.interaction_status.as_deref(),
            Some(INTERACTION_AWAITING_USER_REPLY)
        );
        assert_eq!(
            persisted.runtime_handle["pendingAsyncQuestions"]["items"]
                .as_object()
                .map(serde_json::Map::len),
            Some(2)
        );

        // No native transcript exists at all, and lookup must not clone the full task.
        let reads_before = handler.store.full_task_read_count();
        assert!(handler
            .has_pending_async_question(
                "task-1",
                &json!({"delivery":"async","itemId":"q-1","interactionScope":"turn-1"}),
            )
            .await
            .unwrap());
        assert!(handler
            .has_pending_async_question(
                "task-1",
                &json!({"delivery":"async","itemId":"q-2","interactionScope":"turn-1"}),
            )
            .await
            .unwrap());
        assert!(!handler
            .has_pending_async_question(
                "task-1",
                &json!({"delivery":"async","itemId":"unknown","interactionScope":"turn-1"}),
            )
            .await
            .unwrap());
        assert!(handler
            .unanswered_async_question_reply(&json!({
                "taskId": "task-1",
                "requestUserInputResponse": {
                    "delivery": "async",
                    "itemId": "q-1",
                    "interactionScope": "turn-1"
                }
            }))
            .unwrap()
            .is_some());
        assert_eq!(
            handler.store.full_task_read_count(),
            reads_before,
            "pending async question lookups must read directly via store.read_task without cloning the task"
        );

        // Expired index entries are rejected in O(1).
        let q1_key = async_question_key(Some("thread-1"), &json!("turn-1"), &json!("q-1"));
        handler.store.update_task("task-1", |link| {
            link.runtime_handle["pendingAsyncQuestions"]["items"][&q1_key]["expiresAtUnixMs"] =
                json!(now_ms() - 1);
        });
        assert!(!handler
            .has_pending_async_question(
                "task-1",
                &json!({"delivery":"async","itemId":"q-1","interactionScope":"turn-1"}),
            )
            .await
            .unwrap());
        assert!(handler
            .has_pending_async_question(
                "task-1",
                &json!({"delivery":"async","itemId":"q-2","interactionScope":"turn-1"}),
            )
            .await
            .unwrap());

        // Automated follow-ups and blocking approvals must not settle pending async questions.
        for source in [
            "connection_work",
            "connection_event",
            "stand_in_activity",
            "wework_control",
            "supervisor",
        ] {
            assert!(!payload_settles_pending_async_questions(
                &json!({"message":"auto","source":{"source":source}}),
                false,
                false,
            ));
            assert!(!payload_settles_pending_async_questions(
                &json!({"message":"auto","userMessagePresentation":{"source":{"type":source}}}),
                false,
                false,
            ));
        }
        assert!(!payload_settles_pending_async_questions(
            &json!({"message":"auto"}),
            true,
            false,
        ));
        assert!(!payload_settles_pending_async_questions(
            &json!({"message":"auto"}),
            false,
            true,
        ));
        assert!(!payload_settles_pending_async_questions(
            &json!({"message":"auto","automaticStandIn":true}),
            false,
            false,
        ));
        assert!(!payload_settles_pending_async_questions(
            &json!({"message":"Approve","requestUserInputResponse":{"requestId":1,"interactionScope":"turn-1"}}),
            false,
            false,
        ));
        assert!(payload_settles_pending_async_questions(
            &json!({"message":"Human reply"}),
            false,
            false,
        ));

        // Watermark settlement settles questions before the watermark while preserving questions published after.
        let watermark = handler.current_async_question_seq("task-1");
        handler.persist_async_question_interaction(
            "task-1",
            &json!({
                "method": "item/completed",
                "params": {
                    "threadId": "thread-1",
                    "turnId": "turn-1",
                    "item": {
                        "id": "q-after-watermark",
                        "type": "agentMessage",
                        "questions": [{"title": "Follow-up?", "options": ["A", "B"]}]
                    }
                }
            })
            .into(),
        );
        handler.settle_pending_async_questions_through("task-1", watermark);
        assert!(!handler
            .has_pending_async_question(
                "task-1",
                &json!({"delivery":"async","itemId":"q-2","interactionScope":"turn-1"}),
            )
            .await
            .unwrap());
        assert!(handler
            .has_pending_async_question(
                "task-1",
                &json!({"delivery":"async","itemId":"q-after-watermark","interactionScope":"turn-1"}),
            )
            .await
            .unwrap());

        // Settling at the latest watermark settles all pending questions and resets the map in O(1).
        let latest_watermark = handler.current_async_question_seq("task-1");
        handler.settle_pending_async_questions_through("task-1", latest_watermark);
        assert!(!handler
            .has_pending_async_question(
                "task-1",
                &json!({"delivery":"async","itemId":"q-after-watermark","interactionScope":"turn-1"}),
            )
            .await
            .unwrap());
        assert_eq!(
            handler.store.read_task("task-1", |link| {
                link.runtime_handle["pendingAsyncQuestions"]["items"]
                    .as_object()
                    .map(serde_json::Map::len)
            }),
            Some(Some(0))
        );
    }
}
