// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl<T, R> LocalBackendRunner<T, R>
where
    T: LocalBackendTransport,
    R: TaskRunner,
{
    pub(super) fn plugin_auth_changed_handler(&self) -> EventHandler {
        let connected = self.connection_status.clone();
        Arc::new(move |payload| {
            let connected = connected.clone();
            Box::pin(async move {
                if connected.load(Ordering::Acquire) {
                    if let Some(id) = payload["installed_plugin_id"].as_u64().filter(|id| *id > 0) {
                        crate::plugin_account_auth::broker::request_reconcile(Some(id));
                    }
                }
                None
            })
        })
    }

    pub(super) fn plugin_auth_source_resync_handler(&self) -> EventHandler {
        let connected = self.connection_status.clone();
        Arc::new(move |payload| {
            let connected = connected.clone();
            Box::pin(async move {
                if connected.load(Ordering::Acquire) {
                    crate::plugin_account_auth::broker::request_source_recovery(payload);
                }
                None
            })
        })
    }

    pub(super) fn connection_closed_handler(&self) -> ConnectionClosedHandler {
        let connection_status = Arc::clone(&self.connection_status);
        let connection_epoch = Arc::clone(&self.connection_epoch);
        let device_route_id = Arc::clone(&self.device_route_id);
        let registered_device = Arc::clone(&self.registered_device);
        let pending_registration = Arc::clone(&self.plugin_reconcile_pending_registration);
        let reconcile_task = Arc::clone(&self.plugin_reconcile_task);
        Arc::new(move || {
            {
                let mut epoch = connection_epoch.lock().expect("connection epoch lock");
                *epoch = epoch.wrapping_add(1);
                connection_status.store(false, Ordering::Release);
                if let Ok(mut route_id) = device_route_id.lock() {
                    *route_id = None;
                }
                if let Ok(mut registration) = registered_device.lock() {
                    *registration = None;
                }
                if let Ok(mut pending) = pending_registration.lock() {
                    *pending = None;
                }
                if let Some(task) = reconcile_task
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .as_ref()
                {
                    // Retain the handle so reconnect can join its cancellation
                    // before admitting the next registration's sequence.
                    task.abort();
                }
            }
            write_executor_log_line("local backend connection closed; reconnect requested");
        })
    }

    pub(super) fn task_handler(&self) -> EventHandler {
        let runner = self.runner.clone();
        let config = Arc::clone(&self.client.config);
        let connection_snapshot = Arc::clone(&self.connection_snapshot);
        Arc::new(move |payload| {
            let runner = runner.clone();
            let config = Arc::clone(&config);
            let connection_snapshot = Arc::clone(&connection_snapshot);
            Box::pin(async move {
                write_executor_log_line(&format_executor_log(
                    "task:execute received",
                    &[(
                        "payload_keys",
                        payload
                            .as_object()
                            .map(|object| object.len().to_string())
                            .unwrap_or_else(|| "non-object".to_owned()),
                    )],
                ));
                let Ok(mut request) = serde_json::from_value::<ExecutionRequest>(payload) else {
                    write_executor_log_line(
                        "task:execute parse failed (unsupported execution request shape)",
                    );
                    return None;
                };
                write_executor_log_line(&format_executor_log(
                    "task:execute parsed",
                    &[
                        ("task_id", request.task_id.clone()),
                        (
                            "shell",
                            request
                                .resolved_shell_type()
                                .unwrap_or_else(|| "none".to_owned()),
                        ),
                        ("cwd", request.cwd().unwrap_or("<missing>").to_owned()),
                    ],
                ));
                let Some(config) = task_config_from_snapshot(&config, &connection_snapshot) else {
                    write_executor_log_line("task:execute ignored for stale backend connection");
                    return None;
                };
                normalize_local_task_request(&mut request, &config);
                if parse_attempt(request.extra.get("execution_attempt_id")).is_err() {
                    write_executor_log_line("task:execute ignored for malformed attempt identity");
                    return None;
                }
                let result = runner.submit(request).await;
                write_executor_log_line(&format_executor_log(
                    "task:execute submit result",
                    &[
                        ("status", format!("{:?}", result.status)),
                        ("message", result.message.unwrap_or_default()),
                    ],
                ));
                None
            })
        })
    }

    pub(super) fn cancel_handler(&self) -> EventHandler {
        let task_controller = self.task_controller.clone();
        let config = self.client.config.clone();
        let snapshot = self.connection_snapshot.clone();
        Arc::new(move |payload| {
            let task_controller = task_controller.clone();
            let config = config.clone();
            let snapshot = snapshot.clone();
            Box::pin(async move {
                task_config_from_snapshot(&config, &snapshot)?;
                let task_id = id_field(&payload, "task_id")?;
                let attempt = parse_attempt(payload.get("execution_attempt_id")).ok()?;
                let subtask_id = match payload.get("subtask_id") {
                    None | Some(Value::Null) if attempt.is_none() => None,
                    Some(value) => Some(tasks::platform_command_id(
                        &id_value_string(value)?,
                        attempt,
                    )),
                    None => return None,
                };
                if let Some(controller) = task_controller {
                    let _ = controller.cancel_task(task_id, subtask_id).await;
                }
                None
            })
        })
    }

    pub(super) fn close_session_handler(&self) -> EventHandler {
        let task_controller = self.task_controller.clone();
        let client = self.client.clone();
        let snapshot = self.connection_snapshot.clone();
        Arc::new(move |payload| {
            let task_controller = task_controller.clone();
            let client = client.clone();
            let snapshot = snapshot.clone();
            Box::pin(async move {
                task_config_from_snapshot(&client.config, &snapshot)?;
                let Some(task_id) = id_field(&payload, "task_id") else {
                    return Some(json!({"success": false, "error": "task_id is required"}));
                };
                if payload["require_close_confirmation"] == true {
                    if payload["project_task_close"] == true {
                        use wegent_execution_contracts::ipc::PlatformStopResult;
                        let result = match task_controller {
                            Some(controller) => {
                                controller.close_project_task_session(task_id).await
                            }
                            None => PlatformStopResult::Failed,
                        };
                        let closed = matches!(&result, PlatformStopResult::Closed);
                        return Some(json!({
                            "success": closed,
                            "closed": closed,
                            "queued": matches!(&result, PlatformStopResult::Queued),
                        }));
                    }
                    let closed = match task_controller {
                        Some(controller) => controller.close_task_session(task_id).await,
                        None => false,
                    };
                    return Some(json!({"success": closed, "closed": closed}));
                }
                if let Some(controller) = task_controller {
                    let _ = controller.close_task_session(task_id).await;
                }
                let _ = client.send_heartbeat(client.config.heartbeat_timeout).await;
                Some(json!({"success": true}))
            })
        })
    }

    pub(super) fn device_command_handler(&self) -> EventHandler {
        let pages = Arc::new(crate::local::git_commands::file_pages::FilePages::default());
        let command_handler = Arc::clone(&self.command_handler);
        Arc::new(move |payload| {
            let pages = Arc::clone(&pages);
            let command_handler = Arc::clone(&command_handler);
            Box::pin(async move {
                if let Some(command_key) = payload.get("command_key").and_then(Value::as_str) {
                    if crate::local::git_commands::review::supports(command_key)
                        && matches!(payload["args"][0].as_str(), Some("summary" | "file"))
                    {
                        let args = payload["args"].as_array().and_then(|values| {
                            values
                                .iter()
                                .map(|v| v.as_str().map(str::to_owned))
                                .collect::<Option<Vec<_>>>()
                        });
                        let (Some(args), Some(path)) = (args, payload["cwd"].as_str()) else {
                            return Some(
                                json!({"success":false,"error":"Invalid Git review arguments or workspace"}),
                            );
                        };
                        return Some(
                            pages
                                .read(path.into(), path, None, command_key, &args)
                                .await,
                        );
                    }
                    if command_key == "task_artifact" {
                        return Some(json!(crate::artifact_workspace::command(payload).await));
                    }
                    if command_key == "ls_skills" {
                        return Some(json!(
                            crate::local::local_skills::list_local_skills_in(
                                crate::agents::wework_codex_home(),
                            )
                            .await
                        ));
                    }
                    if command_key == "git_clone" {
                        let args = payload["args"]
                            .as_array()
                            .map(|args| {
                                args.iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect::<Vec<_>>()
                            })
                            .unwrap_or_default();
                        let request = CommandRequest::from_value(payload);
                        let result = crate::local::git_access::execute_clone(
                            &args,
                            request.cwd.as_deref().map(std::path::Path::new),
                            &request.env,
                            request.timeout_seconds,
                            request.max_output_bytes,
                        )
                        .await;
                        return Some(json!(result));
                    }
                    if command_key == "environment_prepare" {
                        let args = payload
                            .get("args")
                            .and_then(Value::as_array)
                            .map(|items| {
                                items
                                    .iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect::<Vec<_>>()
                            })
                            .unwrap_or_default();
                        let timeout_seconds = payload
                            .get("timeout_seconds")
                            .and_then(Value::as_f64)
                            .unwrap_or(60.0);
                        let result = execute_environment_prepare(&args, timeout_seconds).await;
                        return Some(serde_json::to_value(result).unwrap_or_else(
                            |error| json!({"success": false, "error": error.to_string()}),
                        ));
                    }
                    if is_workspace_file_command(command_key) {
                        let path = payload
                            .get("cwd")
                            .or_else(|| payload.get("path"))
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        let args = payload
                            .get("args")
                            .and_then(Value::as_array)
                            .map(|items| {
                                items
                                    .iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect()
                            })
                            .unwrap_or_default();
                        let result = execute_workspace_file_command(command_key, path, args).await;
                        return Some(serde_json::to_value(result).unwrap_or_else(
                            |error| json!({"success": false, "error": error.to_string()}),
                        ));
                    }
                }
                let result = command_handler
                    .handle_execute_command(CommandRequest::from_value(payload))
                    .await;
                Some(serde_json::to_value(result).unwrap_or_else(|error| {
                    json!({
                        "success": false,
                        "exit_code": null,
                        "stdout": "",
                        "stderr": "",
                        "duration": 0.0,
                        "timed_out": false,
                        "error": error.to_string(),
                    })
                }))
            })
        })
    }

    pub(super) fn runtime_rpc_handler(&self) -> EventHandler {
        let runtime_work_handler = self.runtime_work_handler.clone();
        let config = self.client.config.clone();
        let connection_snapshot = Arc::clone(&self.connection_snapshot);
        let remote_task_access = self.client.remote_task_access.clone();
        Arc::new(move |payload| {
            let runtime_work_handler = runtime_work_handler.clone();
            let config = config.clone();
            let connection_snapshot = Arc::clone(&connection_snapshot);
            let remote_task_access = remote_task_access.clone();
            Box::pin(async move {
                let method = payload
                    .get("method")
                    .and_then(Value::as_str)
                    .unwrap_or("<missing>")
                    .to_owned();
                if method.starts_with("runtime.runner.acp_provider.") {
                    return Some(runtime_error_response(AppIpcError::new(
                        "forbidden",
                        "ACP provider configuration is available only on the local device",
                    )));
                }
                if matches!(
                    method.as_str(),
                    "runtime.tasks.transcript.portable_turn"
                        | "runtime.tasks.transcript.enrollment"
                        | "runtime.tasks.create_personal_scoped"
                ) {
                    return Some(runtime_error_response(AppIpcError::new(
                        "forbidden",
                        "Portable transcript turns are available only on the local device",
                    )));
                }
                // Wait before authorizing so queued reads see the latest consent.
                let Ok(encoder) = SocketResponseEncoder::acquire(&method).await else {
                    return Some(runtime_error_response(AppIpcError::new(
                        "plugin_image_read_failed",
                        "Plugin image is unavailable",
                    )));
                };
                let mut payload = payload;
                if config.device_type == "app" {
                    if let Err(error) = remote_task_access.authorize_request(&method, &mut payload)
                    {
                        return Some(runtime_error_response(error));
                    }
                }
                let transfer = (method == "runtime.tasks.list"
                    && payload["payload"]["taskListProtocolVersion"] == 1)
                    .then(super::socket_transport::inbound_task_lists)
                    .flatten();
                if let (Some(store), Some(cursor)) = (
                    transfer.as_ref(),
                    payload["payload"].get("taskListTransfer"),
                ) {
                    return Some(store.resume(cursor));
                }
                let request_id = payload
                    .get("request_id")
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or("-")
                    .to_owned();
                write_executor_log_line(&format_executor_log(
                    "runtime:rpc received",
                    &[
                        ("request_id", request_id.clone()),
                        ("method", method.clone()),
                    ],
                ));
                let response = if let Some(handler) = runtime_work_handler {
                    let role_result = method == "runtime.stand_in.role_task.result_ready";
                    let control = payload["personalRuntimeControl"] == true
                        && (matches!(
                            method.as_str(),
                            "runtime.tasks.create" | "runtime.tasks.create_from_intent"
                        ) || (method == "runtime.tasks.send"
                            && payload.get("personalRuntimeContinuationUserId").is_some()));
                    let compiled = payload.get("compiledContinuation").is_some();
                    let result = if method == "runtime.plugin.active" {
                        let active = super::socket_transport::inbound_socket_binding().is_some()
                            && crate::plugin_account_auth::broker::runtime::active(
                                &payload["payload"],
                            )
                            .unwrap_or(false);
                        Ok(serde_json::json!({"active":active}))
                    } else if role_result
                        || method == "runtime.a2a.turn"
                        || method == "runtime.codex.auth.replace"
                        || control
                        || compiled
                        || payload.get("modelBinding").is_some()
                    {
                        let binding =
                            super::socket_transport::inbound_socket_binding().filter(|_| {
                                !role_result
                                    || payload["appTaskAccessScope"] == "stand-in-role-result-ready"
                            });
                        match binding {
                            Some(socket) => {
                                let backend_url = config.backend_url.clone();
                                let check_a2a_access =
                                    method == "runtime.a2a.turn" && config.device_type == "app";
                                let commit: wegent_execution_contracts::ipc::SocketCommit =
                                    Arc::new(move |action| {
                                        if check_a2a_access && !remote_task_access.enabled() {
                                            return false;
                                        }
                                        let Ok(snapshot) = connection_snapshot.lock() else {
                                            return false;
                                        };
                                        snapshot.as_ref().is_some_and(|current| {
                                            current.backend_url == config.backend_url
                                                && super::config::normalize_token(
                                                    &current.auth_token,
                                                ) == config.auth_token
                                                && config.authenticated_user_id.is_none_or(
                                                    |owner| {
                                                        current.authenticated_user_id == Some(owner)
                                                    },
                                                )
                                                && socket(action)
                                        })
                                    });
                                if method == "runtime.codex.auth.replace" {
                                    handler.handle_socket_codex_auth(payload, commit).await
                                } else {
                                    let binding = Arc::new(move || commit(&mut || {}));
                                    if role_result {
                                        handler.handle_socket_role_result_ready(
                                            payload["payload"].clone(),
                                            binding,
                                        )
                                    } else {
                                        handler
                                            .handle_socket_runtime_rpc(
                                                payload,
                                                backend_url,
                                                binding,
                                            )
                                            .await
                                    }
                                }
                            }
                            None => Err(AppIpcError::new(
                                "permission_denied",
                                "A current device connection is required",
                            )),
                        }
                    } else {
                        handler.handle_runtime_rpc(payload).await
                    };
                    result.unwrap_or_else(runtime_error_response)
                } else {
                    runtime_error_response(AppIpcError::new(
                        "runtime_unavailable",
                        "Runtime work handler is not available",
                    ))
                };
                // Successful RPC methods may return an accepted/status projection.
                let logical_success = response
                    .get("success")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let logical_error = response.get("error").cloned();
                let logical_error_code = response.get("code").cloned();
                let response = encoder.encode(response, transfer.as_ref()).await;
                write_executor_log_line(&format_executor_log(
                    "runtime:rpc responded",
                    &[
                        ("request_id", request_id),
                        ("method", method.clone()),
                        (
                            "ok",
                            response
                                .get("success")
                                .and_then(Value::as_bool)
                                .unwrap_or(logical_success)
                                .to_string(),
                        ),
                        (
                            "error_code",
                            logical_error_code
                                .as_ref()
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_owned(),
                        ),
                        (
                            "error",
                            response
                                .get("error")
                                .or(logical_error.as_ref())
                                .map(|v| v.to_string())
                                .unwrap_or_default(),
                        ),
                    ],
                ));
                Some(response)
            })
        })
    }

    pub(super) fn runtime_tasks_available_handler(&self) -> EventHandler {
        let client = self.client.clone();
        let runtime_work_handler = self.runtime_work_handler.clone();
        let runtime_pull_lock = Arc::clone(&self.runtime_pull_lock);
        let runtime_pull_pending = Arc::clone(&self.runtime_pull_pending);
        Arc::new(move |_| {
            let client = client.clone();
            let runtime_work_handler = runtime_work_handler.clone();
            let runtime_pull_lock = Arc::clone(&runtime_pull_lock);
            let runtime_pull_pending = Arc::clone(&runtime_pull_pending);
            Box::pin(async move {
                if let Some(handler) = runtime_work_handler {
                    schedule_runtime_work_poll(
                        client,
                        handler,
                        runtime_pull_lock,
                        runtime_pull_pending,
                    );
                }
                Some(json!({"success": true}))
            })
        })
    }

    pub(super) fn capability_sync_handler(&self) -> EventHandler {
        let capability_sync_handler = self.capability_sync_handler.clone();
        let config = self.client.config.clone();
        let connector_sync_trigger = Arc::clone(&self.connector_sync_trigger);
        let verified_scope = Arc::clone(&self.verified_capability_scope);
        let bound_scope = Arc::new(OnceCell::new());
        Arc::new(move |payload| {
            let capability_sync_handler = capability_sync_handler.clone();
            let config = config.clone();
            let connector_sync_trigger = Arc::clone(&connector_sync_trigger);
            let verified_scope = verified_scope.clone();
            let bound_scope = bound_scope.clone();
            Box::pin(async move {
                let started_at = Instant::now();
                write_executor_log_line(&format_executor_log(
                    "device capability sync started",
                    &[(
                        "mode",
                        payload
                            .get("mode")
                            .and_then(Value::as_str)
                            .unwrap_or("merge")
                            .to_owned(),
                    )],
                ));
                let response = match capability_sync_handler {
                    Some(handler) => {
                        let binding = bound_scope
                            .get_or_try_init(|| async {
                                let scope =
                                    capability::verified_capability_scope(&verified_scope, &config)
                                        .await?;
                                handler.bind_account_scope(&scope.backend_url, scope.user_id)
                            })
                            .await;
                        match binding {
                            Ok(_) => handler.handle_sync_capabilities(payload).await,
                            Err(error) => json!({"success":false,"error":error}),
                        }
                    }
                    None => json!({
                        "success": false,
                        "error": "Capability sync handler is not available",
                    }),
                };
                if response.get("success").and_then(Value::as_bool) == Some(true) {
                    connector_sync_trigger.notify_one();
                }
                log_capability_sync_items(&response, "skills", "skill");
                log_capability_sync_items(&response, "plugins", "plugin");
                write_executor_log_line(&format_executor_log(
                    "device capability sync finished",
                    &[
                        ("elapsed_ms", started_at.elapsed().as_millis().to_string()),
                        (
                            "ok",
                            response
                                .get("success")
                                .and_then(Value::as_bool)
                                .unwrap_or(false)
                                .to_string(),
                        ),
                        (
                            "error",
                            response
                                .get("error")
                                .map(Value::to_string)
                                .unwrap_or_default(),
                        ),
                    ],
                ));
                Some(response)
            })
        })
    }

    pub(super) fn session_start_handler(&self, session_type: SessionType) -> EventHandler {
        let session_handler = self.session_handler.clone();
        Arc::new(move |payload| {
            let session_handler = session_handler.clone();
            Box::pin(async move {
                let Some(handler) = session_handler else {
                    return Some(json!({
                        "success": false,
                        "error": "Session handler is not available",
                    }));
                };
                let request = match session_start_request(payload, session_type) {
                    Ok(request) => request,
                    Err(error) => return Some(json!({"success": false, "error": error})),
                };
                let result = handler
                    .lock()
                    .expect("session handler lock")
                    .handle_start_session(request);
                Some(session_result_payload(result))
            })
        })
    }

    pub(super) fn terminal_input_handler(&self) -> EventHandler {
        let session_handler = self.session_handler.clone();
        Arc::new(move |payload| {
            let session_handler = session_handler.clone();
            Box::pin(async move {
                let Some(handler) = session_handler else {
                    return Some(
                        json!({"success": false, "error": "Session handler is not available"}),
                    );
                };
                let Some(session_id) = value_string(payload.get("session_id")) else {
                    return Some(json!({"success": false, "error": "session_id is required"}));
                };
                let consumer_id = value_string(payload.get("consumer_id"));
                let Some(data) = payload
                    .get("data")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                else {
                    return Some(json!({"success": false, "error": "data is required"}));
                };
                let result = handler
                    .lock()
                    .expect("session handler lock")
                    .handle_terminal_input(&session_id, consumer_id.as_deref(), &data);
                Some(session_result_payload(result))
            })
        })
    }

    pub(super) fn terminal_attach_handler(&self) -> EventHandler {
        let session_handler = self.session_handler.clone();
        Arc::new(move |payload| {
            let session_handler = session_handler.clone();
            Box::pin(async move {
                let Some(handler) = session_handler else {
                    return Some(
                        json!({"success": false, "error": "Session handler is not available"}),
                    );
                };
                let Some(session_id) = value_string(payload.get("session_id")) else {
                    return Some(json!({"success": false, "error": "session_id is required"}));
                };
                let protocol_version = match payload.get("protocol_version") {
                    None => 1,
                    Some(version) => match version.as_u64() {
                        Some(version @ (1 | 2)) => version,
                        _ => {
                            return Some(
                                json!({"success": false, "error": "protocol_version must be 1 or 2"}),
                            );
                        }
                    },
                };
                let browser_socket_id = value_string(payload.get("browser_socket_id"));
                if protocol_version == 1 {
                    let result = handler
                        .lock()
                        .expect("session handler lock")
                        .handle_legacy_terminal_attach_with_browser_socket(
                            &session_id,
                            browser_socket_id.as_deref(),
                        );
                    return Some(terminal_attach_result_payload(result, 1));
                }
                let Some(consumer_id) = value_string(payload.get("consumer_id")) else {
                    return Some(json!({"success": false, "error": "consumer_id is required"}));
                };
                let last_acked_sequence = match non_negative_u64(payload.get("last_acked_sequence"))
                {
                    Ok(sequence) => sequence,
                    Err(error) => return Some(json!({"success": false, "error": error})),
                };
                let result = handler
                    .lock()
                    .expect("session handler lock")
                    .handle_terminal_attach_with_browser_socket(
                        &session_id,
                        &consumer_id,
                        last_acked_sequence,
                        browser_socket_id.as_deref(),
                    );
                Some(terminal_attach_result_payload(result, 2))
            })
        })
    }

    pub(super) fn terminal_ack_handler(&self) -> EventHandler {
        let session_handler = self.session_handler.clone();
        Arc::new(move |payload| {
            let session_handler = session_handler.clone();
            Box::pin(async move {
                let Some(handler) = session_handler else {
                    return Some(
                        json!({"success": false, "error": "Session handler is not available"}),
                    );
                };
                let Some(session_id) = value_string(payload.get("session_id")) else {
                    return Some(json!({"success": false, "error": "session_id is required"}));
                };
                let Some(consumer_id) = value_string(payload.get("consumer_id")) else {
                    return Some(json!({"success": false, "error": "consumer_id is required"}));
                };
                let sequence = match positive_u64(payload.get("sequence")) {
                    Ok(sequence) => sequence,
                    Err(error) => return Some(json!({"success": false, "error": error})),
                };
                let result = handler
                    .lock()
                    .expect("session handler lock")
                    .handle_terminal_ack(&session_id, &consumer_id, sequence);
                Some(session_result_payload(result))
            })
        })
    }

    pub(super) fn terminal_resize_handler(&self) -> EventHandler {
        let session_handler = self.session_handler.clone();
        Arc::new(move |payload| {
            let session_handler = session_handler.clone();
            Box::pin(async move {
                let Some(handler) = session_handler else {
                    return Some(
                        json!({"success": false, "error": "Session handler is not available"}),
                    );
                };
                let Some(session_id) = value_string(payload.get("session_id")) else {
                    return Some(json!({"success": false, "error": "session_id is required"}));
                };
                let consumer_id = value_string(payload.get("consumer_id"));
                let rows = value_u16(payload.get("rows")).unwrap_or(24);
                let cols = value_u16(payload.get("cols")).unwrap_or(80);
                let result = handler
                    .lock()
                    .expect("session handler lock")
                    .handle_terminal_resize(&session_id, consumer_id.as_deref(), rows, cols);
                Some(session_result_payload(result))
            })
        })
    }

    pub(super) fn terminal_close_handler(&self) -> EventHandler {
        let session_handler = self.session_handler.clone();
        Arc::new(move |payload| {
            let session_handler = session_handler.clone();
            Box::pin(async move {
                let Some(handler) = session_handler else {
                    return Some(
                        json!({"success": false, "error": "Session handler is not available"}),
                    );
                };
                let Some(session_id) = value_string(payload.get("session_id")) else {
                    return Some(json!({"success": false, "error": "session_id is required"}));
                };
                let consumer_id = value_string(payload.get("consumer_id"));
                let result = handler
                    .lock()
                    .expect("session handler lock")
                    .handle_terminal_close(&session_id, consumer_id.as_deref());
                Some(session_result_payload(result))
            })
        })
    }

    pub(super) fn upgrade_handler(&self) -> EventHandler {
        let upgrade_handler = self.upgrade_handler.clone().or_else(|| {
            self.upgrade_service.as_ref().map(|service| {
                Arc::new(LocalDeviceUpgradeHandler::with_service_arc(
                    self.client.clone(),
                    self.task_controller.clone(),
                    self.client.config.update.clone(),
                    Arc::clone(service),
                )) as Arc<dyn DeviceUpgradeHandler>
            })
        });
        Arc::new(move |payload| {
            let upgrade_handler = upgrade_handler.clone();
            Box::pin(async move {
                let Some(handler) = upgrade_handler else {
                    return Some(json!({
                        "success": false,
                        "error": "Upgrade handler is not available",
                    }));
                };
                Some(handler.handle_upgrade(payload).await)
            })
        })
    }

    pub(super) fn extension_handler(&self) -> EventHandler {
        let extension_handler = self.extension_handler.clone();
        Arc::new(move |payload| {
            let extension_handler = extension_handler.clone();
            Box::pin(async move {
                let Some(handler) = extension_handler else {
                    return Some(json!({
                        "success": false,
                        "message": "Extension handler is not available",
                    }));
                };
                Some(handler.handle_run_extension(payload).await)
            })
        })
    }
}

fn parse_attempt(value: Option<&Value>) -> Result<Option<&str>, ()> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id)) if !id.is_empty() && id.trim() == id => Ok(Some(id.as_str())),
        _ => Err(()),
    }
}

pub(super) fn matches_task_connection(
    config: &LocalBackendConfig,
    connection: &ConnectionConfig,
) -> bool {
    connection.backend_url == config.backend_url
        && connection.socket_url == config.socket_url
        && super::config::normalize_token(&connection.auth_token) == config.auth_token
}

fn task_config_from_snapshot(
    config: &LocalBackendConfig,
    snapshot: &Mutex<Option<ConnectionConfig>>,
) -> Option<LocalBackendConfig> {
    let connection = snapshot
        .lock()
        .expect("backend connection snapshot lock")
        .clone()?;
    if !matches_task_connection(config, &connection) {
        return None;
    }
    let mut config = config.clone();
    config.runtime_auth_token = super::config::normalize_token(&connection.runtime_auth_token);
    Some(config)
}

pub(super) fn log_capability_sync_items(response: &Value, field: &str, capability_type: &str) {
    let Some(items) = response.get(field).and_then(Value::as_array) else {
        return;
    };
    for item in items {
        let status = item
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let fields = [
            ("type", capability_type.to_owned()),
            (
                "id",
                item.get("id").map(Value::to_string).unwrap_or_default(),
            ),
            (
                "name",
                item.get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            ),
            ("status", status.to_owned()),
            (
                "stage",
                item.get("stage")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            ),
            (
                "error_code",
                item.get("error_code")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            ),
            (
                "error",
                item.get("error")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            ),
        ];
        if status == "failed" || status == "error" {
            write_executor_error_line(&format_executor_log(
                "device capability sync item failed",
                &fields,
            ));
        } else {
            write_executor_log_line(&format_executor_log(
                "device capability sync item finished",
                &fields,
            ));
        }
    }
}

fn terminal_attach_result_payload(
    result: crate::local::session::SessionResult,
    version: u64,
) -> Value {
    let success = result.success;
    let mut payload = session_result_payload(result);
    if success {
        payload["protocol_version"] = json!(version);
    }
    payload
}

fn non_negative_u64(value: Option<&Value>) -> Result<u64, &'static str> {
    value
        .and_then(Value::as_u64)
        .ok_or("last_acked_sequence must be a non-negative JSON integer")
}

fn positive_u64(value: Option<&Value>) -> Result<u64, &'static str> {
    value
        .and_then(Value::as_u64)
        .filter(|sequence| *sequence > 0)
        .ok_or("sequence must be a positive JSON integer")
}

#[cfg(test)]
mod connection_tests {
    use super::*;

    fn config_fixture() -> LocalBackendConfig {
        LocalBackendConfig::from_device_config(DeviceConfig {
            connection: ConnectionConfig {
                backend_url: "https://backend.example.com".to_owned(),
                auth_token: "socket-token".to_owned(),
                runtime_auth_token: "runtime-before".to_owned(),
                ..ConnectionConfig::default()
            },
            ..DeviceConfig::default()
        })
    }

    #[test]
    fn task_credentials_follow_runtime_token_rotation_and_disconnect() {
        let config = config_fixture();
        let snapshot = Mutex::new(connection_snapshot_from_config(&config));
        snapshot
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .runtime_auth_token = "runtime-after".to_owned();
        let current = task_config_from_snapshot(&config, &snapshot).unwrap();
        let mut request = ExecutionRequest::default();
        normalize_local_task_request(&mut request, &current);
        assert_eq!(request.runtime_auth_token.as_deref(), Some("runtime-after"));
        assert_eq!(config.runtime_auth_token, "runtime-before");
        *snapshot.lock().unwrap() = None;
        assert!(task_config_from_snapshot(&config, &snapshot).is_none());
    }

    #[test]
    fn task_credentials_cannot_cross_backend_sessions() {
        let config = config_fixture();
        let connection = connection_snapshot_from_config(&config).unwrap();
        for changed in [
            ConnectionConfig {
                backend_url: "https://other.example.com".to_owned(),
                ..connection.clone()
            },
            ConnectionConfig {
                auth_token: "another-session".to_owned(),
                ..connection.clone()
            },
            ConnectionConfig {
                socket_url: "https://other-socket.example.com".to_owned(),
                ..connection.clone()
            },
        ] {
            let snapshot = Mutex::new(Some(changed));
            assert!(task_config_from_snapshot(&config, &snapshot).is_none());
        }
    }
}
