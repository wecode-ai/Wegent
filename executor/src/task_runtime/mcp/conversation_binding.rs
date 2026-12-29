// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bind the current existing conversation to an existing project Issue.
//!
//! The tool deliberately reuses the same persistence paths as the desktop:
//! Backend projects call POST /api/v1/loop-items/:item_id/tasks with the
//! expected binding precondition, while local projects call
//! TaskRuntime::bind_task_if_current and suspend an active local selection
//! when switching to a Backend Issue. Earlier Issue links stay retained per
//! the cross-store binding contract. It never creates a task or Issue, starts
//! an execution, or edits the Issue assignee or board status.

use super::*;
use crate::task_runtime::{TaskBinding, TaskRuntimeError};
use wegent_local_task_store::store::DEFAULT_WORK_ITEM_PROJECT_ID;

pub(super) const TOOL_NAME: &str = "bind_current_conversation_to_issue";

#[derive(Clone, Debug)]
struct ConversationAddress {
    device_id: String,
    task_id: String,
}

impl ConversationAddress {
    fn runtime_address(&self) -> RuntimeTaskAddress {
        RuntimeTaskAddress {
            device_id: self.device_id.clone(),
            task_id: self.task_id.clone(),
            task_title: None,
            backend_task_id: None,
            model_selection: None,
            execution_context: None,
            workflow_node_id: None,
        }
    }
}

pub(super) fn has_runtime_address(context: &SpaceMcpRequestContext) -> bool {
    runtime_address(context).is_ok()
}

fn runtime_address(context: &SpaceMcpRequestContext) -> Result<ConversationAddress, String> {
    let device_id = context
        .runtime_device_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            "The current conversation Runtime device identity is unavailable".to_owned()
        })?;
    let task_id = context
        .runtime_task_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            "The current conversation Runtime task identity is unavailable".to_owned()
        })?;
    Ok(ConversationAddress {
        device_id: device_id.to_owned(),
        task_id: task_id.to_owned(),
    })
}

fn required_argument<'a>(arguments: &'a Value, name: &str) -> Result<&'a str, String> {
    arguments
        .get(name)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{name} is required"))
}

fn parse_confirm_replace(arguments: &Value) -> Result<bool, String> {
    match arguments.get("confirm_replace") {
        None => Ok(false),
        Some(value) => value
            .as_bool()
            .ok_or_else(|| "confirm_replace must be a boolean".to_owned()),
    }
}

fn value_id(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(value) => {
            let value = value.trim();
            (!value.is_empty()).then(|| value.to_owned())
        }
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

fn local_binding_summary(binding: &TaskBinding) -> Value {
    json!({
        "id": binding.id,
        "space_id": binding.cloud_project_id,
        "item_id": binding.loop_item_id,
        "linked_at": binding.linked_at,
        "binding_type": binding.binding_type,
    })
}

fn cloud_binding_summary(binding: &Value) -> Value {
    json!({
        "id": binding.get("id").cloned().unwrap_or(Value::Null),
        "space_id": value_id(binding.get("cloud_project_id")),
        "item_id": value_id(binding.get("loop_item_id")),
        "linked_at": binding.get("linked_at").cloned().unwrap_or(Value::Null),
    })
}

fn item_summary(item: &Value) -> Value {
    let field = |name: &str| item.get(name).cloned().unwrap_or(Value::Null);
    json!({
        "id": field("id"),
        "title": field("title"),
        "status": field("status"),
        "priority": field("priority"),
        "assignee_agent_id": field("assignee_agent_id"),
        "assignee_user_id": field("assignee_user_id"),
        "version": field("version"),
    })
}

fn effects_unchanged() -> Value {
    json!({
        "created_task": false,
        "created_issue": false,
        "started_execution": false,
        "changed_assignee": false,
        "changed_status": false,
    })
}

struct BoundOutcome<'a> {
    project_store: &'a str,
    space_ref: Value,
    space_id: &'a str,
    item_id: &'a str,
    binding: Value,
    item: Value,
    already_bound: bool,
    replaced: bool,
}

fn bound_result(outcome: BoundOutcome<'_>) -> Value {
    let BoundOutcome {
        project_store,
        space_ref,
        space_id,
        item_id,
        binding,
        item,
        already_bound,
        replaced,
    } = outcome;
    json!({
        "bound": true,
        "verified": true,
        "already_bound": already_bound,
        "replaced": replaced,
        "project_store": project_store,
        "space_id": space_id,
        "item_id": item_id,
        "space_ref": space_ref,
        "binding": binding,
        "item": item_summary(&item),
        "effects": effects_unchanged(),
        "message": "Conversation binding verified. No task or Issue was created, no execution was started, and the Issue assignee and status were not changed.",
    })
}

fn local_item_id(binding: &TaskBinding) -> Option<String> {
    binding
        .loop_item_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn cloud_item_id(binding: &Value) -> Option<String> {
    value_id(binding.get("loop_item_id"))
}

fn cloud_binding_id(binding: &Value) -> Option<String> {
    value_id(binding.get("id"))
}

fn target_matches_local(binding: &TaskBinding, space_id: &str, item_id: &str) -> bool {
    binding.cloud_project_id == space_id && local_item_id(binding).as_deref() == Some(item_id)
}

fn target_matches_cloud(binding: &Value, space_id: &str, item_id: &str) -> bool {
    value_id(binding.get("cloud_project_id")).as_deref() == Some(space_id)
        && cloud_item_id(binding).as_deref() == Some(item_id)
}

fn is_system_binding(project_id: &str) -> bool {
    project_id == DEFAULT_WORK_ITEM_PROJECT_ID
}

async fn find_local_binding(
    runtime: &TaskRuntime,
    address: &ConversationAddress,
) -> Result<Option<TaskBinding>, String> {
    match runtime.find_task_binding(&address.device_id, &address.task_id) {
        Ok(binding) => Ok(Some(binding)),
        Err(TaskRuntimeError::TaskNotFound) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

async fn local_current_item(runtime: &TaskRuntime, binding: &TaskBinding) -> Option<Value> {
    let item_id = binding.loop_item_id.as_deref()?;
    runtime
        .get_task(&binding.cloud_project_id, item_id)
        .await
        .ok()
        .and_then(|item| serde_json::to_value(item).ok())
}

struct BackendConnection {
    client: reqwest::Client,
    base: String,
    token: String,
}

async fn backend_client_access(
    backend_url: Option<&str>,
    auth_token: Option<&str>,
) -> Result<Option<BackendConnection>, String> {
    let (Some(backend_url), Some(auth_token)) = (backend_url, auth_token) else {
        return Ok(None);
    };
    let backend_url = backend_url.trim();
    let auth_token = auth_token.trim();
    if backend_url.is_empty() || auth_token.is_empty() {
        return Ok(None);
    }
    let base = crate::agents::runtime_capabilities::api_url(backend_url, "/api/v1")?;
    Ok(Some(BackendConnection {
        client: reqwest::Client::new(),
        base,
        token: auth_token.to_owned(),
    }))
}

async fn fetch_cloud_context(
    backend: &BackendConnection,
    address: &ConversationAddress,
) -> Result<Option<Value>, String> {
    let response = backend
        .client
        .get(format!("{}/runtime-tasks/cloud-context", backend.base))
        .query(&[
            ("device_id", address.device_id.as_str()),
            ("task_id", address.task_id.as_str()),
        ])
        .bearer_auth(&backend.token)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    let text = response.text().await.map_err(|error| error.to_string())?;
    if status == reqwest::StatusCode::NOT_FOUND {
        // Only an absent active binding is a normal unbound response. A
        // missing linked project is surfaced instead of silently overwriting
        // an association the current user can no longer inspect.
        if text.contains("Cloud context not found") {
            return Ok(None);
        }
        return Err(format!("Backend request failed ({status}): {text}"));
    }
    if !status.is_success() {
        return Err(format!("Backend request failed ({status}): {text}"));
    }
    if text.is_empty() {
        return Ok(Some(json!({})));
    }
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|error| error.to_string())
}

fn local_space_ref(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    project_id: &str,
) -> Result<Value, String> {
    project_space_ref(runtime, context, project_id)
}

fn emit_binding_changed(
    context: &SpaceMcpRequestContext,
    project_store: &str,
    project_id: &str,
    item_id: &str,
) {
    let Ok(address) = runtime_address(context) else {
        return;
    };
    crate::runtime_work::emit_runtime_binding_changed(
        &context.event_sender,
        &address.device_id,
        &address.task_id,
        project_store,
        project_id,
        item_id,
    );
}

enum ActiveBinding {
    Local(Box<TaskBinding>),
    Backend(Value),
}

impl ActiveBinding {
    fn project_store(&self) -> &'static str {
        match self {
            Self::Local(_) => "local",
            Self::Backend(_) => "backend",
        }
    }

    fn space_id(&self) -> String {
        match self {
            Self::Local(binding) => binding.cloud_project_id.clone(),
            Self::Backend(binding) => value_id(binding.get("cloud_project_id")).unwrap_or_default(),
        }
    }

    fn item_id(&self) -> Option<String> {
        match self {
            Self::Local(binding) => local_item_id(binding),
            Self::Backend(binding) => cloud_item_id(binding),
        }
    }

    fn binding_summary(&self) -> Value {
        match self {
            Self::Local(binding) => local_binding_summary(binding),
            Self::Backend(binding) => cloud_binding_summary(binding),
        }
    }
}

/// Both stores can briefly hold a binding (for example after an older client
/// wrote only to one store). Conflict checks must inspect both, while
/// current_context still prefers the local binding.
struct ObservedBindings {
    local: Option<TaskBinding>,
    cloud: Option<Value>,
}

impl ObservedBindings {
    fn conflicting_issue(&self, space_id: &str, item_id: &str) -> Option<ActiveBinding> {
        // Local bindings win in current_context, so report them first.
        if let Some(binding) = &self.local {
            if local_item_id(binding).is_some() && !target_matches_local(binding, space_id, item_id)
            {
                return Some(ActiveBinding::Local(Box::new(binding.clone())));
            }
        }
        self.cloud.as_ref().and_then(|binding| {
            (cloud_item_id(binding).is_some() && !target_matches_cloud(binding, space_id, item_id))
                .then(|| ActiveBinding::Backend(binding.clone()))
        })
    }
}

async fn observe_bindings(
    runtime: &TaskRuntime,
    backend: Option<&BackendConnection>,
    address: &ConversationAddress,
) -> Result<ObservedBindings, String> {
    let local = find_local_binding(runtime, address)
        .await?
        .filter(|binding| !is_system_binding(&binding.cloud_project_id));
    let cloud = match backend {
        Some(backend) => fetch_cloud_context(backend, address)
            .await?
            .filter(|binding| {
                let space_id = value_id(binding.get("cloud_project_id")).unwrap_or_default();
                !is_system_binding(&space_id)
            }),
        None => None,
    };
    Ok(ObservedBindings { local, cloud })
}

async fn resolve_active_binding(
    runtime: &TaskRuntime,
    backend: Option<&BackendConnection>,
    address: &ConversationAddress,
) -> Result<(Option<ActiveBinding>, bool), String> {
    // Context reads prefer a local Issue binding without a Backend request so
    // they keep working while the Backend is unavailable. A project-only local
    // binding is a fallback when the Backend reports no Issue binding. The
    // second tuple element reports that the Backend lookup itself failed so
    // callers can disclose that the fallback is not a confirmed absence.
    let local = find_local_binding(runtime, address)
        .await?
        .filter(|binding| !is_system_binding(&binding.cloud_project_id));
    if let Some(binding) = local.as_ref() {
        if local_item_id(binding).is_some() {
            return Ok((Some(ActiveBinding::Local(Box::new(binding.clone()))), false));
        }
    }
    let cloud = match backend {
        Some(backend) => match fetch_cloud_context(backend, address).await {
            Ok(binding) => binding.filter(|binding| {
                let space_id = value_id(binding.get("cloud_project_id")).unwrap_or_default();
                !is_system_binding(&space_id)
            }),
            Err(error) => {
                return match local {
                    Some(binding) => Ok((Some(ActiveBinding::Local(Box::new(binding))), true)),
                    None => Err(error),
                };
            }
        },
        None => None,
    };
    if let Some(binding) = cloud
        .as_ref()
        .filter(|binding| cloud_item_id(binding).is_some())
    {
        return Ok((Some(ActiveBinding::Backend(binding.clone())), false));
    }
    match local {
        Some(binding) => Ok((Some(ActiveBinding::Local(Box::new(binding))), false)),
        None => Ok((cloud.map(ActiveBinding::Backend), false)),
    }
}

async fn confirmation_result(
    runtime: &TaskRuntime,
    target_store: &str,
    space_id: &str,
    item_id: &str,
    target_item: &Value,
    conflict: &ActiveBinding,
) -> Value {
    let current_item = match conflict {
        ActiveBinding::Local(binding) => local_current_item(runtime, binding)
            .await
            .as_ref()
            .map(item_summary),
        ActiveBinding::Backend(binding) => binding
            .get("loop_item")
            .filter(|item| !item.is_null())
            .map(item_summary),
    };
    json!({
        "bound": false,
        "requires_confirmation": true,
        "project_store": target_store,
        "current": {
            "project_store": conflict.project_store(),
            "space_id": conflict.space_id(),
            "item_id": conflict.item_id(),
            "binding": conflict.binding_summary(),
            "item": current_item,
        },
        "target": {
            "space_id": space_id,
            "item_id": item_id,
            "item": item_summary(target_item),
        },
        "message": "This conversation is already linked to another Issue. No changes were made. Ask the user to confirm, then call again with confirm_replace=true.",
        "effects": effects_unchanged(),
    })
}

async fn unlink_backend_binding(
    backend: &BackendConnection,
    address: &ConversationAddress,
    expected_binding_id: Option<&str>,
) -> Result<(), String> {
    let mut body = json!({
        "deviceId": address.device_id,
        "taskId": address.task_id,
    });
    if let Some(binding_id) = expected_binding_id {
        body["expectedBindingId"] = json!(binding_id);
    }
    let response = backend
        .client
        .delete(format!("{}/runtime-tasks/cloud-context", backend.base))
        .bearer_auth(&backend.token)
        .json(&body)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Backend unbind request failed ({status}): {text}"));
    }
    Ok(())
}

pub(super) async fn current_context(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    fallback_space_id: Option<&str>,
    fallback_item_id: Option<&str>,
) -> Result<Value, String> {
    let address = runtime_address(context)?;
    let backend = backend_client_access(
        context.backend_url.as_deref(),
        context.auth_token.as_deref(),
    )
    .await?;
    let (active, backend_unavailable) =
        resolve_active_binding(runtime, backend.as_ref(), &address).await?;
    if let Some(active) = active {
        match active {
            ActiveBinding::Local(binding) => {
                let space_id = binding.cloud_project_id.clone();
                let item_id = binding.loop_item_id.clone();
                let item = if item_id.is_some() {
                    local_current_item(runtime, &binding).await.ok_or_else(|| {
                        format!("Bound Issue {space_id}/{item_id:?} is unavailable")
                    })?
                } else {
                    Value::Null
                };
                let mut value = json!({
                    "bound": item_id.is_some(),
                    "space_id": space_id,
                    "item_id": item_id,
                    "binding": local_binding_summary(&binding),
                });
                if item_id.is_some() {
                    value["item"] = item;
                }
                if backend_unavailable {
                    value["backend_lookup"] = json!("unavailable");
                }
                match local_space_ref(runtime, context, &space_id) {
                    Ok(space) => value["space_ref"] = space,
                    Err(message) => {
                        value["space_ref_error"] = json!({
                            "code": "source_unavailable",
                            "message": message,
                        });
                    }
                }
                return Ok(value);
            }
            ActiveBinding::Backend(binding) => {
                let space_id = value_id(binding.get("cloud_project_id")).unwrap_or_default();
                let item_id = value_id(binding.get("loop_item_id"));
                let bound = item_id.is_some();
                let mut value = json!({
                    "bound": bound,
                    "space_id": space_id,
                    "item_id": item_id,
                    "space_ref": {"project_store":"backend","space_id":space_id},
                    "binding": cloud_binding_summary(&binding),
                });
                if bound {
                    value["item"] = binding.get("loop_item").cloned().unwrap_or(Value::Null);
                }
                return Ok(value);
            }
        }
    }

    Ok(json!({
        "bound": false,
        "space_id": fallback_space_id,
        "item_id": fallback_item_id,
    }))
}

pub(super) async fn bind(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    arguments: &Value,
    backend_url: Option<&str>,
    auth_token: Option<&str>,
    locally_routed: bool,
) -> Result<Value, String> {
    let address = runtime_address(context)?;
    let space_id = required_argument(arguments, "space_id")?;
    let item_id = required_argument(arguments, "item_id")?;
    let confirm_replace = parse_confirm_replace(arguments)?;

    if let Some(grant) = context.grant.as_ref().filter(|grant| grant.role.is_some()) {
        if grant.space_id.as_deref() != Some(space_id) || grant.item_id.as_deref() != Some(item_id)
        {
            return Err(
                "The requested conversation binding is outside this Agent session".to_owned(),
            );
        }
    }

    let backend = backend_client_access(backend_url, auth_token).await?;
    if locally_routed {
        bind_local(
            runtime,
            context,
            backend.as_ref(),
            &address,
            space_id,
            item_id,
            confirm_replace,
        )
        .await
    } else {
        let Some(backend) = backend.as_ref() else {
            return Err(
                "This project requires an authenticated Backend connection. Retry after the connection is restored; do not bypass it with git or provider APIs."
                    .to_owned(),
            );
        };
        bind_backend(
            context,
            backend,
            runtime,
            &address,
            space_id,
            item_id,
            confirm_replace,
        )
        .await
    }
}

async fn bind_local(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    backend: Option<&BackendConnection>,
    address: &ConversationAddress,
    space_id: &str,
    item_id: &str,
    confirm_replace: bool,
) -> Result<Value, String> {
    let project = runtime
        .get_project(space_id)
        .map_err(|error| error.to_string())?;
    if !matches!(project.metadata["project_store"].as_str(), Some("local")) {
        return Err("The target project is not locally stored".to_owned());
    }
    let item = runtime
        .get_task(space_id, item_id)
        .await
        .and_then(|item| serde_json::to_value(item).map_err(invalid_json))
        .map_err(|error| error.to_string())?;

    let observed = observe_bindings(runtime, backend, address).await?;
    let local_match = observed
        .local
        .as_ref()
        .filter(|binding| target_matches_local(binding, space_id, item_id))
        .cloned();
    let conflict = observed.conflicting_issue(space_id, item_id);

    if let Some(binding) = local_match {
        if !confirm_replace {
            if let Some(conflict) = conflict.as_ref() {
                return Ok(confirmation_result(
                    runtime, "local", space_id, item_id, &item, conflict,
                )
                .await);
            }
        }
        // Repeating the same local Issue must not rewrite the binding: the stored
        // address may carry workflow-stage metadata that a fresh address lacks.
        // Clear the other store's active selection; earlier retained links stay.
        if observed.cloud.is_some() {
            let Some(backend) = backend else {
                return Err(
                    "The stale Backend Issue link could not be unlinked because the Backend connection is unavailable"
                        .to_owned(),
                );
            };
            let expected = observed.cloud.as_ref().and_then(cloud_binding_id);
            unlink_backend_binding(backend, address, expected.as_deref()).await?;
        }
        let space_ref = local_space_ref(runtime, context, space_id)?;
        return Ok(bound_result(BoundOutcome {
            project_store: "local",
            space_ref,
            space_id,
            item_id,
            binding: local_binding_summary(&binding),
            item,
            already_bound: true,
            replaced: conflict.is_some(),
        }));
    }

    if !confirm_replace {
        if let Some(conflict) = conflict.as_ref() {
            return Ok(
                confirmation_result(runtime, "local", space_id, item_id, &item, conflict).await,
            );
        }
    }

    let expected_binding = observed
        .local
        .as_ref()
        .map(|binding| binding.id.as_str())
        .unwrap_or("");
    runtime
        .bind_task_if_current(
            space_id,
            Some(item_id),
            address.runtime_address(),
            None,
            Some(expected_binding),
        )
        .await
        .map_err(|error| match error {
            TaskRuntimeError::VersionConflict => {
                "The conversation binding changed concurrently. Check get_current_context and retry the requested binding."
                    .to_owned()
            }
            other => other.to_string(),
        })?;
    let readback = find_local_binding(runtime, address).await?.ok_or_else(|| {
        "The binding was written but no active binding could be read back".to_owned()
    })?;
    if !target_matches_local(&readback, space_id, item_id) {
        return Err(format!(
            "Binding readback did not match target {space_id}/{item_id}"
        ));
    }
    emit_binding_changed(context, "local", space_id, item_id);
    if observed.cloud.is_some() {
        let Some(backend) = backend else {
            return Err(
                "The previous Backend Issue link could not be unlinked because the Backend connection is unavailable"
                    .to_owned(),
            );
        };
        let expected = observed.cloud.as_ref().and_then(cloud_binding_id);
        unlink_backend_binding(backend, address, expected.as_deref()).await?;
    }
    let space_ref = local_space_ref(runtime, context, space_id)?;
    Ok(bound_result(BoundOutcome {
        project_store: "local",
        space_ref,
        space_id,
        item_id,
        binding: local_binding_summary(&readback),
        item,
        already_bound: false,
        replaced: conflict.is_some(),
    }))
}

async fn bind_backend(
    context: &SpaceMcpRequestContext,
    backend: &BackendConnection,
    runtime: &TaskRuntime,
    address: &ConversationAddress,
    space_id: &str,
    item_id: &str,
    confirm_replace: bool,
) -> Result<Value, String> {
    let item = backend_json(
        backend
            .client
            .get(format!(
                "{}/loop-items/{}",
                backend.base,
                encode_segment(item_id)
            ))
            .bearer_auth(&backend.token)
            .send()
            .await
            .map_err(|error| error.to_string())?,
    )
    .await?;
    if value_id(item.get("cloud_project_id")).as_deref() != Some(space_id) {
        return Err(format!(
            "Issue {item_id} does not belong to the selected project space {space_id}"
        ));
    }

    let observed = observe_bindings(runtime, Some(backend), address).await?;
    let cloud_match = observed
        .cloud
        .as_ref()
        .filter(|binding| target_matches_cloud(binding, space_id, item_id))
        .cloned();
    let conflict = observed.conflicting_issue(space_id, item_id);

    if let Some(binding) = cloud_match {
        if !confirm_replace {
            if let Some(conflict) = conflict.as_ref() {
                return Ok(confirmation_result(
                    runtime, "backend", space_id, item_id, &item, conflict,
                )
                .await);
            }
        }
        // The Backend already holds the requested binding. Clear any local
        // binding so current_context returns the same active Issue.
        if let Some(local) = observed.local.as_ref() {
            runtime
                .stand_in_store()
                .suspend_local_issue(
                    &address.device_id,
                    &address.task_id,
                    Some(&local.id),
                )
                .map_err(|error| {
                    format!(
                        "The stored Backend link was verified but the local selection changed: {error}"
                    )
                })?;
            emit_binding_changed(context, "backend", space_id, item_id);
        }
        let readback_item = binding
            .get("loop_item")
            .filter(|item| !item.is_null())
            .unwrap_or(&item);
        return Ok(bound_result(BoundOutcome {
            project_store: "backend",
            space_ref: json!({"project_store":"backend","space_id":space_id}),
            space_id,
            item_id,
            binding: cloud_binding_summary(&binding),
            item: readback_item.clone(),
            already_bound: true,
            replaced: conflict.is_some(),
        }));
    }

    if !confirm_replace {
        if let Some(conflict) = conflict.as_ref() {
            return Ok(
                confirmation_result(runtime, "backend", space_id, item_id, &item, conflict).await,
            );
        }
    }

    // Pass the observed Backend selection as the precondition so a concurrent
    // writer is rejected instead of overwritten. The Backend may keep earlier
    // Issue links as retained history; read the selection back immediately and
    // report a mismatch instead of claiming this call verified the target.
    let expected_binding = observed.cloud.as_ref().and_then(cloud_binding_id);
    let response = backend
        .client
        .post(format!(
            "{}/loop-items/{}/tasks",
            backend.base,
            encode_segment(item_id)
        ))
        .bearer_auth(&backend.token)
        .json(&json!({
            "deviceId": address.device_id,
            "taskId": address.task_id,
            "expectedProjectId": space_id,
            "expectedBindingId": expected_binding.as_deref().unwrap_or(""),
        }))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    let body = response.text().await.map_err(|error| error.to_string())?;
    if !status.is_success() {
        return Err(format!("Backend bind request failed ({status}): {body}"));
    }

    let readback = fetch_cloud_context(backend, address)
        .await?
        .ok_or_else(|| {
            "The binding was written but no active binding could be read back".to_owned()
        })?;
    if !target_matches_cloud(&readback, space_id, item_id) {
        return Err(format!(
            "Binding readback did not match target {space_id}/{item_id}"
        ));
    }
    if let Some(local) = observed.local.as_ref() {
        runtime
            .stand_in_store()
            .suspend_local_issue(&address.device_id, &address.task_id, Some(&local.id))
            .map_err(|error| {
                format!("Cloud link saved but the local selection changed: {error}")
            })?;
    }
    emit_binding_changed(context, "backend", space_id, item_id);
    let readback_item = readback
        .get("loop_item")
        .filter(|item| !item.is_null())
        .unwrap_or(&item);
    Ok(bound_result(BoundOutcome {
        project_store: "backend",
        space_ref: json!({"project_store":"backend","space_id":space_id}),
        space_id,
        item_id,
        binding: cloud_binding_summary(&readback),
        item: readback_item.clone(),
        already_bound: false,
        replaced: conflict.is_some(),
    }))
}
