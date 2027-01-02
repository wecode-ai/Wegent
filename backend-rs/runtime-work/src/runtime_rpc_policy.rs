// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Installation consent for personal task RPCs, independent of project grants.

use serde_json::Value;

use crate::device_identity::DeviceType;
use crate::remote_control_is_enabled;

use super::runtime_rpc::Route;
use super::runtime_work_project_snapshot::PROJECT_TASK_SNAPSHOT_METHOD;

const PERSONAL_TASK_METHODS: [&str; 35] = [
    "runtime.tasks.create",
    "runtime.tasks.open_platform_task",
    "runtime.tasks.list",
    "runtime.tasks.search",
    "runtime.tasks.transcript",
    "runtime.tasks.transcript.search",
    "runtime.tasks.send",
    "runtime.tasks.permissions.set",
    "runtime.tasks.acp_config",
    "runtime.tasks.guidance",
    "runtime.tasks.cancel",
    "runtime.text.predict_reply",
    "runtime.text.cancel",
    "runtime.composer.catalog.read",
    "runtime.composer.plugin_image.read",
    "runtime.tasks.sequence.get",
    "runtime.tasks.sequence.append",
    "runtime.tasks.sequence.change",
    "runtime.tasks.goal.get",
    "runtime.tasks.goal.set",
    "runtime.tasks.goal.clear",
    "runtime.worktrees.capabilities",
    "runtime.worktrees.preflight",
    "runtime.workspace.read",
    "runtime.projects.browse_directories",
    "runtime.projects.upsert_local",
    "runtime.workspaces.rename",
    "runtime.workspaces.remove",
    "runtime.sidebar.projects.pin",
    "runtime.sidebar.tasks.pin",
    "runtime.tasks.rename",
    "runtime.tasks.archive",
    "runtime.archived_conversations.list",
    "runtime.archived_conversations.unarchive",
    "runtime.archived_conversations.delete",
];
// The Executor independently checks the same scoped assistant methods.
const STAND_IN_OWNER_METHODS: &[&str] = &[
    "runtime.stand_in.personal.get",
    "runtime.stand_in.personal.save",
    "runtime.stand_in.personal.lifecycle",
    "runtime.stand_in.onboarding.get",
    "runtime.stand_in.onboarding.complete",
    "runtime.stand_in.processing.status",
    "runtime.stand_in.processing.check",
    "runtime.stand_in.telemetry.configure",
    "runtime.stand_in.telemetry.list",
    "runtime.stand_in.telemetry.ack",
    "runtime.stand_in.memory.list",
    "runtime.stand_in.memory.save",
    "runtime.stand_in.memory.delete",
    "runtime.stand_in.memory.rework_report",
    "runtime.stand_in.memory.rules.list",
    "runtime.stand_in.memory.rules.delete",
    "runtime.stand_in.proposal.get",
    "runtime.stand_in.proposal.resolve",
    "runtime.stand_in.learning.run",
    "runtime.stand_in.work.list",
    "runtime.stand_in.work.messages",
    "runtime.stand_in.work.run",
    "runtime.stand_in.work.adjust",
    "runtime.stand_in.work.organize",
    "runtime.stand_in.source.retry",
    "runtime.stand_in.conversation",
    "runtime.stand_in.share.list",
    "runtime.stand_in.share.search_users",
    "runtime.stand_in.share.publish",
    "runtime.stand_in.share.direct",
    "runtime.stand_in.share.revoke",
    "runtime.stand_in.share.copy",
    "runtime.tasks.get",
];

pub(super) fn stand_in_calendar_method(method: &str) -> bool {
    matches!(
        method,
        "runtime.automations.list"
            | "runtime.automations.get"
            | "runtime.automations.create"
            | "runtime.automations.update"
            | "runtime.automations.delete"
            | "runtime.automations.toggle"
            | "runtime.automations.run_now"
            | "runtime.automation_runs.list"
    )
}

pub(super) fn stand_in_device_method(method: &str) -> bool {
    matches!(
        method,
        "runtime.stand_in.device_identity"
            | "runtime.connections.catalog"
            | "runtime.connections.readiness"
            | "runtime.connections.resources"
            | "runtime.connections.email.accounts"
            | "runtime.connections.dependencies.install"
            | "runtime.connections.git.authTarget"
            | "runtime.local_connector_auth.start"
            | "runtime.local_connector_auth.poll"
            | "runtime.local_connector_auth.cancel"
    )
}
const PROJECT_READ_METHODS: [&str; 2] = [
    "runtime.tasks.transcript",
    "runtime.tasks.transcript.search",
];
pub(super) const STAND_IN_ROLE_START_METHOD: &str = "runtime.stand_in.role_task.start";
pub(super) const STAND_IN_ROLE_RESULT_READY_METHOD: &str =
    "runtime.stand_in.role_task.result_ready";
const ASSISTANT_SHARE_DEFINITION_METHOD: &str = "runtime.stand_in.share.definition";
const STAND_IN_ROLE_METHODS: [&str; 7] = [
    STAND_IN_ROLE_START_METHOD,
    "runtime.stand_in.role_task.verify",
    "runtime.stand_in.role_task.status",
    "runtime.stand_in.role_task.branches",
    "runtime.stand_in.role_task.cancel",
    "runtime.stand_in.role_task.retry",
    "runtime.stand_in.role_task.accept_cancel",
];

#[derive(Debug, PartialEq, Eq)]
pub(super) enum TaskGrant {
    Unscoped,
    ProjectRead,
    ImQuestionAnswer,
    StandInRole,
    AssistantShareDefinition,
    StandInOwner,
}

pub(super) enum TaskScope {
    Personal,
    ProjectRead,
    ImQuestionAnswer,
}

impl TaskScope {
    // Raw client RPCs must not acquire permission to replace a running turn.
    pub(super) fn consent_method<'a>(&self, method: &'a str, compiled: bool) -> &'a str {
        if matches!(self, Self::Personal)
            && compiled
            && method == "runtime.tasks.interrupt_and_send"
        {
            "runtime.tasks.send"
        } else {
            method
        }
    }
    pub(super) fn for_read(project_read: bool) -> Self {
        if project_read {
            Self::ProjectRead
        } else {
            Self::Personal
        }
    }

    pub(super) fn authorize(
        self,
        route: &Route,
        method: &str,
        payload: &Value,
    ) -> Option<TaskGrant> {
        match self {
            Self::ImQuestionAnswer => {
                if method != "runtime.tasks.send"
                    || !payload["requestUserInputResponse"]["answers"]
                        .as_object()
                        .is_some_and(|answers| !answers.is_empty())
                {
                    return None;
                }
                if route.device_type == DeviceType::App {
                    return Some(TaskGrant::ImQuestionAnswer);
                }
                authorize(route, method, false)
            }
            Self::Personal => authorize(route, method, false),
            Self::ProjectRead => authorize(route, method, true),
        }
    }
}

pub(super) fn authorize(route: &Route, method: &str, project_read: bool) -> Option<TaskGrant> {
    if method == STAND_IN_ROLE_RESULT_READY_METHOD {
        return None;
    }
    if method == PROJECT_TASK_SNAPSHOT_METHOD {
        return project_read.then_some(TaskGrant::ProjectRead);
    }
    if method == ASSISTANT_SHARE_DEFINITION_METHOD {
        return Some(TaskGrant::AssistantShareDefinition);
    }
    if STAND_IN_ROLE_METHODS.contains(&method) {
        return Some(TaskGrant::StandInRole);
    }
    if remote_control_is_enabled(route.device_type) {
        return Some(TaskGrant::Unscoped);
    }
    if project_read && PROJECT_READ_METHODS.contains(&method) {
        return Some(TaskGrant::ProjectRead);
    }
    if personal_task_access(&route.online) {
        if STAND_IN_OWNER_METHODS.contains(&method)
            || stand_in_device_method(method)
            || stand_in_calendar_method(method)
        {
            return Some(TaskGrant::StandInOwner);
        }
        if PERSONAL_TASK_METHODS.contains(&method) || method == "runtime.runner.catalog" {
            return Some(TaskGrant::Unscoped);
        }
    }
    None
}

pub fn personal_events_allowed(is_app: bool, marker: Option<&Value>) -> bool {
    !is_app || marker == Some(&Value::Bool(true))
}

pub(super) fn personal_task_access(online: &serde_json::Map<String, Value>) -> bool {
    let access = online
        .get("runtime_features")
        .and_then(|features| features.get("remoteTaskAccess"))
        .unwrap_or(&Value::Null);
    access["version"].as_i64() == Some(1) && access["enabled"] == Value::Bool(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn route(access: Value) -> Route {
        Route {
            logical_device_id: "app-record-72".into(),
            runtime_device_id: "app-record-72".into(),
            app_device_id: Some("shared-host".into()),
            device_type: DeviceType::App,
            socket_id: "current-socket".into(),
            online: json!({"runtime_features": {"remoteTaskAccess": access}})
                .as_object()
                .unwrap()
                .clone(),
        }
    }

    #[test]
    fn personal_tasks_require_current_typed_consent() {
        for access in [
            Value::Null,
            json!({"version":1,"enabled":false}),
            json!({"version":true,"enabled":true}),
            json!({"version":1.0,"enabled":true}),
            json!({"version":2,"enabled":true}),
            json!({"version":1,"enabled":"true"}),
        ] {
            for method in PERSONAL_TASK_METHODS {
                assert!(
                    authorize(&route(access.clone()), method, false).is_none(),
                    "{method}: {access}"
                );
            }
        }
        let mut target = route(json!({"version":1,"enabled":true}));
        for method in PERSONAL_TASK_METHODS {
            assert_eq!(authorize(&target, method, false), Some(TaskGrant::Unscoped));
        }
        assert_eq!(
            authorize(&target, "runtime.tasks.guidance", false),
            Some(TaskGrant::Unscoped)
        );
        assert_eq!(
            authorize(&target, "runtime.projects.browse_directories", false),
            Some(TaskGrant::Unscoped)
        );
        target.online["runtime_features"]["remoteTaskAccess"]["enabled"] = json!(false);
        assert!(authorize(&target, "runtime.projects.browse_directories", true).is_none());
        assert!(authorize(&target, "runtime.tasks.send", false).is_none());
        assert!(authorize(&target, "runtime.tasks.guidance", false).is_none());
    }

    #[test]
    fn only_compiled_personal_interrupts_share_send_consent() {
        let method = "runtime.tasks.interrupt_and_send";
        let target = route(json!({"version":1,"enabled":true}));
        let granted = |scope: TaskScope, compiled| {
            let consent = scope.consent_method(method, compiled);
            scope.authorize(&target, consent, &Value::Null)
        };
        assert_eq!(
            granted(TaskScope::Personal, true),
            Some(TaskGrant::Unscoped)
        );
        assert!(granted(TaskScope::Personal, false).is_none());
        assert!(granted(TaskScope::ProjectRead, true).is_none());
        assert!(granted(TaskScope::ImQuestionAnswer, true).is_none());
        let disabled = route(json!({"version":1,"enabled":false}));
        let consent = TaskScope::Personal.consent_method(method, true);
        assert!(
            TaskScope::Personal
                .authorize(&disabled, consent, &Value::Null)
                .is_none()
        );
    }

    #[test]
    fn consent_never_grants_other_controls() {
        let target = route(json!({"version":1,"enabled":true}));
        for method in [
            "executor.remote_task_access.update",
            "device.execute_command",
            "runtime.diagnostics.tail_logs",
            "runtime.connections.subscriptions.cancel",
            "runtime.connections.observations.refresh",
            "runtime.connections.observers.start",
            "runtime.connections.observers.renew",
            "runtime.connections.observers.refresh",
            "runtime.connections.observers.stop",
            "runtime.terminal.start",
            "runtime.text.generate",
            "runtime.tasks.rollback",
            "runtime.worktrees.settings.update",
            "runtime.worktrees.prepare",
            "runtime.worktrees.delete",
        ] {
            assert!(authorize(&target, method, false).is_none());
        }
    }

    #[test]
    fn assistant_operations_require_target_consent() {
        let denied = route(Value::Null);
        let allowed = route(json!({"version": 1, "enabled": true}));
        for method in STAND_IN_OWNER_METHODS.iter().copied().chain([
            "runtime.stand_in.device_identity",
            "runtime.connections.catalog",
            "runtime.connections.readiness",
            "runtime.connections.resources",
            "runtime.connections.email.accounts",
            "runtime.connections.dependencies.install",
            "runtime.connections.git.authTarget",
            "runtime.local_connector_auth.start",
            "runtime.local_connector_auth.poll",
            "runtime.local_connector_auth.cancel",
        ]) {
            assert_eq!(authorize(&denied, method, false), None);
            assert_eq!(
                authorize(&allowed, method, false),
                Some(TaskGrant::StandInOwner)
            );
        }
        for method in [
            "runtime.stand_in.binding",
            "runtime.connections.subscriptions.cancel",
            "runtime.connections.observations.refresh",
            "runtime.connections.host",
            "runtime.connections.cli",
            "runtime.connections.mcp",
            "runtime.local_connector_auth.logout",
            "runtime.connections.git.read",
            "runtime.stand_in.assignment",
        ] {
            assert_eq!(authorize(&allowed, method, false), None);
        }
    }

    #[test]
    fn assistant_calendar_relay_requires_consent_and_issues_a_scoped_grant() {
        for method in [
            "runtime.automations.list",
            "runtime.automations.get",
            "runtime.automations.create",
            "runtime.automations.update",
            "runtime.automations.delete",
            "runtime.automations.toggle",
            "runtime.automations.run_now",
            "runtime.automation_runs.list",
        ] {
            assert_eq!(authorize(&route(Value::Null), method, false), None);
            assert_eq!(
                authorize(
                    &route(json!({"version": 1, "enabled": true})),
                    method,
                    false
                ),
                Some(TaskGrant::StandInOwner)
            );
        }
    }

    #[test]
    fn assistant_export_grant_only_covers_the_portable_definition() {
        let target = route(Value::Null);
        assert_eq!(
            authorize(&target, ASSISTANT_SHARE_DEFINITION_METHOD, false),
            Some(TaskGrant::AssistantShareDefinition)
        );
        for method in [
            "runtime.stand_in.personal.get",
            "runtime.stand_in.share.publish",
            "runtime.stand_in.share.copy",
            "runtime.tasks.transcript",
        ] {
            assert!(authorize(&target, method, false).is_none(), "{method}");
        }
    }

    #[test]
    fn im_answers_are_scoped_to_the_verified_reply_path() {
        let target = route(json!({"version":1,"enabled":false}));
        let reply = json!({"requestUserInputResponse":{"answers":{"scope":{"answers":["yes"]}}}});
        let send = "runtime.tasks.send";
        assert_eq!(
            TaskScope::ImQuestionAnswer.authorize(&target, send, &reply),
            Some(TaskGrant::ImQuestionAnswer)
        );
        for scope in [TaskScope::Personal, TaskScope::ProjectRead] {
            assert!(scope.authorize(&target, send, &reply).is_none());
        }
        for payload in [
            json!({"message":"unrelated"}),
            json!({"requestUserInputResponse":{"answers":{}}}),
        ] {
            assert!(
                TaskScope::ImQuestionAnswer
                    .authorize(&target, send, &payload)
                    .is_none()
            );
        }
        assert!(
            TaskScope::ImQuestionAnswer
                .authorize(&target, "runtime.tasks.create", &reply)
                .is_none()
        );
    }

    #[test]
    fn project_grants_remain_limited_to_validated_reads() {
        let target = route(Value::Null);
        for method in PROJECT_READ_METHODS {
            assert_eq!(
                authorize(&target, method, true),
                Some(TaskGrant::ProjectRead)
            );
            assert!(authorize(&target, method, false).is_none());
        }
        for method in PERSONAL_TASK_METHODS {
            if !PROJECT_READ_METHODS.contains(&method) {
                assert!(authorize(&target, method, true).is_none(), "{method}");
            }
        }
        assert!(authorize(&target, "runtime.tasks.send", true).is_none());
        assert!(authorize(&target, "runtime.tasks.guidance", true).is_none());
        assert!(authorize(&target, "runtime.worktrees.capabilities", true).is_none());
        assert!(authorize(&target, "runtime.worktrees.preflight", true).is_none());
    }

    #[test]
    fn project_snapshot_requires_the_server_grant_independently_of_device_settings() {
        for access in [
            Value::Null,
            json!({"version": 1, "enabled": false}),
            json!({"version": 1, "enabled": true}),
        ] {
            let mut target = route(access);
            for device_type in [DeviceType::App, DeviceType::Cloud, DeviceType::Remote] {
                target.device_type = device_type;
                assert_eq!(
                    authorize(&target, PROJECT_TASK_SNAPSHOT_METHOD, false),
                    None
                );
                assert_eq!(
                    authorize(&target, PROJECT_TASK_SNAPSHOT_METHOD, true),
                    Some(TaskGrant::ProjectRead)
                );
            }
        }
        assert_ne!(
            authorize(
                &route(json!({"version": 1, "enabled": true})),
                "runtime.tasks.get",
                true,
            ),
            Some(TaskGrant::ProjectRead)
        );
    }

    #[test]
    fn stand_in_grant_is_limited_to_specialist_methods() {
        let mut target = route(Value::Null);
        for device_type in [DeviceType::App, DeviceType::Cloud, DeviceType::Remote] {
            target.device_type = device_type;
            assert!(authorize(&target, STAND_IN_ROLE_RESULT_READY_METHOD, false).is_none());
            for method in STAND_IN_ROLE_METHODS {
                assert_eq!(
                    authorize(&target, method, false),
                    Some(TaskGrant::StandInRole)
                );
            }
            for method in [
                "runtime.stand_in.role_task.unknown",
                "runtime.tasks.send",
                "runtime.tasks.permissions.set",
                "runtime.tasks.acp_config",
            ] {
                assert_ne!(
                    authorize(&target, method, false),
                    Some(TaskGrant::StandInRole)
                );
            }
        }
    }

    #[test]
    fn events_use_the_executor_current_consent_marker() {
        for marker in [Value::Null, json!(false), json!("true"), json!(1)] {
            assert!(!personal_events_allowed(true, Some(&marker)));
        }
        assert!(!personal_events_allowed(true, None));
        assert!(personal_events_allowed(true, Some(&json!(true))));
        assert!(personal_events_allowed(false, None));
    }
}
