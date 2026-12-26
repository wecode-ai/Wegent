//! Installation-local consent for personal task access through the Backend.

use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, Weak},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::local::app_ipc::AppIpcError;

use super::store::atomic_write_file;

static CHANGED: OnceLock<Mutex<HashMap<PathBuf, Weak<Notify>>>> = OnceLock::new();

pub(crate) const TASK_METHODS: &[&str] = &[
    "runtime.tasks.open_platform_task",
    "runtime.tasks.create",
    "runtime.tasks.list",
    "runtime.tasks.reconcile",
    "runtime.tasks.search",
    "runtime.tasks.transcript",
    "runtime.tasks.transcript.search",
    "runtime.tasks.send",
    "runtime.tasks.permissions.set",
    "runtime.tasks.guidance",
    "runtime.tasks.cancel",
    "runtime.text.predict_reply",
    "runtime.text.cancel",
    "runtime.composer.catalog.read",
    "runtime.composer.plugin_image.read",
    "runtime.tasks.sequence.get",
    "runtime.tasks.sequence.append",
    "runtime.tasks.sequence.change",
    "runtime.stand_in.assistant_message",
    "runtime.tasks.goal.get",
    "runtime.tasks.goal.set",
    "runtime.tasks.goal.clear",
    "runtime.worktrees.capabilities",
    "runtime.worktrees.preflight",
    "runtime.workspace.read",
    "runtime.directories.home",
    "runtime.directories.workspace_root",
    "runtime.directories.list",
    "runtime.directories.create",
    "runtime.workspaces.open",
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

// Validate scoped grants again on the receiving installation.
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

pub(crate) fn stand_in_calendar_method(method: &str) -> bool {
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

pub(crate) fn stand_in_device_method(method: &str) -> bool {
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

#[derive(Clone)]
pub(crate) struct RemoteTaskAccess {
    path: PathBuf,
    changed: Arc<Notify>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    enabled: bool,
}

impl RemoteTaskAccess {
    pub(crate) fn from_env() -> Self {
        Self::new(crate::config::paths::executor_home().join("remote-task-access.json"))
    }

    pub(crate) fn new(path: PathBuf) -> Self {
        let mut notifications = CHANGED
            .get_or_init(Default::default)
            .lock()
            .expect("remote task access notifications poisoned");
        notifications.retain(|_, notification| notification.strong_count() > 0);
        let changed = notifications
            .get(&path)
            .and_then(Weak::upgrade)
            .unwrap_or_else(|| {
                let notification = Arc::new(Notify::new());
                notifications.insert(path.clone(), Arc::downgrade(&notification));
                notification
            });
        Self { path, changed }
    }

    pub(crate) fn read(&self) -> Result<Value, AppIpcError> {
        let settings = match fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice::<Settings>(&bytes)
                .map_err(|error| access_error(error.to_string()))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Settings::default(),
            Err(error) => return Err(access_error(error.to_string())),
        };
        Ok(json!({"enabled": settings.enabled}))
    }

    pub(crate) fn enabled(&self) -> bool {
        self.read()
            .ok()
            .and_then(|value| value["enabled"].as_bool())
            == Some(true)
    }

    pub(crate) fn update(&self, params: Value) -> Result<Value, AppIpcError> {
        let settings = serde_json::from_value::<Settings>(params)
            .map_err(|error| AppIpcError::new("invalid_params", error.to_string()))?;
        let bytes =
            serde_json::to_vec(&settings).map_err(|error| access_error(error.to_string()))?;
        atomic_write_file(&self.path, &bytes).map_err(|error| access_error(error.to_string()))?;
        self.changed.notify_one();
        Ok(json!({"enabled": settings.enabled}))
    }

    pub(crate) async fn changed(&self) {
        self.changed.notified().await;
    }

    pub(crate) fn authorize_request(
        &self,
        method: &str,
        envelope: &mut Value,
    ) -> Result<(), AppIpcError> {
        // Scoped grants are issued by the Backend after validating the caller.
        let scope = envelope.get("appTaskAccessScope").and_then(Value::as_str);
        let consent_method = match method {
            // Only Backend-compiled continuations may replace a personal turn.
            // The dispatcher verifies the live socket and its authenticated task binding.
            "runtime.tasks.interrupt_and_send"
                if envelope.get("appTaskAccessScope").is_none()
                    && envelope["compiledContinuation"]["actorUserId"]
                        .as_i64()
                        .is_some_and(|id| id > 0)
                    && envelope["compiledContinuation"]["taskId"]
                        .as_str()
                        .is_some_and(|id| !id.trim().is_empty())
                    && envelope["compiledContinuation"]["taskId"]
                        == envelope["payload"]["taskId"] =>
            {
                "runtime.tasks.send"
            }
            "runtime.stand_in.role_task.start"
                if envelope["payload"]["intent"]["roleId"] == "@primary" =>
            {
                "runtime.tasks.create"
            }
            "runtime.runner.catalog" if envelope["payload"].get("codeProjects").is_some() => {
                "runtime.tasks.list"
            }
            _ => method,
        };
        self.authorize(consent_method, scope)?;
        if matches!(method, "runtime.text.predict_reply" | "runtime.text.cancel") {
            scope_prediction(method, &mut envelope["payload"])?;
        }
        Ok(())
    }

    pub(crate) fn authorize(
        &self,
        method: &str,
        access_scope: Option<&str>,
    ) -> Result<(), AppIpcError> {
        let project_method = matches!(
            method,
            "runtime.tasks.send"
                | "runtime.tasks.transcript"
                | "runtime.tasks.transcript.search"
                | "runtime.tasks.project_snapshot"
        );
        if method == "runtime.runner.catalog"
            || (method == "runtime.a2a.turn" && access_scope.is_none() && self.enabled())
            || (access_scope
                == Some(wegent_protocol::assistant_share::ASSISTANT_SHARE_DEFINITION_SCOPE)
                && method == wegent_protocol::assistant_share::ASSISTANT_SHARE_DEFINITION_METHOD)
            || (access_scope == Some("project-session") && project_method)
            || (access_scope == Some("stand-in-conversation")
                && method == "runtime.stand_in.conversation")
            || (access_scope == Some("stand-in-role-result-ready")
                && method == "runtime.stand_in.role_task.result_ready")
            || (access_scope == Some("stand-in-role-task")
                && matches!(
                    method,
                    "runtime.stand_in.role_task.start"
                        | "runtime.stand_in.role_task.verify"
                        | "runtime.stand_in.role_task.status"
                        | "runtime.stand_in.role_task.branches"
                        | "runtime.stand_in.role_task.cancel"
                        | "runtime.stand_in.role_task.retry"
                        | "runtime.stand_in.role_task.accept_cancel"
                ))
            || (access_scope == Some("stand-in-owner")
                && (STAND_IN_OWNER_METHODS.contains(&method)
                    || stand_in_device_method(method)
                    || stand_in_calendar_method(method))
                && self.enabled())
            || (TASK_METHODS.contains(&method) && self.enabled())
        {
            return Ok(());
        }
        Err(AppIpcError::new(
            "remote_control_disabled",
            "Remote task access is disabled on this computer or does not allow this operation",
        ))
    }
}

// App task access only controls predictions it started, never local text generation.
pub(crate) const APP_PREDICTION_PREFIX: &str = "remote-app:reply-prediction-";

fn scope_prediction(method: &str, params: &mut Value) -> Result<(), AppIpcError> {
    let field = match method {
        "runtime.text.predict_reply" => "requestId",
        "runtime.text.cancel" => "taskId",
        _ => return Ok(()),
    };
    let id = params[field]
        .as_str()
        .and_then(|id| id.strip_prefix("reply-prediction-"))
        .filter(|id| !id.is_empty())
        .ok_or_else(|| AppIpcError::new("bad_request", "Expected a reply prediction ID"))?;
    params[field] = Value::String(format!("{APP_PREDICTION_PREFIX}{id}"));
    Ok(())
}

fn access_error(message: String) -> AppIpcError {
    AppIpcError::new("remote_task_access_failed", message)
}

#[cfg(test)]
mod tests {

    use super::*;

    #[test]
    fn a2a_requires_device_consent_and_rejects_unrelated_scopes() {
        let home = tempfile::tempdir().unwrap();
        let access = RemoteTaskAccess::new(home.path().join("settings.json"));
        for enabled in [false, true] {
            access.update(json!({"enabled":enabled})).unwrap();
            assert_eq!(access.authorize("runtime.a2a.turn", None).is_ok(), enabled);
            for scope in ["stand-in-role-task", "stand-in-owner", "project-session"] {
                assert!(access.authorize("runtime.a2a.turn", Some(scope)).is_err());
            }
        }
    }

    #[test]
    fn remote_cancellation_only_targets_remote_predictions() {
        let mut request = json!({"requestId":"reply-prediction-1"});
        let mut cancel = json!({"taskId":"reply-prediction-1"});
        scope_prediction("runtime.text.predict_reply", &mut request).unwrap();
        scope_prediction("runtime.text.cancel", &mut cancel).unwrap();
        assert_eq!(request["requestId"], cancel["taskId"]);
        assert_ne!(cancel["taskId"], "reply-prediction-1");
        assert!(
            scope_prediction("runtime.text.cancel", &mut json!({"taskId":"generation"})).is_err()
        );
    }

    #[test]
    fn owner_assistant_scope_requires_current_consent() {
        let home = tempfile::tempdir().unwrap();
        let access = RemoteTaskAccess::new(home.path().join("remote-task-access.json"));
        let scope = Some("stand-in-owner");
        for method in [
            "runtime.stand_in.conversation",
            "runtime.stand_in.personal.save",
            "runtime.stand_in.proposal.resolve",
            "runtime.stand_in.personal.lifecycle",
            "runtime.connections.catalog",
            "runtime.connections.resources",
            "runtime.connections.email.accounts",
            "runtime.automations.create",
            "runtime.automation_runs.list",
        ] {
            assert!(access.authorize(method, scope).is_err(), "{method}");
            access.update(json!({"enabled": true})).unwrap();
            assert!(access.authorize(method, None).is_err(), "{method}");
            assert!(access.authorize(method, scope).is_ok(), "{method}");
            access.update(json!({"enabled": false})).unwrap();
            assert!(access.authorize(method, scope).is_err(), "{method}");
        }
        access.update(json!({"enabled": true})).unwrap();
        for method in [
            "runtime.stand_in.binding",
            "runtime.connections.cli",
            "runtime.connections.host",
        ] {
            assert!(access.authorize(method, scope).is_err(), "{method}");
        }
    }

    #[test]
    fn consent_is_local_persistent_and_revoked_for_existing_readers() {
        let root = tempfile::tempdir().unwrap();
        let a = RemoteTaskAccess::new(root.path().join("a/settings.json"));
        let b = RemoteTaskAccess::new(root.path().join("b/settings.json"));
        let existing_reader = a.clone();
        assert!(!a.enabled());
        assert!(a.authorize("runtime.tasks.list", None).is_err());
        a.update(json!({"enabled": true})).unwrap();
        assert!(existing_reader
            .authorize("runtime.tasks.list", None)
            .is_ok());
        assert!(existing_reader
            .authorize("runtime.tasks.send", None)
            .is_ok());
        assert!(existing_reader
            .authorize("runtime.diagnostics.tail_logs", None)
            .is_err());
        assert!(!b.enabled());
        assert!(RemoteTaskAccess::new(a.path.clone()).enabled());
        a.update(json!({"enabled": false})).unwrap();
        assert!(existing_reader
            .authorize("runtime.tasks.send", None)
            .is_err());
    }

    #[test]
    fn interrupt_requires_consent_and_an_unscoped_compiled_turn_for_the_same_task() {
        let root = tempfile::tempdir().unwrap();
        let access = RemoteTaskAccess::new(root.path().join("settings.json"));
        let method = "runtime.tasks.interrupt_and_send";
        let mut request = json!({
            "payload": {"taskId": "t"},
            "compiledContinuation": {"taskId": "t", "actorUserId": 7}
        });
        assert!(access.authorize_request(method, &mut request).is_err());
        access.update(json!({"enabled":true})).unwrap();
        assert!(access.authorize(method, None).is_err());
        assert!(access.authorize_request(method, &mut request).is_ok());
        request["appTaskAccessScope"] = json!("project-session");
        assert!(access.authorize_request(method, &mut request).is_err());
        request
            .as_object_mut()
            .unwrap()
            .remove("appTaskAccessScope");
        for compiled in [
            json!({"taskId": "other", "actorUserId": 7}),
            json!({"taskId": "t"}),
            Value::Null,
        ] {
            request["compiledContinuation"] = compiled;
            assert!(access.authorize_request(method, &mut request).is_err());
        }
        request
            .as_object_mut()
            .unwrap()
            .remove("compiledContinuation");
        assert!(access.authorize_request(method, &mut request).is_err());
    }

    #[test]
    fn task_creation_and_guidance_require_current_consent_on_the_target_installation() {
        let root = tempfile::tempdir().unwrap();
        let access = RemoteTaskAccess::new(root.path().join("a/settings.json"));
        let peer = RemoteTaskAccess::new(root.path().join("b/settings.json"));
        let reader = access.clone();
        for method in [
            "runtime.tasks.create",
            "runtime.tasks.guidance",
            "runtime.tasks.permissions.set",
            "runtime.tasks.goal.clear",
            "runtime.text.predict_reply",
            "runtime.text.cancel",
            "runtime.composer.catalog.read",
            "runtime.composer.plugin_image.read",
            "runtime.worktrees.capabilities",
            "runtime.worktrees.preflight",
            "runtime.directories.home",
            "runtime.directories.workspace_root",
            "runtime.directories.list",
            "runtime.directories.create",
            "runtime.workspaces.open",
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
        ] {
            assert!(reader.authorize(method, None).is_err());
            assert!(reader.authorize(method, Some("project-session")).is_err());
            assert!(reader
                .authorize(method, Some("stand-in-role-task"))
                .is_err());
            access.update(json!({"enabled": true})).unwrap();
            assert!(reader.authorize(method, None).is_ok());
            assert!(peer.authorize(method, None).is_err());
            access.update(json!({"enabled": false})).unwrap();
            assert!(reader.authorize(method, None).is_err());
        }
    }

    #[test]
    fn consent_never_allows_configuration_or_shell_commands() {
        let root = tempfile::tempdir().unwrap();
        let access = RemoteTaskAccess::new(root.path().join("settings.json"));
        access.update(json!({"enabled": true})).unwrap();
        for method in [
            "executor.remote_task_access.update",
            "executor.backend.configure",
            "runtime.settings.update",
            "runtime.text.generate",
            "runtime.codex.app_server.request",
            "runtime.runner.acp_provider.auth.verify_account",
            "runtime.tasks.transcript.portable_turn",
            "device.execute_command",
            "runtime.worktrees.settings.update",
            "runtime.worktrees.prepare",
            "runtime.worktrees.delete",
        ] {
            assert!(access.authorize(method, None).is_err(), "{method}");
            assert!(
                access.authorize(method, Some("project-session")).is_err(),
                "{method}"
            );
        }
        access.update(json!({"enabled": false})).unwrap();
        assert!(access
            .authorize("runtime.tasks.transcript", Some("project-session"))
            .is_ok());
        assert!(access
            .authorize("runtime.tasks.list", Some("project-session"))
            .is_err());
    }

    #[test]
    fn project_snapshot_requires_project_session_even_with_remote_consent() {
        let root = tempfile::tempdir().unwrap();
        let access = RemoteTaskAccess::new(root.path().join("settings.json"));
        let method = "runtime.tasks.project_snapshot";
        for enabled in [false, true] {
            access.update(json!({"enabled": enabled})).unwrap();
            assert!(access.authorize(method, Some("project-session")).is_ok());
            assert!(access.authorize(method, Some("stand-in-owner")).is_err());
            assert!(access.authorize(method, None).is_err());
            assert!(access
                .authorize("runtime.tasks.get", Some("project-session"))
                .is_err());
        }
    }

    #[test]
    fn assistant_definition_scope_does_not_grant_settings_or_tasks() {
        use wegent_protocol::assistant_share::{
            ASSISTANT_SHARE_DEFINITION_METHOD as METHOD, ASSISTANT_SHARE_DEFINITION_SCOPE as SCOPE,
        };
        let root = tempfile::tempdir().unwrap();
        let access = RemoteTaskAccess::new(root.path().join("settings.json"));
        assert!(access.authorize(METHOD, None).is_err());
        assert!(access
            .authorize(METHOD, Some("stand-in-role-task"))
            .is_err());
        assert!(access.authorize(METHOD, Some(SCOPE)).is_ok());
        for method in [
            "runtime.stand_in.personal.get",
            "runtime.stand_in.share.publish",
            "runtime.stand_in.share.copy",
            "runtime.tasks.transcript",
        ] {
            assert!(access.authorize(method, Some(SCOPE)).is_err(), "{method}");
        }
    }

    #[test]
    fn stand_in_grant_is_required_and_cannot_authorize_other_operations() {
        let root = tempfile::tempdir().unwrap();
        let access = RemoteTaskAccess::new(root.path().join("settings.json"));
        for enabled in [false, true] {
            access.update(json!({"enabled": enabled})).unwrap();
            for scope in [None, Some("project-session"), Some("unknown")] {
                assert!(access
                    .authorize("runtime.stand_in.conversation", scope)
                    .is_err());
            }
            assert!(access
                .authorize(
                    "runtime.stand_in.conversation",
                    Some("stand-in-conversation")
                )
                .is_ok());
        }
        access.update(json!({"enabled": false})).unwrap();
        for method in TASK_METHODS.iter().copied().chain([
            "runtime.stand_in.personal.save",
            "executor.remote_task_access.update",
            "executor.backend.configure",
            "runtime.settings.update",
            "runtime.codex.app_server.request",
            "device.execute_command",
        ]) {
            assert!(
                access
                    .authorize(method, Some("stand-in-conversation"))
                    .is_err(),
                "{method}"
            );
        }
    }

    #[test]
    fn invalid_or_unreadable_consent_never_grants_access() {
        let root = tempfile::tempdir().unwrap();
        let access = RemoteTaskAccess::new(root.path().join("settings.json"));
        for contents in ["", "{}", "{\"enabled\":\"true\"}", "{\"enabled\":1}"] {
            fs::write(&access.path, contents).unwrap();
            assert!(!access.enabled());
        }
        assert!(access.update(json!({"enabled": "true"})).is_err());
        assert!(access
            .update(json!({"enabled": true, "deviceId": "other"}))
            .is_err());
    }
}
