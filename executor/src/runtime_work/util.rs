// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use serde_json::{json, Value};

use crate::protocol::{ExecutionRequest, StandInCommandApproval, StandInPermissionMode};

pub(crate) fn is_codex_runtime(runtime: &str) -> bool {
    runtime.eq_ignore_ascii_case("codex")
}

pub(crate) fn model_provider_routing(runtime: &str) -> Option<&'static str> {
    is_codex_runtime(runtime).then_some("thread")
}

pub(super) fn execution_request_value(payload: &Value) -> Option<&Value> {
    execution_request_field(payload.as_object()?)
}

pub(super) fn execution_request_field(payload: &serde_json::Map<String, Value>) -> Option<&Value> {
    payload
        .get("executionRequest")
        .or_else(|| payload.get("execution_request"))
}

pub(crate) fn execution_request(payload: &Value) -> Option<ExecutionRequest> {
    execution_request_value(payload)
        .cloned()
        .and_then(|value| serde_json::from_value::<ExecutionRequest>(value).ok())
}

pub(crate) const CONNECTION_EVENT_TIMER_MARKER: &str = "connection_event_timer";

pub(super) fn apply_runtime_command_approval(
    request: &mut ExecutionRequest,
    approval: Option<&Value>,
    has_permission_mode: bool,
) {
    if let Some(mode) = approval {
        request
            .extra
            .insert("runtime_command_approval".into(), mode.clone());
    } else if has_permission_mode {
        // A composer selection carries the default reviewer even when it was omitted on disk.
        request
            .extra
            .insert("runtime_command_approval".into(), json!("ai"));
    }
}

pub(crate) fn apply_runtime_payload_metadata(request: &mut ExecutionRequest, payload: &Value) {
    request.extra.remove("resource_event_keys");
    request.extra.remove(CONNECTION_EVENT_TIMER_MARKER);
    if let Some(keys) = payload.get("resourceEventKeys") {
        request
            .extra
            .insert("resource_event_keys".into(), keys.clone());
    }
    let options = &payload["modelOptions"];
    let selection = &payload["modelSelection"]["options"];
    apply_runtime_command_approval(
        request,
        options
            .get("commandApproval")
            .or_else(|| selection.get("commandApproval")),
        options.get("permissionMode").is_some() || selection.get("permissionMode").is_some(),
    );
    // Conversation privacy belongs to this send, never to the task's immutable origin.
    request.extra.remove("conversationContext");
    if payload["conversationContext"] == "private_discussion" {
        request.extra.insert(
            "conversationContext".to_owned(),
            Value::String("private_discussion".to_owned()),
        );
    }
    if payload["manualStandInDispatch"] == true {
        request
            .extra
            .insert("standInManualDispatch".into(), json!(true));
    } else {
        request.extra.remove("standInManualDispatch");
    }
    if payload["manualStandInConfirmation"] == true {
        request
            .extra
            .insert("standInManualConfirmation".into(), json!(true));
    } else {
        request.extra.remove("standInManualConfirmation");
    }
    if payload["automaticStandIn"] == true {
        request.extra.insert("standInAutomatic".into(), json!(true));
    } else {
        request.extra.remove("standInAutomatic");
        request.extra.remove("standInAutomaticVersion");
    }
    if let Some(command_id) = payload.get("commandId") {
        request
            .extra
            .insert("runtime_command_id".to_owned(), command_id.clone());
    } else {
        request.extra.remove("runtime_command_id");
    }
    if payload.get("commandId").is_some() {
        let mut model = request.model_config.clone();
        if let Some(values) = model.as_object_mut() {
            values.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "model_id" | "model_provider" | "model" | "reasoning_effort"
                )
            });
        }
        let origin = payload
            .get("origin")
            .or_else(|| request.extra.get("origin"))
            .cloned();
        let mut input = json!({"userId":request.extra.get("user_id"), "prompt":request.prompt,
            "message":payload.get("message"), "attachments":payload.get("attachments"),
            "workspace":payload.get("workspacePath"), "model":model,
            "origin":origin, "permissionProfile":request.extra.get("runtime_permission_profile"),
            "threadId":payload.get("threadId"), "runtimeSessionId":payload.get("runtimeSessionId")});
        if let Some(keys) = payload.get("resourceEventKeys") {
            input["resourceEventKeys"] = keys.clone();
        }
        if let Some(target) = payload
            .get("handoffTarget")
            .or_else(|| payload.get("handoff_target"))
            .filter(|v| !v.is_null())
        {
            input["handoffTarget"] = target.clone();
        }
        request
            .extra
            .insert("runtime_command_input".to_owned(), input);
    } else {
        request.extra.remove("runtime_command_input");
    }
    if let Some(title) = string_field(payload, "title") {
        set_runtime_task_title(request, &title);
    }
    if !request.extra.contains_key("cloudProjectId")
        && !request.extra.contains_key("cloud_project_id")
    {
        if let Some(project_id) = payload
            .get("cloudProjectId")
            .or_else(|| payload.get("cloud_project_id"))
            .filter(|value| value.is_string() || value.is_number())
            .cloned()
        {
            request
                .extra
                .insert("cloudProjectId".to_owned(), project_id);
        }
    }
    if request.runtime_project_key.is_none() {
        request.runtime_project_key = string_field(payload, "runtimeProjectKey")
            .or_else(|| string_field(payload, "runtime_project_key"));
    }
    if request.runtime_project_name.is_none() {
        request.runtime_project_name = string_field(payload, "runtimeProjectName")
            .or_else(|| string_field(payload, "runtime_project_name"));
    }
    if request.runtime_workspace_roots.is_empty() {
        request.runtime_workspace_roots = payload
            .get("runtimeWorkspaceRoots")
            .or_else(|| payload.get("runtime_workspace_roots"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|root| !root.is_empty())
            .map(str::to_owned)
            .collect();
    }
    if prompt_is_blank(&request.prompt) {
        if let Some(content) = string_field(payload, "message")
            .or_else(|| string_field(payload, "content"))
            .or_else(|| string_field(payload, "prompt"))
        {
            request.prompt = Value::String(content);
        }
    }
    if let Some(source) = payload
        .get("source")
        .filter(|value| value.is_object())
        .cloned()
    {
        request.extra.insert("source".to_owned(), source);
    }
    if let Some(origin) = payload
        .get("origin")
        .filter(|value| value.is_object())
        .cloned()
    {
        // A continued conversation keeps its immutable origin but starts with a new queue claim.
        if origin["projectStore"] == "local" {
            if let Some(id) = origin["executionId"].as_i64() {
                request
                    .extra
                    .insert("localExecutionClaimId".into(), json!(id));
            }
        }
        request.extra.insert("origin".to_owned(), origin);
    }
    if let Some(model_selection) = payload
        .get("modelSelection")
        .or_else(|| payload.get("model_selection"))
        .filter(|value| value.is_object())
        .cloned()
    {
        request
            .extra
            .insert("modelSelection".to_owned(), model_selection);
    }
    if let Some(attachments) = payload
        .get("attachments")
        .filter(|value| value.is_array())
        .cloned()
    {
        request.extra.insert("attachments".to_owned(), attachments);
    }
    if let Some(additional_skills) = payload
        .get("additionalSkills")
        .or_else(|| payload.get("additional_skills"))
        .filter(|value| value.is_array())
        .cloned()
    {
        let skill_names = additional_skills
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|skill| {
                skill
                    .as_str()
                    .or_else(|| skill.get("name").and_then(Value::as_str))
            })
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .fold(Vec::new(), |mut names, name| {
                if !names.iter().any(|existing| existing == name) {
                    names.push(name.to_owned());
                }
                names
            });
        request
            .extra
            .insert("additional_skills".to_owned(), additional_skills);
        request
            .extra
            .insert("preload_skills".to_owned(), json!(skill_names));
        request
            .extra
            .insert("user_selected_skills".to_owned(), json!(skill_names));
    }
    crate::runtime_work::api_context::strip_untrusted_portable_handoff_context(&mut request.extra);
    if let Some(mut additional_context) = payload
        .get("additionalContext")
        .or_else(|| payload.get("additional_context"))
        .filter(|value| value.is_object())
        .cloned()
    {
        if let Some(map) = additional_context.as_object_mut() {
            map.remove(crate::runtime_work::api_context::PORTABLE_HANDOFF_CONTEXT_KEY);
        }
        request
            .extra
            .insert("additionalContext".to_owned(), additional_context);
    }
    if let Some(client_user_message_id) = payload
        .get("clientUserMessageId")
        .or_else(|| payload.get("client_user_message_id"))
        .filter(|value| value.is_string())
        .cloned()
    {
        request
            .extra
            .insert("client_user_message_id".to_owned(), client_user_message_id);
    }
    // A saved execution request may describe the previous turn.
    request.extra.remove("runtime_generated_user_message");
    if let Some(generated_user_message) = runtime_generated_user_message(payload) {
        request.extra.insert(
            "runtime_generated_user_message".to_owned(),
            generated_user_message,
        );
    }
    if let Some(collaboration_mode) = payload
        .get("collaborationMode")
        .or_else(|| payload.get("collaboration_mode"))
        .or_else(|| {
            payload
                .get("collaboration_model")
                .filter(|mode| *mode != "solo")
        })
        .or_else(|| {
            payload
                .get("modelOptions")
                .or_else(|| payload.get("model_options"))
                .or_else(|| {
                    payload
                        .get("modelSelection")
                        .or_else(|| payload.get("model_selection"))
                        .and_then(|selection| selection.get("options"))
                })
                .and_then(|options| {
                    options
                        .get("collaborationMode")
                        .or_else(|| options.get("collaboration_mode"))
                        .or_else(|| options.get("collaboration_model"))
                })
        })
        .filter(|value| value.is_string())
        .cloned()
    {
        request
            .extra
            .insert("collaborationMode".to_owned(), collaboration_mode);
    }
    if let Some(turn_id) = id_field(payload, "turn_id") {
        request.subtask_id = turn_id;
    }
}

pub(crate) fn is_private_discussion(request: &ExecutionRequest) -> bool {
    private_context(&request.extra)
}

// The persisted request flattens extra fields. Status projection only needs this marker.
pub(super) fn stored_private_discussion(handle: &Value) -> bool {
    execution_request_value(handle)
        .and_then(Value::as_object)
        .is_some_and(private_context)
}

fn private_context(fields: &serde_json::Map<String, Value>) -> bool {
    fields.get("conversationContext").and_then(Value::as_str) == Some("private_discussion")
}

pub(crate) fn set_runtime_task_title(request: &mut ExecutionRequest, title: &str) {
    let title = title.trim();
    if title.is_empty() {
        return;
    }
    request.extra.insert(
        "runtimeTaskTitle".to_owned(),
        Value::String(title.to_owned()),
    );
}

pub(crate) fn runtime_task_title(request: &ExecutionRequest) -> Option<String> {
    request
        .extra
        .get("runtimeTaskTitle")
        .or_else(|| request.extra.get("runtime_task_title"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_owned)
}

fn runtime_generated_user_message(payload: &Value) -> Option<Value> {
    let source = payload.get("source").filter(|value| value.is_object())?;
    if !matches!(
        string_field(source, "source").as_deref(),
        Some(
            "im" | "connection_event"
                | "connection_work"
                | "wework_control"
                | "supervisor"
                | "handoff_retry"
        )
    ) {
        return None;
    }
    let id = string_field(payload, "clientUserMessageId")
        .or_else(|| string_field(payload, "client_user_message_id"))?;
    let message = ["message", "content"]
        .into_iter()
        .filter_map(|key| raw_string_field_ref(payload, key))
        .find(|text| !text.trim().is_empty())?;
    let created_at = payload
        .get("createdAt")
        .or_else(|| payload.get("created_at"))
        .cloned()
        .unwrap_or_else(|| json!(now_ms()));
    Some(json!({
        "id": id,
        "message": message,
        "createdAt": created_at,
        "source": source,
    }))
}

pub(crate) fn cloud_project_id(request: &ExecutionRequest) -> Option<Value> {
    request
        .extra
        .get("cloudProjectId")
        .or_else(|| request.extra.get("cloud_project_id"))
        .filter(|value| value.is_string() || value.is_number())
        .cloned()
}

pub(crate) fn restore_cloud_project_id(request: &mut ExecutionRequest, runtime_handle: &Value) {
    if !immutable_execution_origin(runtime_handle) && cloud_project_id(request).is_some() {
        return;
    }
    if let Some(project_id) = runtime_handle
        .get("cloudProjectId")
        .or_else(|| runtime_handle.get("cloud_project_id"))
        .filter(|value| value.is_string() || value.is_number())
        .cloned()
    {
        request
            .extra
            .insert("cloudProjectId".to_owned(), project_id);
    }
}

pub(crate) fn runtime_origin(runtime_handle: &Value) -> Option<&Value> {
    runtime_handle
        .get("origin")
        .filter(|value| value.is_object())
        .or_else(|| {
            runtime_handle
                .pointer("/executionRequest/origin")
                .filter(|value| value.is_object())
        })
}

pub(super) fn stored_group_execution(runtime_handle: &Value) -> bool {
    runtime_handle.pointer("/executionRequest/task_data/project_group_execution")
        == Some(&Value::Bool(true))
        || runtime_origin(runtime_handle).is_some_and(ExecutionRequest::project_group_origin)
}

pub(crate) fn restore_origin(request: &mut ExecutionRequest, runtime_handle: &Value) {
    if stored_group_execution(runtime_handle) {
        // A generic personal send does not grant its login or model session to this group.
        if !request.project_group_execution() {
            request.auth_token = None;
            if request
                .extra
                .get(super::handler::REMOTE_PERSONAL_RUNTIME_IDENTITY)
                != Some(&Value::Bool(true))
            {
                request.runtime_auth_token = None;
            }
            request.skill_identity_token = None;
            request.model_config = json!({});
        }
        request.retain_project_group_scope();
    }
    if let Some(delegation) = runtime_handle.pointer("/executionRequest/standInDelegation") {
        request
            .extra
            .insert("standInDelegation".into(), delegation.clone());
    }
    let Some(stored_origin) = runtime_origin(runtime_handle) else {
        return;
    };
    if crate::task_runtime::personal_stand_in::supports_issue_role_delegation(stored_origin) {
        // An Issue continuation retains the original host-selected result recipient.
        match runtime_handle.pointer("/executionRequest/standInReportTo") {
            Some(report) => {
                request
                    .extra
                    .insert("standInReportTo".into(), report.clone());
            }
            None => {
                request.extra.remove("standInReportTo");
            }
        }
    }
    if matches!(
        stored_origin["type"].as_str(),
        Some("dingtalk_work" | "connection_work")
    ) {
        // Continuations retain the host-recorded source set. The caller cannot
        // select different records, and live authorization is checked afterward.
        match runtime_handle.pointer("/executionRequest/standInSourceBindings") {
            Some(bindings) => {
                request
                    .extra
                    .insert("standInSourceBindings".into(), bindings.clone());
            }
            None => {
                request.extra.remove("standInSourceBindings");
            }
        }
    }
    if immutable_execution_origin(runtime_handle) {
        let mut origin = stored_origin.clone();
        if request
            .extra
            .get("origin")
            .is_some_and(|value| value["askBeforeAct"] == true)
        {
            origin["askBeforeAct"] = json!(true);
        }
        request.extra.insert("origin".into(), origin);
        // Origin-bound project identity cannot be replaced by a follow-up either.
        if let Some(project) = stored_origin
            .get("cloudProjectId")
            .or_else(|| stored_origin.get("cloud_project_id"))
        {
            request.extra.remove("cloud_project_id");
            request
                .extra
                .insert("cloudProjectId".into(), project.clone());
        }
    } else if request.extra.get("origin").is_none_or(Value::is_null) {
        request.extra.insert("origin".into(), stored_origin.clone());
    }
}

pub(crate) fn immutable_execution_origin(runtime_handle: &Value) -> bool {
    let Some(origin) = runtime_origin(runtime_handle) else {
        return false;
    };
    origin["initiatedBy"] == "stand_in"
        || origin["initiatedBy"] == "stand_in_identity"
        || matches!(
            origin["type"].as_str(),
            Some(
                "issue_dispatch"
                    | "project_automation"
                    | "stand_in_identity"
                    | "dingtalk_work"
                    | "connection_work"
                    | "stand_in_coordinator"
            )
        )
        || ["dispatchRole", "dispatch_role", "dispatchId", "dispatch_id"]
            .iter()
            .any(|key| origin.get(key).is_some_and(|value| !value.is_null()))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ExternalWorkKind {
    Message,
    Project,
}

pub(crate) fn external_work_kind(request: &ExecutionRequest) -> Option<ExternalWorkKind> {
    let origin = request.extra.get("origin");
    let delegated_or_scheduled = request.extra.contains_key("standInDelegation")
        || scheduled_continuation(request).is_some();
    if let Some(kind) = external_work_kind_from_origin(origin, delegated_or_scheduled) {
        return Some(kind);
    }
    if origin.is_some_and(|origin| origin["type"] == "issue_dispatch")
        && (request.project_group_execution()
            || request.extra.get("source").is_some_and(|v| !v.is_null())
            || request.extra.contains_key("automation_info"))
    {
        return Some(ExternalWorkKind::Project);
    }
    None
}

pub(crate) fn saved_execution_origin(runtime_handle: &Value) -> (Option<&Value>, bool) {
    let execution = runtime_handle
        .get("executionRequest")
        .or_else(|| runtime_handle.get("execution_request"));
    let stored = runtime_origin(runtime_handle);
    let origin = if immutable_execution_origin(runtime_handle) {
        stored
    } else {
        execution
            .and_then(|value| value.get("origin"))
            .filter(|origin| !origin.is_null())
            .or(stored)
    };
    let delegated_or_scheduled = runtime_handle
        .pointer("/executionRequest/standInDelegation")
        .is_some()
        || execution.is_some_and(|value| {
            value.get("standInDelegation").is_some()
                || value.pointer("/standInSchedule/continuation") == Some(&Value::Bool(true))
        });
    (origin, delegated_or_scheduled)
}

pub(crate) fn external_work_kind_from_origin(
    origin: Option<&Value>,
    delegated_or_scheduled: bool,
) -> Option<ExternalWorkKind> {
    if delegated_or_scheduled {
        return Some(ExternalWorkKind::Message);
    }
    let origin = origin?;
    if matches!(
        origin["type"].as_str(),
        Some("dingtalk_work" | "connection_work" | "stand_in_coordinator" | "stand_in_task")
    ) || uses_calendar_connection_policy(origin)
    {
        Some(ExternalWorkKind::Message)
    } else if origin["type"] == "issue_dispatch"
        && !crate::workbench_control::is_personal_issue_assignment(origin)
    {
        Some(ExternalWorkKind::Project)
    } else {
        None
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ExternalWorkPolicy {
    pub(crate) workspace: StandInPermissionMode,
    // None preserves the workspace profile's native network setting.
    pub(crate) network: Option<bool>,
    pub(crate) review: StandInCommandApproval,
}

pub(crate) fn custom_connection_work(origin: &Value) -> bool {
    use crate::task_runtime::personal_stand_in::{
        DINGTALK_PROVIDER, EMAIL_PROVIDER, ISSUE_COMMENTS_PROVIDER,
    };
    origin["type"] == "connection_work"
        && origin["sourceProvider"].as_str().is_some_and(|provider| {
            !provider.is_empty()
                && !provider.starts_with(super::git_connections::PACKAGE)
                && !matches!(
                    provider,
                    DINGTALK_PROVIDER | EMAIL_PROVIDER | ISSUE_COMMENTS_PROVIDER
                )
        })
}

pub(crate) fn external_work_policy(request: &ExecutionRequest) -> Option<ExternalWorkPolicy> {
    use StandInCommandApproval::{Ai, Manual};
    use StandInPermissionMode::{FullAccess, ReadOnly, WorkspaceWrite};

    external_work_kind(request)?;
    if let Some(permissions) = request.stand_in_task_permissions {
        return Some(ExternalWorkPolicy {
            workspace: permissions.permission_mode,
            network: (permissions.permission_mode == ReadOnly).then_some(true),
            review: if permissions.permission_mode == FullAccess
                && permissions.command_approval == Some(Ai)
            {
                Ai
            } else {
                Manual
            },
        });
    }

    // Reply authorization is not a filesystem or command grant.
    if request
        .extra
        .get("origin")
        .is_some_and(custom_connection_work)
    {
        return Some(ExternalWorkPolicy {
            workspace: ReadOnly,
            network: Some(true),
            review: Manual,
        });
    }

    let confirmation = stand_in_requires_confirmation(request);
    let (workspace, network) = if external_work_git_source(request) {
        (WorkspaceWrite, Some(false))
    } else if confirmation {
        (ReadOnly, Some(true))
    } else if calendar_allows_full_access(request) {
        (FullAccess, None)
    } else {
        (WorkspaceWrite, Some(true))
    };
    Some(ExternalWorkPolicy {
        workspace,
        network,
        review: if confirmation { Manual } else { Ai },
    })
}

pub(crate) fn external_work_git_source(request: &ExecutionRequest) -> bool {
    request
        .extra
        .get("origin")
        .and_then(|origin| origin["sourceProvider"].as_str())
        .is_some_and(|id| {
            matches!(
                id,
                "@wegent/dsh-connection-git/github" | "@wegent/dsh-connection-git/gitlab"
            )
        })
}

fn scheduled_continuation(request: &ExecutionRequest) -> Option<&Value> {
    request
        .extra
        .get("standInSchedule")
        .filter(|schedule| schedule["continuation"] == true)
}

fn uses_calendar_connection_policy(origin: &Value) -> bool {
    origin["type"] == "stand_in_schedule"
        && origin["weeklyReview"] != true
        && origin["memoryReview"] != true
}

fn calendar_allows_full_access(request: &ExecutionRequest) -> bool {
    calendar_confirmation(request) == Some(false)
}

pub(crate) fn calendar_confirmation(request: &ExecutionRequest) -> Option<bool> {
    let schedule = request.extra.get("standInSchedule")?;
    if request.extra.contains_key("standInDelegation") {
        return None;
    }
    let applies = match request
        .extra
        .get("origin")
        .filter(|origin| !origin.is_null())
    {
        Some(origin) => uses_calendar_connection_policy(origin),
        None => schedule["continuation"] == true,
    };
    applies
        .then_some(schedule["askBeforeAct"].as_bool())
        .flatten()
}

pub(crate) fn is_stand_in_origin(origin: &Value) -> bool {
    matches!(
        origin["initiatedBy"].as_str(),
        Some("stand_in" | "stand_in_identity" | "stand_in_coordinator")
    ) || origin["initiatedBy"].is_null()
        && matches!(
            origin["type"].as_str(),
            Some("stand_in_identity" | "stand_in_coordinator")
        )
}

pub(super) fn private_stand_in_chat(origin: &Value) -> bool {
    origin["type"] == "stand_in_identity"
        && origin["initiatedBy"] == "stand_in_identity"
        && origin["conversationScope"].is_null()
}

pub(crate) fn stand_in_requires_confirmation(request: &ExecutionRequest) -> bool {
    if external_work_git_source(request) {
        return true;
    }
    if request
        .extra
        .get("standInDelegation")
        .is_some_and(|value| value["askBeforeAct"] == true)
    {
        return true;
    }
    let continuation = scheduled_continuation(request);
    if continuation.is_some_and(|schedule| schedule["askBeforeAct"] != false) {
        return true;
    }
    request.extra.get("origin").is_some_and(|origin| {
        // The previous calendar run's policy is superseded by this trigger.
        if continuation.is_some() && uses_calendar_connection_policy(origin) {
            return false;
        }
        matches!(
            origin["initiatedBy"].as_str(),
            Some("stand_in" | "stand_in_identity" | "stand_in_coordinator")
        ) && origin["askBeforeAct"] == true
    })
}

pub(crate) fn runtime_task_id(payload: &Value) -> Option<String> {
    id_field(payload, "taskId")
        .or_else(|| id_field(payload, "task_id"))
        .or_else(|| {
            payload.get("address").and_then(|address| {
                id_field(address, "taskId").or_else(|| id_field(address, "task_id"))
            })
        })
}

pub(crate) fn replace_runtime_task_id(payload: &mut Value, task_id: &str) {
    let Some(object) = payload.as_object_mut() else {
        return;
    };
    for key in ["taskId", "task_id"] {
        if object.contains_key(key) {
            object.insert(key.to_owned(), Value::String(task_id.to_owned()));
        }
    }
    let Some(address) = object.get_mut("address").and_then(Value::as_object_mut) else {
        return;
    };
    for key in ["taskId", "task_id"] {
        if address.contains_key(key) {
            address.insert(key.to_owned(), Value::String(task_id.to_owned()));
        }
    }
}

pub(crate) fn workspace_path(payload: &Value) -> Option<String> {
    string_field(payload, "workspacePath")
        .or_else(|| string_field(payload, "workspace_path"))
        .or_else(|| {
            payload.get("address").and_then(|address| {
                string_field(address, "workspacePath")
                    .or_else(|| string_field(address, "workspace_path"))
            })
        })
}

pub(crate) fn prompt_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .filter_map(|item| {
                item.get("text")
                    .or_else(|| item.get("content"))
                    .and_then(Value::as_str)
            })
            .collect::<Vec<_>>()
            .join(""),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

pub(crate) fn string_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

pub(crate) fn id_field(value: &Value, key: &str) -> Option<String> {
    match value.get(key)? {
        Value::String(value) if !value.trim().is_empty() => Some(value.clone()),
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

pub(crate) fn raw_string_field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

pub(crate) fn raw_string_field_ref<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

pub(crate) fn integer_field(value: &Value, key: &str) -> Option<i64> {
    value.get(key).and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_u64().and_then(|number| i64::try_from(number).ok()))
    })
}

pub(crate) fn timestamp_ms_field(value: &Value, key: &str) -> Option<i64> {
    value.get(key).and_then(timestamp_ms_value)
}

fn timestamp_ms_value(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_u64().and_then(|number| i64::try_from(number).ok()))
        .map(timestamp_ms)
        .or_else(|| value.as_str().and_then(parse_utc_timestamp_ms))
}

pub(crate) fn timestamp_ms(value: i64) -> i64 {
    if value > 0 && value < 10_000_000_000 {
        value.saturating_mul(1000)
    } else {
        value
    }
}

pub(crate) fn normalize_runtime_goal_timestamps(mut goal: Value) -> Value {
    if let Some(object) = goal.as_object_mut() {
        for key in ["createdAt", "updatedAt", "created_at", "updated_at"] {
            let timestamp = object.get(key).and_then(timestamp_ms_value);
            if let Some(timestamp) = timestamp {
                object.insert(key.to_owned(), Value::Number(timestamp.into()));
            }
        }
    }
    goal
}

fn parse_utc_timestamp_ms(value: &str) -> Option<i64> {
    let value = value.trim();
    if let Ok(number) = value.parse::<i64>() {
        return Some(timestamp_ms(number));
    }
    if !value.ends_with('Z') {
        return None;
    }

    let (date, time) = value[..value.len().saturating_sub(1)].split_once('T')?;
    let mut date_parts = date.split('-');
    let year = date_parts.next()?.parse::<i64>().ok()?;
    let month = date_parts.next()?.parse::<i64>().ok()?;
    let day = date_parts.next()?.parse::<i64>().ok()?;
    if date_parts.next().is_some() {
        return None;
    }

    let (time, millis) = match time.split_once('.') {
        Some((time, fraction)) => (time, parse_millis_fraction(fraction)?),
        None => (time, 0),
    };
    let mut time_parts = time.split(':');
    let hour = time_parts.next()?.parse::<i64>().ok()?;
    let minute = time_parts.next()?.parse::<i64>().ok()?;
    let second = time_parts.next()?.parse::<i64>().ok()?;
    if time_parts.next().is_some()
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }

    let days = days_from_civil(year, month, day)?;
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis)
}

fn parse_millis_fraction(fraction: &str) -> Option<i64> {
    if fraction.is_empty() || !fraction.chars().all(|ch| ch.is_ascii_digit()) {
        return None;
    }
    let mut millis = 0_i64;
    for (index, ch) in fraction.chars().take(3).enumerate() {
        let digit = ch.to_digit(10)? as i64;
        millis += digit * 10_i64.pow(2 - index as u32);
    }
    Some(millis)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> Option<i64> {
    let month_days = days_in_month(year, month)?;
    if day > month_days {
        return None;
    }

    let year = year - i64::from(month <= 2);
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = month + if month > 2 { -3 } else { 9 };
    let day_of_year = (153 * month_prime + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    Some(era * 146_097 + day_of_era - 719_468)
}

fn days_in_month(year: i64, month: i64) -> Option<i64> {
    Some(match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => return None,
    })
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

pub(crate) fn bool_field(value: &Value, key: &str) -> Option<bool> {
    value.get(key).and_then(|value| {
        value.as_bool().or_else(|| {
            value
                .as_str()
                .map(str::trim)
                .map(str::to_ascii_lowercase)
                .and_then(|value| match value.as_str() {
                    "true" | "1" | "yes" => Some(true),
                    "false" | "0" | "no" => Some(false),
                    _ => None,
                })
        })
    })
}

pub(crate) fn item_type(item: &Value) -> String {
    item.get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .replace('_', "")
        .to_ascii_lowercase()
}

pub(crate) fn codex_wrapped_item_payload(item: &Value) -> Option<&Value> {
    if matches!(item_type(item).as_str(), "responseitem" | "eventmsg") {
        return item.get("payload").filter(|payload| payload.is_object());
    }
    None
}

pub(crate) fn is_codex_tool_item_type(item_type: &str) -> bool {
    matches!(
        item_type,
        "commandexecution"
            | "autoapprovalreview"
            | "shellcall"
            | "localshellcall"
            | "functioncall"
            | "customtoolcall"
            | "dynamictoolcall"
            | "mcptoolcall"
            | "mcpcall"
            | "toolsearchcall"
            | "websearchcall"
            | "websearch"
            | "imagegeneration"
            | "imageview"
            | "sleep"
    )
}

pub(crate) fn is_codex_tool_output_item_type(item_type: &str) -> bool {
    matches!(
        item_type,
        "functioncalloutput" | "customtoolcalloutput" | "toolsearchoutput" | "execcommandend"
    )
}

pub(crate) fn is_likely_codex_tool_item_type(item_type: &str) -> bool {
    is_codex_tool_item_type(item_type)
        || is_codex_tool_output_item_type(item_type)
        || item_type.contains("tool")
        || item_type.contains("command")
        || item_type.contains("exec")
        || item_type.contains("mcp")
        || item_type.contains("function")
}

pub(crate) fn is_likely_codex_tool_output_item_type(item_type: &str) -> bool {
    is_codex_tool_output_item_type(item_type)
        || (is_likely_codex_tool_item_type(item_type)
            && (item_type.ends_with("end")
                || item_type.ends_with("output")
                || item_type.ends_with("result")
                || item_type.contains("complete")))
}

pub(crate) fn is_codex_context_compaction_item_type(item_type: &str) -> bool {
    matches!(item_type, "contextcompaction" | "contextcompacted")
}

pub(crate) fn item_id(item: &Value, prefix: &str) -> String {
    string_field(item, "id").unwrap_or_else(|| format!("{prefix}-{}", now_ms()))
}

pub(super) fn transcript_part_text(part: &Value) -> Option<&str> {
    part.as_str()
        .or_else(|| part["text"].as_str())
        .or_else(|| part["content"].as_str())
}

pub(crate) fn extract_text(item: &Value) -> Option<String> {
    for key in ["text", "content", "message"] {
        if let Some(text) = raw_string_field(item, key).filter(|text| !text.is_empty()) {
            return Some(text);
        }
    }
    let text = item
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(transcript_part_text)
        .collect::<String>();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

pub(crate) fn is_completed_plan_item(params: &Value) -> bool {
    let item = params.get("item").unwrap_or(params);
    item_type(item).as_str() == "plan"
}

pub(crate) fn reasoning_content(item: &Value) -> Option<String> {
    if let Some(summary) = item.get("summary").and_then(Value::as_array) {
        let text = summary
            .iter()
            .filter_map(|value| {
                value
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| extract_text(value))
            })
            .collect::<Vec<_>>()
            .join("");
        if !text.is_empty() {
            return Some(text);
        }
    }
    extract_text(item)
}

pub(crate) fn workspace_label(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|value| value.to_str())
        .map(str::to_owned)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| path.to_owned())
}

pub(crate) fn workspace_group_path(path: &str) -> String {
    let normalized = normalize_workspace_path(path);
    if let Some(root) = super::restored_workspaces::workspace_root(&normalized) {
        return root;
    }
    git_common_workspace_root(&normalized)
        .or_else(|| codex_worktree_fallback_root(&normalized))
        .unwrap_or(normalized)
}

pub(crate) fn workspace_task_path(path: &str, group_path: &str) -> String {
    let normalized = normalize_workspace_path(path);
    if let Some(root) = super::restored_workspaces::workspace_root(&normalized) {
        return root;
    }
    if is_codex_chat_path(&normalized) {
        return normalized;
    }
    if let Some((worktree_root, _)) = resolved_worktree_root_and_id(&normalized) {
        return worktree_root;
    }
    if group_path.is_empty() {
        normalized
    } else {
        group_path.to_owned()
    }
}

fn is_codex_chat_path(path: &str) -> bool {
    path.contains("/Codex/") || path.contains("\\Codex\\")
}

pub(super) fn is_codex_chat_workspace(path: &str) -> bool {
    is_codex_chat_path(path) && super::restored_workspaces::workspace_root(path).is_none()
}

pub(crate) fn workspace_kind_and_worktree_id(path: &str) -> (&'static str, Option<String>) {
    if is_codex_chat_workspace(path) {
        ("chat", None)
    } else if let Some(id) = infer_worktree_id(path) {
        ("worktree", Some(id))
    } else {
        ("workspace", None)
    }
}

pub(crate) fn infer_workspace_kind(path: &str) -> &'static str {
    workspace_kind_and_worktree_id(path).0
}

pub(crate) fn infer_worktree_id(path: &str) -> Option<String> {
    let normalized = normalize_workspace_path(path);
    resolved_worktree_root_and_id(&normalized).map(|(_, worktree_id)| worktree_id)
}

pub(crate) fn normalize_device_id(device_id: String) -> String {
    if device_id.trim().is_empty() {
        "local-device".to_owned()
    } else {
        device_id
    }
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or_default()
}

fn prompt_is_blank(value: &Value) -> bool {
    match value {
        Value::String(text) => text.trim().is_empty(),
        Value::Array(items) => items.is_empty(),
        Value::Null => true,
        _ => false,
    }
}

pub(crate) fn normalize_workspace_path(path: &str) -> String {
    let root = Path::new(path.trim());
    if root.is_absolute() && root.parent().is_none() {
        return root.components().as_path().to_string_lossy().into_owned();
    }
    let trimmed = path.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return String::new();
    }

    let mut normalized = PathBuf::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized.to_string_lossy().into_owned()
}

pub(crate) fn path_is_within(root: &str, path: &str) -> bool {
    let root = root.trim_end_matches(['/', '\\']);
    let path = path.trim_end_matches(['/', '\\']);
    path == root
        || path
            .strip_prefix(root)
            .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('\\'))
}

fn git_common_workspace_root(path: &str) -> Option<String> {
    let (workspace, _, common_dir) = git_metadata_directories(Path::new(path))?;
    let root = git_workspace_root(&workspace, &common_dir);
    Some(root.to_string_lossy().into_owned())
}

pub(super) fn git_workspace_root<'a>(workspace: &'a Path, common_dir: &'a Path) -> &'a Path {
    if common_dir.ends_with(".git") {
        common_dir.parent().unwrap_or(workspace)
    } else {
        workspace
    }
}

pub(crate) fn git_metadata_directories(path: &Path) -> Option<(PathBuf, PathBuf, PathBuf)> {
    let restore_root =
        super::restored_workspaces::workspace_root(&path.to_string_lossy()).map(PathBuf::from);
    git_metadata_directories_with_boundary(path, restore_root.as_deref())
}

fn git_metadata_directories_with_boundary(
    path: &Path,
    boundary: Option<&Path>,
) -> Option<(PathBuf, PathBuf, PathBuf)> {
    let mut current = PathBuf::from(normalize_workspace_path(&path.to_string_lossy()));
    loop {
        let git_marker = current.join(".git");
        if git_marker.is_dir() {
            return Some((current, git_marker.clone(), git_marker));
        }
        if git_marker.is_file() {
            let git_dir = parse_gitdir_file(&git_marker, &current)?;
            let common_dir = read_common_git_dir(&git_dir).unwrap_or_else(|| git_dir.clone());
            return Some((current, git_dir, common_dir));
        }
        if boundary == Some(current.as_path()) || !current.pop() {
            return None;
        }
    }
}

#[cfg(test)]
#[path = "util/restored_boundaries_tests.rs"]
mod restored_boundaries_tests;

fn git_worktree_root_and_id(path: &str) -> Option<(String, String)> {
    let (workspace, git_dir, _) = git_metadata_directories(Path::new(path))?;
    if workspace.join(".git").is_dir() {
        return None;
    }
    let worktree_id = worktree_id_from_git_dir(&git_dir)?;
    Some((workspace.to_string_lossy().into_owned(), worktree_id))
}

fn resolved_worktree_root_and_id(path: &str) -> Option<(String, String)> {
    if super::restored_workspaces::workspace_root(path).is_some() {
        return None;
    }
    if !Path::new(path).exists() {
        return path_worktree_root_and_id(path);
    }
    if let Some(worktree) = git_worktree_root_and_id(path) {
        return Some(worktree);
    }
    let (worktree_root, worktree_id) = path_worktree_root_and_id(path)?;
    if git_common_workspace_root(path).is_some_and(|root| path_is_within(&worktree_root, &root)) {
        return None;
    }
    Some((worktree_root, worktree_id))
}

fn worktree_id_from_git_dir(git_dir: &Path) -> Option<String> {
    let mut components = git_dir.components().peekable();
    while let Some(component) = components.next() {
        if component.as_os_str().to_str()? != "worktrees" {
            continue;
        }
        return components
            .next()
            .and_then(|value| value.as_os_str().to_str())
            .map(str::to_owned)
            .filter(|value| !value.is_empty());
    }
    None
}

fn parse_gitdir_file(git_file: &Path, worktree_root: &Path) -> Option<PathBuf> {
    let content = std::fs::read_to_string(git_file).ok()?;
    let raw_path = content.trim().strip_prefix("gitdir:")?.trim();
    let path = Path::new(raw_path);
    let resolved = if path.is_absolute() {
        path.to_path_buf()
    } else {
        worktree_root.join(path)
    };
    Some(PathBuf::from(normalize_workspace_path(
        &resolved.to_string_lossy(),
    )))
}

fn path_worktree_root_and_id(path: &str) -> Option<(String, String)> {
    let parts = Path::new(path).components().collect::<Vec<_>>();
    for index in (0..parts.len()).rev() {
        let component_text = parts[index].as_os_str().to_str()?;
        if component_text != "worktrees" && component_text != ".worktrees" {
            continue;
        }
        if index + 2 >= parts.len() {
            continue;
        }
        let worktree_id = parts[index + 1]
            .as_os_str()
            .to_str()
            .map(str::to_owned)
            .filter(|value| !value.is_empty())?;
        let mut root = PathBuf::new();
        for component in parts.iter().take(index + 3) {
            match component {
                Component::Prefix(prefix) => root.push(prefix.as_os_str()),
                Component::RootDir => root.push(component.as_os_str()),
                other => root.push(other.as_os_str()),
            }
        }
        return Some((root.to_string_lossy().into_owned(), worktree_id));
    }
    None
}

fn read_common_git_dir(git_dir: &Path) -> Option<PathBuf> {
    let content = std::fs::read_to_string(git_dir.join("commondir")).ok()?;
    let raw_path = content.trim();
    if raw_path.is_empty() {
        return None;
    }
    let path = Path::new(raw_path);
    let resolved = if path.is_absolute() {
        path.to_path_buf()
    } else {
        git_dir.join(path)
    };
    Some(PathBuf::from(normalize_workspace_path(
        &resolved.to_string_lossy(),
    )))
}

fn codex_worktree_fallback_root(path: &str) -> Option<String> {
    let mut components = Path::new(path).components().peekable();
    let mut prefix = PathBuf::new();
    while let Some(component) = components.next() {
        let component_text = component.as_os_str().to_str()?;
        prefix.push(component.as_os_str());
        if component_text != ".codex" {
            continue;
        }
        if components.next()?.as_os_str().to_str()? != "worktrees" {
            continue;
        }
        let _worktree_id = components.next()?;
        let project = components.next()?;
        prefix.push("worktrees");
        prefix.push(project.as_os_str());
        return Some(prefix.to_string_lossy().into_owned());
    }
    None
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tempfile::tempdir;

    use super::*;

    #[test]
    fn connection_event_streams_the_public_message_with_its_source() {
        let mut request = ExecutionRequest {
            prompt: json!("Internal event delivery payload"),
            ..Default::default()
        };
        let source = json!({"source": "connection_event", "sourceName": "Release document"});
        apply_runtime_payload_metadata(
            &mut request,
            &json!({
                "clientUserMessageId": "event-operation",
                "message": "Release document · Review the update",
                "createdAt": 123,
                "source": source,
            }),
        );
        assert_eq!(
            request.extra["runtime_generated_user_message"],
            json!({
                "id": "event-operation",
                "message": "Release document · Review the update",
                "createdAt": 123,
                "source": source,
            })
        );
        assert_eq!(request.prompt, "Internal event delivery payload");

        apply_runtime_payload_metadata(
            &mut request,
            &json!({"clientUserMessageId": "manual", "message": "Next request"}),
        );
        assert!(!request.extra.contains_key("runtime_generated_user_message"));
    }

    #[test]
    fn private_discussion_context_belongs_to_one_send_and_preserves_origin() {
        let origin = json!({"type":"issue_dispatch","initiatedBy":"stand_in","userId":7});
        let mut request = ExecutionRequest::default();
        request.extra.insert("origin".into(), origin.clone());
        apply_runtime_payload_metadata(
            &mut request,
            &json!({"conversationContext":"private_discussion"}),
        );
        assert!(is_private_discussion(&request));
        assert!(stored_private_discussion(
            &json!({"executionRequest": request})
        ));
        assert!(stored_private_discussion(
            &json!({"execution_request": request})
        ));
        assert_eq!(request.extra["origin"], origin);
        assert!(!request.ephemeral);
        apply_runtime_payload_metadata(&mut request, &json!({"message":"Public follow-up"}));
        assert!(!is_private_discussion(&request));
        assert!(!stored_private_discussion(
            &json!({"executionRequest": request})
        ));
        assert_eq!(request.extra["origin"], origin);
    }

    #[test]
    fn restricted_composer_defaults_and_legacy_automation_keep_review() {
        for options in [
            json!({"permissionMode":"read-only"}),
            json!({"permissionMode":"read-only","commandApproval":"automatic"}),
        ] {
            let mut request: ExecutionRequest =
                serde_json::from_value(json!({"runtime_permission_profile":":read-only"})).unwrap();
            apply_runtime_payload_metadata(&mut request, &json!({"modelOptions":options}));
            assert_eq!(
                request.extra["runtime_command_approval"],
                options
                    .get("commandApproval")
                    .cloned()
                    .unwrap_or(json!("ai"))
            );
            assert_eq!(
                crate::agents::codex_runtime_approval_policy(&request)["granular"]
                    ["request_permissions"],
                false
            );
            assert!(!crate::agents::CodexApprovalPolicy::resolve(&request).automatic_commands);
        }
    }

    #[test]
    fn copies_runtime_origin_from_runtime_payload() {
        let mut request = ExecutionRequest::default();

        apply_runtime_payload_metadata(
            &mut request,
            &json!({"origin": {"type": "project_automation", "run_id": "run-1"}}),
        );

        assert_eq!(
            request.extra.get("origin"),
            Some(&json!({"type": "project_automation", "run_id": "run-1"}))
        );
    }

    #[test]
    fn copies_nested_collaboration_mode_into_execution_request_extra() {
        let mut request = ExecutionRequest::default();

        apply_runtime_payload_metadata(
            &mut request,
            &json!({"collaboration_model": "solo", "modelOptions": {"collaborationMode": "coordinate"}}),
        );

        assert_eq!(
            request.extra.get("collaborationMode"),
            Some(&json!("coordinate"))
        );
    }

    #[test]
    fn copies_backend_collaboration_model_into_execution_request_extra() {
        let mut request = ExecutionRequest::default();

        apply_runtime_payload_metadata(&mut request, &json!({"collaboration_model": "single"}));

        assert_eq!(
            request.extra.get("collaborationMode"),
            Some(&json!("single"))
        );
    }

    #[test]
    fn explicit_backend_single_mode_precedes_saved_native_model_selection() {
        let mut request = ExecutionRequest::default();
        apply_runtime_payload_metadata(
            &mut request,
            &json!({
                "collaboration_model":"single",
                "modelSelection":{"options":{"collaborationMode":"default"}}
            }),
        );
        assert_eq!(request.extra["collaborationMode"], "single");
    }

    #[test]
    fn restores_cloud_project_id_for_a_follow_up_turn() {
        let mut request = ExecutionRequest::default();

        restore_cloud_project_id(&mut request, &json!({"cloudProjectId": "local-42"}));

        assert_eq!(cloud_project_id(&request), Some(json!("local-42")));
    }

    #[test]
    fn restores_origin_for_a_follow_up_turn() {
        let mut request = ExecutionRequest::default();

        let origin = json!({
            "type": "project_automation",
            "run_id": "run-1",
            "cloudProjectId": "assigned-project",
            "loopItemId": "assigned-issue"
        });
        let handle = json!({"origin": origin});
        restore_origin(&mut request, &handle);
        assert_eq!(request.extra["origin"], origin);

        let submitted = json!({"type": "personal", "cloudProjectId": "another-project"});
        let mut request = ExecutionRequest::default();
        request.extra.insert("origin".into(), submitted.clone());
        request
            .extra
            .insert("cloudProjectId".into(), json!("another-project"));
        let handle = json!({"origin": origin, "executionRequest": {"origin": submitted}});
        restore_origin(&mut request, &handle);
        assert_eq!(request.extra["origin"], origin);
        assert_eq!(cloud_project_id(&request), Some(json!("assigned-project")));
        assert_eq!(saved_execution_origin(&handle).0, Some(&origin));
    }

    #[test]
    fn issue_followup_preserves_the_original_result_recipient() {
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "standInReportTo".into(),
            json!({"userId":8,"taskId":"other"}),
        );
        let mut handle = json!({"origin":{"type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,"runtimeTaskId":"issue-chat","userId":7,"deviceId":"mac","standInId":"role","projectStore":"local","cloudProjectId":"project","loopItemId":"issue"},"executionRequest":{"standInReportTo":{"userId":7,"taskId":"role-chat","resolveIdentityConversation":true}}});
        restore_origin(&mut request, &handle);
        assert_eq!(
            request.extra["standInReportTo"],
            handle["executionRequest"]["standInReportTo"]
        );
        handle["executionRequest"]
            .as_object_mut()
            .unwrap()
            .remove("standInReportTo");
        restore_origin(&mut request, &handle);
        assert!(!request.extra.contains_key("standInReportTo"));
    }

    #[test]
    fn null_saved_origin_preserves_the_scheduled_conversation_restriction() {
        let handle = json!({
            "origin": {"type": "stand_in_schedule"},
            "executionRequest": {"origin": null}
        });
        let (origin, delegated) = saved_execution_origin(&handle);
        assert_eq!(
            external_work_kind_from_origin(origin, delegated),
            Some(ExternalWorkKind::Message)
        );
        let mut request = ExecutionRequest::default();
        request.extra.insert("origin".to_owned(), Value::Null);
        restore_origin(&mut request, &handle);
        assert_eq!(
            external_work_kind(&request),
            Some(ExternalWorkKind::Message)
        );
    }

    #[test]
    fn stand_in_project_coordinator_retains_host_refreshed_leader_versions() {
        let old = json!({"origin":{"type":"project_coordinator","initiatedBy":"project_coordinator","userId":7,"cloudProjectId":"project","projectStore":"local","groupId":"group","leaderId":"old","agentVersion":1}});
        let mut request = ExecutionRequest::default();
        let mut current = old["origin"].clone();
        current["leaderId"] = json!("new");
        current["agentVersion"] = json!(2);
        request.extra.insert("origin".into(), current.clone());
        restore_origin(&mut request, &old);
        assert_eq!(request.extra["origin"], current);
    }

    #[test]
    fn custom_connection_reply_confirmation_never_grants_workspace_access() {
        use crate::task_runtime::personal_stand_in::{DINGTALK_PROVIDER, EMAIL_PROVIDER};
        use StandInCommandApproval::{Ai, Manual};
        use StandInPermissionMode::{ReadOnly, WorkspaceWrite};
        for ask in [false, true] {
            for provider in ["example/mr", DINGTALK_PROVIDER, EMAIL_PROVIDER] {
                let mut request = ExecutionRequest::default();
                request.extra.insert(
                    "origin".into(),
                    json!({
                        "type":"connection_work", "initiatedBy":"stand_in",
                        "sourceProvider":provider, "askBeforeAct":ask
                    }),
                );
                let direct = provider != "example/mr" && !ask;
                assert_eq!(
                    external_work_policy(&request),
                    Some(ExternalWorkPolicy {
                        workspace: if direct { WorkspaceWrite } else { ReadOnly },
                        network: Some(true),
                        review: if direct { Ai } else { Manual },
                    })
                );
                assert_eq!(stand_in_requires_confirmation(&request), ask);
            }
        }
    }

    #[test]
    fn external_work_policy_preserves_workspace_and_reviewer_on_delegation() {
        use crate::protocol::StandInTaskPermissions;
        use StandInCommandApproval::{Ai, Automatic, Manual};
        use StandInPermissionMode::{FullAccess, ReadOnly, WorkspaceWrite};

        let mut request = ExecutionRequest::default();
        assert_eq!(external_work_policy(&request), None);
        request
            .extra
            .insert("standInDelegation".into(), json!({"askBeforeAct": true}));
        assert_eq!(
            external_work_policy(&request),
            Some(ExternalWorkPolicy {
                workspace: ReadOnly,
                network: Some(true),
                review: Manual
            }),
        );
        request
            .extra
            .insert("standInDelegation".into(), json!({"askBeforeAct":false}));
        assert_eq!(
            external_work_policy(&request),
            Some(ExternalWorkPolicy {
                workspace: WorkspaceWrite,
                network: Some(true),
                review: Ai
            }),
        );

        request.extra.insert(
            "origin".into(),
            json!({"sourceProvider":"@wegent/dsh-connection-git/github"}),
        );
        assert_eq!(
            external_work_policy(&request),
            Some(ExternalWorkPolicy {
                workspace: WorkspaceWrite,
                network: Some(false),
                review: Manual
            }),
        );

        for (workspace, approval, network, review) in [
            (ReadOnly, Ai, Some(true), Manual),
            (WorkspaceWrite, Ai, None, Manual),
            (FullAccess, Ai, None, Ai),
            (FullAccess, Automatic, None, Manual),
        ] {
            request.stand_in_task_permissions = Some(StandInTaskPermissions {
                permission_mode: workspace,
                command_approval: Some(approval),
            });
            assert_eq!(
                external_work_policy(&request),
                Some(ExternalWorkPolicy {
                    workspace,
                    network,
                    review
                }),
            );
        }
    }

    #[test]
    fn stand_in_confirmation_cannot_be_removed_or_rebound_by_a_follow_up() {
        let persisted = json!({"origin":{"type":"dingtalk_work","initiatedBy":"stand_in","userId":7,"standInId":"review","askBeforeAct":true}});
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "origin".into(),
            json!({"initiatedBy":"user","userId":8,"askBeforeAct":false}),
        );
        restore_origin(&mut request, &persisted);
        assert!(stand_in_requires_confirmation(&request));
        assert_eq!(request.extra["origin"]["userId"], 7);
        let mut old = persisted.clone();
        old["origin"]["askBeforeAct"] = json!(false);
        restore_origin(&mut request, &old);
        assert!(stand_in_requires_confirmation(&request));
    }

    #[test]
    fn delegated_board_continuation_cannot_remove_or_rebind_its_execution_scope() {
        for role_key in ["dispatchRole", "dispatch_role"] {
            let origin = json!({"type":"board_task",role_key:"executor","cloudProjectId":"project-1","loopItemId":"issue-1"});
            for persisted in [
                json!({"origin":origin,"cloudProjectId":"project-1"}),
                json!({"executionRequest":{"origin":origin},"cloudProjectId":"project-1"}),
            ] {
                for incoming in [
                    Value::Null,
                    json!({"type":"board_task"}),
                    json!({role_key:"manager","cloudProjectId":"project-2","loopItemId":"issue-2"}),
                ] {
                    let mut request = ExecutionRequest::default();
                    crate::runtime_work::api_context::inject_current_session(
                        &mut request,
                        "target-device",
                        "target-task",
                    );
                    assert!(
                        crate::workbench_control::ControlContext::from_request(&request).is_some()
                    );
                    request.extra.insert("origin".into(), incoming);
                    request
                        .extra
                        .insert("cloudProjectId".into(), json!("project-2"));
                    restore_cloud_project_id(&mut request, &persisted);
                    restore_origin(&mut request, &persisted);
                    assert_eq!(request.extra["origin"], origin);
                    assert_eq!(cloud_project_id(&request), Some(json!("project-1")));
                    assert!(crate::task_runtime::mcp::has_bound_issue_context(&request).unwrap());
                    assert!(
                        crate::workbench_control::ControlContext::from_request(&request).is_none()
                    );
                }
            }
        }
    }

    #[test]
    fn normal_repository_under_worktrees_parent_is_not_a_worktree() {
        let directory = tempdir().expect("temporary directory");
        let repository = directory
            .path()
            .join("worktrees")
            .join("runtime-1")
            .join("project");
        std::fs::create_dir_all(repository.join(".git")).expect("repository metadata");
        let source = repository.join("src");
        std::fs::create_dir_all(&source).expect("repository source directory");
        let repository_path = repository.display().to_string();
        let source_path = source.display().to_string();

        assert_eq!(infer_workspace_kind(&source_path), "workspace");
        assert_eq!(infer_worktree_id(&source_path), None);
        assert_eq!(
            workspace_task_path(&source_path, &repository_path),
            repository_path
        );
    }

    #[test]
    fn nested_repository_inside_a_worktree_is_not_the_outer_worktree() {
        let directory = tempdir().expect("temporary directory");
        let common_dir = directory.path().join("repo").join(".git");
        let outer_worktree = directory.path().join("worktrees").join("runtime-1");
        let outer_git_dir = common_dir.join("worktrees").join("runtime-1");
        std::fs::create_dir_all(&outer_git_dir).expect("outer worktree metadata");
        std::fs::create_dir_all(&outer_worktree).expect("outer worktree");
        std::fs::write(
            outer_worktree.join(".git"),
            format!("gitdir: {}\n", outer_git_dir.display()),
        )
        .expect("outer worktree git file");
        let nested_repository = outer_worktree.join("artifacts").join("workspace");
        std::fs::create_dir_all(nested_repository.join(".git")).expect("nested repository");
        let nested_path = nested_repository.display().to_string();

        assert_eq!(infer_workspace_kind(&nested_path), "workspace");
        assert_eq!(infer_worktree_id(&nested_path), None);
    }

    #[test]
    fn standalone_chat_inside_a_worktree_keeps_its_own_workspace() {
        let directory = tempdir().expect("temporary directory");
        let common_dir = directory.path().join("repo").join(".git");
        let outer_worktree = directory.path().join("outer");
        let outer_git_dir = common_dir.join("worktrees").join("outer");
        std::fs::create_dir_all(&outer_git_dir).expect("outer worktree metadata");
        std::fs::create_dir_all(&outer_worktree).expect("outer worktree");
        std::fs::write(
            outer_worktree.join(".git"),
            format!("gitdir: {}\n", outer_git_dir.display()),
        )
        .expect("outer worktree git file");
        let chat = outer_worktree
            .join("executor-home")
            .join("Documents")
            .join("Codex")
            .join("chat");
        std::fs::create_dir_all(&chat).expect("standalone chat workspace");
        let chat_path = chat.display().to_string();

        assert_eq!(infer_workspace_kind(&chat_path), "chat");
        assert_eq!(
            workspace_task_path(&chat_path, &outer_worktree.display().to_string()),
            chat_path
        );
    }

    #[test]
    fn nonexistent_planned_worktree_does_not_inherit_an_ancestor_worktree() {
        let directory = tempdir().expect("temporary directory");
        let common_dir = directory.path().join("repo").join(".git");
        let outer_worktree = directory.path().join("outer");
        let outer_git_dir = common_dir.join("worktrees").join("outer");
        std::fs::create_dir_all(&outer_git_dir).expect("outer worktree metadata");
        std::fs::create_dir_all(&outer_worktree).expect("outer worktree");
        std::fs::write(
            outer_worktree.join(".git"),
            format!("gitdir: {}\n", outer_git_dir.display()),
        )
        .expect("outer worktree git file");

        let planned = outer_worktree
            .join("executor-home")
            .join("workspace")
            .join("worktrees")
            .join("runtime-1")
            .join("workspace");
        let planned_path = planned.display().to_string();

        assert_eq!(
            workspace_task_path(&planned_path, &outer_worktree.display().to_string()),
            planned_path
        );
        assert_eq!(
            infer_worktree_id(&planned_path).as_deref(),
            Some("runtime-1")
        );
    }

    #[test]
    fn planned_worktree_path_under_repository_checkout_is_a_worktree() {
        let checkout = tempdir().expect("temporary directory");
        std::fs::create_dir_all(checkout.path().join(".git")).expect("checkout git metadata");
        let planned = checkout
            .path()
            .join("executor-home")
            .join("workspace")
            .join("worktrees")
            .join("runtime-132780333")
            .join("workspace");
        std::fs::create_dir_all(&planned).expect("planned worktree directory");
        let planned_path = planned.display().to_string();

        assert_eq!(infer_workspace_kind(&planned_path), "worktree");
        assert_eq!(
            infer_worktree_id(&planned_path),
            Some("runtime-132780333".to_owned())
        );
        assert_eq!(
            workspace_task_path(&planned_path, &checkout.path().display().to_string()),
            planned_path
        );
    }
}
