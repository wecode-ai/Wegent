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

static ACCESS_STATES: OnceLock<Mutex<HashMap<PathBuf, Weak<AccessState>>>> = OnceLock::new();

tokio::task_local! {
    pub(crate) static REMOTE_FORK_ACCESS: RemoteTaskAccess;
}

#[derive(Default)]
struct AccessState {
    changed: Notify,
    revision: Mutex<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PreparedConsent {
    Pending,
    Denied,
    Enabled(u64),
}

pub(crate) const TASK_METHODS: &[&str] = &[
    "runtime.tasks.open_platform_task",
    "runtime.tasks.create",
    "runtime.tasks.list",
    "runtime.tasks.search",
    "runtime.tasks.transcript",
    "runtime.tasks.transcript.search",
    "runtime.tasks.send",
    "runtime.tasks.permissions.set",
    "runtime.tasks.guidance",
    "runtime.tasks.cancel",
    "runtime.tasks.sequence.get",
    "runtime.tasks.sequence.append",
    "runtime.tasks.sequence.change",
    "runtime.tasks.goal.get",
    "runtime.tasks.goal.set",
    "runtime.tasks.goal.clear",
    "runtime.tasks.fork_at_turn",
    "runtime.worktrees.capabilities",
    "runtime.worktrees.preflight",
    "runtime.workspace.read",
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

#[derive(Clone)]
pub(crate) struct RemoteTaskAccess {
    path: PathBuf,
    state: Arc<AccessState>,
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
        let mut states = ACCESS_STATES
            .get_or_init(Default::default)
            .lock()
            .expect("remote task access states poisoned");
        states.retain(|_, state| state.strong_count() > 0);
        let state = states
            .get(&path)
            .and_then(Weak::upgrade)
            .unwrap_or_else(|| {
                let state = Arc::new(AccessState::default());
                states.insert(path.clone(), Arc::downgrade(&state));
                state
            });
        Self { path, state }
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

    pub(crate) fn prepare_consent(&self) -> PreparedConsent {
        let revision = match self.state.revision.lock() {
            Ok(revision) => *revision,
            Err(_) => return PreparedConsent::Denied,
        };
        let enabled = self.enabled();
        match self.state.revision.try_lock() {
            Ok(current) if *current != revision => PreparedConsent::Pending,
            Ok(_) if enabled => PreparedConsent::Enabled(revision),
            Ok(_) | Err(std::sync::TryLockError::Poisoned(_)) => PreparedConsent::Denied,
            Err(std::sync::TryLockError::WouldBlock) => PreparedConsent::Pending,
        }
    }

    pub(crate) fn consent_is_current(&self, revision: u64) -> bool {
        // Called with the native writer held. A concurrent settings update
        // must release that writer and prepare a fresh consent snapshot.
        self.state
            .revision
            .try_lock()
            .is_ok_and(|current| *current == revision)
    }

    pub(crate) fn update(&self, params: Value) -> Result<Value, AppIpcError> {
        let settings = serde_json::from_value::<Settings>(params)
            .map_err(|error| AppIpcError::new("invalid_params", error.to_string()))?;
        let bytes =
            serde_json::to_vec(&settings).map_err(|error| access_error(error.to_string()))?;
        {
            let mut revision = self
                .state
                .revision
                .lock()
                .map_err(|_| access_error("remote task access state poisoned".to_owned()))?;
            let result = atomic_write_file(&self.path, &bytes);
            *revision = revision.wrapping_add(1);
            result.map_err(|error| access_error(error.to_string()))?;
        }
        self.state.changed.notify_one();
        Ok(json!({"enabled": settings.enabled}))
    }

    pub(crate) async fn changed(&self) {
        self.state.changed.notified().await;
    }

    pub(crate) fn authorize(
        &self,
        method: &str,
        access_scope: Option<&str>,
    ) -> Result<(), AppIpcError> {
        let project_method = matches!(
            method,
            "runtime.tasks.send" | "runtime.tasks.transcript" | "runtime.tasks.transcript.search"
        );
        if method == "runtime.runner.catalog"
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
                && matches!(
                    method,
                    "runtime.stand_in.personal.get"
                        | "runtime.stand_in.proposal.get"
                        | "runtime.stand_in.work.list"
                        | "runtime.stand_in.conversation"
                        | "runtime.stand_in.device_identity"
                        | "runtime.tasks.get"
                )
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

fn access_error(message: String) -> AppIpcError {
    AppIpcError::new("remote_task_access_failed", message)
}

#[cfg(test)]
mod tests {

    use super::*;

    #[test]
    fn owner_assistant_scope_requires_current_consent() {
        let home = tempfile::tempdir().unwrap();
        let access = RemoteTaskAccess::new(home.path().join("remote-task-access.json"));
        let method = "runtime.stand_in.conversation";
        assert!(access.authorize(method, Some("stand-in-owner")).is_err());
        access.update(json!({"enabled": true})).unwrap();
        assert!(access.authorize(method, None).is_err());
        assert!(access.authorize(method, Some("stand-in-owner")).is_ok());
        assert!(access
            .authorize("runtime.stand_in.personal.save", Some("stand-in-owner"))
            .is_err());
        access.update(json!({"enabled": false})).unwrap();
        assert!(access.authorize(method, Some("stand-in-owner")).is_err());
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
        assert!(!b.enabled());
        assert!(RemoteTaskAccess::new(a.path.clone()).enabled());
        a.update(json!({"enabled": false})).unwrap();
        assert!(existing_reader
            .authorize("runtime.tasks.send", None)
            .is_err());
    }

    #[test]
    fn prepared_fork_consent_is_invalidated_by_local_updates() {
        let root = tempfile::tempdir().unwrap();
        let writer = RemoteTaskAccess::new(root.path().join("settings.json"));
        let reader = RemoteTaskAccess::new(writer.path.clone());
        assert_eq!(reader.prepare_consent(), PreparedConsent::Denied);
        writer.update(json!({"enabled": true})).unwrap();
        let PreparedConsent::Enabled(revision) = reader.prepare_consent() else {
            panic!("consent should be enabled");
        };
        assert!(reader.consent_is_current(revision));

        // The native writer must retry instead of waiting for a settings write.
        let update = writer.state.revision.lock().unwrap();
        assert!(!reader.consent_is_current(revision));
        drop(update);
        writer.update(json!({"enabled": false})).unwrap();
        assert!(!reader.consent_is_current(revision));
        assert_eq!(reader.prepare_consent(), PreparedConsent::Denied);

        writer.update(json!({"enabled": true})).unwrap();
        assert!(!reader.consent_is_current(revision));
        fs::write(&writer.path, "invalid").unwrap();
        assert_eq!(reader.prepare_consent(), PreparedConsent::Denied);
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
            "runtime.worktrees.capabilities",
            "runtime.worktrees.preflight",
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
            "runtime.codex.app_server.request",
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
