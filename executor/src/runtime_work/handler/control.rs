//! Application operations shared by the managed control MCP and Runtime clients.
use super::dispatch::boxed_rpc;
use super::*;
use crate::workbench_control::{self, ControlContext, ControlService};
use futures_util::{stream, StreamExt};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

mod assistant_approval;
mod assistant_calendar;
mod assistants;
mod authority;
pub(super) mod connection_events;
mod execution;
mod intent;
mod materialization;
mod new_conversation;
mod query;
mod remote_continuation;
mod schedules;
mod settings;
mod supervisor_control;
use authority::ControlOperationAuthority;
use remote_continuation::validate_continuation_target;
#[cfg(test)]
mod app_tests;
#[cfg(all(test, unix))]
mod local_execution_tests;
#[cfg(test)]
mod tests;

fn conversation_reference_addresses(context: &Value) -> Option<&serde_json::Map<String, Value>> {
    let entry = &context["referencedConversations"];
    if entry["kind"] != "application" {
        return None;
    }
    entry["addresses"].as_object()
}

impl ControlService for RuntimeWorkRpcHandler {
    fn checkpoint_ci_waits(&self, deadline: std::time::Instant) -> std::io::Result<()> {
        self.store.checkpoint_ci_waits(deadline)
    }

    fn call<'a>(
        &'a self,
        context: &'a ControlContext,
        operation: &'a str,
        arguments: Value,
    ) -> futures_util::future::BoxFuture<'a, Result<Value, AppIpcError>> {
        self.control_operation(context, operation, arguments)
    }

    fn account_connection<'a>(
        &'a self,
        context: &'a ControlContext,
    ) -> futures_util::future::BoxFuture<'a, Result<Option<ConnectionConfig>, AppIpcError>> {
        Box::pin(async move {
            self.validate_control_context(context)?;
            self.control_account_connection(context).await
        })
    }

    fn configuration_connection<'a>(
        &'a self,
        context: &'a ControlContext,
    ) -> futures_util::future::BoxFuture<'a, Result<Option<ConnectionConfig>, AppIpcError>> {
        Box::pin(async move {
            self.validate_control_origin(context, true)?;
            let Some(scope) = self.trusted_control_account_scope(context).await? else {
                return Ok(None);
            };
            Ok(self
                .control_account_connection(context)
                .await?
                .filter(|connection| {
                    super::turns::ControlAccountScope::from_connection(connection).as_ref()
                        == Some(&scope)
                }))
        })
    }
}

impl RuntimeWorkRpcHandler {
    fn control_operation<'a>(
        &'a self,
        context: &'a ControlContext,
        operation: &'a str,
        mut args: Value,
    ) -> futures_util::future::BoxFuture<'a, Result<Value, AppIpcError>> {
        let assistant = match operation {
            "list_assistants" => Some(ControlOperationAuthority::DirectRead),
            "propose_assistant" => Some(ControlOperationAuthority::DirectConfiguration),
            _ => None,
        };
        let calendar = matches!(
            operation,
            "list_assistant_schedules"
                | "create_assistant_schedule"
                | "update_assistant_schedule"
                | "list_assistant_schedule_runs"
        );
        let required_authority = if let Some(required) = assistant {
            required
        } else if workbench_control::is_scoped_connection_event_operation(operation) {
            ControlOperationAuthority::ScopedConnectionEvents
        } else if calendar
            || matches!(
                operation,
                "get_workbench_settings"
                    | "update_workbench_settings"
                    | "set_conversation_goal"
                    | "set_conversation_supervisor"
                    | "run_conversation_supervisor_now"
            )
        {
            ControlOperationAuthority::DirectConfiguration
        } else {
            ControlOperationAuthority::Personal
        };
        if let Err(error) = self
            .validate_control_authority(context, required_authority)
            .and_then(|_| workbench_control::validate_arguments(operation, &args))
        {
            return boxed_rpc(move || async move { Err(error) });
        }
        if let Some(required) = assistant {
            return boxed_rpc(move || async move {
                self.control_assistants(context, operation, required, args)
                    .await
            });
        }
        if calendar {
            return boxed_rpc(move || async move {
                self.control_assistant_calendar(context, operation, args)
                    .await
            });
        }
        if operation == "read_conversation" {
            if let Some(reference) = args["conversation_id"]
                .as_str()
                .filter(|id| id.starts_with("reference:"))
            {
                match self.resolve_control_reference(context, reference) {
                    Ok(id) => args["conversation_id"] = json!(id),
                    Err(error) => return boxed_rpc(move || async move { Err(error) }),
                }
            }
        }
        if operation.contains("automation") {
            return boxed_rpc(move || async move {
                let personal = Self {
                    automation_store: self.automation_store.for_personal_automations(),
                    ..self.clone()
                };
                personal.control_schedule(context, operation, args).await
            });
        }
        // Use the Runtime dispatcher so only the selected branch occupies a worker's stack.
        match operation {
            "start_temporary_connection"
            | "validate_connection_manifest"
            | "list_connection_event_providers"
            | "list_connection_event_resources"
            | "subscribe_connection_events"
            | "list_connection_event_subscriptions"
            | "cancel_connection_event_subscription" => boxed_rpc(move || async move {
                self.control_connection_events(context, operation, args)
                    .await
            }),
            "present_interaction" => {
                boxed_rpc(move || async move { workbench_control::apps::present(args) })
            }
            "get_control_context" => boxed_rpc(move || async move {
                let scope = if self
                    .backend_connection_snapshot()
                    .is_ok_and(|value| value.is_some())
                {
                    "all"
                } else {
                    "current_device"
                };
                Ok(json!({
                    "conversation_id": workbench_control::conversation_id(&self.device_id, &context.task_id),
                    "device_id": self.device_id,
                    "scope": scope,
                    "continuation_scope":"owned_devices",
                    "other_tools":["wework_space","wework_notifications"]
                }))
            }),
            "list_devices" => boxed_rpc(move || async move {
                self.control_list_devices_filtered(context, &args).await
            }),
            "list_projects" | "search_projects" => {
                boxed_rpc(
                    move || async move { self.control_list_device_projects(context, &args).await },
                )
            }
            "resolve_model" => {
                boxed_rpc(move || async move { self.control_resolve_model(context, &args).await })
            }
            "list_conversations" | "search_conversations" => {
                boxed_rpc(move || async move { self.control_query(context, operation, args).await })
            }
            "get_conversation" | "read_conversation"
                if args["conversation_id"].as_str().is_some_and(|id| {
                    id.starts_with("cloudconv_")
                        || workbench_control::conversation_address(id)
                            .is_ok_and(|(device, _)| device != self.device_id)
                }) =>
            {
                boxed_rpc(move || async move {
                    self.control_remote_read(context, operation, args).await
                })
            }
            "get_conversation" | "read_conversation" => boxed_rpc(move || async move {
                workbench_control::read_budget::ReadBudget::default()
                    .read(
                        &self.device_id,
                        operation,
                        self.control_local_query(Some(context), operation, args),
                    )
                    .await
            }),
            "continue_conversation"
                if args["conversation_id"].as_str().is_some_and(|id| {
                    workbench_control::conversation_address(id)
                        .is_ok_and(|(device, _)| device != self.device_id)
                }) =>
            {
                boxed_rpc(move || async move { self.control_continue_remote(context, args).await })
            }
            "get_operation" => {
                boxed_rpc(move || async move { self.control_get_operation(context, &args).await })
            }
            "create_conversation" => {
                boxed_rpc(move || async move { self.control_create(context, args).await })
            }
            "find_conversations_by_change_request" => {
                boxed_rpc(move || async move { self.control_find_pr(&args) })
            }
            "get_workbench_settings" | "update_workbench_settings" => boxed_rpc(
                move || async move { self.control_workbench_settings(context, args).await },
            ),
            "get_runtime_settings" => {
                boxed_rpc(move || async move { self.get_runtime_settings().await })
            }
            "get_runtime_capacity" => {
                boxed_rpc(move || async move { self.get_runtime_capacity().await })
            }
            "list_models" => boxed_rpc(move || async move { self.runner_catalog().await }),
            _ => boxed_rpc(move || async move {
                if operation == "continue_conversation" {
                    let link = self.read_control_target(
                        &args,
                        RuntimeTaskLink::control_continuation_snapshot,
                    )?;
                    validate_continuation_target(&link, &self.device_id)?;
                    self.authorize_control_target(context, &link).await?;
                    return self.control_continue(context, link, args).await;
                }
                let link = self.control_target(&args)?;
                self.authorize_control_target(context, &link).await?;
                if restricted_execution(&link)
                    && !operation.starts_with("get_")
                    && operation != "read_conversation"
                {
                    return Err(control_target_restriction(
                        &self.device_id,
                        &link.local_task_id,
                        link.runtime_handle.get("origin"),
                    ));
                }
                match operation {
                    "bind_change_request" => self.control_bind_pr(link, &args),
                    _ => self.control_mutation(context, operation, link, args).await,
                }
            }),
        }
    }

    fn resolve_control_reference(
        &self,
        context: &ControlContext,
        reference: &str,
    ) -> Result<String, AppIpcError> {
        let submitted = context
            .request
            .extra
            .get("additionalContext")
            .or_else(|| context.request.extra.get("additional_context"))
            .and_then(conversation_reference_addresses)
            .and_then(|addresses| addresses.get(reference));
        let active;
        let address = if submitted.is_some() {
            submitted
        } else {
            active = self.active_codex_transcript_items.lock().map_err(|_| {
                AppIpcError::new("unavailable", "Conversation execution state is unavailable")
            })?;
            active
                .get(&context.task_id)
                .and_then(|turn| turn.guidance_references.get(reference))
        };
        if let Some([Value::String(device), Value::String(task)]) =
            address.and_then(Value::as_array).map(Vec::as_slice)
        {
            if !device.is_empty() && !task.is_empty() {
                return Ok(workbench_control::conversation_id(device, task));
            }
        }
        Err(AppIpcError::new(
            "bad_request",
            "Select a conversation reference from this execution",
        ))
    }

    pub(super) fn record_guidance_references(
        &self,
        task_id: &str,
        thread_id: &str,
        turn_id: &str,
        context: Option<&Value>,
    ) {
        let Some(addresses) = context.and_then(conversation_reference_addresses) else {
            return;
        };
        // A steer can see Running from the turn/start response before turn/started
        // has initialized the native transcript. Serialize initialization with delivery.
        let Ok(_delivery) = self.codex_notification_delivery.lock() else {
            return;
        };
        let is_current = self.store.read_task(task_id, |link| {
            link.thread_id.as_deref() == Some(thread_id)
                && crate::runtime_work::lifecycle::native_execution_state(link).is_some_and(
                    |state| {
                        state.turn_id.as_deref() == Some(turn_id)
                            && state.phase
                                == crate::runtime_work::lifecycle::NativeExecutionPhase::Running
                    },
                )
        }) == Some(true);
        if !is_current {
            return;
        }
        let initialized = self
            .active_codex_transcript_items
            .lock()
            .is_ok_and(|items| {
                items
                    .get(task_id)
                    .is_some_and(|turn| turn.thread_id == thread_id && turn.turn_id == turn_id)
            });
        if !initialized {
            self.begin_active_codex_transcript(task_id, thread_id, turn_id);
        }
        let Ok(mut active) = self.active_codex_transcript_items.lock() else {
            return;
        };
        let Some(turn) = active
            .get_mut(task_id)
            .filter(|turn| turn.thread_id == thread_id && turn.turn_id == turn_id)
        else {
            return;
        };
        for (reference, address) in addresses {
            turn.guidance_references
                .entry(reference.clone())
                .or_insert_with(|| address.clone());
        }
    }

    fn control_target(&self, args: &Value) -> Result<RuntimeTaskLink, AppIpcError> {
        self.read_control_target(args, Clone::clone)
    }

    fn read_control_target<T>(
        &self,
        args: &Value,
        read: impl FnOnce(&RuntimeTaskLink) -> T,
    ) -> Result<T, AppIpcError> {
        let (device, task) = workbench_control::conversation_address(
            args["conversation_id"].as_str().unwrap_or_default(),
        )?;
        if device != self.device_id {
            return Err(AppIpcError::new(
                "wrong_device",
                "Call the control service on the conversation's owning device",
            ));
        }
        self.store
            .read_retained_task(&task, read)
            .ok_or_else(|| AppIpcError::new("not_found", "Conversation not found"))
    }

    async fn authorize_control_target(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        if !cloud_bound(link) {
            return Ok(());
        }
        self.authorize_bound_control_task(context, &link.local_task_id)
            .await
    }

    async fn authorize_bound_control_task(
        &self,
        context: &ControlContext,
        task: &str,
    ) -> Result<(), AppIpcError> {
        // The desktop resolves current owner/binding/project permissions through
        // cloud-context before reading locally. A transcript RPC to this device
        // would incorrectly require enabling remote control for local data.
        match self
            .cloud_task_access(context, &self.cloud_device_id()?, task)
            .await
        {
            Ok(()) => Ok(()),
            Err(error) if error.code == CLOUD_CONTEXT_MISSING => {
                Err(AppIpcError::new("permission_denied", error.message))
            }
            Err(error) => Err(error),
        }
    }

    async fn authorize_connection_event_target(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        if !cloud_bound(link) {
            return Ok(());
        }
        if context.use_runtime_backend || !context.allows_personal_control() {
            let mut runtime_context = context.clone();
            if self.backend_connection_snapshot()?.is_some() {
                runtime_context.use_runtime_backend = true;
            } else if runtime_context
                .task_authority
                .is_some_and(|authority| authority.delegated)
            {
                return Err(AppIpcError::new(
                    "cloud_unavailable",
                    "Current user cloud connection is required",
                ));
            }
            return self.authorize_control_target(&runtime_context, link).await;
        }
        self.authorize_control_target(context, link).await
    }

    /// Ask the backend which cloud project owns one task.
    ///
    /// The endpoint answers 404 when no `execution` loop item is bound to the
    /// task. Callers decide whether that means "not project-owned" for a read
    /// or "no live binding" for a mutation.
    async fn cloud_task_access(
        &self,
        context: &ControlContext,
        device: &str,
        task: &str,
    ) -> Result<(), AppIpcError> {
        self.control_http(
            context,
            reqwest::Method::GET,
            &cloud_task_context_path(device, task),
            None,
        )
        .await
        .and_then(|value| authorize_cloud_context_response(&value))
    }

    pub(super) async fn authorize_device_transcript(
        &self,
        owner: i64,
        payload: &Value,
    ) -> Result<(), AppIpcError> {
        let denied = || {
            AppIpcError::new(
                "permission_denied",
                "The transcript is outside the device read scope",
            )
        };
        let task_id = runtime_task_id(payload).ok_or_else(denied)?;
        let cloud = self
            .store
            .read_retained_task(&task_id, |link| {
                let requested = runtime_session_id_from_payload(payload);
                if requested.is_some() && requested != runtime_session_id_from_link(link) {
                    return None;
                }
                Some(cloud_bound(link))
            })
            .flatten()
            .ok_or_else(denied)?;
        if cloud {
            let connection = self.require_runtime_connection()?;
            if Self::local_connection_user(&connection)? != owner {
                return Err(denied());
            }
            let context = Self::runtime_http_on(
                &connection,
                reqwest::Method::GET,
                &cloud_task_context_path(&self.cloud_device_id()?, &task_id),
                None,
            )
            .await?;
            authorize_cloud_context_response(&context)?;
        }
        Ok(())
    }

    /// Read access keeps working for a task that carries no project binding.
    async fn authorize_cloud_read(
        &self,
        context: &ControlContext,
        device: &str,
        task: &str,
    ) -> Result<(), AppIpcError> {
        match self.cloud_task_access(context, device, task).await {
            Ok(()) => Ok(()),
            Err(error) if error.code == CLOUD_CONTEXT_MISSING => Ok(()),
            Err(error) => Err(error),
        }
    }

    async fn authorize_read_target(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        if cloud_bound(link) {
            self.authorize_cloud_read(context, &self.cloud_device_id()?, &link.local_task_id)
                .await?;
        }
        Ok(())
    }

    async fn control_backend(
        &self,
        context: &ControlContext,
        path: &str,
        body: Value,
    ) -> Result<Value, AppIpcError> {
        self.control_http(context, reqwest::Method::POST, path, Some(body))
            .await
    }

    async fn control_http(
        &self,
        context: &ControlContext,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, AppIpcError> {
        let connection = self.control_account_connection(context).await?;
        let proof = connection
            .as_ref()
            .filter(|connection| {
                connection.auth_token.starts_with("wg-")
                    && !context.use_runtime_backend
                    && method == reqwest::Method::POST
                    && matches!(
                        path,
                        "/runtime-work/create"
                            | "/runtime-work/send"
                            | "/runtime-work/transcript"
                            | "/runtime-work/rename"
                            | "/runtime-work/archive"
                            | "/runtime-work/archived-conversations/unarchive"
                            | "/runtime-work/cancel"
                            | "/runtime-work/guidance"
                    )
            })
            .and(context.request.auth_token.as_deref());
        let (backend, token) = if let Some(connection) = connection {
            (connection.backend_url, connection.auth_token)
        } else {
            let backend =
                crate::agents::request_backend_url(&context.request).ok_or_else(|| {
                    AppIpcError::new(
                        "cloud_unavailable",
                        "Current user cloud connection is required",
                    )
                })?;
            let token = context
                .request
                .auth_token
                .as_ref()
                .filter(|token| !token.is_empty())
                .ok_or_else(|| {
                    AppIpcError::new(
                        "cloud_unavailable",
                        "Current user cloud authorization is required",
                    )
                })?;
            (backend, token.clone())
        };
        let client = crate::agents::backend_url::backend_http_client()
            .map_err(|_| AppIpcError::new("cloud_unavailable", "Backend client unavailable"))?;
        let timeout = if path == "/runtime-work/create" {
            150
        } else {
            60
        };
        let reads_cloud_context =
            method == reqwest::Method::GET && path.starts_with("/v1/runtime-tasks/cloud-context");
        let mut request = client
            .request(
                method,
                crate::agents::runtime_capabilities::api_url(&backend, &format!("/api{path}"))
                    .map_err(|_| {
                        AppIpcError::new("invalid_configuration", "Invalid backend API URL")
                    })?,
            )
            .bearer_auth(token)
            .timeout(Duration::from_secs(timeout));
        if let Some(proof) = proof {
            let mut header = reqwest::header::HeaderValue::from_str(proof).map_err(|_| {
                AppIpcError::new(
                    "invalid_configuration",
                    "Invalid personal execution credential",
                )
            })?;
            header.set_sensitive(true);
            request = request.header("X-Wework-Control-Task", header);
        }
        if let Some(body) = &body {
            request = request.json(body);
        }
        let response = request.send().await.map_err(|error| {
            AppIpcError::new(
                "cloud_unavailable",
                format!("Wework backend request failed: {error}"),
            )
        })?;
        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            let detail = backend_error_detail(&body);
            let code = if status.is_client_error() && path == "/runtime-work/create" {
                "backend_request_rejected"
            } else if reads_cloud_context
                && status == reqwest::StatusCode::NOT_FOUND
                && detail == "Cloud context not found"
            {
                CLOUD_CONTEXT_MISSING
            } else if status == reqwest::StatusCode::UNPROCESSABLE_ENTITY {
                "backend_validation_error"
            } else if matches!(status.as_u16(), 401 | 403 | 404) {
                "permission_denied"
            } else if status.is_server_error() {
                "backend_unavailable"
            } else {
                "backend_request_rejected"
            };
            log_executor_event(
                "Wework control backend request failed",
                &[
                    ("path", path.to_owned()),
                    ("http_status", status.as_u16().to_string()),
                    ("code", code.to_owned()),
                ],
            );
            return Err(AppIpcError::new(
                code,
                if detail.is_empty() {
                    format!("Wework request returned {status}")
                } else {
                    format!("Wework request returned {status}: {detail}")
                },
            ));
        }
        if response.status() == reqwest::StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        response
            .json()
            .await
            .map_err(|_| AppIpcError::new("invalid_response", "Invalid Wework backend response"))
    }

    async fn desktop_control_connection(
        &self,
        context: &ControlContext,
        required: ControlOperationAuthority,
    ) -> Result<Option<ConnectionConfig>, AppIpcError> {
        if context.use_runtime_backend
            || !context.matches_request()
            || context
                .task_authority
                .is_some_and(|authority| authority.delegated)
        {
            return Ok(None);
        }
        use super::turns::ControlAccountScope;
        let Some(scope) = self
            .store
            .read_loaded_task(&context.task_id, |caller| {
                required.desktop_scope(context, caller)
            })
            .flatten()
        else {
            return Ok(None);
        };
        if self
            .backend_connection_snapshot()?
            .is_some_and(|connection| connection.auth_token.starts_with("wg-"))
        {
            return Ok(None);
        }
        self.verified_desktop_session()
            .await?
            .filter(|connection| {
                ControlAccountScope::from_connection(connection).as_ref() == Some(&scope)
                    && context.request.extra["user_id"].as_i64() == Some(scope.user)
            })
            .map(Some)
            .ok_or_else(|| {
                AppIpcError::new(
                    "permission_denied",
                    "The calling conversation must belong to the authenticated Desktop account",
                )
            })
    }

    async fn control_account_connection(
        &self,
        context: &ControlContext,
    ) -> Result<Option<ConnectionConfig>, AppIpcError> {
        if context.use_runtime_backend {
            return self.require_runtime_connection().map(Some);
        }
        if let Some(connection) = self
            .desktop_control_connection(context, ControlOperationAuthority::Personal)
            .await?
        {
            return Ok(Some(connection));
        }
        let Some(credential) = context.task_authority else {
            return Ok(None);
        };
        if credential.delegated {
            return Err(AppIpcError::new(
                "permission_denied",
                "A delegated task cannot use the connected account for personal control",
            ));
        }
        let mut connection = self.require_runtime_connection()?;
        if connection.authenticated_user_id.is_none() {
            let _initializing = self.connection_owner_initialization.lock().await;
            connection = self.require_runtime_connection()?;
            if connection.authenticated_user_id.is_none() {
                self.initialize_connection_service_owner().await?;
                connection = self.require_runtime_connection()?;
            }
        }
        let owner = Self::local_connection_user(&connection)?;
        if context.request.extra["user_id"].as_i64() != Some(owner)
            || credential.user_id != Some(owner)
        {
            return Err(AppIpcError::new(
                "permission_denied",
                "The calling conversation must belong to the connected account",
            ));
        }
        Ok(Some(connection))
    }

    async fn control_authorized_links(
        &self,
        context: &ControlContext,
        links: Vec<RuntimeTaskLink>,
    ) -> (Vec<RuntimeTaskLink>, BTreeMap<String, usize>) {
        let total = links.len();
        let (mut authorized, cloud): (Vec<_>, Vec<_>) =
            links.into_iter().partition(|link| !cloud_bound(link));
        let mut checks = stream::iter(cloud.into_iter().map(|link| async move {
            let result = self.authorize_read_target(context, &link).await;
            (link, result)
        }))
        .buffer_unordered(8);
        let mut unavailable_reasons = BTreeMap::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while let Ok(Some((link, result))) = tokio::time::timeout_at(deadline, checks.next()).await
        {
            match result {
                Ok(()) => authorized.push(link),
                Err(error) => *unavailable_reasons.entry(error.code).or_insert(0) += 1,
            }
        }
        let unavailable: usize = unavailable_reasons.values().sum();
        let timed_out = total - authorized.len() - unavailable;
        if timed_out > 0 {
            unavailable_reasons.insert("authorization_timeout".into(), timed_out);
        }
        (authorized, unavailable_reasons)
    }

    fn control_task_view(&self, mut link: RuntimeTaskLink) -> Value {
        let active = self.is_active_local_task(&link.local_task_id);
        let queued = self.queued_local_task_position(&link.local_task_id);
        apply_local_execution_state(&mut link, active, queued);
        let mut task = crate::runtime_work::response::local_task_json(link.clone());
        task["project_key"] = json!(link.runtime_project_key);
        task["workspace_roots"] = json!(link.runtime_workspace_roots);
        query::remote::native_view(&self.device_id, task).expect("valid local task projection")
    }

    fn control_find_pr(&self, args: &Value) -> Result<Value, AppIpcError> {
        let url = canonical_pr(args["url"].as_str().unwrap_or_default())?;
        let items: Vec<Value> = self
            .store
            .list_public_catalog_task_summaries(|link| {
                link.status != "archived"
                    && !cloud_bound(link)
                    && link.runtime_handle["changeRequests"]
                        .as_array()
                        .is_some_and(|urls| urls.contains(&json!(url)))
            })
            .map_err(|_| {
                AppIpcError::new("catalog_unavailable", "The task catalog is unavailable")
            })?
            .into_iter()
            .map(|link| self.control_task_view(link))
            .collect();
        Ok(
            json!({"resolution":match items.len(){0=>"missing",1=>"unique",_=>"ambiguous"},"items":items,"url":url}),
        )
    }

    fn control_bind_pr(&self, link: RuntimeTaskLink, args: &Value) -> Result<Value, AppIpcError> {
        if cloud_bound(&link) {
            return Err(AppIpcError::new(
                "project_binding_required",
                "Use the existing project-space PR binding for cloud Issue conversations",
            ));
        }
        let url = canonical_pr(args["url"].as_str().unwrap_or_default())?;
        let updated = self
            .store
            .try_update_task(&link.local_task_id, |task| {
                let mut urls = task.runtime_handle["changeRequests"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                urls.retain(|value| value != &json!(url));
                if args["remove"] != true {
                    urls.push(json!(url));
                }
                task.runtime_handle["changeRequests"] = json!(urls);
            })
            .map_err(|_| {
                AppIpcError::new("control_storage_failed", "Could not persist PR binding")
            })?
            .ok_or_else(|| AppIpcError::new("not_found", "Conversation no longer exists"))?;
        emit_runtime_work_changed(&self.event_tx, &self.device_id, &link.local_task_id);
        Ok(self.control_task_view(updated))
    }

    async fn control_mutation(
        &self,
        context: &ControlContext,
        operation: &str,
        link: RuntimeTaskLink,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        if cloud_bound(&link) && !operation.starts_with("get_") {
            let address = json!({"deviceId":self.device_id,"taskId":link.local_task_id,"workspacePath":link.workspace_path});
            let (path, body) = match operation {
                "rename_conversation" => (
                    "/runtime-work/rename",
                    json!({"address":address,"title":args["title"]}),
                ),
                "archive_conversation" => ("/runtime-work/archive", address),
                "unarchive_conversation" => {
                    ("/runtime-work/archived-conversations/unarchive", address)
                }
                "cancel_conversation" => ("/runtime-work/cancel", address),
                "guide_conversation" => (
                    "/runtime-work/guidance",
                    json!({"address":address,"message":args["message"]}),
                ),
                _ => {
                    return Err(AppIpcError::new(
                        "project_operation_required",
                        "Use project-space controls for this project-bound operation",
                    ));
                }
            };
            return self.control_backend(context, path, body).await;
        }
        let payload =
            json!({"taskId":link.local_task_id,"title":args["title"],"message":args["message"]});
        match operation {
            "rename_conversation" => self.rename_task(payload).await,
            "archive_conversation" => self.archive_task(payload).await,
            "unarchive_conversation" => self.unarchive_task(payload).await,
            "cancel_conversation" => self.cancel_task(payload).await,
            "guide_conversation" => self.send_guidance(payload).await,
            "set_conversation_goal" => {
                self.require_desktop_owner(context).await?;
                let objective = string_field(&args, "objective")
                    .ok_or_else(|| AppIpcError::new("bad_request", "Goal objective is required"))?;
                let binding = Self::local_control_binding(&link);
                self.validate_local_control_target(&link, &binding)?;
                if !is_codex_runtime(&link.runtime)
                    && !is_claude_runtime(&link.runtime)
                    && !acp_turns::is_antigravity_acp_task(&link)
                {
                    return Err(AppIpcError::new(
                        "bad_request",
                        "Runtime does not support goals",
                    ));
                }
                let mut request = json!({"taskId":link.local_task_id,"objective":objective,
                    "status":args["status"].as_str().unwrap_or("active")});
                if let Some(budget) = args.get("token_budget") {
                    request["tokenBudget"] = budget.clone();
                }
                self.set_task_goal_checked(request, Some(GoalControl { context, binding }))
                    .await
            }
            "get_conversation_goal" => self.get_task_goal(payload).await,
            "clear_conversation_goal" => self.clear_task_goal(payload).await,
            "set_conversation_supervisor" | "run_conversation_supervisor_now" => {
                self.control_supervisor(context, &link, operation, &args)
                    .await
            }
            "get_conversation_supervisor" => self.get_task_supervisor(payload).await,
            "clear_conversation_supervisor" => self.clear_task_supervisor(payload).await,
            _ => Err(AppIpcError::new("not_found", "Unknown Wework operation")),
        }
    }
}

pub(super) struct GoalControl<'a> {
    context: &'a ControlContext,
    binding: Value,
}

impl GoalControl<'_> {
    pub(super) fn verify(
        &self,
        handler: &RuntimeWorkRpcHandler,
        task_id: &str,
        loaded: Option<&RuntimeTaskLink>,
    ) -> Result<(), AppIpcError> {
        // Origin validation reads the same task index. Finish it before borrowing the target.
        handler.validate_control_origin(self.context, true)?;
        let validate =
            |link: &RuntimeTaskLink| handler.validate_local_control_target(link, &self.binding);
        match loaded {
            Some(link) => validate(link),
            None => handler
                .store
                .read_task(task_id, validate)
                .ok_or_else(|| AppIpcError::new("not_found", "Conversation no longer exists"))?,
        }
    }
}

/// A task without a bound `execution` loop item has no cloud project context.
const CLOUD_CONTEXT_MISSING: &str = "cloud_context_missing";

fn backend_error_detail(body: &str) -> String {
    let value =
        serde_json::from_str::<Value>(body).unwrap_or_else(|_| Value::String(body.to_owned()));
    let detail = value
        .get("detail")
        .or_else(|| value.get("message"))
        .unwrap_or(&value);
    let text = detail
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| detail.to_string());
    text.chars().take(1000).collect()
}

fn restricted_execution(link: &RuntimeTaskLink) -> bool {
    workbench_control::restricted_origin(link.runtime_handle.get("origin"))
}

fn control_target_restriction(device: &str, task: &str, origin: Option<&Value>) -> AppIpcError {
    let marker = workbench_control::origin_restriction(origin).unwrap_or("unknown");
    // Log a bounded classification, never arbitrary origin data or dispatch IDs.
    let value_class = match origin.and_then(|value| value.get(marker)) {
        Some(Value::String(value)) => match value.as_str() {
            "stand_in_identity" => "stand_in_identity",
            "connection_work" => "connection_work",
            "dingtalk_work" => "dingtalk_work",
            "manager" => "manager",
            "executor" => "executor",
            value if value.trim().is_empty() => "empty_string",
            _ => "nonempty_string",
        },
        Some(_) => "non_string",
        None => "missing",
    };
    log_executor_event(
        "Wework control target restricted",
        &[
            ("device_id", device.to_owned()),
            ("task_id", task.to_owned()),
            ("origin_marker", marker.to_owned()),
            ("marker_value_class", value_class.to_owned()),
        ],
    );
    AppIpcError::new(
        "permission_denied",
        format!(
            "Target conversation is restricted by origin.{marker} ({value_class}). \
             Use its scoped continuation flow; this is not a sign-in or approval request."
        ),
    )
}

fn cloud_bound(link: &RuntimeTaskLink) -> bool {
    let origin =
        crate::runtime_work::util::runtime_origin(&link.runtime_handle).unwrap_or(&Value::Null);
    if origin["projectStore"] == "local" || origin["project_store"] == "local" {
        return false;
    }
    link.runtime_handle
        .get("cloudProjectId")
        .or_else(|| link.runtime_handle.get("cloud_project_id"))
        .is_some_and(|v| !v.is_null())
        || origin
            .get("cloudProjectId")
            .or_else(|| origin.get("cloud_project_id"))
            .is_some_and(|v| !v.is_null())
        || ["projectStore", "project_store"]
            .iter()
            .any(|key| matches!(origin[*key].as_str(), Some("backend" | "cloud")))
}

fn cloud_task_context_path(device: &str, task: &str) -> String {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("device_id", device)
        .append_pair("task_id", task)
        .finish();
    format!("/v1/runtime-tasks/cloud-context?{query}")
}

fn authorize_cloud_context_response(context: &Value) -> Result<(), AppIpcError> {
    if context["loop_item_id"]
        .as_str()
        .is_some_and(|id| !id.is_empty())
        && context["loop_item"]["can_view_detail"] != true
    {
        return Err(AppIpcError::new(
            "permission_denied",
            "The account cannot read the conversation's Issue",
        ));
    }
    Ok(())
}

fn invalid_change_request() -> AppIpcError {
    AppIpcError::new(
        "bad_request",
        "Expected an HTTPS pull request or merge request URL",
    )
}

fn change_request_url(raw: &str) -> Result<url::Url, AppIpcError> {
    let url = url::Url::parse(raw).map_err(|_| invalid_change_request())?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err(invalid_change_request());
    }
    Ok(url)
}

fn canonical_pr(raw: &str) -> Result<String, AppIpcError> {
    let mut url = change_request_url(raw)?;
    let parts: Vec<_> = url
        .path()
        .trim_end_matches('/')
        .split('/')
        .filter(|p| !p.is_empty())
        .collect();
    let valid = (parts.len() == 4 && parts[2] == "pull")
        || (parts.len() >= 5
            && parts[parts.len() - 3] == "-"
            && parts[parts.len() - 2] == "merge_requests");
    let number = parts
        .last()
        .filter(|_| valid)
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|n| *n > 0)
        .ok_or_else(invalid_change_request)?;
    let path = if parts.len() == 4 && parts[2] == "pull" {
        format!(
            "{}/{}/pull/{number}",
            parts[0].to_lowercase(),
            parts[1].to_lowercase()
        )
    } else {
        format!("{}/{number}", parts[..parts.len() - 1].join("/"))
    };
    url.set_path(&format!("/{path}"));
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.into())
}
