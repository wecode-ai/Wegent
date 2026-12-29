// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

mod api_context;
pub(crate) use wegent_automation as automations;
mod codex_global_state;
mod codex_legacy_search;
mod codex_notifications;
mod codex_rollout;
mod codex_rollout_page;
pub(crate) mod codex_timeline;
mod codex_transcript_page;
mod codex_transcript_search;
mod codex_user_input;
mod collaboration_projects;
pub(crate) mod connection_action_lease;
mod connection_cli;
mod connection_dependencies;
pub(crate) mod connection_host;
mod connection_managed_mcp;
mod connection_managed_plugins;
pub(crate) use connection_managed_plugins::dingtalk_installation;
mod connection_mcp;
mod connection_mcp_servers;
mod connection_reader;
pub(crate) mod connection_service;
mod connectors;
mod conversation_sessions;
pub(crate) mod dingtalk;
mod events;
pub mod fork_transfer;
pub(crate) mod git_connections;
mod handler;
mod issue_wakeups;
pub(crate) mod lifecycle;
pub(crate) mod local_connector_auth;
mod local_execution;
pub(crate) mod managed_connection_packages;
mod mcp_elicitation;
pub(crate) mod native_transcript;
mod notification_mapping;
pub(crate) mod portable_handoff;
mod reader;
mod remote_projects;
pub(crate) mod remote_task_access;
mod response;
pub(crate) use response::CONNECTION_EVENT_SUBSCRIPTIONS;
mod restored_workspaces;
mod runtime_handle_messages;
mod stand_in_report;
mod stand_in_result;
mod stand_in_task_permissions;
pub(crate) mod store;
pub(crate) mod supervisor_review;
mod task_create_contract;
mod transcript;
pub(crate) use transcript::{codex_file_change_content, unsettled_children_of_interrupted_turn};
mod transcript_page;
mod transcript_search_annotations;
mod transcript_search_projection;
mod transcript_search_text;
mod transcript_transport;
pub(crate) mod transcript_work;
mod util;
pub(crate) use util::{
    calendar_confirmation, custom_connection_work, external_work_git_source, external_work_kind,
    external_work_policy, ExternalWorkKind,
};
pub(crate) use util::{is_stand_in_origin, stand_in_requires_confirmation};
pub(crate) use util::{normalize_runtime_goal_timestamps, prompt_text};
mod worktrees;

pub use codex_global_state::run_project_state_query;
pub(crate) use collaboration_projects::duplicate_collaboration_project_keys;
pub(crate) use events::{
    codex_approval_render_payload, emit_runtime_binding_changed, CodexNotificationEventMapper,
};
pub use handler::RuntimeWorkRpcHandler;
pub(crate) use handler::{read_codex_auth_status, CONTEXT_COMPACTION_ACTION_BUDGET_SECONDS};
pub(crate) use notification_mapping::codex_stream_debug_enabled;
pub use store::runtime_work_storage_command;
pub(crate) use util::runtime_task_title;

pub(crate) fn runtime_features() -> serde_json::Value {
    let gateway_enabled = env_enabled("DEVICE_SESSION_GATEWAY_ENABLED", true);
    serde_json::json!({
        "schemaVersion": 4,
        "pluginSync": { "protocolVersion": 2 },
        "connectionEvents": { "protocolVersion": wegent_protocol::connection_events::PROTOCOL_VERSION },
        "runtimeTaskCreate": {
            "schemaVersions": [1, 2],
            "features": {
                "attachments": true,
                "goal": true,
                "supervisor": true,
                "permissionMode": true,
                "projectPlugins": true,
                "skills": true,
                "standaloneWorkspace": true,
                "workspaceInheritance": true,
                "worktree": true,
                "intentCompilation": true
            }
        },
        "interactiveSessions": {
            "codeServer": gateway_enabled && env_enabled("DEVICE_CODE_SERVER_ENABLED", true),
            "terminal": env_enabled("DEVICE_TERMINAL_ENABLED", true),
        },
        "projectEditing": {
            "multiRoots": true,
            "aiSettings": true,
            "defaultProjectSpace": true,
            "plugins": true,
        },
        "worktrees": worktrees::WorktreeManager::capabilities_from_env(),
    })
}

fn env_enabled(name: &str, default: bool) -> bool {
    std::env::var(name)
        .ok()
        .map(|value| {
            !matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "" | "0" | "false" | "no" | "off"
            )
        })
        .unwrap_or(default)
}

pub(crate) fn codex_workspace_roots() -> Vec<std::path::PathBuf> {
    codex_global_state::CodexGlobalProjectIndex::load()
        .projects()
        .iter()
        .flat_map(|project| project.roots.iter())
        .map(std::path::PathBuf::from)
        .collect()
}

#[cfg(test)]
mod project_editing_feature_tests {}

mod stand_in_telemetry;
