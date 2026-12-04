// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Recover a child's first command without recreating its task.
use super::super::stand_in_task_permissions::ASSISTANT_CHILD_INITIAL;
use super::turns::{StandInPermissionSource, TurnAdmission};
use super::*;

pub(super) const RECOVERED_ASSISTANT_OWNER: &str = "recoveredAssistantOwner";
pub(super) const ASSISTANT_RECOVERY_DISCONNECTED: &str = "assistant_child_recovery_disconnected";

pub(super) struct AssistantRecoveryConnection {
    owner: i64,
    backend_url: Option<String>,
    auth_token: Option<String>,
}

impl AssistantRecoveryConnection {
    pub(super) fn take(request: &mut ExecutionRequest) -> Option<Self> {
        let owner = request.extra.remove(RECOVERED_ASSISTANT_OWNER)?.as_i64()?;
        Some(Self {
            owner,
            backend_url: request.backend_url.clone(),
            auth_token: request.auth_token.clone(),
        })
    }

    pub(super) fn verify(&self, connection: Option<&ConnectionConfig>) -> Result<(), AppIpcError> {
        connection
            .filter(|connection| {
                RuntimeWorkRpcHandler::local_connection_user(connection).ok() == Some(self.owner)
                    && self
                        .backend_url
                        .as_ref()
                        .is_none_or(|url| url == &connection.backend_url)
                    && self
                        .auth_token
                        .as_ref()
                        .is_none_or(|token| token == &connection.auth_token)
            })
            .map(|_| ())
            .ok_or_else(recovery_disconnected)
    }

    pub(super) fn commit(
        &self,
        backend: &Mutex<Option<ConnectionConfig>>,
        tx: rusqlite::Transaction<'_>,
    ) -> Result<(), AppIpcError> {
        let current = backend.lock().map_err(|_| {
            AppIpcError::new(
                "backend_connection_unavailable",
                "Backend connection state is unavailable",
            )
        })?;
        self.verify(current.as_ref())?;
        tx.commit()
            .map_err(|error| AppIpcError::new("runtime_queue_failed", error.to_string()))
    }
}

fn initial_command_id(task: &str) -> String {
    format!("assistant-child-initial:{task}")
}

pub(super) fn assistant_child_initial_input(task: &str, request: &ExecutionRequest) -> bool {
    request
        .extra
        .get("runtime_command_id")
        .and_then(Value::as_str)
        .and_then(|id| id.strip_prefix("assistant-child-initial:"))
        == Some(task)
}

pub(super) fn stamp_initial_command(task: &str, request: &mut ExecutionRequest) {
    request
        .extra
        .insert("runtime_command_id".into(), json!(initial_command_id(task)));
    request.extra.insert(
        "runtime_command_input".into(),
        json!({
            "userId":request.extra.get("user_id"), "message":request.prompt,
            "origin":request.extra.get("origin"),
        }),
    );
}

fn restored_initial_turn(link: &RuntimeTaskLink) -> Option<SpawnTurnRequest> {
    let initial = &link.runtime_handle[ASSISTANT_CHILD_INITIAL];
    if matches!(link.status.as_str(), "cancelled" | "archived") || link.thread_id.is_some() {
        return None;
    }
    let mut request = runtime_event_request_from_link(link);
    request.prompt = json!(initial["prompt"].as_str()?);
    request.subtask_id = initial["subtaskId"].as_str()?.to_owned();
    request.new_session = true;
    if let Some(selection) = link.runtime_handle.get("modelSelection") {
        request
            .extra
            .insert("modelSelection".into(), selection.clone());
    }
    stamp_initial_command(&link.local_task_id, &mut request);
    Some(SpawnTurnRequest::new(
        link.local_task_id.clone(),
        link.runtime.clone(),
        request,
    ))
}

impl RuntimeWorkRpcHandler {
    fn assistant_recovery_connection(&self, user: i64) -> Option<ConnectionConfig> {
        self.backend_connection_snapshot()
            .ok()
            .flatten()
            .filter(|connection| Self::local_connection_user(connection).ok() == Some(user))
    }

    pub(super) fn spawn_interrupted_assistant_child_recovery(&self) {
        if self.queue_restore_failed
            || self
                .assistant_child_recovery
                .lock()
                .expect("assistant recovery poisoned")
                .is_empty()
        {
            return;
        }
        let Some(connection) = self.backend_connection_snapshot().ok().flatten() else {
            return;
        };
        let Ok(user) = Self::local_connection_user(&connection) else {
            // Account initialization can complete after Runtime startup.
            return;
        };
        let Some(pending) = self
            .assistant_child_recovery
            .lock()
            .expect("assistant recovery poisoned")
            .remove(&user)
        else {
            return;
        };
        let handler = self.clone();
        tokio::spawn(async move {
            handler
                .recover_interrupted_assistant_children(user, pending)
                .await;
        });
    }

    async fn recover_interrupted_assistant_children(&self, user: i64, pending: BTreeSet<String>) {
        let mut pending = pending.into_iter();
        while let Some(id) = pending.next() {
            let gate = self.assistant_child_gate(&id);
            let _guard = gate.lock().await;
            if !self.assistant_recovery_connected(user) {
                self.defer_assistant_recovery(user, std::iter::once(id).chain(pending));
                return;
            }
            if self.has_assistant_child_command(&id) {
                continue;
            }
            let Some(child) = self
                .local_task_link(&id)
                .filter(|link| link.runtime_handle["origin"]["userId"] == user)
            else {
                continue;
            };
            if restored_initial_turn(&child).is_none() {
                continue;
            }
            if let Err(error) = self
                .resume_assistant_child_initial_for_owner(&child, Some(user))
                .await
            {
                if !self.has_assistant_child_command(&id)
                    && (error.code == ASSISTANT_RECOVERY_DISCONNECTED
                        || !self.assistant_recovery_connected(user))
                {
                    self.defer_assistant_recovery(user, std::iter::once(id).chain(pending));
                    return;
                }
                self.retain_failed_assistant_child_start(&id, &error);
            }
        }
    }

    fn assistant_recovery_connected(&self, user: i64) -> bool {
        self.assistant_recovery_connection(user).is_some()
    }

    fn defer_assistant_recovery(&self, user: i64, pending: impl Iterator<Item = String>) {
        self.assistant_child_recovery
            .lock()
            .expect("assistant recovery poisoned")
            .entry(user)
            .or_default()
            .extend(pending);
        // Recheck after parking so reconnect cannot miss an empty batch.
        self.spawn_interrupted_assistant_child_recovery();
    }

    pub(super) fn has_assistant_child_command(&self, task: &str) -> bool {
        self.command_journal
            .lock()
            .expect("command journal poisoned")
            .contains_key(&command_journal::key(task, &initial_command_id(task)))
    }

    pub(super) async fn resume_assistant_child_initial(
        &self,
        child: &RuntimeTaskLink,
    ) -> Result<Value, AppIpcError> {
        self.resume_assistant_child_initial_for_owner(child, None)
            .await
    }

    async fn resume_assistant_child_initial_for_owner(
        &self,
        child: &RuntimeTaskLink,
        owner: Option<i64>,
    ) -> Result<Value, AppIpcError> {
        if self.queue_restore_failed {
            return Err(AppIpcError::new(
                "runtime_queue_failed",
                "The saved execution queue could not be restored",
            ));
        }
        let task = &child.local_task_id;
        let command = command_journal::key(task, &initial_command_id(task));
        if let Some(existing) = self
            .command_journal
            .lock()
            .expect("command journal poisoned")
            .get(&command)
        {
            existing.require_confirmed_delivery()?;
            return Ok(existing.receipt());
        }
        let mut turn = restored_initial_turn(child).ok_or_else(|| {
            AppIpcError::new(
                "command_recovery_required",
                "The child no longer has a resumable first turn",
            )
        })?;
        self.validate_assistant_child_first_turn(&turn)?;
        if let Some(owner) = owner {
            let connection = self
                .assistant_recovery_connection(owner)
                .ok_or_else(recovery_disconnected)?;
            turn.request
                .extra
                .insert(RECOVERED_ASSISTANT_OWNER.into(), json!(owner));
            self.apply_backend_connection_from(&mut turn.request, Some(connection));
        } else {
            self.apply_backend_connection(&mut turn.request);
        }
        self.schedule_turn(
            turn,
            TurnAdmission::Normal,
            StandInPermissionSource::SavedTask,
        )
        .await?;
        Ok(
            json!({"success":true, "accepted":true, "taskId":task, "deviceId":self.device_id, "runtime":child.runtime}),
        )
    }

    pub(super) fn validate_assistant_child_first_turn(
        &self,
        turn: &SpawnTurnRequest,
    ) -> Result<(), AppIpcError> {
        self.validate_assistant_child_native_input(&turn.local_task_id, &turn.request)
    }

    pub(super) fn validate_assistant_child_native_input(
        &self,
        task: &str,
        request: &ExecutionRequest,
    ) -> Result<(), AppIpcError> {
        let denied = || {
            AppIpcError::new(
                "permission_denied",
                "The parent task or its permissions changed before child startup",
            )
        };
        if assistant_child_initial_input(task, request)
            && !self.store.can_start_assistant_child(task, &self.device_id)
        {
            return Err(denied());
        }
        let Some(origin) = request.extra.get("origin") else {
            return Ok(());
        };
        use super::super::stand_in_task_permissions as scope;
        if let Some(root) = scope::assistant_scope_root(origin) {
            let admitted = self.store.read_task(task, |link| {
                let saved = &link.runtime_handle["origin"];
                scope::assistant_child_parent(link).is_some_and(|parent| {
                    origin[scope::ASSISTANT_CHILD_SCOPE]["parentTaskId"] == parent
                }) && scope::assistant_scope_root(saved) == Some(root)
                    && scope::same_assistant_source(origin, saved)
            }) == Some(true);
            if !admitted {
                return Err(denied());
            }
            let valid = self.store.read_task(root, |link| {
                scope::assistant_child_creation_allowed(link, &self.device_id)
                    && scope::same_assistant_source(origin, &link.runtime_handle["origin"])
                    && (link.runtime_handle["origin"]["askBeforeAct"] != true
                        || origin["askBeforeAct"] == true)
            }) == Some(true);
            if !valid {
                return Err(denied());
            }
        }
        Ok(())
    }

    pub(super) fn retain_failed_assistant_child_start(&self, task: &str, error: &AppIpcError) {
        let mut failed = false;
        self.store.update_task_without_snapshot(task, |link| {
            if !matches!(link.status.as_str(), "cancelled" | "archived") {
                apply_local_task_failure(link, error);
                failed = true;
            }
        });
        if failed {
            self.record_stand_in_completion_outbox(task, "failed");
        }
    }
}

fn recovery_disconnected() -> AppIpcError {
    AppIpcError::new(
        ASSISTANT_RECOVERY_DISCONNECTED,
        "The original account disconnected during child recovery",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(id: &str, parent: &str) -> RuntimeTaskLink {
        let mut link = RuntimeTaskLink::new_pending(id.into(), "/tmp/workspace".into(), id.into());
        link.runtime_handle = json!({
            "origin":{"type":"stand_in_task","initiatedBy":"stand_in","standInId":"@primary",
                "userId":7,"deviceId":"cloud","sourceTaskId":parent},
            "executionRequest":{"user_id":7,"standInDelegation":{"userId":7,"sourceTaskId":parent}},
            "taskPermissions":{"permissionMode":"full-access","commandApproval":"automatic"},
            "assistantChildCreation":true,
            "assistantChildInitial":{"prompt":"Do the original work","subtaskId":"original-input"}
        });
        link
    }

    fn setup() -> (tempfile::TempDir, RuntimeWorkRpcHandler) {
        let root = tempfile::tempdir().unwrap();
        let mut handler = {
            let _guard = crate::test_env::lock();
            let _home = super::super::tests::ScalarEnv::set(
                "WEGENT_EXECUTOR_HOME",
                root.path().to_str().unwrap(),
            );
            RuntimeWorkRpcHandler::new("cloud", "unused")
        };
        handler.store = RuntimeWorkStore::new(root.path().join("index.json"));
        let mut parent = task("parent", "original");
        parent.thread_id = Some("parent-thread".into());
        parent.workspace_path = root.path().display().to_string();
        handler.store.upsert_task(parent);
        handler
            .store
            .admit_assistant_child(task("child", "parent"))
            .unwrap();
        (root, handler)
    }

    #[test]
    fn queued_assistant_child_first_turn_checks_current_parent_permissions() {
        let (_root, handler) = setup();
        let child = handler.local_task_link("child").unwrap();
        let queued = restored_initial_turn(&child).unwrap();
        assert!(handler.validate_assistant_child_first_turn(&queued).is_ok());
        handler
            .store
            .update_task("child", |child| child.status = "cancelled".into());
        let error = handler
            .validate_assistant_child_first_turn(&queued)
            .unwrap_err();
        assert_eq!(error.code, "permission_denied");
        handler.retain_failed_assistant_child_start("child", &error);
        assert_eq!(
            handler.local_task_link("child").unwrap().status,
            "cancelled"
        );
        handler
            .store
            .update_task("child", |child| child.status = "queued".into());
        handler
            .store
            .try_update_task("parent", |link| {
                link.runtime_handle["taskPermissions"] = json!({"permissionMode":"read-only"});
            })
            .unwrap()
            .unwrap();
        assert_eq!(
            handler
                .validate_assistant_child_first_turn(&queued)
                .unwrap_err()
                .code,
            "permission_denied"
        );
    }

    #[tokio::test]
    async fn assistant_child_restart_restores_the_exact_unqueued_first_command() {
        let (root, mut handler) = setup();
        let initial = restored_initial_turn(&handler.local_task_link("child").unwrap()).unwrap();
        handler.store = RuntimeWorkStore::new(root.path().join("index.json"));
        assert_eq!(
            handler.store.pending_assistant_child_starts(),
            BTreeMap::from([(7, BTreeSet::from(["child".to_owned()]))])
        );
        assert!(!handler.has_assistant_child_command("child"));
        let recovered = restored_initial_turn(&handler.local_task_link("child").unwrap()).unwrap();
        assert_eq!(recovered.request.prompt, "Do the original work");
        assert_eq!(recovered.request.subtask_id, "original-input");
        assert_eq!(
            recovered.request.extra["runtime_command_id"],
            initial.request.extra["runtime_command_id"]
        );
        assert_eq!(
            recovered.request.extra["runtime_command_input"],
            initial.request.extra["runtime_command_input"]
        );
        assert!(handler
            .validate_assistant_child_first_turn(&recovered)
            .is_ok());
        let parent = handler.local_task_link("parent").unwrap();
        let occupied = SpawnTurnRequest::new(
            parent.local_task_id.clone(),
            parent.runtime.clone(),
            runtime_event_request_from_link(&parent),
        );
        {
            let mut scheduler = handler.turn_scheduler.lock().unwrap();
            *scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(1), VecDeque::new());
            assert!(scheduler.enqueue(occupied).is_some());
        }
        let child = handler.local_task_link("child").unwrap();
        assert_eq!(
            handler
                .resume_assistant_child_initial(&child)
                .await
                .unwrap()["accepted"],
            true
        );
        assert_eq!(
            handler
                .resume_assistant_child_initial(&child)
                .await
                .unwrap()["accepted"],
            true
        );
        let queued = handler.turn_scheduler.lock().unwrap();
        assert_eq!(queued.queued_turns.len(), 1);
        assert_eq!(
            queued.queued_turns[0].request.prompt,
            "Do the original work"
        );
        assert_eq!(
            queued.queued_turns[0].request.extra["runtime_command_id"],
            initial.request.extra["runtime_command_id"]
        );
    }

    #[tokio::test]
    async fn assistant_child_of_a_schedule_can_queue_behind_the_scheduled_parent() {
        use super::super::super::stand_in_task_permissions as scope;
        let (_root, handler) = setup();
        handler.store.update_task("parent", |link| {
            let origin = json!({"type":"stand_in_schedule","initiatedBy":"stand_in",
                "standInId":"@primary","userId":7,"deviceId":"cloud","askBeforeAct":true});
            link.runtime_handle = json!({"origin":origin,
                "executionRequest":{"origin":origin,"user_id":7,
                "standInSchedule":{"id":"schedule","runId":"scheduled-parent-run"}}});
        });
        let parent = handler.local_task_link("parent").unwrap();
        let mut child = task("scheduled-child", "parent");
        child.runtime_handle["origin"] = scope::assistant_child_origin(&parent);
        child.runtime_handle["taskPermissions"] = Value::Null;
        child.runtime_handle["executionRequest"] =
            parent.runtime_handle["executionRequest"].clone();
        child.runtime_handle["executionRequest"]["origin"] = child.runtime_handle["origin"].clone();
        handler.store.admit_assistant_child(child.clone()).unwrap();
        let occupied = SpawnTurnRequest::new(
            parent.local_task_id.clone(),
            parent.runtime.clone(),
            runtime_event_request_from_link(&parent),
        );
        {
            let mut scheduler = handler.turn_scheduler.lock().unwrap();
            *scheduler = RuntimeTurnScheduler::new(RuntimeSettings::uniform(1), VecDeque::new());
            assert!(scheduler.enqueue(occupied).is_some());
        }
        assert_eq!(
            handler
                .resume_assistant_child_initial(&child)
                .await
                .unwrap()["accepted"],
            true
        );
        let scheduler = handler.turn_scheduler.lock().unwrap();
        assert_eq!(scheduler.queued_turns.len(), 1);
        let queued = &scheduler.queued_turns[0];
        assert_eq!(queued.local_task_id, "scheduled-child");
        assert_eq!(
            queued.request.extra["standInSchedule"]["runId"],
            "scheduled-parent-run"
        );
        assert!(handler.validate_assistant_child_first_turn(queued).is_ok());
        assert!(handler
            .validate_assistant_child_native_input("forged", &queued.request)
            .is_err());
    }

    #[tokio::test]
    async fn assistant_child_result_targets_its_delegated_parent() {
        let (_root, handler) = setup();
        handler.store.update_task("child", |child| {
            child.status = "done".into();
            child.completed_at = Some(1234);
        });
        let child = handler.local_task_link("child").unwrap();
        let delivery = handler.stand_in_result_delivery(&child).unwrap();
        assert_eq!(delivery["taskId"], "parent");
        assert_eq!(delivery["automaticStandIn"], true);
        assert!(delivery["message"]
            .as_str()
            .unwrap()
            .contains("taskId=child"));
        let (cancel, _cancelled) = oneshot::channel();
        let (_stopped, stopped) = oneshot::channel();
        let execution = handler.start_local_task_execution("parent".into(), cancel, stopped);
        handler.flush_stand_in_task_results().await;
        handler.flush_stand_in_task_results().await;
        let delivered = handler.local_task_link("child").unwrap();
        assert_eq!(
            delivered.runtime_handle["standInResultReceipt"],
            delivery["commandId"]
        );
        assert!(handler.stand_in_result_delivery(&delivered).is_none());
        {
            let scheduler = handler.turn_scheduler.lock().unwrap();
            assert_eq!(scheduler.queued_turns.len(), 1);
            assert_eq!(scheduler.queued_turns[0].local_task_id, "parent");
            assert_eq!(
                scheduler.queued_turns[0].request.extra["runtime_command_id"],
                delivery["commandId"]
            );
            assert!(matches!(
                StandInPermissionSource::from_queued_request(&scheduler.queued_turns[0].request),
                StandInPermissionSource::SavedTask
            ));
        }
        handler
            .store
            .update_task("parent", |parent| parent.status = "archived".into());
        assert!(handler.remove_queued_turn("parent").await.unwrap());
        assert!(handler.stand_in_result_delivery(&child).is_none());
        handler
            .store
            .update_task("parent", |parent| parent.status = "active".into());
        handler.flush_stand_in_task_results().await;
        let scheduler = handler.turn_scheduler.lock().unwrap();
        assert_eq!(scheduler.queued_turns.len(), 1);
        assert_eq!(
            scheduler.queued_turns[0].request.extra["runtime_command_id"],
            delivery["commandId"]
        );
        drop(scheduler);
        assert!(handler.finish_local_task_execution("parent", execution));
    }

    #[tokio::test]
    async fn assistant_child_outcome_waits_for_each_direct_result_turn() {
        assert_branch_results(false).await;
        assert_branch_results(true).await;
    }

    async fn assert_branch_results(issue_source: bool) {
        use super::super::stand_in_task_results::{
            stand_in_result_command, ASSISTANT_RESULT_CHILD, ASSISTANT_RESULT_OUTPUT,
        };
        let (_root, handler) = setup();
        if issue_source {
            assert!(handler.store.delete_task("child").is_some());
            handler.store.update_task("parent", |link| {
                let origin = json!({"type":"issue_dispatch","initiatedBy":"stand_in",
                    "standInId":"@primary","userId":7,"deviceId":"cloud","runtimeTaskId":"parent",
                    "projectStore":"local","cloudProjectId":"project","loopItemId":"issue","askBeforeAct":true});
                link.runtime_handle = json!({"origin":origin,"executionRequest":{"user_id":7,"origin":origin}});
            });
        }
        let admit = |id: &str, parent_id: &str| {
            let mut child = task(id, parent_id);
            if issue_source {
                let parent = handler.local_task_link(parent_id).unwrap();
                let origin =
                    super::super::super::stand_in_task_permissions::assistant_child_origin(&parent);
                child.runtime_handle["origin"] = origin.clone();
                child.runtime_handle["executionRequest"] = json!({"user_id":7,"origin":origin});
                child.runtime_handle["taskPermissions"] = Value::Null;
            }
            handler.store.admit_assistant_child(child).unwrap();
        };
        if issue_source {
            admit("issue-child", "parent");
        }
        let direct_child = if issue_source { "issue-child" } else { "child" };
        admit("grandchild", direct_child);
        admit("sibling", "parent");
        for id in ["parent", direct_child] {
            handler.store.update_task(id, |link| {
                link.thread_id = Some(format!("{id}-thread"));
                link.status = "done".into();
                link.completed_at = Some(2);
                link.runtime_handle["lastTurnId"] = json!(format!("{id}-original"));
                link.runtime_handle["standInObservedOutput"] =
                    json!({"turnId":format!("{id}-original"),"text":format!("{id} original")});
            });
            handler.record_stand_in_completion_outbox(id, "done");
        }
        let parent = handler.local_task_link("parent").unwrap();
        assert_eq!(
            handler.role_completion(&parent, 7).await.unwrap()["status"],
            "running"
        );
        let child = handler.local_task_link(direct_child).unwrap();
        assert!(handler.stand_in_result_delivery(&child).is_none());

        for id in ["grandchild", "sibling"] {
            handler.store.update_task(id, |link| {
                link.status = "done".into();
                link.completed_at = Some(3);
                link.runtime_handle["lastTurnId"] = json!(format!("{id}-original"));
                link.runtime_handle["standInObservedOutput"] =
                    json!({"turnId":format!("{id}-original"),"text":format!("{id} original")});
            });
            handler.record_stand_in_completion_outbox(id, "done");
        }
        let grandchild = handler.local_task_link("grandchild").unwrap();
        let command = stand_in_result_command(&grandchild, 3, "done");
        handler
            .store
            .stage_assistant_branch_result(&child, &grandchild, &command)
            .await
            .unwrap();
        assert!(handler
            .store
            .record_assistant_result_receipt("grandchild", &command, false)
            .unwrap());
        assert!(
            handler.stand_in_result_delivery(&child).is_none(),
            "Queue acceptance alone cannot settle the branch"
        );
        handler.store.update_task(direct_child, |link| {
            link.completed_at = Some(4);
            link.runtime_handle["executionRequest"][ASSISTANT_RESULT_CHILD] = json!("grandchild");
            link.runtime_handle["executionRequest"]["runtime_command_id"] = json!(command);
        });
        handler.record_stand_in_completion_outbox(direct_child, "done");
        let child = handler.local_task_link(direct_child).unwrap();
        assert_eq!(
            child.runtime_handle[ASSISTANT_RESULT_OUTPUT]["text"],
            format!("{direct_child} original")
        );
        let payload = handler.stand_in_result_delivery(&child).unwrap();
        assert_eq!(payload["taskId"], "parent");
        assert_eq!(
            handler.role_completion(&parent, 7).await.unwrap()["status"],
            "running"
        );
        handler
            .store
            .stage_assistant_branch_result(&parent, &child, payload["commandId"].as_str().unwrap())
            .await
            .unwrap();
        handler.store.update_task("parent", |link| {
            link.completed_at = Some(5);
            link.runtime_handle["executionRequest"][ASSISTANT_RESULT_CHILD] = json!(direct_child);
            link.runtime_handle["executionRequest"]["runtime_command_id"] =
                payload["commandId"].clone();
        });
        handler.record_stand_in_completion_outbox("parent", "done");
        let parent = handler.local_task_link("parent").unwrap();
        let direct_output = format!("{direct_child} original");
        assert_eq!(
            handler.role_completion(&parent, 7).await.unwrap()["status"],
            "running"
        );
        let sibling = handler.local_task_link("sibling").unwrap();
        let receipt = stand_in_result_command(&sibling, 3, "done");
        handler
            .store
            .stage_assistant_branch_result(&parent, &sibling, &receipt)
            .await
            .unwrap();
        handler.store.update_task("parent", |link| {
            link.completed_at = Some(6);
            link.runtime_handle["executionRequest"][ASSISTANT_RESULT_CHILD] = json!("sibling");
            link.runtime_handle["executionRequest"]["runtime_command_id"] = json!(receipt);
        });
        handler.record_stand_in_completion_outbox("parent", "done");
        let parent = handler.local_task_link("parent").unwrap();
        let outcome = handler.role_completion(&parent, 7).await.unwrap();
        assert_eq!(outcome["status"], "done");
        // No result-processing turn produced any assistant text.
        let outputs = outcome["conclusion"]
            .as_str()
            .unwrap()
            .split("\n\n")
            .collect::<BTreeSet<_>>();
        assert_eq!(
            outputs,
            BTreeSet::from([
                "parent original",
                direct_output.as_str(),
                "grandchild original",
                "sibling original"
            ])
        );
        assert_eq!(outcome["branches"].as_array().unwrap().len(), 3);

        admit("late-child", "parent");
        handler.store.update_task("late-child", |link| {
            link.status = "done".into();
            link.completed_at = Some(6);
        });
        let completed = handler.local_task_link("late-child").unwrap();
        let payload = handler.stand_in_result_delivery(&completed).unwrap();
        let mut request = runtime_event_request_from_link(&parent);
        request
            .extra
            .insert(ASSISTANT_RESULT_CHILD.into(), json!("late-child"));
        request
            .extra
            .insert("runtime_command_id".into(), payload["commandId"].clone());
        let turn = SpawnTurnRequest::new("parent".into(), "codex".into(), request);
        handler.retain_failed_automatic_result_start(
            &turn,
            &AppIpcError::new("permission_denied", "Configuration changed"),
        );
        let parent = handler.local_task_link("parent").unwrap();
        let outcome = handler.role_completion(&parent, 7).await.unwrap();
        assert_eq!(outcome["status"], "failed");
        assert_eq!(outcome["errorCode"], "permission_denied");
        assert!(parent.runtime_handle["standInResult"]["turnId"].is_null());
    }

    #[tokio::test]
    async fn assistant_child_restart_keeps_unprocessed_tasks_while_disconnected() {
        let (_root, handler) = setup();
        handler
            .store
            .admit_assistant_child(task("second", "parent"))
            .unwrap();
        let mut pending = handler.store.pending_assistant_child_starts();
        let expected = pending.remove(&7).unwrap();
        assert_eq!(expected.len(), 2);
        handler
            .recover_interrupted_assistant_children(7, expected.clone())
            .await;
        assert_eq!(
            handler.assistant_child_recovery.lock().unwrap().get(&7),
            Some(&expected)
        );
        assert!(!handler.has_assistant_child_command("child"));
    }

    #[tokio::test]
    async fn assistant_child_recovery_rechecks_connection_at_queue_admission() {
        let (_root, handler) = setup();
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: "http://127.0.0.1".into(),
            socket_url: String::new(),
            auth_token: "test-owner".into(),
            authenticated_user_id: Some(7),
            authenticated_user_name: None,
            runtime_auth_token: String::new(),
        });
        let mut turn = restored_initial_turn(&handler.local_task_link("child").unwrap()).unwrap();
        turn.request
            .extra
            .insert(RECOVERED_ASSISTANT_OWNER.into(), json!(7));
        handler.apply_backend_connection(&mut turn.request);
        assert!(AssistantRecoveryConnection::take(&mut turn.request.clone())
            .unwrap()
            .verify(handler.backend_connection_snapshot().unwrap().as_ref())
            .is_ok());
        *handler.backend_connection.lock().unwrap() = None;
        let error = handler
            .schedule_turn(
                turn,
                TurnAdmission::Normal,
                StandInPermissionSource::SavedTask,
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, ASSISTANT_RECOVERY_DISCONNECTED);
        assert!(!handler.has_assistant_child_command("child"));
        assert_eq!(
            handler.store.pending_assistant_child_starts().get(&7),
            Some(&BTreeSet::from(["child".to_owned()]))
        );
    }

    #[tokio::test]
    async fn assistant_child_recovery_rolls_back_staged_queue_on_disconnect() {
        let (_root, handler) = setup();
        let connection = ConnectionConfig {
            backend_url: "http://127.0.0.1".into(),
            socket_url: String::new(),
            auth_token: "test-owner".into(),
            authenticated_user_id: Some(7),
            authenticated_user_name: None,
            runtime_auth_token: String::new(),
        };
        *handler.backend_connection.lock().unwrap() = Some(connection.clone());
        let mut turn = restored_initial_turn(&handler.local_task_link("child").unwrap()).unwrap();
        let key = json!(["child", turn.request.subtask_id, 0]).to_string();
        turn.request
            .extra
            .insert(RECOVERED_ASSISTANT_OWNER.into(), json!(7));
        handler.apply_backend_connection(&mut turn.request);
        let recovery = AssistantRecoveryConnection::take(&mut turn.request).unwrap();
        let command = turn.request.extra["runtime_command_id"].clone();
        let changes = |turn| turn_queue_store::Changes {
            queued: vec![(key.clone(), 0, turn)],
            ..Default::default()
        };
        let staged_changes = changes(turn.clone());
        let (staged, before_commit) = oneshot::channel();
        let (commit, commit_permission) = oneshot::channel();
        let writer = tokio::task::spawn_blocking({
            let backend = handler.backend_connection.clone();
            let path = handler.turn_queue_path.clone();
            move || {
                turn_queue_store::write_with_commit(&path, staged_changes, |tx| {
                    staged.send(()).unwrap();
                    commit_permission.blocking_recv().unwrap();
                    recovery.commit(&backend, tx)
                })
                .unwrap()
            }
        });
        before_commit.await.unwrap();
        *handler.backend_connection.lock().unwrap() = None;
        commit.send(()).unwrap();
        assert_eq!(
            writer.await.unwrap().unwrap_err().code,
            ASSISTANT_RECOVERY_DISCONNECTED
        );
        assert!(turn_queue_store::read(&handler.turn_queue_path)
            .unwrap()
            .queued_turns
            .is_empty());

        *handler.backend_connection.lock().unwrap() = Some(connection);
        turn.request
            .extra
            .insert(RECOVERED_ASSISTANT_OWNER.into(), json!(7));
        let recovery = AssistantRecoveryConnection::take(&mut turn.request);
        handler
            .commit_queue_changes_for_connection(changes(turn), recovery)
            .await
            .unwrap();
        let restored = turn_queue_store::read(&handler.turn_queue_path)
            .unwrap()
            .queued_turns;
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].request.extra["runtime_command_id"], command);
    }

    #[tokio::test]
    async fn assistant_child_command_approval_reads_saved_changes_during_the_same_turn() {
        let (_root, mut handler) = setup();
        let (events_tx, mut events) = broadcast::channel(64);
        handler.event_tx = Some(events_tx);
        let child = handler.local_task_link("child").unwrap();
        let mut started = runtime_event_request_from_link(&child);
        started.stand_in_task_permissions =
            serde_json::from_value(child.runtime_handle["taskPermissions"].clone()).ok();
        let (cancel, _cancelled) = oneshot::channel();
        let (_stopped, stopped) = oneshot::channel();
        handler.start_local_task_execution("child".into(), cancel, stopped);
        handler.register_thread_event_route("child-thread", "child".into(), started.clone(), true);
        for (sequence, mode) in ["manual", "ai", "automatic"].into_iter().enumerate() {
            handler
                .store
                .try_update_task("child", |task| {
                    task.runtime_handle["taskPermissions"]["commandApproval"] = json!(mode);
                })
                .unwrap()
                .unwrap();
            let live = handler
                .live_stand_in_command_approval("child", started.clone())
                .unwrap();
            assert_eq!(
                json!(live.stand_in_task_permissions)["commandApproval"],
                mode
            );
            handler.route_codex_notification(json!({
                "id": sequence + 1,
                "method": "item/commandExecution/requestApproval",
                "params": {
                    "threadId": "child-thread",
                    "turnId": "child-turn",
                    "itemId": format!("command-{sequence}"),
                    "command": "printf fixture"
                }
            }));
            let published = std::iter::from_fn(|| events.try_recv().ok())
                .any(|event| event["event"] == "response.block.created");
            assert_eq!(published, mode != "automatic", "{mode}");
        }
        assert_eq!(
            json!(started.stand_in_task_permissions)["commandApproval"],
            "automatic"
        );
    }

    #[tokio::test]
    async fn assistant_child_result_queue_suspends_archived_targets_and_excludes_memory_reviews() {
        let (_root, handler) = setup();
        for index in 0..40 {
            let mut review = task(&format!("review-{index}"), "parent");
            review.runtime_handle["origin"]["type"] = json!("stand_in_schedule");
            review.runtime_handle["origin"]["memoryReview"] = json!(true);
            review.status = "done".into();
            review.completed_at = Some(1);
            handler.store.upsert_task(review);
        }
        handler.store.update_task("child", |link| {
            link.status = "done".into();
            link.completed_at = Some(2);
        });
        handler
            .store
            .update_task("parent", |link| link.status = "archived".into());
        let pending = handler.store.pending_stand_in_result_tasks();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].local_task_id, "child");
        let command = super::stand_in_task_results::stand_in_result_command(&pending[0], 2, "done");
        handler.flush_stand_in_task_results().await;
        assert_eq!(handler.store.pending_stand_in_result_tasks().len(), 1);
        handler
            .store
            .update_task("parent", |link| link.status = "active".into());
        let child = handler.local_task_link("child").unwrap();
        assert_eq!(
            handler.stand_in_result_delivery(&child).unwrap()["commandId"],
            command
        );
        handler
            .store
            .update_task("parent", |link| link.status = "archived".into());
        handler
            .store
            .mark_deleted_archived_task_ids(["parent".into()])
            .unwrap();
        handler.flush_stand_in_task_results().await;
        assert_eq!(handler.store.pending_stand_in_result_tasks().len(), 1);
        handler.store.delete_task("parent").unwrap();
        handler.flush_stand_in_task_results().await;
        assert!(handler.store.pending_stand_in_result_tasks().is_empty());
        let child = handler.local_task_link("child").unwrap();
        assert!(child.runtime_handle["standInResultReceipt"].is_null());
        assert!(child.runtime_handle["standInResultTargetDeleted"].is_string());
    }

    #[tokio::test]
    async fn assistant_child_native_admission_revalidates_after_preparation() {
        let (_root, handler) = setup();
        let turn = restored_initial_turn(&handler.local_task_link("child").unwrap()).unwrap();
        assert!(handler.validate_assistant_child_first_turn(&turn).is_ok());
        let admit = handler
            .automatic_input_admission("child", &turn.request)
            .unwrap();
        let (release_input, prepared) = oneshot::channel();
        let native_input = tokio::spawn(async move {
            prepared.await.unwrap();
            admit()
        });
        handler
            .store
            .try_update_task("parent", |link| {
                link.runtime_handle["taskPermissions"] = json!({"permissionMode":"read-only"});
            })
            .unwrap()
            .unwrap();
        release_input.send(()).unwrap();
        assert!(native_input
            .await
            .unwrap()
            .unwrap_err()
            .starts_with("permission_denied:"));
        assert!(handler
            .local_task_link("child")
            .unwrap()
            .thread_id
            .is_none());
    }
}
