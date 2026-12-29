//! One turn policy for launch, notification routing and native responses.
use super::{codex_has_full_access, stand_in_approval, ExecutionRequest};
use crate::task_runtime::mcp::STAND_IN_MCP_SERVER_NAME;
use serde_json::Value;

pub(super) fn has_permission_selection(request: &ExecutionRequest) -> bool {
    request.stand_in_task_permissions.is_some()
        || request.extra.contains_key("runtime_command_approval")
}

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

#[derive(Clone, Copy, Default)]
pub(crate) struct CodexApprovalPolicy {
    pub(crate) automatic_commands: bool,
    pub(crate) single_approval: bool,
    pub(super) automatic_mcp: bool,
    require_server_identity: bool,
    user_mcp_mode: Option<&'static str>,
    browser_mcp_mode: &'static str,
    review_managed_writes: bool,
    pub(super) reviewer: Option<&'static str>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum NotificationDisposition {
    Forward,
    ApproveMcp,
}

impl NotificationDisposition {
    pub(crate) fn is_automatic(self) -> bool {
        self == Self::ApproveMcp
    }
}

pub(crate) fn native_reviewer(request: &ExecutionRequest) -> Option<&'static str> {
    CodexApprovalPolicy::resolve(request).reviewer
}

impl CodexApprovalPolicy {
    pub(crate) fn resolve(request: &ExecutionRequest) -> Self {
        let source = stand_in_approval::uses_source_reviewer(request);
        let full_access = codex_has_full_access(request);
        let selected = selected_mode(request, source);
        let explicit = has_permission_selection(request) || source;
        let limits = stand_in_approval::restrictions(request, source, full_access, selected);
        let mode = if limits.owner_review {
            Some("manual")
        } else if full_access {
            Some(selected)
        } else if explicit {
            Some(if selected == "manual" { "manual" } else { "ai" })
        } else {
            None
        };
        // Risky-command review does not change the MCP permission of a profile.
        let automatic_mcp = full_access && !limits.review_mcp;
        Self {
            automatic_commands: mode == Some("automatic"),
            user_mcp_mode: explicit.then_some(if automatic_mcp { "approve" } else { "prompt" }),
            // The browser host checks live per-operation preferences separately.
            browser_mcp_mode: if limits.review_browser {
                "prompt"
            } else if full_access {
                "approve"
            } else {
                "writes"
            },
            review_managed_writes: limits.review_managed_writes,
            automatic_mcp,
            require_server_identity: limits.require_server_identity,
            reviewer: mode.map(|mode| if mode == "ai" { "auto_review" } else { "user" }),
            single_approval: crate::runtime_work::stand_in_requires_confirmation(request)
                || (source && matches!(mode, Some("manual" | "automatic"))),
        }
    }

    /// Use the same decision for native registrations, saved templates and CLI overrides.
    pub(in crate::agents) fn mcp_server_mode(self, server: &str) -> Option<&'static str> {
        if server == crate::browser_mcp::WEWORK_BROWSER_MCP_SERVER_NAME {
            Some(self.browser_mcp_mode)
        } else if super::runtime_capabilities::codex_mcp::is_managed_server(server) {
            // Collaboration enforces access and dispatch roles on the server.
            Some(
                if self.review_managed_writes
                    && server != crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME
                {
                    "writes"
                } else {
                    "approve"
                },
            )
        } else {
            self.user_mcp_mode
        }
    }

    // Protect the tools whenever the host registers their server, including
    // cold resumes that do not carry complete turn metadata.
    pub(super) fn mcp_tool_modes(
        request: &ExecutionRequest,
        server: &str,
    ) -> impl Iterator<Item = (&'static str, &'static str)> {
        (server == STAND_IN_MCP_SERVER_NAME)
            .then(|| stand_in_approval::stand_in_tool_modes(request))
            .into_iter()
            .flatten()
    }

    fn auto_approves_mcp(self, message: &Value) -> bool {
        if !self.automatic_mcp || !super::is_mcp_tool_call_approval_request(message) {
            return false;
        }
        // Codex applies the per-tool exceptions before emitting a request.
        // A residual prompt from that server (or without a server identity)
        // cannot safely be authorized from a display name or question text.
        match super::message_params(message)["serverName"].as_str() {
            Some(STAND_IN_MCP_SERVER_NAME) => false,
            Some("") | None => !self.require_server_identity,
            Some(_) => true,
        }
    }

    pub(crate) fn prepare(self, message: &mut Value) -> NotificationDisposition {
        if self.auto_approves_mcp(message) {
            return NotificationDisposition::ApproveMcp;
        }
        if self.single_approval {
            super::restrict_stand_in_approval(message);
        }
        NotificationDisposition::Forward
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
                let mut identity: ExecutionRequest = serde_json::from_value(json!({
                    "origin":{"type":"stand_in_identity","initiatedBy":"stand_in_identity","askBeforeAct":true}
                })).unwrap();
                identity.owner_stand_in_chat = true;
                identity.stand_in_task_permissions = assistant.stand_in_task_permissions;
                for request in [&ordinary, &assistant, &identity] {
                    assert_eq!(
                        super::super::codex_runtime_approval_policy(&ordinary),
                        super::super::codex_runtime_approval_policy(request)
                    );
                    let policy = CodexApprovalPolicy::resolve(request);
                    let mut mcp = json!({"method":"mcpServer/elicitation/request","params":{
                        "mode":"form","serverName":"custom","requestedSchema":{"properties":{}},
                        "_meta":{"codex_approval_kind":"mcp_tool_call"}
                    }});
                    let full = permission_mode == StandInPermissionMode::FullAccess;
                    assert_eq!(policy.prepare(&mut mcp).is_automatic(), full);
                    assert_eq!(
                        policy.mcp_server_mode("custom"),
                        Some(if full { "approve" } else { "prompt" })
                    );
                    assert_eq!(
                        policy.mcp_server_mode("wework_browser"),
                        Some(if full { "approve" } else { "writes" })
                    );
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
