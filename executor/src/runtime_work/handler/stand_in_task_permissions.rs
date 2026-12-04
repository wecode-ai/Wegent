use serde::Deserialize;

use crate::protocol::{StandInPermissionMode, StandInTaskPermissions};

use super::super::stand_in_task_permissions;
use super::*;

pub(super) use stand_in_task_permissions::{task_permissions, TASK_PERMISSIONS};

pub(super) fn issue_source_permission_mode(origin: &Value) -> StandInPermissionMode {
    if origin["askBeforeAct"] == true {
        StandInPermissionMode::ReadOnly
    } else {
        StandInPermissionMode::WorkspaceWrite
    }
}

pub(super) fn log_issue_task_permissions(
    event: &'static str,
    task: &str,
    input: &str,
    grant: &str,
    effective: StandInTaskPermissions,
) {
    let permission_mode = match effective.permission_mode {
        StandInPermissionMode::ReadOnly => "read-only",
        StandInPermissionMode::WorkspaceWrite => "workspace-write",
        StandInPermissionMode::FullAccess => "full-access",
    };
    let command_approval = effective
        .command_approval
        .map_or("manual", |mode| mode.as_str());
    log_executor_event(
        event,
        &[
            ("task_id", task.to_owned()),
            ("input", input.to_owned()),
            ("grant", grant.to_owned()),
            ("permission_mode", permission_mode.to_owned()),
            ("command_approval", command_approval.to_owned()),
        ],
    );
}

pub(super) struct IssueTaskPermissions {
    pub(super) grant: Option<StandInTaskPermissions>,
    baseline: StandInPermissionMode,
}

impl IssueTaskPermissions {
    fn displayed(&self) -> StandInTaskPermissions {
        self.grant.unwrap_or(StandInTaskPermissions {
            permission_mode: self.baseline,
            command_approval: None,
        })
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn owned_issue_origin<'a>(&self, link: &'a RuntimeTaskLink) -> Option<&'a Value> {
        let origin = &link.runtime_handle["origin"];
        let user = origin["userId"].as_i64()?;
        if !super::super::conversation_sessions::is_stand_in_issue_origin(origin)
            || !is_codex_runtime(&link.runtime)
            || link.parent.is_some()
            || origin["publicConversation"] != true
            || !super::stand_in_role_delegation::owned_role_task(link, user, &self.device_id)
        {
            return None;
        }
        Some(origin)
    }

    pub(super) fn owner_issue_permissions(
        &self,
        link: &RuntimeTaskLink,
    ) -> Option<StandInTaskPermissions> {
        self.resolve_issue_permissions(
            &link.local_task_id,
            self.owned_issue_origin(link)?,
            task_permissions(link),
        )
        .map(|permissions| permissions.displayed())
    }

    pub(super) fn resolve_issue_permissions(
        &self,
        task: &str,
        origin: &Value,
        saved: Option<StandInTaskPermissions>,
    ) -> Option<IssueTaskPermissions> {
        let user = origin["userId"].as_i64()?;
        let identity = super::stand_in::stand_in_issue_identity(
            &json!({"userId":user,"id":origin["standInId"],"projectStore":origin["projectStore"],"projectId":origin["cloudProjectId"]}),
            &json!({"id":origin["loopItemId"]}),
        );
        if self.store.issue_conversation(&identity).as_deref() != Some(task) {
            return None;
        }

        let grant = saved.or_else(|| {
            let store = self.issue_store_pool.open(&self.task_store_path).ok()?;
            let (permissions, device) = store
                .stored_assistant_task_permissions(user, origin["standInId"].as_str()?)
                .ok()??;
            device
                .as_deref()
                .is_none_or(|device| self.stand_in_device_runs_here(device))
                .then_some(permissions)
        });
        Some(IssueTaskPermissions {
            grant,
            baseline: issue_source_permission_mode(origin),
        })
    }

    pub(super) async fn set_stand_in_task_permissions(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let user = super::runtime_owner::runtime_user(&payload)?;
        self.verify_local_stand_in_owner(user)?;
        let task = super::stand_in_tasks::required(&payload, "taskId")?;
        let permissions = StandInTaskPermissions::deserialize(&payload[TASK_PERMISSIONS])
            .map_err(|_| AppIpcError::new("bad_request", "Invalid Stand-in task permissions"))?;
        let gate = self.task_send_gate(task);
        let _guard = gate.lock().await;
        let (origin, issue_origin, stored, revision) = self
            .store
            .read_task(task, |link| {
                if link.status == "archived"
                    || !super::stand_in_role_delegation::owned_role_task(
                        link,
                        user,
                        &self.device_id,
                    )
                {
                    return None;
                }
                Some((
                    link.runtime_handle["origin"].clone(),
                    self.owned_issue_origin(link).cloned(),
                    task_permissions(link),
                    link.snapshot_revision.clone(),
                ))
            })
            .flatten()
            .ok_or_else(super::stand_in_role_delegation::denied)?;
        let current = if super::super::conversation_sessions::is_stand_in_issue_origin(&origin) {
            issue_origin
                .as_ref()
                .and_then(|origin| self.resolve_issue_permissions(task, origin, stored))
                .map(|permissions| permissions.displayed())
        } else {
            stored
        }
        .ok_or_else(super::stand_in_role_delegation::denied)?;
        if current == permissions {
            return Ok(json!({"taskPermissions":current,"snapshotRevision":revision}));
        }

        let mut saved = false;
        let updated = self
            .store
            .try_update_task(task, |link| {
                if link.status != "archived"
                    && link.runtime_handle["origin"] == origin
                    && super::stand_in_role_delegation::owned_role_task(link, user, &self.device_id)
                {
                    link.runtime_handle[TASK_PERMISSIONS] = json!(permissions);
                    saved = true;
                }
            })
            .map_err(|error| {
                log_executor_event(
                    "stand-in task permission persistence failed",
                    &[("task_id", task.to_owned()), ("error", error.to_string())],
                );
                AppIpcError::new(
                    "task_permissions_save_failed",
                    "Could not save task permissions",
                )
            })?
            .filter(|_| saved)
            .ok_or_else(super::stand_in_role_delegation::denied)?;
        if issue_origin.is_some() {
            log_issue_task_permissions(
                "stand-in Issue task permissions saved",
                task,
                "owner_settings",
                "task",
                permissions,
            );
        }
        emit_runtime_work_changed(&self.event_tx, &self.device_id, task);
        Ok(json!({"taskPermissions":permissions,"snapshotRevision":updated.snapshot_revision}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn issue_permission_override_requires_the_owned_durable_binding() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        let identity = super::super::stand_in::stand_in_issue_identity(
            &json!({"userId":7,"id":"review","projectStore":"cloud","projectId":"p"}),
            &json!({"id":"issue"}),
        );
        let mut task = RuntimeTaskLink::new_pending("issue-chat".into(), "".into(), "Issue".into());
        task.runtime_handle = json!({
            "origin":{"type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,
                "deviceId":"mac","userId":7,"standInId":"review","projectStore":"cloud",
                "cloudProjectId":"p","loopItemId":"issue"},
            "executionRequest":{"user_id":7}
        });
        handler.store.upsert_task(task.clone());
        let update = |user| {
            json!({
                "taskId":"issue-chat","userId":user,"taskPermissions":{"permissionMode":"read-only"}
            })
        };
        let read_permissions = json!({"taskId":"issue-chat","issuePermissionsOnly":true});
        let task_before_binding = handler.get_task(&read_permissions).unwrap();
        assert!(task_before_binding["task"]["runtimeHandle"][TASK_PERMISSIONS].is_null());

        assert_eq!(
            handler
                .set_stand_in_task_permissions(update(7))
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        handler
            .store
            .bind_issue_conversation(&identity, "issue-chat")
            .unwrap();
        assert_eq!(
            json!(handler.owner_issue_permissions(&task)),
            json!({"permissionMode":"workspace-write"})
        );
        assert_eq!(
            handler.get_task(&read_permissions).unwrap()["task"]["runtimeHandle"],
            json!({"taskPermissions":{"permissionMode":"workspace-write"}})
        );
        assert_eq!(
            handler
                .set_stand_in_task_permissions(update(8))
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        let updated = handler
            .set_stand_in_task_permissions(update(7))
            .await
            .unwrap();
        assert_eq!(
            updated[TASK_PERMISSIONS],
            json!({"permissionMode":"read-only"})
        );
    }

    #[tokio::test]
    async fn owner_updates_existing_specialist_permissions_and_keeps_source_work_scoped() {
        let root = tempfile::tempdir().unwrap();
        let index = root.path().join("runtime.json");
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(index.clone());
        let make_task = |task: &str, source_message: Value| {
            let mut link = RuntimeTaskLink::new_pending(task.into(), "".into(), task.into());
            let branch = json!({"root":"branch"});
            link.runtime_handle = json!({
                "origin":{"type":"stand_in_task","initiatedBy":"stand_in","deviceId":"mac", "userId":7,"sourceTaskId":"parent","roleDelegation":branch},
                "executionRequest":{"user_id":7,"standInDelegation":{"userId":7,"sourceTaskId":"parent","roleDelegation":branch,"sourceMessageId":source_message}},
            });
            handler.store.upsert_task(link);
        };
        make_task("specialist", Value::Null);
        make_task("source-worker", json!("external-event"));
        make_task("forked", Value::Null);
        handler.store.update_task("forked", |task| {
            task.parent = Some(json!({"taskId":"specialist"}));
            task.runtime_handle[TASK_PERMISSIONS] = json!({"permissionMode":"full-access"});
        });
        let read_task =
            || handler.get_task(&json!({"taskId":"specialist"})).unwrap()["task"].clone();
        let initial = read_task();
        assert_eq!(
            initial["runtimeHandle"][TASK_PERMISSIONS],
            json!({"permissionMode":"read-only"})
        );
        let revision = |snapshot: &Value| {
            snapshot["snapshotRevision"]
                .as_str()
                .unwrap()
                .parse::<u64>()
                .unwrap()
        };
        let update = |task: &str, user, mode: &str| {
            json!({"method":"runtime.tasks.permissions.set", "payload":{
                "taskId":task,"userId":user,"taskPermissions":{"permissionMode":mode}
            }})
        };
        for (task, user) in [("specialist", 8), ("source-worker", 7), ("forked", 7)] {
            assert_eq!(
                handler
                    .handle_runtime_rpc(update(task, user, "workspace-write"))
                    .await
                    .unwrap_err()
                    .code,
                "permission_denied"
            );
        }
        let saved = handler
            .handle_runtime_rpc(update("specialist", 7, "workspace-write"))
            .await
            .unwrap();
        assert_eq!(
            saved[TASK_PERMISSIONS],
            json!({"permissionMode":"workspace-write"})
        );
        assert!(revision(&saved) > revision(&initial));
        assert_eq!(revision(&read_task()), revision(&saved));

        let read_only = update("specialist", 7, "read-only");
        let restored = handler.handle_runtime_rpc(read_only.clone()).await.unwrap();
        assert!(revision(&restored) > revision(&saved));
        assert_eq!(
            handler.handle_runtime_rpc(read_only).await.unwrap(),
            restored
        );
        let reloaded = RuntimeWorkStore::new(index).get_task("specialist").unwrap();
        assert_eq!(
            json!(task_permissions(&reloaded).unwrap()),
            restored[TASK_PERMISSIONS]
        );
        assert_eq!(
            reloaded.snapshot_revision.as_deref(),
            restored["snapshotRevision"].as_str()
        );
    }
}
