// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::util::execution_request_value;

fn parse_canonical_permission_profile(raw: &Value) -> Result<Value, AppIpcError> {
    let Some(text) = raw.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
        return Err(AppIpcError::new(
            "bad_request",
            "Unsupported handoff permission profile",
        ));
    };
    let canonical = HandoffTaskMetadataPatch::canonical_permission(text).ok_or_else(|| {
        AppIpcError::new(
            "bad_request",
            format!("Unsupported handoff permission profile: {text}"),
        )
    })?;
    Ok(Value::String(canonical.to_owned()))
}

/// Resolves the outgoing task's persisted permission restriction across both
/// post-handoff (`runtimePermissionProfile`) and Segment 0 (`executionRequest`,
/// `modelSelection.options.permissionMode`, `claudePermissionMode`) sources.
pub(super) fn inherited_task_permission_profile(
    link: &RuntimeTaskLink,
) -> Result<Option<Value>, AppIpcError> {
    let handle = &link.runtime_handle;
    // Only admitted turns replace executionRequest. An initial-launch retry
    // remains bound separately by retry_permission_profile.
    let mut admitted = None;
    if let Some(request) = execution_request_value(handle) {
        for key in ["runtime_permission_profile", "runtimePermissionProfile"] {
            if let Some(raw) = request.get(key).filter(|v| !v.is_null()) {
                let profile = parse_canonical_permission_profile(raw)?;
                if admitted.as_ref().is_some_and(|prior| prior != &profile) {
                    return Err(AppIpcError::new(
                        "bad_request",
                        "Conflicting execution permissions",
                    ));
                }
                admitted = Some(profile);
            }
        }
    }
    // Claude's plan mode restricts the session even when its launcher
    // requires a full-access host profile. Retries still use the launcher.
    if link.runtime == "claude_code" && handle["claudePermissionMode"] == "plan" {
        return Ok(Some(Value::String(
            CODEX_READ_ONLY_PERMISSION_PROFILE.to_owned(),
        )));
    }
    if admitted.is_some() {
        return Ok(admitted);
    }
    for candidate in [
        handle.get("runtimePermissionProfile"),
        handle
            .get("modelSelection")
            .or_else(|| handle.get("model_selection"))
            .and_then(|sel| sel.get("options"))
            .and_then(|opts| {
                opts.get("permissionMode")
                    .or_else(|| opts.get("permission_mode"))
            }),
    ] {
        if let Some(raw) = candidate.filter(|v| !v.is_null()) {
            return parse_canonical_permission_profile(raw).map(Some);
        }
    }
    Ok(None)
}

pub(super) fn retry_permission_profile(
    link: &RuntimeTaskLink,
    meta: Option<&Value>,
) -> Result<Option<Value>, AppIpcError> {
    let invalid = || {
        AppIpcError::new(
            "storage_error",
            "Missing or inconsistent handoff permission metadata",
        )
    };
    let meta = meta.and_then(Value::as_object).ok_or_else(invalid)?;
    let parse = |raw: &Value| parse_canonical_permission_profile(raw).map_err(|_| invalid());
    let profile = meta.get("permissionProfile").map(parse).transpose()?;
    let saved = link
        .runtime_handle
        .get("runtimePermissionProfile")
        .map(parse)
        .transpose()?;
    if profile != saved {
        return Err(invalid());
    }
    if let Some(request) = execution_request_value(&link.runtime_handle) {
        for name in ["runtime_permission_profile", "runtimePermissionProfile"] {
            if let Some(value) = request.get(name) {
                if Some(parse(value)?) != profile {
                    return Err(invalid());
                }
            }
        }
    }
    if matches!(link.runtime.as_str(), "acp" | "claude_code")
        && profile
            .as_ref()
            .is_some_and(|p| p != CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE)
    {
        return Err(invalid());
    }
    Ok(profile)
}

fn resolve_handoff_permission_profile(
    obj: &serde_json::Map<String, Value>,
    model_selection: Option<&Value>,
    model_options: Option<&serde_json::Map<String, Value>>,
) -> Result<Option<Value>, AppIpcError> {
    if let Some(explicit) = obj
        .get("permissionProfile")
        .or_else(|| obj.get("permission_profile"))
        .filter(|v| !v.is_null())
    {
        return parse_canonical_permission_profile(explicit).map(Some);
    }
    if let Some(mode) = model_selection
        .and_then(|sel| sel.get("options"))
        .and_then(|opts| {
            opts.get("permissionMode")
                .or_else(|| opts.get("permission_mode"))
        })
        .filter(|v| !v.is_null())
    {
        return parse_canonical_permission_profile(mode).map(Some);
    }
    if let Some(mode) = model_options
        .and_then(|opts| {
            opts.get("permissionMode")
                .or_else(|| opts.get("permission_mode"))
        })
        .filter(|v| !v.is_null())
    {
        return parse_canonical_permission_profile(mode).map(Some);
    }
    Ok(None)
}

pub(in crate::runtime_work::handler) fn parse_handoff_target(
    payload: &Value,
) -> Result<Option<ParsedHandoffTarget>, AppIpcError> {
    let Some(target) = payload
        .get(HANDOFF_TARGET_KEY)
        .or_else(|| payload.get("handoff_target"))
        .filter(|v| !v.is_null())
    else {
        return Ok(None);
    };
    let Some(obj) = target.as_object() else {
        return Err(AppIpcError::new(
            "bad_request",
            "handoffTarget must be an object",
        ));
    };
    let runtime = obj
        .get("runtime")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppIpcError::new("bad_request", "handoffTarget.runtime is required"))?;
    let normalized_runtime = match runtime {
        "codex" | "Codex" => "codex".to_owned(),
        "claude_code" | "ClaudeCode" | "claude" => "claude_code".to_owned(),
        "acp" | "ACP" => "acp".to_owned(),
        other => {
            return Err(AppIpcError::new(
                "unsupported_runtime",
                format!("Unsupported handoff target runtime: {other}"),
            ));
        }
    };
    let expected_segment_id = obj
        .get("expectedSegmentId")
        .or_else(|| obj.get("expected_segment_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned);
    let model_selection = obj
        .get("modelSelection")
        .or_else(|| obj.get("model_selection"))
        .filter(|v| v.is_object())
        .cloned();
    let model_options = obj
        .get("modelOptions")
        .or_else(|| obj.get("model_options"))
        .and_then(Value::as_object)
        .cloned();
    let provider_instance_id = obj
        .get("providerInstanceId")
        .or_else(|| obj.get("provider_instance_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            model_selection
                .as_ref()
                .and_then(|sel| {
                    sel.get("options")
                        .and_then(|opts| opts.get("providerInstanceId"))
                        .and_then(Value::as_str)
                })
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        });
    if normalized_runtime == "acp" && provider_instance_id.is_none() {
        return Err(AppIpcError::new(
            "bad_request",
            "handoffTarget.providerInstanceId is required for ACP handoff",
        ));
    }
    let permission_profile =
        resolve_handoff_permission_profile(obj, model_selection.as_ref(), model_options.as_ref())?;
    let model_label = obj
        .get("modelLabel")
        .or_else(|| obj.get("model_label"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            model_selection
                .as_ref()
                .and_then(|sel| {
                    sel.get("modelName")
                        .or_else(|| sel.get("model_name"))
                        .and_then(Value::as_str)
                })
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(|name| format!("{} · {name}", runtime_display_name(&normalized_runtime)))
        })
        .unwrap_or_else(|| runtime_display_name(&normalized_runtime).to_owned());
    let reason = obj
        .get("reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| {
            matches!(
                *v,
                "provider_switch" | "context_overflow" | "device_handoff"
            )
        })
        .unwrap_or("provider_switch")
        .to_owned();
    Ok(Some(ParsedHandoffTarget {
        expected_segment_id,
        runtime: normalized_runtime,
        provider_instance_id,
        model_selection,
        model_options,
        permission_profile,
        model_label,
        reason,
    }))
}

pub(in crate::runtime_work::handler) fn runtime_display_name(runtime: &str) -> &'static str {
    match runtime {
        "codex" => "Codex",
        "claude_code" => "Claude Code",
        "acp" => "ACP",
        _ => "Agent",
    }
}

pub(super) fn task_model_label(link: &RuntimeTaskLink) -> String {
    let model_name = link
        .runtime_handle
        .get("modelSelection")
        .or_else(|| link.runtime_handle.get("model_selection"))
        .and_then(|sel| {
            sel.get("modelName")
                .or_else(|| sel.get("model_name"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let base = if link.runtime == "acp" {
        string_field(&link.runtime_handle, "providerInstanceId").unwrap_or_else(|| "ACP".to_owned())
    } else {
        runtime_display_name(&link.runtime).to_owned()
    };
    match model_name {
        Some(name) => format!("{base} · {name}"),
        None => base,
    }
}

pub(super) fn is_handoff_restricted_task(link: &RuntimeTaskLink) -> Option<&'static str> {
    if link.status == "archived" {
        return Some("Archived tasks cannot perform runtime handoff");
    }
    if link.ephemeral || link.has_platform_history() || link.parent.is_some() {
        return Some("Ephemeral, platform-backed, or child tasks cannot switch execution tools");
    }
    if !link.runtime_handle[super::super::acp_turns::CLOUD_MODEL_KEY].is_null()
        || !link.runtime_handle[super::super::acp_turns::PROTECTED_SESSION_KEY].is_null()
    {
        return Some("Protected ACP/OpenCode sessions cannot switch execution tools");
    }
    if crate::runtime_work::util::immutable_execution_origin(&link.runtime_handle) {
        return Some("Protected or system-bound tasks cannot switch execution tools");
    }
    let (saved_origin, delegated_or_scheduled) =
        crate::runtime_work::util::saved_execution_origin(&link.runtime_handle);
    if crate::runtime_work::util::external_work_kind_from_origin(
        saved_origin,
        delegated_or_scheduled,
    )
    .is_some()
    {
        return Some("External-work tasks cannot switch execution tools");
    }
    if let Some(origin_type) = saved_origin
        .and_then(|o| o.get("type"))
        .and_then(Value::as_str)
        .or_else(|| link.runtime_handle["origin"]["type"].as_str())
    {
        if matches!(
            origin_type,
            "stand_in_task"
                | "stand_in_coordinator"
                | "stand_in_identity"
                | "stand_in_schedule"
                | "issue_dispatch"
                | "board_task"
                | "board_comment"
                | "dingtalk_work"
                | "connection_work"
                | "project_automation"
                | "project_coordinator"
                | "project_chat"
        ) {
            return Some("Protected or system-bound tasks cannot switch execution tools");
        }
    }
    if crate::runtime_work::stand_in_task_permissions::task_permission_state(link).1 {
        return Some("Tasks with enforced stand-in execution policies cannot switch tools");
    }
    if super::super::personal_pipeline::pipeline_reply_runtime(link).is_some() {
        return Some("Active pipeline stages cannot perform manual tool handoff");
    }
    None
}
