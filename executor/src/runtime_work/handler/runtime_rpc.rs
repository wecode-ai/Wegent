// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

mod custom_mcp_projection;

fn terminal_manager_status(status: &str) -> Option<&'static str> {
    match status {
        "done" => Some("completed"),
        "failed" => Some("failed"),
        "cancelled" => Some("cancelled"),
        _ => None,
    }
}

// The native binding and terminal state are persisted in the same task record.
// Queuing a new request can leave the preceding native turn visible.
fn manager_outcome(task: &RuntimeTaskLink, request: &str) -> Option<&'static str> {
    let handle = &task.runtime_handle;
    if task.running {
        return None;
    }
    // These providers bind the request at launch and clear completed_at in
    // the same store update. A queued request has no terminal receipt yet.
    if matches!(task.runtime.as_str(), "claude_code" | "acp") {
        if request.is_empty() || handle["lastTurnId"] != request {
            return None;
        }
        if task.status == "interrupted" && task.turn_status.as_deref() == Some("interrupted") {
            return Some("cancelled");
        }
        task.completed_at?;
        return terminal_manager_status(&task.status);
    }
    let native = handle["turnIdsBySubtask"][request]
        .as_str()
        .filter(|id| !id.is_empty())?;
    if task.runtime != "codex" || request.is_empty() || handle["lastRequestTurnId"] != request {
        return None;
    }
    let Some(state) = task.execution_state.as_ref() else {
        let latest = handle["lastTurnId"].as_str().filter(|id| !id.is_empty())?;
        let completed = task.completed_at?;
        let receipt = &handle["managerContinuation"];
        if native != latest
            && !(receipt["request"] == request
                && receipt["opening"] == native
                && receipt["latest"] == latest
                && receipt["completedAt"] == completed
                && receipt["status"] == task.status.as_str())
        {
            return None;
        }
        return terminal_manager_status(&task.status);
    };
    if state
        .latest_turn_id
        .as_deref()
        .is_none_or(|latest| handle["lastTurnId"] != latest)
        || state.request_turn_id.as_deref() != Some(native)
        || state.turn_id.is_some()
    {
        return None;
    }
    match state.execution_outcome.as_deref() {
        Some("succeeded" | "completed") => Some("completed"),
        Some("cancelled") => Some("cancelled"),
        Some("failed") => Some("failed"),
        _ => None,
    }
}

pub(in crate::runtime_work) const REMOTE_PERSONAL_RUNTIME_IDENTITY: &str =
    "remote_personal_runtime_identity";
pub(super) const COMPILED_CONTINUATION_ACCOUNT: &str = "compiledContinuationAccount";

// Only the desktop send route can turn a handoff address into an executable task.
// Older executors cannot resolve this address as an ordinary continuation.
pub(super) fn bind_handoff_task(
    payload: &mut Value,
    desktop_send: bool,
) -> Result<(), AppIpcError> {
    if payload.get("handoffTaskId").is_none()
        && payload["handoffTarget"].is_null()
        && payload["handoff_target"].is_null()
    {
        return Ok(());
    }
    if !desktop_send {
        return Err(AppIpcError::new(
            "handoff_not_allowed",
            "Switching execution tools requires a local desktop send",
        ));
    }
    let invalid = || AppIpcError::new("bad_request", "Invalid handoff address or target");
    let task = id_field(payload, "handoffTaskId").ok_or_else(invalid)?;
    if runtime_task_id(payload).is_some()
        || !payload["address"].is_object()
        || !payload["handoffTarget"].is_object()
        || !payload["handoff_target"].is_null()
        || !payload["action"].is_null()
        || !payload["requestUserInputResponse"].is_null()
        || !payload["request_user_input_response"].is_null()
    {
        return Err(invalid());
    }
    payload
        .as_object_mut()
        .ok_or_else(invalid)?
        .remove("handoffTaskId");
    payload["taskId"] = json!(task);
    payload["address"]["taskId"] = Value::String(task);
    Ok(())
}

pub(super) fn bind_compiled_continuation(
    payload: &mut Value,
    connection: &ConnectionConfig,
    task: &str,
) -> Result<(), AppIpcError> {
    let denied = super::stand_in_role_delegation::denied;
    let user = connection.authenticated_user_id.ok_or_else(denied)?;
    let field = if payload.get("executionRequest").is_some() {
        "executionRequest"
    } else {
        "execution_request"
    };
    let request = payload[field].as_object_mut().ok_or_else(denied)?;
    if request.get("user_id").and_then(Value::as_i64) != Some(user) {
        return Err(denied());
    }
    request.insert("backend_url".into(), json!(connection.backend_url));
    request.insert(
        COMPILED_CONTINUATION_ACCOUNT.into(),
        json!({
            "controlUserId": user, "taskId": task,
        }),
    );
    Ok(())
}

// A workspace selects files. Only a direct owner input can establish a reader,
// and only a standalone conversation can retain configuration authority.
fn direct_owner_input(payload: &Value, request: &ExecutionRequest) -> bool {
    turns::personal_runtime_scope(request, payload)
        && !request.platform_device_execution
        && !request.is_subscription()
        && !super::automatic_turns::is_automatic_input(request)
        && !request.extra.contains_key("source")
        && payload["source"].is_null()
        && payload["automaticStandIn"] != true
        && payload["executionRequest"]["task_data"]["project_group_execution"] != true
        && [
            "wegentTeamId",
            "wegent_team_id",
            "wegentTeam",
            "projectSpace",
            "project_space",
            "cloudProjectId",
            "cloud_project_id",
            "collaborationDispatch",
            "collaborationDispatchTaskId",
            "resourceEventKeys",
        ]
        .iter()
        .all(|key| payload[*key].is_null() && request.extra.get(*key).is_none_or(Value::is_null))
}

/// Resolve the workspace and caller against the prior turn, before admission
/// replaces the saved execution profile. An edit follows the same rules as a send.
pub(super) fn bind_continuation(
    request: &mut ExecutionRequest,
    payload: &Value,
    caller: &RuntimeTaskLink,
    desktop_input: bool,
) {
    if request.runtime_project_key.is_none() {
        request
            .runtime_project_key
            .clone_from(&caller.runtime_project_key);
    }
    request.direct_owner_id = if desktop_input && direct_owner_input(payload, request) {
        continuing_owner(request, caller)
    } else {
        None
    };
}

pub(super) fn continuing_owner(
    request: &ExecutionRequest,
    caller: &RuntimeTaskLink,
) -> Option<i64> {
    matching_task_owner(request, caller)
        .filter(|_| crate::workbench_control::direct_configuration_request(request))
}

// Creation and control dispatch have already checked the direct request.
// Matching a stored task must not reparse credentials under the store lock.
pub(super) fn matching_task_owner(
    request: &ExecutionRequest,
    caller: &RuntimeTaskLink,
) -> Option<i64> {
    let user = request.extra.get("user_id")?.as_i64()?;
    let handle = &caller.runtime_handle;
    (user > 0
        && handle["executionRequest"]["user_id"] == user
        && caller.runtime_project_key == request.runtime_project_key
        && direct_owner_input(handle, request))
    .then_some(user)
}

pub(super) fn desktop_owner_create(
    payload: &Value,
    request: &ExecutionRequest,
    device_id: &str,
) -> bool {
    // Hybrid desktop requests carry the local routing ID even for unbound chats.
    let local_handle = |value: &Value| {
        value.is_null()
            || value.as_object().is_some_and(|handle| {
                handle.is_empty()
                    || (handle.len() == 1
                        && !device_id.is_empty()
                        && value["executionDeviceId"] == device_id)
            })
    };
    let origin = &payload["origin"];
    (origin.is_null() || origin.as_object().is_some_and(|value| value.is_empty()))
        && local_handle(&payload["runtimeHandle"])
        && local_handle(&payload["runtime_handle"])
        && direct_owner_input(payload, request)
        && crate::workbench_control::direct_configuration_request(request)
}

pub(super) fn has_code_workspace(payload: &Value, request: &ExecutionRequest) -> bool {
    request.runtime_project_key.is_some()
        || [
            "projectId",
            "project_id",
            "deviceWorkspaceId",
            "device_workspace_id",
            "runtimeProjectKey",
            "runtime_project_key",
        ]
        .iter()
        .any(|key| {
            !payload[*key].is_null() || request.extra.get(*key).is_some_and(|v| !v.is_null())
        })
}

#[cfg(test)]
#[test]
fn desktop_personal_create_requires_an_unbound_ordinary_request() {
    let ordinary = json!({"executionRequest":{"user_id":7}});
    let eligible = |payload: &Value| {
        let request = execution_request(payload).unwrap();
        desktop_owner_create(payload, &request, "local-device")
            && !has_code_workspace(payload, &request)
    };
    assert!(eligible(&ordinary));
    let mut local = ordinary.clone();
    local["runtimeHandle"] = json!({"executionDeviceId":"local-device"});
    assert!(eligible(&local));
    assert!(!desktop_owner_create(
        &local,
        &execution_request(&local).unwrap(),
        "other-device"
    ));
    local["runtimeHandle"]["wegentTeam"] = json!({"id":42});
    assert!(!eligible(&local));
    for (field, value) in [
        ("wegentTeamId", json!(42)),
        ("projectSpace", json!({"itemId":"issue"})),
        ("projectId", json!(42)),
        ("deviceWorkspaceId", json!(17)),
        ("cloudProjectId", json!("project")),
        ("origin", json!({"type":"issue_dispatch"})),
        ("automaticStandIn", json!(true)),
        ("runtimeHandle", json!({"wegentTeam":{"id":42}})),
    ] {
        let mut bound = ordinary.clone();
        bound[field] = value;
        assert!(!eligible(&bound), "{field}");
    }
    let mut project_workspace = ordinary.clone();
    project_workspace["projectId"] = json!(42);
    project_workspace["deviceWorkspaceId"] = json!(17);
    assert!(desktop_owner_create(
        &project_workspace,
        &execution_request(&project_workspace).unwrap(),
        "local-device"
    ));
    assert!(!eligible(&project_workspace));
    assert!(!eligible(
        &json!({"executionRequest":{"user_id":7,"runtime_project_key":"code"}})
    ));
    for field in ["executionRequest", "execution_request"] {
        for binding in [
            json!({"wegentTeam":{"id":42}}),
            json!({"task_data":{"project_group_execution":true}}),
            json!({"automation_info":{"id":"scheduled"}}),
            json!({"standInAutomatic":true}),
            json!({"resource_event_keys":["event"]}),
            json!({"project_space":{"itemId":"issue"}}),
        ] {
            let mut bound = json!({});
            bound[field] = binding;
            assert!(!eligible(&bound), "{bound}");
        }
    }
    let mut role = ordinary;
    role["executionRequest"]["origin"] = json!({"type":"stand_in_task"});
    assert!(!eligible(&role));
}

pub(super) const REMOTE_RUNTIME_USER: &str = "remote_runtime_user_id";

fn bind_personal_runtime_token(payload: &mut Value, token: &str, user: Option<i64>) {
    let request_key = if payload.get("executionRequest").is_some() {
        "executionRequest"
    } else {
        "execution_request"
    };
    if let Some(request) = payload.get_mut(request_key).and_then(Value::as_object_mut) {
        request.insert("runtime_auth_token".into(), json!(token));
        request.insert(REMOTE_RUNTIME_USER.into(), json!(user));
        request.insert(REMOTE_PERSONAL_RUNTIME_IDENTITY.into(), json!(true));
    }
}

impl RuntimeWorkHandler for RuntimeWorkRpcHandler {
    fn runtime_event_addresses_are_public(&self, addresses: &[Option<&str>]) -> bool {
        self.store.public_runtime_addresses(addresses)
    }

    fn send_personal_scoped(
        &self,
        payload: Value,
    ) -> wegent_execution_contracts::ipc::BoxFuture<'_, Result<Value, AppIpcError>> {
        Box::pin(self.send_portable_continuation(payload))
    }

    fn sync_account_scope(&self, payload: Value) -> Result<Value, AppIpcError> {
        self.update_portable_scope(payload)
    }

    fn capture_portable_send_scope(&self, payload: &Value) -> Option<String> {
        let scope = super::transcript_sync::require_sync_account_scope(payload).ok()?;
        self.set_portable_scope(Some(scope))
    }

    fn capture_native_restore_scope(&self, payload: &Value) -> Option<String> {
        let scope = super::transcript_sync::require_sync_account_scope(payload).ok()?;
        let current = self.portable_scope.lock().ok()?;
        let (account, generation) = current.as_ref()?;
        (account == scope).then(|| generation.clone())
    }

    fn restore_native_account_archive(
        &self,
        payload: Value,
        generation: String,
    ) -> wegent_execution_contracts::ipc::BoxFuture<'_, Result<Value, AppIpcError>> {
        Box::pin(async move {
            let binding = self
                .restore_account_native_transcript(payload, &generation)
                .await?;
            Ok(json!({
                "taskId": binding.task_id,
                "threadId": binding.thread_id,
                "transcriptId": binding.transcript_id,
                "sequence": binding.sequence,
            }))
        })
    }

    fn clear_sync_account_scope(&self) {
        self.set_portable_scope(None);
    }

    fn scoped_portable_feed(&self, payload: Value) -> Result<Value, AppIpcError> {
        self.read_scoped_portable_feed(payload)
    }

    fn respond_personal_scoped_approval(&self, payload: Value) -> Result<Value, AppIpcError> {
        self.respond_scoped_personal_approval(payload)
    }

    fn create_personal_scoped_task(
        &self,
        payload: Value,
    ) -> wegent_execution_contracts::ipc::BoxFuture<'_, Result<Value, AppIpcError>> {
        Box::pin(self.create_scoped_personal_task(payload))
    }

    fn codex_runtime_readiness(
        &self,
    ) -> wegent_execution_contracts::ipc::BoxFuture<
        '_,
        Option<wegent_execution_contracts::ipc::CodexRuntimeReadiness>,
    > {
        Box::pin(async {
            let binary_available = self.codex_app_server.binary_available().await;
            Some(wegent_execution_contracts::ipc::CodexRuntimeReadiness {
                binary_available,
                account_usage_ready: binary_available
                    && !self.startup_recovery_deferred.load(Ordering::Acquire),
            })
        })
    }

    fn bind_device_role_relay(
        &self,
        backend: String,
        relay: std::sync::Weak<wegent_execution_contracts::ipc::DeviceRoleRelay>,
    ) {
        *self
            .device_role_relay
            .lock()
            .expect("device role relay lock") =
            Some(crate::runtime_work::reader::DeviceRoleConnection { backend, relay });
    }

    fn backend_connection_changed(&self) {
        self.invalidate_stale_owner();
        self.quota_wake.notify_one();
        super::super::connection_host::clear_account_manifests();
        self.trigger_managed_connection_packages_sync(false);
    }

    fn backend_device_registered(&self) {
        // Serialize with admission so registration cannot miss a newly parked turn.
        let waiting = self
            .turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .take_device_registration_wait();
        if waiting {
            self.quota_wake.notify_one();
        }
        self.collaboration_device_registered.notify_waiters();
    }

    fn handle_socket_role_result_ready(
        &self,
        payload: Value,
        binding: wegent_execution_contracts::ipc::SocketConnectionBinding,
    ) -> Result<Value, AppIpcError> {
        self.wake_remote_role_result(&payload, binding)
    }

    fn running_platform_task_ids(&self, scope: &str) -> Vec<String> {
        self.active_platform_tasks(scope)
    }

    fn submit_platform_turn<'a>(
        &'a self,
        session: String,
        subtask: String,
        turn: Arc<dyn wegent_execution_contracts::ipc::PlatformTurn>,
        shell: Arc<dyn wegent_execution_contracts::ipc::ShellTurn>,
    ) -> wegent_execution_contracts::ipc::BoxFuture<
        'a,
        Result<wegent_execution_contracts::RunnerResult, AppIpcError>,
    > {
        Box::pin(self.admit_platform_turn(session, subtask, turn, shell))
    }

    fn cancel_platform_turn<'a>(
        &'a self,
        session: String,
        subtask: Option<String>,
        remember: bool,
        reject_queued: bool,
        suspended: wegent_execution_contracts::ipc::CancelSuspendedTurn,
    ) -> wegent_execution_contracts::ipc::BoxFuture<
        'a,
        wegent_execution_contracts::ipc::PlatformStopResult,
    > {
        use wegent_execution_contracts::ipc::PlatformStopResult;
        Box::pin(async move {
            let operation = self.turn_queue_operation.lock().await;
            if reject_queued
                && self
                    .turn_scheduler
                    .lock()
                    .expect("turn scheduler poisoned")
                    .has_queued_platform_task(&session)
            {
                return PlatformStopResult::Queued;
            }
            if !self
                .stop_platform_turn_locked(session.clone(), subtask, remember, suspended, operation)
                .await
            {
                return PlatformStopResult::Failed;
            }
            if remember {
                return PlatformStopResult::Closed;
            }
            let scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            if !scheduler
                .platform_turns
                .range((session.clone(), String::new())..)
                .next()
                .is_some_and(|((task, _), _)| task == &session)
                && !scheduler.has_queued_platform_task(&session)
            {
                PlatformStopResult::Closed
            } else {
                PlatformStopResult::Failed
            }
        })
    }

    fn connection_service_owner<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<i64, AppIpcError>> + Send + 'a>> {
        Box::pin(async {
            let initializing = self.connection_owner_initialization.lock().await;
            let owner = self.initialize_connection_service_owner().await?;
            drop(initializing);
            self.trigger_managed_connection_packages_sync(false);
            self.restore_project_programs(owner);
            Ok(owner)
        })
    }

    fn handle_connection_read_rpc<'a>(
        &'a self,
        method: &'a str,
        payload: Value,
        grant: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        if method == "runtime.connections.managedPackages" {
            return Box::pin(self.managed_connection_packages(payload));
        }
        if method == "runtime.connections.packages" {
            return Box::pin(self.account_connection_packages(payload));
        }
        if method == "runtime.connections.temporary.approved" {
            return Box::pin(self.approved_temporary_connections(payload));
        }
        Box::pin(super::super::connection_reader::read(
            &self.codex_app_server,
            method,
            payload,
            grant,
            false,
            || self.managed_connection_scope(),
        ))
    }

    fn handle_personal_coordination_rpc<'a>(
        &'a self,
        owner: i64,
        method: &'a str,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(self.personal_coordination_rpc(owner, method, payload))
    }

    fn reconcile_new_task_binding<'a>(
        &'a self,
        device_id: &'a str,
        task_id: &'a str,
    ) -> wegent_execution_contracts::ipc::BoxFuture<'a, ()> {
        Box::pin(RuntimeWorkRpcHandler::reconcile_new_task_binding(
            self, device_id, task_id,
        ))
    }

    fn handle_runtime_rpc<'a>(
        &'a self,
        data: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        self.handle_runtime_rpc_from(data, None, None)
    }

    fn handle_app_runtime_rpc<'a>(
        &'a self,
        data: Value,
        role: LocalEndpointRole,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        self.handle_runtime_rpc_from(data, None, Some(role))
    }

    fn handle_app_ipc_task_list(
        &self,
        payload: Value,
    ) -> wegent_execution_contracts::ipc::BoxFuture<
        '_,
        Result<wegent_execution_contracts::ipc::AppIpcRuntimeResult, AppIpcError>,
    > {
        Box::pin(async move { self.list_tasks_for_app_ipc(&payload).await })
    }

    fn handle_socket_codex_auth(
        &self,
        data: Value,
        commit: wegent_execution_contracts::ipc::SocketCommit,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + '_>> {
        Box::pin(async move {
            let auth = data["savedCodexAuth"].as_str().ok_or_else(|| {
                AppIpcError::new("permission_denied", "Saved credentials required")
            })?;
            if data["payload"]["userId"].as_i64()
                != Some(self.resolve_or_initialize_runtime_owner().await?)
            {
                return Err(AppIpcError::new(
                    "permission_denied",
                    "Connected account changed",
                ));
            }
            self.replace_codex_auth(auth, commit).await
        })
    }

    fn handle_socket_runtime_rpc<'a>(
        &'a self,
        data: Value,
        backend_url: String,
        binding: wegent_execution_contracts::ipc::SocketConnectionBinding,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        self.handle_runtime_rpc_from(data, Some((backend_url, binding)), None)
    }

    fn handle_codex_app_server_rpc<'a>(
        &'a self,
        data: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            let method = string_field(&data, "method")
                .ok_or_else(|| AppIpcError::new("bad_request", "method is required"))?;
            if !is_allowed_plugin_app_server_method(&method) {
                return Err(AppIpcError::new(
                    "unsupported_codex_app_server_method",
                    format!("Unsupported Codex app-server method: {method}"),
                ));
            }
            if method == "marketplace/remove" && data["params"].get("confirmedPluginIds").is_some()
            {
                return self
                    .remove_marketplace_with_plugins(data["params"].clone())
                    .await;
            }
            // Keep configuration writes ordered before taking the native restart gate.
            let _marketplace_mutation = if matches!(
                method.as_str(),
                "marketplace/add" | "marketplace/remove" | "marketplace/upgrade"
            ) {
                Some(self.bundled_plugin_marketplace_reconciliation.lock().await)
            } else {
                None
            };
            if is_read_only_plugin_app_server_method(&method) {
                let _restart_guard = codex_app_server_restart_gate().read().await;
                self.execute_codex_app_server_rpc(method, data).await
            } else {
                let restart_guard = codex_app_server_restart_gate().write().await;
                self.handle_codex_app_server_rpc_locked(method, data, &restart_guard)
                    .await
            }
        })
    }
}

impl RuntimeWorkRpcHandler {
    fn handle_runtime_rpc_from<'a>(
        &'a self,
        mut data: Value,
        socket: Option<(
            String,
            wegent_execution_contracts::ipc::SocketConnectionBinding,
        )>,
        app_role: Option<LocalEndpointRole>,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            let method = string_field(&data, "method")
                .ok_or_else(|| AppIpcError::new("bad_request", "method is required"))?;
            if method == "runtime.claude.rate_limits.read" {
                if app_role.is_none() {
                    return Err(AppIpcError::new(
                        "permission_denied",
                        "Account usage is available only through the local app connection",
                    ));
                }
                return self.read_claude_rate_limits();
            }
            let mut payload = data
                .get_mut("payload")
                .map(Value::take)
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            if matches!(
                method.as_str(),
                "runtime.tasks.send"
                    | "runtime.tasks.interrupt_and_send"
                    | "runtime.tasks.rollback"
            ) {
                bind_handoff_task(
                    &mut payload,
                    method == "runtime.tasks.send" && app_role == Some(LocalEndpointRole::Owner),
                )?;
            }
            if let Some(root) = payload.as_object_mut() {
                crate::runtime_work::api_context::strip_untrusted_portable_handoff_context(root);
            }
            // Only a live Backend socket can supply the authorized recipient.
            // General IPC dispatch and scoped task grants cannot initiate a turn.
            if method == "runtime.a2a.turn" {
                let (_, live) = socket
                    .filter(|_| data.get("appTaskAccessScope").is_none())
                    .ok_or_else(super::a2a::denied)?;
                return self.a2a_turn(payload, live).await;
            }
            for field in ["executionRequest", "execution_request"] {
                if let Some(request) = payload.get_mut(field).and_then(Value::as_object_mut) {
                    request.remove(COMPILED_CONTINUATION_ACCOUNT);
                    request.remove(RESTORED_TURN_MARKER);
                    crate::runtime_work::api_context::strip_untrusted_portable_handoff_context(
                        request,
                    );
                }
            }
            if app_role.is_none() {
                strip_untrusted_remote_attachment_paths(&mut payload);
            }
            if method == "runtime.tasks.project_snapshot" {
                if data["appTaskAccessScope"] != "project-session" {
                    return Err(AppIpcError::new(
                        "permission_denied",
                        "A verified project-session route is required",
                    ));
                }
                return self.project_task_snapshot(&payload);
            }
            if method == "runtime.tasks.reconcile" {
                self.verify_runtime_user(&payload).await?;
                return self.reconcile_task_outcomes(&payload);
            }
            if matches!(
                method.as_str(),
                "runtime.connections.temporary.approval.list"
                    | "runtime.connections.temporary.approval.resolve"
            ) {
                return self
                    .resolve_temporary_connection_approval(
                        data["connectionApprovalOwnerId"].as_i64(),
                        payload,
                        method.ends_with(".resolve"),
                    )
                    .await;
            }
            if method == "runtime.stand_in.role_task.result_ready" {
                return Err(AppIpcError::new(
                    "permission_denied",
                    "A current device connection is required",
                ));
            }
            if matches!(
                method.as_str(),
                "runtime.stand_in.role_task.start"
                    | "runtime.stand_in.role_task.verify"
                    | "runtime.stand_in.role_task.status"
                    | "runtime.stand_in.role_task.accept_cancel"
            ) {
                if data["appTaskAccessScope"] != "stand-in-role-task" {
                    return Err(AppIpcError::new(
                        "permission_denied",
                        "A verified role-task route is required",
                    ));
                }
                return match method.as_str() {
                    "runtime.stand_in.role_task.start" => {
                        self.accept_remote_role_task(&payload).await
                    }
                    "runtime.stand_in.role_task.status" => {
                        self.remote_role_task_status(&payload).await
                    }
                    "runtime.stand_in.role_task.accept_cancel" => {
                        self.accept_remote_role_cancellation(&payload).await
                    }
                    _ => self.verify_remote_role_task(&payload).await,
                };
            }
            if matches!(
                method.as_str(),
                "runtime.stand_in.role_task.branches"
                    | "runtime.stand_in.role_task.cancel"
                    | "runtime.stand_in.role_task.retry"
            ) && data["appTaskAccessScope"] == "stand-in-role-task"
            {
                self.verify_runtime_user(&payload).await?;
            }
            if data["appTaskAccessScope"] == "stand-in-owner" {
                let owner = data["standInOwnerUserId"].as_i64().filter(|id| *id > 0);
                let denied = || {
                    AppIpcError::new(
                        "permission_denied",
                        "The requested assistant owner must match the connected account",
                    )
                };
                let owner = owner.ok_or_else(denied)?;
                let connected_owner = self.resolve_or_initialize_runtime_owner().await?;
                if owner != connected_owner {
                    return Err(denied());
                }
                match method.as_str() {
                    method
                        if crate::runtime_work::remote_task_access::stand_in_calendar_method(
                            method,
                        ) =>
                    {
                        let mut scoped = self.clone();
                        scoped.automation_store =
                            self.automation_store.for_assistant_calendar(owner);
                        return scoped.dispatch_method(method, payload).await;
                    }
                    method
                        if crate::runtime_work::remote_task_access::stand_in_device_method(
                            method,
                        ) =>
                    {
                        if payload
                            .get("userId")
                            .is_some_and(|id| id.as_i64() != Some(owner))
                            || (method.starts_with("runtime.local_connector_auth.")
                                && !crate::runtime_work::local_connector_auth::is_native_git_target(
                                    &payload,
                                ))
                        {
                            return Err(denied());
                        }
                    }
                    "runtime.tasks.get" => {
                        let task_id = payload["taskId"].as_str().ok_or_else(denied)?;
                        if !task_id.starts_with(&format!("stand-in-chat-{owner}-")) {
                            return Err(denied());
                        }
                        let resolved = if payload["resolveIdentityConversation"] == true {
                            self.store.identity_conversation_target(task_id)
                        } else {
                            task_id.to_owned()
                        };
                        let Some(task) = self.local_task_link(&resolved) else {
                            return Ok(
                                json!({"success": true, "task": null, "conversationTaskId": resolved}),
                            );
                        };
                        let origin = &task.runtime_handle["origin"];
                        if origin["type"] != "stand_in_identity"
                            || origin["userId"].as_i64() != Some(owner)
                        {
                            return Err(denied());
                        }
                    }
                    _ if payload["userId"].as_i64() != Some(owner) => return Err(denied()),
                    _ => {}
                }
            }
            let model_binding = data
                .get("modelBinding")
                .map(|envelope| {
                    super::submitted_model::SubmittedInterfaceSource::from_socket(
                        envelope,
                        socket.as_ref(),
                    )
                })
                .transpose()?;
            let (submitted_send, pending_binding) = if method == "runtime.tasks.send" {
                (model_binding, None)
            } else {
                (
                    None,
                    self.bind_submitted_interface(&method, &mut payload, model_binding)?,
                )
            };
            if let Some(token) = data["personalRuntimeToken"].as_str() {
                bind_personal_runtime_token(
                    &mut payload,
                    token,
                    data["personalRuntimeUserId"].as_i64(),
                );
            }
            if let Some(compiled) = data.get("compiledContinuation") {
                let denied = super::stand_in_role_delegation::denied;
                let (backend, live) = socket.as_ref().ok_or_else(denied)?;
                let task = runtime_task_id(&payload).ok_or_else(denied)?;
                if !matches!(
                    method.as_str(),
                    "runtime.tasks.send" | "runtime.tasks.interrupt_and_send"
                ) || compiled["taskId"].as_str() != Some(task.as_str())
                    || !live()
                {
                    return Err(denied());
                }
                let (saved_cloud_issue, saved_role) = self
                    .store
                    .read_loaded_task(&task, |link| {
                        let has_saved_permissions =
                            super::stand_in_task_permissions::task_permissions(link).is_some();
                        (
                            has_saved_permissions
                                && self.owned_issue_origin(link).is_some_and(|origin| {
                                    origin["projectStore"] != "local"
                                        && origin["backendUrl"]
                                            .as_str()
                                            .is_some_and(|url| !url.is_empty())
                                }),
                            has_saved_permissions
                                && link
                                    .runtime_handle
                                    .get("standInTaskPermissionsAccount")
                                    .is_some(),
                        )
                    })
                    .unwrap_or_default();
                let uses_scoped_credentials = saved_cloud_issue
                    || (saved_role
                        && execution_request(&payload)
                            .as_ref()
                            .is_some_and(Self::uses_scoped_project_credentials));
                if uses_scoped_credentials {
                    let connection = self
                        .verified_grant_connection()
                        .await?
                        .filter(|connection| {
                            &connection.backend_url == backend
                                && connection.authenticated_user_id
                                    == compiled["actorUserId"].as_i64()
                                && live()
                        })
                        .ok_or_else(denied)?;
                    bind_compiled_continuation(&mut payload, &connection, &task)?;
                }
            } else if app_role.is_some()
                && matches!(
                    method.as_str(),
                    "runtime.tasks.send"
                        | "runtime.tasks.interrupt_and_send"
                        | "runtime.tasks.rollback"
                )
            {
                payload =
                    super::dispatch::boxed_rpc(|| self.materialize_app_grant_continuation(payload))
                        .await?;
            }
            let device_transcript_method = match method.as_str() {
                "runtime.device_read.transcript" => Some("runtime.tasks.transcript"),
                "runtime.device_read.transcript.search" => Some("runtime.tasks.transcript.search"),
                _ => None,
            };
            if let Some(read_method) = device_transcript_method {
                let owner = data["personalDeviceReadUserId"].as_i64().ok_or_else(|| {
                    AppIpcError::new(
                        "permission_denied",
                        "A verified device read route is required",
                    )
                })?;
                super::dispatch::boxed_rpc(|| self.authorize_device_transcript(owner, &payload))
                    .await?;
                return self.dispatch(read_method, payload).await;
            }
            let personal_control = data["personalRuntimeControl"] == true;
            let creating = matches!(
                method.as_str(),
                "runtime.tasks.create" | "runtime.tasks.create_from_intent"
            );
            let actor = data.get("personalRuntimeContinuationUserId");
            let control = if let ("runtime.stand_in.conversation", Some(token)) =
                (method.as_str(), data["personalRuntimeToken"].as_str())
            {
                RpcControl::PrivateAssistant(token.to_owned())
            } else if personal_control
                && (creating || (method == "runtime.tasks.send" && actor.is_some()))
            {
                let denied = || {
                    AppIpcError::new(
                        "permission_denied",
                        "A current device connection for the control account is required",
                    )
                };
                let (backend_url, binding) = socket.as_ref().ok_or_else(denied)?;
                let actor = actor.and_then(Value::as_i64).ok_or_else(denied)?;
                if !binding() {
                    return Err(denied());
                }
                let connection = self
                    .verified_grant_connection()
                    .await?
                    .filter(|connection| {
                        &connection.backend_url == backend_url
                            && connection.authenticated_user_id == Some(actor)
                            && binding()
                    })
                    .ok_or_else(denied)?;
                let scope =
                    turns::ControlAccountScope::from_connection(&connection).ok_or_else(denied)?;
                RpcControl::Personal(Some(scope))
            } else if personal_control {
                RpcControl::Personal(None)
            } else if app_role == Some(LocalEndpointRole::Owner) {
                RpcControl::Desktop
            } else {
                RpcControl::Unscoped
            };
            let mut result = self
                .dispatch_with_personal_control(&method, payload, control, submitted_send)
                .await;
            if app_role.is_some() && method == "runtime.runner.catalog" {
                if let Ok(catalog) = &mut result {
                    self.mark_reported_quota(catalog);
                }
            }
            super::submitted_model::retain_accepted_binding(pending_binding, &result);
            result
        })
    }

    fn reconcile_task_outcomes(&self, payload: &Value) -> Result<Value, AppIpcError> {
        let owner = super::runtime_owner::runtime_user(payload)?;
        let tasks = payload["tasks"]
            .as_array()
            .filter(|tasks| tasks.len() <= 100)
            .ok_or_else(|| {
                AppIpcError::new("bad_request", "tasks must contain at most 100 entries")
            })?;
        let mut snapshots = Vec::with_capacity(tasks.len());
        for target in tasks {
            let task_id = runtime_task_id(target)
                .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
            let execution_id = target["executionId"]
                .as_i64()
                .filter(|id| *id > 0)
                .ok_or_else(|| AppIpcError::new("bad_request", "executionId is required"))?;
            let turn_id = match target.get("turnId") {
                None | Some(Value::Null) => None,
                Some(Value::String(id)) if !id.is_empty() => Some(id.as_str()),
                _ => {
                    return Err(AppIpcError::new(
                        "bad_request",
                        "turnId must be a string or null",
                    ))
                }
            };
            let Some((mut snapshot, member, manager)) = self.store.read_reconcile_task(&task_id, |task| {
                let origin = &task.runtime_handle["origin"];
                let bound = match origin["type"].as_str() {
                    Some("board_task" | "board_comment") => {
                        origin["executionId"].as_i64() == Some(execution_id)
                    }
                    Some("issue_dispatch") => {
                        id_field(origin, "projectRobotExecutionId").as_deref()
                            == Some(execution_id.to_string().as_str())
                    }
                    _ => false,
                };
                let member = bound
                    && origin["dispatch_kind"] == "collaboration_group"
                    && origin["dispatchRole"] == "member"
                    && task.runtime_handle["executionRequest"]["user_id"].as_i64() == Some(owner);

                let snapshot = if bound {
                    json!({"status": task.status, "running": task.running, "turnStatus": task.turn_status})
                } else {
                    // The task exists, but may already belong to a different execution.
                    // A missing snapshot would incorrectly settle or requeue the stale execution.
                    json!({"status": "unknown", "running": false})
                };
                let manager = bound && origin["dispatchRole"] == "manager" && !task.running
                    && task.runtime_handle["executionRequest"]["user_id"].as_i64() == Some(owner);
                (snapshot, member, turn_id.filter(|_|manager).and_then(|id|manager_outcome(task,id)))
            }).map_err(|_| AppIpcError::new(
                "runtime_unavailable",
                "Could not read the requested task state",
            ))? else {
                continue;
            };
            snapshot["taskId"] = json!(task_id);
            snapshot["executionId"] = json!(execution_id);
            if let Some(turn_id) = turn_id.filter(|turn_id| {
                (member || manager.is_some())
                    && *turn_id == format!("{task_id}-execution-{execution_id}")
            }) {
                let unavailable = |_| {
                    AppIpcError::new(
                        "execution_outcome_unavailable",
                        "Could not read the execution result",
                    )
                };
                if let Some(status) = manager {
                    snapshot["executionOutcome"] =
                        json!({"turnId":turn_id,"executionId":execution_id,"status":status});
                } else if let Some(content) = self
                    .store
                    .portable_turn(&task_id, turn_id)
                    .map_err(unavailable)?
                    .as_ref()
                    .filter(|result| result["status"] == "completed")
                    .and_then(|result| result["text"].as_str())
                {
                    snapshot["executionOutcome"] = json!({
                        "turnId":turn_id, "executionId":execution_id, "status":"completed", "content":content,
                    });
                }
            }
            snapshots.push(snapshot);
        }
        Ok(json!({"success":true, "tasks":snapshots}))
    }

    pub(super) async fn handle_codex_app_server_rpc_locked(
        &self,
        method: String,
        data: Value,
        _restart_guard: &tokio::sync::RwLockWriteGuard<'_, ()>,
    ) -> Result<Value, AppIpcError> {
        self.execute_codex_app_server_rpc(method, data).await
    }

    async fn execute_codex_app_server_rpc(
        &self,
        method: String,
        mut data: Value,
    ) -> Result<Value, AppIpcError> {
        let params = data
            .get_mut("params")
            .map(Value::take)
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        if let Some(target) = data.get("customMcp") {
            return custom_mcp_projection::request(&self.codex_app_server, &method, target, params)
                .await;
        }
        let install_marketplace =
            super::plugin_marketplace::check_marketplace_write(&method, &params).await?;
        if method == "app/list" {
            log_executor_event(
                "codex app catalog read started",
                &[
                    ("has_cursor", (!params["cursor"].is_null()).to_string()),
                    (
                        "force_refetch",
                        (params["forceRefetch"] == true).to_string(),
                    ),
                ],
            );
        }
        if method == "plugin/list" {
            log_executor_event(
                "codex plugin catalog read started",
                &[
                    (
                        "local_only",
                        (params["marketplaceKinds"] == json!(["local"])).to_string(),
                    ),
                    (
                        "force_refetch",
                        (params["forceRefetch"] == true).to_string(),
                    ),
                ],
            );
        }
        let _activation = if method == "skills/config/write" {
            Some(crate::services::capability_activation::activate().await)
        } else {
            None
        };
        let configuration_target = if method == "plugin/uninstall" {
            if let Some(id) = params["pluginId"].as_str() {
                super::super::connection_host::assert_dependency_unused(id)?;
                id.rsplit_once('@')
            } else {
                None
            }
        } else if method == "plugin/install" {
            params["pluginName"]
                .as_str()
                .zip(install_marketplace.as_deref())
        } else {
            None
        };
        let _plugin_configuration = if let Some((name, marketplace)) =
            configuration_target.filter(|(name, marketplace)| {
                crate::local::plugin_cache::native_cache_segment(name)
                    && crate::local::plugin_cache::native_cache_segment(marketplace)
            }) {
            let cache = crate::agents::wework_codex_home()
                .join("plugins/cache")
                .join(marketplace)
                .join(name);
            Some(super::plugin_install::begin_plugin_configuration_mutation(&cache).await?)
        } else {
            None
        };
        let response = if let Some(activation) = &_activation {
            self.codex_app_server
                .write_skill_configuration(params, activation)
                .await
        } else {
            self.codex_app_server.request(&method, params).await
        }
        .map_err(|error| AppIpcError::new("codex_app_server_request_failed", error))?;
        if matches!(
            method.as_str(),
            "plugin/install" | "plugin/uninstall" | "marketplace/upgrade" | "config/value/write"
        ) {
            crate::services::capability_activation::notify_changed();
        }
        if matches!(
            method.as_str(),
            "marketplace/add" | "marketplace/remove" | "plugin/list" | "plugin/installed"
        ) {
            let marketplace_names = response
                .get("marketplaces")
                .and_then(Value::as_array)
                .map(|marketplaces| {
                    marketplaces
                        .iter()
                        .filter_map(|marketplace| {
                            marketplace
                                .get("name")
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            log_executor_event(
                "codex plugin app server request finished",
                &[
                    ("method", method.clone()),
                    ("marketplace_count", marketplace_names.len().to_string()),
                    ("marketplaces", marketplace_names.join("|")),
                ],
            );
        }
        let response = if method == "plugin/list" {
            super::plugin_catalog::summarize_plugin_catalog(response)
        } else {
            response
        };
        Ok(response)
    }
}

fn is_read_only_plugin_app_server_method(method: &str) -> bool {
    matches!(
        method,
        "plugin/list"
            | "plugin/installed"
            | "plugin/read"
            | "plugin/skill/read"
            | "config/read"
            | "skills/list"
            | "app/list"
    )
}

pub(super) fn is_allowed_plugin_app_server_method(method: &str) -> bool {
    matches!(
        method,
        "marketplace/add"
            | "marketplace/remove"
            | "marketplace/upgrade"
            | "plugin/list"
            | "plugin/installed"
            | "plugin/read"
            | "plugin/skill/read"
            | "plugin/install"
            | "plugin/uninstall"
            | "config/read"
            | "config/value/write"
            | "skills/list"
            | "skills/config/write"
            | "app/list"
    )
}

#[cfg(debug_assertions)]
const SLOW_RUNTIME_COLLECT_THREAD_MS: u128 = 100;

#[cfg(debug_assertions)]
pub(super) fn log_runtime_collect_diagnostic(
    stage: &str,
    archived: bool,
    started_at: Instant,
    stage_started_at: Instant,
    fields: &[(&str, String)],
) {
    let mut diagnostic_fields = vec![
        ("stage", stage.to_owned()),
        ("archived", archived.to_string()),
        ("elapsed_ms", elapsed_ms(started_at)),
        ("stage_elapsed_ms", elapsed_ms(stage_started_at)),
    ];
    if let Some(rss_kb) = current_process_max_rss_kb() {
        diagnostic_fields.push(("max_rss_kb", rss_kb.to_string()));
    }
    diagnostic_fields.extend(fields.iter().map(|(key, value)| (*key, value.clone())));
    log_executor_event("runtime work collect diagnostic", &diagnostic_fields);
}

#[cfg(not(debug_assertions))]
pub(super) fn log_runtime_collect_diagnostic(
    _stage: &str,
    _archived: bool,
    _started_at: Instant,
    _stage_started_at: Instant,
    _fields: &[(&str, String)],
) {
}

#[cfg(debug_assertions)]
pub(super) fn log_slow_runtime_collect_thread(
    archived: bool,
    thread_id: &str,
    started_at: Instant,
    thread: &Value,
    link: &RuntimeTaskLink,
) {
    let elapsed = started_at.elapsed().as_millis();
    if elapsed < SLOW_RUNTIME_COLLECT_THREAD_MS {
        return;
    }
    log_executor_event(
        "runtime work collect slow thread",
        &[
            ("archived", archived.to_string()),
            ("elapsed_ms", elapsed.to_string()),
            ("thread_id", thread_id.to_owned()),
            (
                "thread_json_bytes",
                crate::json_size::encoded_len(thread).to_string(),
            ),
            ("local_task_id", link.local_task_id.clone()),
            ("workspace_path", link.workspace_path.clone()),
            ("status", link.status.clone()),
        ],
    );
}

#[cfg(not(debug_assertions))]
pub(super) fn log_slow_runtime_collect_thread(
    _archived: bool,
    _thread_id: &str,
    _started_at: Instant,
    _thread: &Value,
    _link: &RuntimeTaskLink,
) {
}

#[cfg(debug_assertions)]
pub(super) fn log_slow_runtime_collect_thread_missing(
    archived: bool,
    thread_id: &str,
    started_at: Instant,
    thread: &Value,
) {
    let elapsed = started_at.elapsed().as_millis();
    if elapsed < SLOW_RUNTIME_COLLECT_THREAD_MS {
        return;
    }
    log_executor_event(
        "runtime work collect slow skipped thread",
        &[
            ("archived", archived.to_string()),
            ("elapsed_ms", elapsed.to_string()),
            ("thread_id", thread_id.to_owned()),
            (
                "thread_json_bytes",
                crate::json_size::encoded_len(thread).to_string(),
            ),
        ],
    );
}

#[cfg(not(debug_assertions))]
pub(super) fn log_slow_runtime_collect_thread_missing(
    _archived: bool,
    _thread_id: &str,
    _started_at: Instant,
    _thread: &Value,
) {
}

#[cfg(debug_assertions)]
pub(super) fn log_runtime_work_list_diagnostic(
    stage: &str,
    started_at: Instant,
    stage_started_at: Instant,
    fields: &[(&str, String)],
) {
    let mut diagnostic_fields = vec![
        ("stage", stage.to_owned()),
        ("elapsed_ms", elapsed_ms(started_at)),
        ("stage_elapsed_ms", elapsed_ms(stage_started_at)),
    ];
    if let Some(rss_kb) = current_process_max_rss_kb() {
        diagnostic_fields.push(("max_rss_kb", rss_kb.to_string()));
    }
    diagnostic_fields.extend(fields.iter().map(|(key, value)| (*key, value.clone())));
    log_executor_event("runtime work list diagnostic", &diagnostic_fields);
}

#[cfg(not(debug_assertions))]
pub(super) fn log_runtime_work_list_diagnostic(
    _stage: &str,
    _started_at: Instant,
    _stage_started_at: Instant,
    _fields: &[(&str, String)],
) {
}

#[cfg(all(debug_assertions, not(windows)))]
fn current_process_max_rss_kb() -> Option<u64> {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) } != 0 {
        return None;
    }
    let max_rss = unsafe { usage.assume_init().ru_maxrss };
    #[cfg(target_os = "macos")]
    {
        Some((max_rss as u64).saturating_div(1024))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Some(max_rss as u64)
    }
}

#[cfg(all(debug_assertions, windows))]
fn current_process_max_rss_kb() -> Option<u64> {
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    let mut counters = std::mem::MaybeUninit::<PROCESS_MEMORY_COUNTERS>::uninit();
    let ok = unsafe {
        GetProcessMemoryInfo(
            GetCurrentProcess(),
            counters.as_mut_ptr(),
            std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        )
    };
    if ok == 0 {
        return None;
    }
    let counters = unsafe { counters.assume_init() };
    Some((counters.PeakWorkingSetSize as u64).saturating_div(1024))
}

fn strip_untrusted_remote_attachment_paths(payload: &mut Value) {
    fn sanitize_attachment_list(value: &mut Value) {
        let Some(items) = value.as_array_mut() else {
            return;
        };
        for item in items {
            let Some(object) = item.as_object_mut() else {
                continue;
            };
            for key in [
                "local_path",
                "localPath",
                "local_preview_url",
                "localPreviewUrl",
                "file_path",
                "filePath",
            ] {
                object.remove(key);
            }
        }
    }

    fn walk(value: &mut Value) {
        match value {
            Value::Object(map) => {
                if let Some(attachments) = map.get_mut("attachments") {
                    sanitize_attachment_list(attachments);
                }
                for child in map.values_mut() {
                    walk(child);
                }
            }
            Value::Array(items) => {
                for item in items {
                    walk(item);
                }
            }
            _ => {}
        }
    }

    walk(payload);
}

#[cfg(test)]
mod outcome_tests {
    use super::*;
    use crate::runtime_work::store::PortableTurnStatus;

    #[tokio::test]
    async fn member_outcome_returns_only_the_bound_terminal_turn() {
        let (mut handler, root) =
            super::super::tests::isolated_runtime_work_handler("member-outcome");
        let database = root.join("tasks.sqlite");
        handler.store = RuntimeWorkStore::open_device(root.join("index.json"), &database, true);
        handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
            backend_url: "https://backend.test".into(),
            auth_token: "fixture".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        })));
        let task = "queue-31";
        let turn = "queue-31-execution-31";
        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            task.into(),
            "".into(),
            "Issue".into(),
            "acp",
        );
        link.runtime_handle = json!({
            "origin": {"type":"board_task","dispatch_kind":"collaboration_group",
                "dispatchRole":"member","executionId":31},
            "executionRequest": {"user_id":7}
        });
        handler.store.try_upsert_task(link).unwrap();
        let call = |user, tasks| {
            handler.handle_runtime_rpc(json!({
                "method":"runtime.tasks.reconcile","payload":{"userId":user,"tasks":tasks}
            }))
        };
        let target = json!({"taskId":task,"turnId":turn,"executionId":31});
        let observed = call(7, json!([target.clone()])).await.unwrap();
        assert!(observed["tasks"][0].get("executionOutcome").is_none());
        handler.store.record_shell_outcome(
            task, turn,
            json!({"id":format!("{task}:assistant:{turn}"),"role":"assistant","turnId":turn,"content":""}),
            1, Some(PortableTurnStatus::Completed),
        ).unwrap();
        let observed = call(
            7,
            json!([
                target,
                {"taskId":task,"turnId":null,"executionId":32},
                {"taskId":task,"turnId":"other-turn","executionId":31},
                {"taskId":"missing","turnId":null,"executionId":33},
            ]),
        )
        .await
        .unwrap();
        let tasks = observed["tasks"].as_array().unwrap();
        assert_eq!(tasks.len(), 3);
        assert_eq!(
            tasks[0]["executionOutcome"],
            json!({
                "turnId":turn,"executionId":31,"status":"completed","content":"",
            })
        );
        assert_eq!(
            tasks[1],
            json!({
                "taskId":task,"executionId":32,"status":"unknown","running":false,
            })
        );
        assert!(tasks[2].get("executionOutcome").is_none());
        assert_eq!(
            call(8, json!([target])).await.unwrap_err().code,
            "permission_denied"
        );
        assert_eq!(
            call(7, json!(vec![target; 101])).await.unwrap_err().code,
            "bad_request"
        );
        drop(handler);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn provider_receipt_is_bound_to_the_launched_request() {
        use crate::runtime_work::local_execution::PersistedLocalExecution;
        for runtime in ["claude_code", "acp"] {
            let mut task = RuntimeTaskLink::new_pending_with_runtime(
                "task".into(),
                "".into(),
                "Issue".into(),
                runtime,
            );
            task.runtime_handle =
                json!({"lastTurnId":"request","origin":{"dispatchRole":"manager"}});
            task.running = false;
            task.status = "done".into();
            assert_eq!(manager_outcome(&task, "request"), None);
            task.completed_at = Some(1);
            for (status, expected) in [
                ("done", "completed"),
                ("failed", "failed"),
                ("cancelled", "cancelled"),
            ] {
                task.status = status.into();
                assert_eq!(manager_outcome(&task, "request"), Some(expected));
                assert_eq!(manager_outcome(&task, "next"), None);
                let saved = PersistedLocalExecution::from_runtime(&task).unwrap();
                task.completed_at = None;
                saved.restore(&mut task);
                assert_eq!(manager_outcome(&task, "request"), Some(expected));
            }
            let previous = PersistedLocalExecution::from_runtime(&task).unwrap();
            task.runtime_handle["lastTurnId"] = json!("next");
            task.running = true;
            task.status = "running".into();
            task.completed_at = None;
            let tail =
                json!({"role":"assistant","turnId":"request","status":"done","completedAt":1});
            let saved =
                PersistedLocalExecution::from_runtime_with_latest_message(&task, Some(&tail))
                    .unwrap();
            task.running = false;
            saved.restore(&mut task);
            assert_eq!(manager_outcome(&task, "next"), Some("cancelled"));
            assert_eq!(manager_outcome(&task, "request"), None);
            task.running = true;
            let mut current = tail.clone();
            current["turnId"] = json!("next");
            let committed =
                PersistedLocalExecution::from_runtime_with_latest_message(&task, Some(&current))
                    .unwrap();
            task.running = false;
            committed.restore(&mut task);
            assert_eq!(manager_outcome(&task, "next"), Some("completed"));
            let legacy: PersistedLocalExecution =
                serde_json::from_value(json!({"status":"done","completed_at":1})).unwrap();
            task.runtime_handle["messages"] = json!([tail]);
            legacy.clone().restore(&mut task);
            assert_eq!(manager_outcome(&task, "next"), None);
            task.runtime_handle["messages"] = json!([current]);
            legacy.restore(&mut task);
            assert_eq!(manager_outcome(&task, "next"), Some("completed"));
            previous.restore(&mut task);
            assert_eq!(manager_outcome(&task, "next"), None);
        }
    }

    #[tokio::test]
    async fn manager_goal_keeps_the_opening_request() {
        use crate::runtime_work::lifecycle::{begin_native_request, settle_native_execution};
        let (mut handler, root) =
            super::super::tests::isolated_runtime_work_handler("manager-goal");
        let index = root.join("index.json");
        let database = root.join("tasks.sqlite");
        handler.store = RuntimeWorkStore::open_device(index.clone(), &database, true);
        let mut task = RuntimeTaskLink::new_pending_with_runtime(
            "task".into(),
            "".into(),
            "Issue".into(),
            "codex",
        );
        begin_native_request(&mut task);
        let state = task.execution_state.as_mut().unwrap();
        state.request_turn_id = Some("opening".into());
        state.latest_turn_id = Some("opening".into());
        task.runtime_handle = json!({"origin":{"dispatchRole":"manager"}});
        handler.upsert_local_task(task);
        handler.record_runtime_turn_id("task", "request", "opening", None);
        handler.record_runtime_turn_id("task", "continuation", "continuation", None);
        let mut task = handler.local_task_link("task").unwrap();
        task.execution_state.as_mut().unwrap().latest_turn_id = Some("continuation".into());
        settle_native_execution(&mut task, "succeeded");
        assert_eq!(manager_outcome(&task, "request"), Some("completed"));
        assert_eq!(manager_outcome(&task, "next"), None);
        handler.store.try_upsert_task(task).unwrap();
        handler.store = RuntimeWorkStore::open_device(index, &database, true);
        let mut task = handler.local_task_link("task").unwrap();
        assert!(task.execution_state.is_none());
        assert_eq!(manager_outcome(&task, "request"), Some("completed"));
        assert_eq!(manager_outcome(&task, "next"), None);
        task.runtime_handle["lastRequestTurnId"] = json!("next");
        task.runtime_handle["turnIdsBySubtask"]["next"] = json!("opening");
        assert_eq!(manager_outcome(&task, "next"), None);
        task.runtime_handle["lastRequestTurnId"] = json!("request");
        task.runtime_handle["managerContinuation"] = Value::Null;
        assert_eq!(manager_outcome(&task, "request"), None);
        drop(handler);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn manager_receipt_requires_current_native_binding() {
        use crate::runtime_work::lifecycle::{begin_native_request, settle_native_execution};
        let mut task = RuntimeTaskLink::new_pending_with_runtime(
            "task".into(),
            "".into(),
            "Issue".into(),
            "codex",
        );
        task.runtime_handle = json!({"lastTurnId":"native","lastRequestTurnId":"req","turnIdsBySubtask":{"req":"native"}});
        for (outcome, status) in [
            ("succeeded", "completed"),
            ("failed", "failed"),
            ("cancelled", "cancelled"),
        ] {
            begin_native_request(&mut task);
            let state = task.execution_state.as_mut().unwrap();
            state.request_turn_id = Some("native".into());
            state.latest_turn_id = Some("native".into());
            settle_native_execution(&mut task, outcome);
            assert_eq!(manager_outcome(&task, "req"), Some(status));
            task.execution_state = None;
            assert_eq!(manager_outcome(&task, "req"), Some(status));
            assert_eq!(manager_outcome(&task, "next"), None);
        }
    }

    #[tokio::test]
    async fn reconciliation_uses_the_persisted_codex_terminal_state_after_restart() {
        let (mut handler, root) =
            super::super::tests::isolated_runtime_work_handler("reconcile-codex-terminal");
        let index = root.join("index.json");
        let database = root.join("tasks.sqlite");
        handler.store = RuntimeWorkStore::open_device(index.clone(), &database, true);
        let mut task = RuntimeTaskLink::new_pending_with_runtime(
            "queue-32".into(),
            "".into(),
            "Issue".into(),
            "codex",
        );
        task.status = "done".into();
        task.turn_status = Some("completed".into());
        task.completed_at = Some(1);
        task.runtime_handle = json!({
            "origin": {"type":"board_task","executionId":32},
            "lastTurnId": "native-turn",
        });
        handler.store.try_upsert_task(task).unwrap();
        handler.store = RuntimeWorkStore::open_device(index, &database, true);
        let snapshot = handler
            .reconcile_task_outcomes(&json!({
                "userId":7,"tasks":[{"taskId":"queue-32","executionId":32,"turnId":null}],
            }))
            .unwrap();
        assert_eq!(
            snapshot["tasks"][0],
            json!({
                "taskId":"queue-32","executionId":32,"status":"done","running":false,"turnStatus":"completed",
            })
        );
        drop(handler);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn remote_rpc_strips_caller_supplied_local_attachment_paths() {
        let mut payload = json!({
            "attachments": [{
                "id": -42,
                "filename": "note.txt",
                "mime_type": "text/plain",
                "local_path": "/etc/passwd",
                "localPath": "/etc/passwd",
                "local_preview_url": "/etc/passwd",
                "localPreviewUrl": "/etc/passwd",
                "file_path": "/etc/passwd",
                "filePath": "/etc/passwd",
            }],
            "userMessagePresentation": {
                "attachments": [{
                    "id": -43,
                    "filename": "img.png",
                    "local_path": "/Users/victim/.ssh/id_rsa",
                }]
            },
            "executionRequest": {
                "attachments": [{
                    "id": -44,
                    "filename": "doc.pdf",
                    "localPreviewUrl": "/etc/hosts",
                }]
            },
            "initialMessageSequence": {
                "id": "batch-1",
                "steps": [{
                    "id": "step-1",
                    "mode": "normal",
                    "content": "hello",
                    "attachments": [{
                        "id": -45,
                        "filename": "seq.png",
                        "local_path": "/etc/shadow",
                    }]
                }]
            },
            "batch": {
                "id": "batch-2",
                "steps": [{
                    "id": "step-2",
                    "mode": "normal",
                    "content": "append",
                    "attachments": [{
                        "id": -46,
                        "filename": "append.png",
                        "localPath": "/Users/example/.wegent-executor/workspace/attachments/draft/1/a.png",
                    }]
                }]
            },
            "change": {
                "kind": "edit",
                "step": {
                    "id": "step-2",
                    "mode": "normal",
                    "content": "edited",
                    "attachments": [{
                        "id": -47,
                        "filename": "edit.png",
                        "local_preview_url": "/Users/example/.wegent-executor/workspace/attachments/draft/1/b.png",
                    }]
                }
            }
        });
        strip_untrusted_remote_attachment_paths(&mut payload);

        let top = payload["attachments"][0].as_object().unwrap();
        assert_eq!(top.get("id").and_then(Value::as_i64), Some(-42));
        assert_eq!(
            top.get("filename").and_then(Value::as_str),
            Some("note.txt")
        );
        for key in [
            "local_path",
            "localPath",
            "local_preview_url",
            "localPreviewUrl",
            "file_path",
            "filePath",
        ] {
            assert!(!top.contains_key(key), "key {key} must be stripped");
        }
        assert!(payload["userMessagePresentation"]["attachments"][0]
            .get("local_path")
            .is_none());
        assert!(payload["executionRequest"]["attachments"][0]
            .get("localPreviewUrl")
            .is_none());
        assert!(
            payload["initialMessageSequence"]["steps"][0]["attachments"][0]
                .get("local_path")
                .is_none()
        );
        assert!(payload["batch"]["steps"][0]["attachments"][0]
            .get("localPath")
            .is_none());
        assert!(payload["change"]["step"]["attachments"][0]
            .get("local_preview_url")
            .is_none());
    }
}
