//! One command decision for runtime options and verified assistant grants.
use super::{
    codex_has_full_access, codex_mcp_tool_approval, stand_in_approval, ExecutionRequest,
    McpToolApproval,
};
use serde_json::Value;

fn selected_mode(request: &ExecutionRequest, source: bool) -> &'static str {
    if source || request.stand_in_task_permissions.is_some() {
        return stand_in_approval::saved_command_mode(request);
    }
    match request
        .extra
        .get("runtime_command_approval")
        .and_then(Value::as_str)
    {
        Some("manual") => "manual",
        Some("automatic") => "automatic",
        _ => "ai",
    }
}

pub(crate) fn codex_full_access_command_approval(
    request: &ExecutionRequest,
) -> Option<&'static str> {
    codex_has_full_access(request)
        .then(|| selected_mode(request, stand_in_approval::uses_source_reviewer(request)))
}

#[derive(Clone, Copy)]
pub(crate) struct CodexApprovalPolicy {
    pub(crate) automatic_commands: bool,
    pub(crate) single_approval: bool,
    pub(super) mcp: McpToolApproval,
}

fn command_mode(request: &ExecutionRequest, source: bool) -> Option<&'static str> {
    if super::external_work::git_work(request)
        || (source && stand_in_approval::requires_owner_review(request))
    {
        return Some("manual");
    }
    let selected = selected_mode(request, source);
    if codex_has_full_access(request) {
        return Some(selected);
    }
    // Keep native sandbox approvals when a restricted task has no selected reviewer.
    if !source && !request.extra.contains_key("runtime_command_approval") {
        return None;
    }
    Some(if selected == "manual" { "manual" } else { "ai" })
}

pub(super) fn native_reviewer(request: &ExecutionRequest) -> Option<&'static str> {
    command_mode(request, stand_in_approval::uses_source_reviewer(request)).map(|mode| {
        if mode == "ai" {
            "auto_review"
        } else {
            "user"
        }
    })
}

impl CodexApprovalPolicy {
    pub(crate) fn resolve(request: &ExecutionRequest) -> Self {
        let source = stand_in_approval::uses_source_reviewer(request);
        let single = crate::runtime_work::stand_in_requires_confirmation(request);
        // Skip provider discovery when neither notification decision can change.
        let mode = if single && selected_mode(request, source) != "automatic" {
            None
        } else {
            command_mode(request, source)
        };
        Self {
            automatic_commands: mode == Some("automatic"),
            single_approval: single || (source && matches!(mode, Some("manual" | "automatic"))),
            mcp: codex_mcp_tool_approval(request),
        }
    }

    pub(crate) fn prepare(self, message: &mut Value) -> bool {
        super::prepare_runtime_notification(message, self.mcp.auto_approve(), self.single_approval)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{StandInCommandApproval, StandInPermissionMode, StandInTaskPermissions};
    use serde_json::json;

    #[test]
    fn ordinary_and_assistant_commands_share_review_and_execution() {
        use StandInCommandApproval::{Ai, AutomaticConfirmed, Manual};
        for (profile, permission_mode) in [
            (":read-only", StandInPermissionMode::ReadOnly),
            (":workspace", StandInPermissionMode::WorkspaceWrite),
            (":danger-full-access", StandInPermissionMode::FullAccess),
        ] {
            for (mode, stored) in [
                ("manual", Manual),
                ("ai", Ai),
                ("automatic", AutomaticConfirmed),
            ] {
                if mode == "automatic" && permission_mode != StandInPermissionMode::FullAccess {
                    continue;
                }
                let ordinary: ExecutionRequest = serde_json::from_value(json!({
                    "runtime_permission_profile":profile, "runtime_command_approval":mode
                }))
                .unwrap();
                let mut assistant: ExecutionRequest = serde_json::from_value(json!({
                    "origin":{"type":"stand_in_task","initiatedBy":"stand_in","askBeforeAct":false}
                }))
                .unwrap();
                assistant.stand_in_task_permissions = Some(StandInTaskPermissions {
                    permission_mode,
                    command_approval: Some(stored),
                });
                assert_eq!(
                    super::super::codex_runtime_approval_policy(&ordinary),
                    super::super::codex_runtime_approval_policy(&assistant)
                );
                for request in [&ordinary, &assistant] {
                    assert_eq!(
                        native_reviewer(request),
                        Some(if mode == "ai" { "auto_review" } else { "user" })
                    );
                    assert_eq!(
                        CodexApprovalPolicy::resolve(request).automatic_commands,
                        mode == "automatic"
                    );
                }
            }
        }
    }
}
