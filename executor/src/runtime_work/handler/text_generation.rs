use super::tasks::indexed_codex_turn_id;
use super::*;

const MAX_STATELESS_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const SETTLING_LOCAL_TASK_PREDICTION_WAIT: Duration = Duration::from_secs(5);

// The owning installation supplies all routing and execution settings. A remote
// client can refresh only the stored cloud model's bearer and identity headers.
pub(super) fn app_prediction_request(
    source: &RuntimeTaskLink,
    payload: &Value,
) -> Result<ExecutionRequest, AppIpcError> {
    let mut request = runtime_model_request(source, &Value::Null)?;
    let config = &mut request.model_config;
    let supplied = &payload["modelConfig"];
    if config["wework_model_kind"] != "cloud" {
        return Ok(request);
    }
    let invalid = || AppIpcError::new("bad_request", "Prediction model identity changed");
    let selection = source
        .runtime_handle
        .get("modelSelection")
        .or_else(|| source.runtime_handle.get("model_selection"))
        .or_else(|| request.extra.get("modelSelection"))
        .or_else(|| request.extra.get("model_selection"))
        .ok_or_else(invalid)?;
    let options = &selection["options"];
    let owner = &options["weworkCloudModelResourceUserId"];
    let owner = owner
        .as_u64()
        .or_else(|| owner.as_str()?.parse().ok())
        .ok_or_else(invalid)?;
    let reference = cloud_text_model_reference(supplied).ok_or_else(invalid)?;
    if reference["name"] != config["model_id"]
        || reference["type"] != selection["modelType"]
        || reference["namespace"] != options["weworkCloudModelNamespace"]
        || reference["resource_user_id"] != owner
    {
        return Err(invalid());
    }
    config["api_key"] = Value::String(string_field(supplied, "api_key").ok_or_else(invalid)?);
    let mut headers = json!({});
    for key in [
        "X-Wegent-Model-Type",
        "X-Wegent-Model-Namespace",
        "X-Wegent-Model-User-Id",
    ] {
        headers[key] = supplied["default_headers"][key].clone();
    }
    headers["X-Wegent-Upstream-Header-wecode-executor"] = json!("codex");
    headers["X-Wegent-Upstream-Header-wecode-source"] = json!("wegent-local");
    if let Some(interface) = config.get("wework_model_interface") {
        headers["X-Wegent-Model-Interface"] = interface.clone();
    }
    config["default_headers"] = headers;
    Ok(request)
}

type TaskPredictionRegistry = Arc<Mutex<HashMap<String, HashSet<String>>>>;

struct TextGenerationGuard {
    requests: Arc<Mutex<HashMap<String, Option<oneshot::Sender<()>>>>>,
    task_id: String,
    prediction_task: Option<(TaskPredictionRegistry, String)>,
}

impl TextGenerationGuard {
    fn bind_prediction_task(&mut self, predictions: &TaskPredictionRegistry, local_task_id: &str) {
        if let Ok(mut map) = predictions.lock() {
            map.entry(local_task_id.to_owned())
                .or_default()
                .insert(self.task_id.clone());
            self.prediction_task = Some((predictions.clone(), local_task_id.to_owned()));
        }
    }
}

impl Drop for TextGenerationGuard {
    fn drop(&mut self) {
        if let Some((predictions, local_task_id)) = self.prediction_task.take() {
            if let Ok(mut map) = predictions.lock() {
                if let Some(entries) = map.get_mut(&local_task_id) {
                    entries.remove(&self.task_id);
                    if entries.is_empty() {
                        map.remove(&local_task_id);
                    }
                }
            }
        }
        if let Ok(mut requests) = self.requests.lock() {
            requests.remove(&self.task_id);
        }
    }
}

impl RuntimeWorkRpcHandler {
    fn register_text_generation(
        &self,
        task_id: String,
    ) -> Result<(TextGenerationGuard, oneshot::Receiver<()>), AppIpcError> {
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let mut active = self.active_text_generations.lock().map_err(|_| {
            AppIpcError::new("internal_error", "text generation registry unavailable")
        })?;
        if active.contains_key(&task_id) {
            return Err(AppIpcError::new(
                "generation_busy",
                "text generation already running",
            ));
        }
        active.insert(task_id.clone(), Some(cancel_tx));
        Ok((
            TextGenerationGuard {
                requests: self.active_text_generations.clone(),
                task_id,
                prediction_task: None,
            },
            cancel_rx,
        ))
    }

    pub(super) fn cancel_predictions_for_task(&self, local_task_id: &str) {
        let request_ids = self
            .active_task_predictions
            .lock()
            .ok()
            .and_then(|mut map| map.remove(local_task_id));
        let Some(request_ids) = request_ids else {
            return;
        };
        let senders: Vec<_> = self
            .active_text_generations
            .lock()
            .ok()
            .map(|mut active| {
                request_ids
                    .iter()
                    .filter_map(|id| active.get_mut(id).and_then(Option::take))
                    .collect()
            })
            .unwrap_or_default();
        for sender in senders {
            let _ = sender.send(());
        }
    }

    async fn wait_for_settling_local_task_for_prediction(
        &self,
        local_task_id: &str,
        cancellation: &mut oneshot::Receiver<()>,
    ) -> bool {
        let mut settled = match self.active_local_execution_settlement(local_task_id) {
            ActiveLocalExecutionSettlement::Inactive => return true,
            ActiveLocalExecutionSettlement::Running => return false,
            ActiveLocalExecutionSettlement::Settling(settled) => settled,
        };
        tokio::select! {
            biased;
            _ = cancellation => return false,
            _ = tokio::time::timeout(SETTLING_LOCAL_TASK_PREDICTION_WAIT, settled.changed()) => {}
        }
        !self.is_active_local_task(local_task_id)
    }

    pub(super) async fn predict_reply(&self, payload: Value) -> Result<Value, AppIpcError> {
        let request_id = string_field(&payload, "requestId")
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| AppIpcError::new("bad_request", "requestId is required"))?;
        let remote_app =
            request_id.starts_with(super::super::remote_task_access::APP_PREDICTION_PREFIX);
        let (_guard, cancellation) = {
            let (mut guard, cancellation) = self.register_text_generation(request_id)?;
            let task_id = runtime_task_id(&payload)
                .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
            self.require_device_task_address(
                &task_id,
                runtime_session_id_from_payload(&payload).as_deref(),
            )?;
            let local_task_id = self.canonical_local_task_id(&task_id);
            guard.bind_prediction_task(&self.active_task_predictions, &local_task_id);
            (guard, (local_task_id, cancellation))
        };
        let (local_task_id, mut cancellation) = cancellation;
        if !self
            .wait_for_settling_local_task_for_prediction(&local_task_id, &mut cancellation)
            .await
        {
            return Ok(json!({"suggestion": null}));
        }
        enum PredictionPlan {
            Codex {
                thread_id: String,
                expected_turn_id: Option<String>,
                request: Box<ExecutionRequest>,
                scoped: bool,
                raw_assistant_tail: String,
                task_kind: String,
            },
            Antigravity {
                source:
                    super::providers::antigravity::reply_prediction::AntigravityPredictionSource,
                raw_assistant_tail: String,
                task_kind: String,
            },
        }
        let style_guidance = self.effective_reply_prediction_style_guidance().await;
        let learning_enabled = style_guidance.is_some();
        let prediction = self.store.read_loaded_task(&local_task_id, |source| {
            let copy_learning_context = |source: &RuntimeTaskLink| {
                if learning_enabled {
                    (
                        super::reply_prediction_learning::copy_raw_assistant_tail_window(source),
                        super::reply_prediction_learning::infer_prediction_task_kind(source),
                    )
                } else {
                    (String::new(), String::new())
                }
            };
            if source.runtime == "acp" {
                return super::providers::antigravity::reply_prediction::extract_source(
                    source, &payload,
                )
                .map(|plan| {
                    let (raw_assistant_tail, task_kind) = copy_learning_context(source);
                    Ok(PredictionPlan::Antigravity {
                        source: plan,
                        raw_assistant_tail,
                        task_kind,
                    })
                });
            }
            // Prediction needs a persisted, idle Codex rollout. Missing links are
            // not discovered here because prediction does not create conversations.
            if source.status == "archived"
                || source.running
                // A shared Issue grants one turn, not a follow-up prediction.
                || source.runtime_handle["origin"]["type"] == "personal_issue_agent_run"
                || runtime_task_uses_ephemeral_codex_thread(source)
            {
                return None;
            }
            let thread_id = codex_thread_id_from_link(source)?;
            let expected_turn_id = match string_field(&payload, "latestTurnId") {
                Some(id) => Some(indexed_codex_turn_id(source, &id)?),
                None => None,
            };
            let scoped = super::group_model_turn::scoped(source)
                && super::super::util::stored_group_execution(&source.runtime_handle);
            let request = if scoped {
                // The fork uses the same personal model path as a direct reply.
                // It cannot reuse the dispatch grant or a client-selected endpoint.
                let mut request = runtime_event_request_from_link(source);
                super::group_model_turn::prepare_personal(source, &Value::Null, &mut request);
                Ok(request)
            } else if remote_app {
                app_prediction_request(source, &payload)
            } else {
                runtime_model_request(source, &payload)
            };
            let (raw_assistant_tail, task_kind) = copy_learning_context(source);
            Some(request.map(|request| PredictionPlan::Codex {
                thread_id,
                expected_turn_id,
                request: Box::new(request),
                scoped,
                raw_assistant_tail,
                task_kind,
            }))
        });
        let Some(prediction) = prediction.flatten() else {
            return Ok(json!({"suggestion": null}));
        };
        let style_prompt = style_guidance
            .as_ref()
            .map(|style| style.guidance.as_str())
            .filter(|text| !text.is_empty());
        let (thread_id, expected_turn_id, mut request, scoped, raw_assistant_tail, task_kind) =
            match prediction? {
                PredictionPlan::Antigravity {
                    source,
                    raw_assistant_tail,
                    task_kind,
                } => {
                    let expected_turn_id = source.expected_turn_id.clone();
                    self.require_device_task_address(
                        &local_task_id,
                        Some(&source.parent_session_id),
                    )?;
                    let response = self
                        .predict_antigravity_reply(source, style_prompt, cancellation)
                        .await?;
                    if let Some(style) = style_guidance {
                        if let Some(suggestion) = response["suggestion"].as_str() {
                            self.record_pending_reply_prediction(
                                &local_task_id,
                                expected_turn_id,
                                suggestion,
                                raw_assistant_tail,
                                task_kind,
                                style.profile_version,
                                style.sample_epoch,
                            );
                        }
                    }
                    return Ok(response);
                }
                PredictionPlan::Codex {
                    thread_id,
                    expected_turn_id,
                    request,
                    scoped,
                    raw_assistant_tail,
                    task_kind,
                } => (
                    thread_id,
                    expected_turn_id,
                    *request,
                    scoped,
                    raw_assistant_tail,
                    task_kind,
                ),
            };
        self.require_device_task_address(&local_task_id, Some(&thread_id))?;
        self.apply_backend_connection(&mut request);
        // Concurrent windows can request suggestions for the same source.
        // Only serialize scoped forks, never the parent send or another task.
        let gate = scoped.then(|| self.task_send_gate_for_canonical_id(&local_task_id));
        let _prediction = if let Some(gate) = &gate {
            Some(tokio::select! {
                biased;
                _ = &mut cancellation => return Ok(json!({"suggestion": null})),
                guard = gate.prediction.lock() => guard,
            })
        } else {
            None
        };
        let credentials = if scoped {
            if self.is_active_local_task(&local_task_id) {
                return Ok(json!({"suggestion": null}));
            }
            tokio::select! {
                biased;
                _ = &mut cancellation => return Ok(json!({"suggestion":null})),
                result = self.personal_model_credentials(&local_task_id, &mut request) =>
                    result.map_err(|e| AppIpcError::new("model_route_failed", e))?,
            }
        } else {
            None
        };
        let client = self
            .codex_app_server
            .for_request(&request)
            .map_err(|error| AppIpcError::new("model_transport_failed", error))?;
        let response = client
            .predict_reply(
                &thread_id,
                expected_turn_id.as_deref(),
                &request,
                credentials,
                style_prompt,
                cancellation,
            )
            .await
            .map_err(|error| AppIpcError::new("model_request_failed", error))?;
        if let Some(style) = style_guidance {
            if let Some(suggestion) = response["suggestion"].as_str() {
                self.record_pending_reply_prediction(
                    &local_task_id,
                    expected_turn_id,
                    suggestion,
                    raw_assistant_tail,
                    task_kind,
                    style.profile_version,
                    style.sample_epoch,
                );
            }
        }
        Ok(response)
    }

    pub(super) fn cancel_text_generation(&self, payload: Value) -> Result<Value, AppIpcError> {
        let task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let sender = self
            .active_text_generations
            .lock()
            .map_err(|_| {
                AppIpcError::new("internal_error", "text generation registry unavailable")
            })?
            .get_mut(&task_id)
            .and_then(Option::take);
        let cancelled = sender.is_some_and(|sender| sender.send(()).is_ok());
        Ok(json!({"success": true, "cancelled": cancelled}))
    }

    pub(super) async fn generate_text(&self, payload: Value) -> Result<Value, AppIpcError> {
        let request = execution_request(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "executionRequest is required"))?;
        self.generate_text_for_request(request, true)
            .await
            .map(|content| json!({"content": content}))
    }

    pub(super) async fn generate_text_for_request(
        &self,
        mut request: ExecutionRequest,
        emit_deltas: bool,
    ) -> Result<String, AppIpcError> {
        let local_task_id = request.task_id.clone();
        let (_guard, mut cancel_rx) = self.register_text_generation(local_task_id.clone())?;
        let reference = cloud_text_model_reference(&request.model_config);
        let schema = request.extra.get("output_schema");
        if let Some(upstream) =
            self.text_generation_upstream(&request.model_config, reference.as_ref())?
        {
            let mut offset = 0;
            let on_delta = |delta: &str| {
                if !emit_deltas {
                    return;
                }
                super::super::events::emit_shell_response_event(
                    &self.event_tx,
                    &self.device_id,
                    "text",
                    "response.output_text.delta",
                    &local_task_id,
                    &request,
                    json!({"type": "response.output_text.delta", "delta": delta, "offset": offset}),
                );
                offset += delta.len();
            };
            return tokio::select! {
                _ = &mut cancel_rx => Err(AppIpcError::new("model_request_incomplete", "Text generation cancelled")),
                result = local_model_proxy::generate_text(
                    &upstream,
                    &request.prompt,
                    &request.system_prompt,
                    schema,
                    Duration::from_secs(60),
                    on_delta,
                ) => result
                    .map_err(|error| AppIpcError::new(error.code(), error.to_string())),
            };
        }
        if let Some(reference) = reference.filter(|_| schema.is_none()) {
            return tokio::select! {
                _ = &mut cancel_rx => Err(AppIpcError::new("model_request_incomplete", "Text generation cancelled")),
                result = self.complete_cloud_text(
                    reference,
                    &request.system_prompt,
                    &request.prompt,
                    "wework-text-generation",
                    Duration::from_secs(60),
                ) => result,
            };
        }
        if matches!(
            request.model_config["wework_model_kind"].as_str(),
            Some("cloud" | "model-interface")
        ) {
            return Err(AppIpcError::new(
                "unsupported_model_protocol",
                "The selected model cannot generate text through its configured API",
            ));
        }
        request.use_ephemeral_codex_thread();
        let stream_request = request.clone();
        let (notification_tx, mut notification_rx) = mpsc::unbounded_channel::<CodexNotification>();
        let mut turn_future = Box::pin(self.codex_app_server.run_turn_with_cancel(
            request,
            CodexAppServerTurnOptions {
                notifications: emit_deltas.then_some(notification_tx),
                cancellation: Some(cancel_rx),
                ..CodexAppServerTurnOptions::default()
            },
        ));
        let mut mapper = CodexNotificationEventMapper::default();
        let result = loop {
            tokio::select! {
                result = &mut turn_future => break result,
                message = notification_rx.recv() => {
                    let Some(message) = message else { break turn_future.await; };
                    mapper.map(&self.event_tx, &self.device_id, &local_task_id, &stream_request, message.into_value());
                }
            }
        };
        while let Ok(message) = notification_rx.try_recv() {
            mapper.map(
                &self.event_tx,
                &self.device_id,
                &local_task_id,
                &stream_request,
                message.into_value(),
            );
        }
        match result
            .map_err(|error| AppIpcError::new("model_transport_failed", error))?
            .outcome
        {
            ExecutionOutcome::Completed { content } => Ok(content),
            ExecutionOutcome::Failed { message } => {
                Err(AppIpcError::new("model_request_failed", message))
            }
            outcome => Err(AppIpcError::new(
                "model_request_incomplete",
                format!("text generation did not complete: {outcome:?}"),
            )),
        }
    }

    pub(super) fn text_generation_upstream(
        &self,
        config: &Value,
        cloud_reference: Option<&Value>,
    ) -> Result<Option<local_model_proxy::LocalModelProxyUpstream>, AppIpcError> {
        let Some(format @ ("openai-responses" | "openai-chat-completions" | "anthropic-messages")) =
            config["upstream_api_format"].as_str()
        else {
            return Ok(None);
        };
        let cloud_config;
        let model_config = if let Some(reference) = cloud_reference {
            let connection = self.require_runtime_connection()?;
            let endpoint = crate::agents::runtime_capabilities::api_url(
                &connection.backend_url,
                "/api/runtime-work/llm-responses-proxy/responses",
            )
            .map_err(|error| AppIpcError::new("invalid_configuration", error))?;
            cloud_config = json!({
                "base_url": endpoint,
                "request_url": endpoint,
                "api_key": connection.auth_token,
                "upstream_api_format": format,
                "model_id": reference["name"],
                "max_output_tokens": config["max_output_tokens"],
                "default_headers": {
                    "X-Wegent-Model-Type": reference["type"],
                    "X-Wegent-Model-Namespace": reference["namespace"],
                    "X-Wegent-Model-User-Id": reference["resource_user_id"].to_string(),
                },
            });
            &cloud_config
        } else if config["wework_model_kind"] == "model-interface" {
            config
        } else {
            return Ok(None);
        };
        local_model_proxy::upstream_from_model_config(model_config)
            .map_err(|error| AppIpcError::new("invalid_configuration", error))
    }

    /// A stateless Backend model request has no native Harness process or tool access.
    pub(super) async fn complete_cloud_text(
        &self,
        model_ref: Value,
        instructions: &str,
        input: &Value,
        source: &'static str,
        timeout: Duration,
    ) -> Result<String, AppIpcError> {
        let connection = self.require_runtime_connection()?;
        let url = crate::agents::runtime_capabilities::api_url(
            &connection.backend_url,
            "/api/model-runtime/responses",
        )
        .map_err(|error| AppIpcError::new("invalid_configuration", error))?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| {
                AppIpcError::new(
                    "invalid_configuration",
                    "Cannot configure the model connection",
                )
            })?;
        let mut response = client
            .post(url)
            .bearer_auth(&connection.auth_token)
            .timeout(timeout)
            .json(&json!({
                "model": model_ref["name"],
                "model_ref": model_ref,
                "instructions": instructions,
                "input": input,
                "stream": false,
                "tools": [],
                "metadata": {"source": source},
            }))
            .send()
            .await
            .map_err(text_transport_error)?;
        if !response.status().is_success() {
            return Err(AppIpcError::new(
                "model_request_failed",
                format!(
                    "Text generation failed (HTTP {})",
                    response.status().as_u16()
                ),
            ));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(text_transport_error)? {
            if chunk.len() > MAX_STATELESS_RESPONSE_BYTES - body.len() {
                return Err(AppIpcError::new(
                    "invalid_model_output",
                    "Model response is too large",
                ));
            }
            body.extend_from_slice(&chunk);
        }
        #[derive(serde::Deserialize)]
        struct TextResponse {
            output_text: String,
        }
        serde_json::from_slice::<TextResponse>(&body)
            .map(|value| value.output_text)
            .map_err(|_| AppIpcError::new("model_request_incomplete", "Model response has no text"))
    }
}

fn text_transport_error(error: reqwest::Error) -> AppIpcError {
    if error.is_timeout() {
        AppIpcError::new("model_request_timeout", "Text generation timed out")
    } else {
        AppIpcError::new("model_request_failed", "Could not reach the selected model")
    }
}

pub(super) fn cloud_text_model_reference(model_config: &Value) -> Option<Value> {
    let headers = &model_config["default_headers"];
    let model_type = headers["X-Wegent-Model-Type"].as_str()?;
    if !matches!(model_type, "public" | "user" | "group") {
        return None;
    }
    let name = string_field(model_config, "model_id")?;
    let namespace = string_field(headers, "X-Wegent-Model-Namespace")?;
    let owner_id = headers["X-Wegent-Model-User-Id"]
        .as_str()?
        .parse::<u64>()
        .ok()?;
    Some(json!({"name":name,"type":model_type,"namespace":namespace,"resource_user_id":owner_id}))
}
