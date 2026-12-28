// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bind the current existing conversation to an existing project Issue.
//!
//! The tool deliberately reuses the same persistence paths as the desktop:
//! Backend projects call POST /api/v1/loop-items/:item_id/tasks, while
//! local projects call TaskRuntime::bind_task. It never creates a task or
//! Issue, starts an execution, or edits the Issue assignee or board status.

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

fn target_matches_local(binding: &TaskBinding, space_id: &str, item_id: &str) -> bool {
    binding.cloud_project_id == space_id && binding.loop_item_id.as_deref() == Some(item_id)
}

fn target_matches_cloud(binding: &Value, space_id: &str, item_id: &str) -> bool {
    value_id(binding.get("cloud_project_id")).as_deref() == Some(space_id)
        && value_id(binding.get("loop_item_id")).as_deref() == Some(item_id)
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

pub(super) async fn current_context(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    fallback_space_id: Option<&str>,
    fallback_item_id: Option<&str>,
) -> Result<Value, String> {
    let address = runtime_address(context)?;
    if let Some(binding) = find_local_binding(runtime, &address).await? {
        if is_system_binding(&binding.cloud_project_id) {
            // Continue to the cloud binding below: the default work-item
            // binding is personal-task projection, not a project Issue link.
        } else {
            let space_id = binding.cloud_project_id.as_str();
            let item_id = binding.loop_item_id.as_deref();
            let item = if item_id.is_some() {
                local_current_item(runtime, &binding)
                    .await
                    .ok_or_else(|| format!("Bound Issue {space_id}/{item_id:?} is unavailable"))?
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
            match local_space_ref(runtime, context, space_id) {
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
    }

    if let Some(backend) = backend_client_access(
        context.backend_url.as_deref(),
        context.auth_token.as_deref(),
    )
    .await?
    {
        if let Some(binding) = fetch_cloud_context(&backend, &address).await? {
            let space_id = value_id(binding.get("cloud_project_id")).unwrap_or_default();
            if !is_system_binding(&space_id) {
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

    if locally_routed {
        bind_local(
            runtime,
            context,
            &address,
            space_id,
            item_id,
            confirm_replace,
        )
        .await
    } else {
        let Some(backend) = backend_client_access(backend_url, auth_token).await? else {
            return Err(
                "This project requires an authenticated Backend connection. Retry after the connection is restored; do not bypass it with git or provider APIs."
                    .to_owned(),
            );
        };
        bind_backend(
            context,
            &backend,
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

    let current = find_local_binding(runtime, address)
        .await?
        .filter(|binding| !is_system_binding(&binding.cloud_project_id));
    let already_bound = current
        .as_ref()
        .is_some_and(|binding| target_matches_local(binding, space_id, item_id));
    let conflict = current.as_ref().filter(|_| !already_bound);
    if let Some(conflict) = conflict {
        if confirm_replace {
            // The caller verified the replacement below through one bind and
            // one active-binding readback.
        } else {
            let current_item = local_current_item(runtime, conflict).await;
            return Ok(json!({
                "bound": false,
                "requires_confirmation": true,
                "project_store": "local",
                "current": {
                    "space_id": conflict.cloud_project_id,
                    "item_id": conflict.loop_item_id,
                    "binding": local_binding_summary(conflict),
                    "item": current_item.as_ref().map(item_summary),
                },
                "target": {
                    "space_id": space_id,
                    "item_id": item_id,
                    "item": item_summary(&item),
                },
                "message": "This conversation is already linked to another Issue. No changes were made. Ask the user to confirm, then call again with confirm_replace=true.",
                "effects": effects_unchanged(),
            }));
        }
    }

    runtime
        .bind_task(space_id, Some(item_id), address.runtime_address(), None)
        .await
        .map_err(|error| error.to_string())?;
    let readback = find_local_binding(runtime, address).await?.ok_or_else(|| {
        "The binding was written but no active binding could be read back".to_owned()
    })?;
    if !target_matches_local(&readback, space_id, item_id) {
        return Err(format!(
            "Binding readback did not match target {space_id}/{item_id}"
        ));
    }
    let item = local_current_item(runtime, &readback)
        .await
        .ok_or_else(|| {
            format!("Binding readback could not load target Issue {space_id}/{item_id}")
        })?;
    let space_ref = local_space_ref(runtime, context, space_id)?;
    emit_binding_changed(context, "local", space_id, item_id);
    Ok(bound_result(BoundOutcome {
        project_store: "local",
        space_ref,
        space_id,
        item_id,
        binding: local_binding_summary(&readback),
        item,
        already_bound,
        replaced: conflict.is_some(),
    }))
}

async fn bind_backend(
    context: &SpaceMcpRequestContext,
    backend: &BackendConnection,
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

    let current = fetch_cloud_context(backend, address)
        .await?
        .filter(|binding| {
            value_id(binding.get("cloud_project_id"))
                .is_some_and(|project_id| !is_system_binding(&project_id))
        });
    let already_bound = current
        .as_ref()
        .is_some_and(|binding| target_matches_cloud(binding, space_id, item_id));
    let conflict = current.as_ref().filter(|_| !already_bound);
    if let Some(conflict) = conflict {
        if confirm_replace {
            // The caller verified the replacement below through one bind and
            // one active-binding readback.
        } else {
            return Ok(json!({
                "bound": false,
                "requires_confirmation": true,
                "project_store": "backend",
                "current": {
                    "space_id": value_id(conflict.get("cloud_project_id")),
                    "item_id": value_id(conflict.get("loop_item_id")),
                    "binding": cloud_binding_summary(conflict),
                    "item": conflict.get("loop_item").map(item_summary),
                },
                "target": {
                    "space_id": space_id,
                    "item_id": item_id,
                    "item": item_summary(&item),
                },
                "message": "This conversation is already linked to another Issue. No changes were made. Ask the user to confirm, then call again with confirm_replace=true.",
                "effects": effects_unchanged(),
            }));
        }
    }

    let _written = backend_json(
        backend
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
            }))
            .send()
            .await
            .map_err(|error| error.to_string())?,
    )
    .await?;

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
    let readback_item = readback
        .get("loop_item")
        .filter(|item| !item.is_null())
        .unwrap_or(&item);
    emit_binding_changed(context, "backend", space_id, item_id);
    Ok(bound_result(BoundOutcome {
        project_store: "backend",
        space_ref: json!({"project_store":"backend","space_id":space_id}),
        space_id,
        item_id,
        binding: cloud_binding_summary(&readback),
        item: readback_item.clone(),
        already_bound,
        replaced: conflict.is_some(),
    }))
}
