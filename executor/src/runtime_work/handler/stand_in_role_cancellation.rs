use super::stand_in::settings_error;
use super::stand_in_role_delegation::{
    denied, owned_role_task, remote_role_intent_matches_link, reservation_error,
    role_assignment_status, role_attempt, role_issue_budget, validate_remote_intent,
};
use super::stand_in_tasks::required;
use super::*;

fn completed_role_attempt_status(link: &RuntimeTaskLink, attempt: u64) -> Option<&str> {
    let status = role_assignment_status(link);
    (role_attempt(link) == attempt && matches!(status, "done" | "failed")).then_some(status)
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn request_role_cancellation(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let user = super::runtime_owner::runtime_user(&payload)?;
        let conversation = required(&payload, "taskId")?;
        let root = required(&payload, "root")?;
        let branch = if payload["branchTaskId"].is_null() {
            None
        } else {
            Some(required(&payload, "branchTaskId")?)
        };
        let gate = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let _guard = gate.lock().await;
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(settings_error)?;
        let completed_local_attempt = if let Some(branch) = branch {
            let row = store
                .owned_stand_in_role_branch(user, &self.device_id, conversation, root, branch)
                .map_err(settings_error)?
                .ok_or_else(denied)?;
            self.completed_local_role_attempt(branch, user, &row)
        } else {
            if !self
                .store
                .read_task(conversation, |link| {
                    let origin = &link.runtime_handle["origin"];
                    owned_role_task(link, user, &self.device_id)
                        && (crate::task_runtime::personal_stand_in::supports_role_delegation(origin)
                            || crate::task_runtime::personal_stand_in::supports_issue_role_delegation(
                                origin,
                            ))
                })
                .unwrap_or(false)
            {
                return Err(denied());
            }
            None
        };
        let requested = store
            .request_stand_in_role_cancellation_with_completion(
                user,
                &self.device_id,
                conversation,
                root,
                branch,
                completed_local_attempt,
            )
            .map_err(settings_error)?;
        Ok(json!({"accepted":true,"taskIds":requested}))
    }

    // Local results can be complete in the native task before a receipt exists.
    // Read the exact branch under the processing gate, never a status from RPC.
    fn completed_local_role_attempt(&self, id: &str, user: i64, row: &Value) -> Option<u64> {
        let intent = &row["intent"];
        if !intent["sourceRoute"].is_null() || intent["targetDevice"] != self.device_id {
            return None;
        }
        let attempt = row["attempt"].as_u64().unwrap_or(0);
        let busy = self.is_busy_local_task(id);
        if busy {
            return None;
        }
        // The idle check refreshed this task in native_task_holds_capacity.
        // Reuse that index without another SQLite generation read.
        self.store
            .read_loaded_task(id, |link| {
                (role_attempt(link) == attempt
                    && self
                        .validate_local_role_attempt_binding(link, intent, user)
                        .is_ok()
                    && self.role_execution_status_with_busy(link, true, || busy) == "done")
                    .then_some(attempt)
            })
            .flatten()
    }

    pub(super) async fn flush_local_role_cancellations(&self) -> Result<(), AppIpcError> {
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(settings_error)?;
        let tasks = store
            .pending_local_stand_in_role_cancellations(&self.device_id)
            .map_err(settings_error)?;
        for (id, user, attempt) in tasks {
            match self.stop_role_execution(user, &id, attempt).await {
                Ok(true) => {
                    let link = self.local_task_link(&id);
                    let status = link
                        .as_ref()
                        .and_then(|link| completed_role_attempt_status(link, attempt));
                    store.record_remote_stand_in_role_result(
                        &id,
                        user,
                        attempt,
                        status.unwrap_or("cancelled"),
                        Some("local-stop-confirmed"),
                    )
                }
                Ok(false) => {
                    store.record_remote_stand_in_role_result(&id, user, attempt, "cancelling", None)
                }
                Err(error) => {
                    log_executor_event("Specialist cancellation failed", &[("code", error.code)]);
                    store.record_remote_stand_in_role_result(&id, user, attempt, "cancelling", None)
                }
            }
            .map_err(settings_error)?;
        }
        Ok(())
    }

    async fn stop_role_execution(
        &self,
        user: i64,
        id: &str,
        attempt: u64,
    ) -> Result<bool, AppIpcError> {
        let Some(link) = self.local_task_link(id) else {
            return Ok(true);
        };
        if !owned_role_task(&link, user, &self.device_id)
            || link.runtime_handle["origin"]["type"] != "stand_in_task"
            || !link.runtime_handle["origin"]["roleDelegation"].is_object()
        {
            return Err(denied());
        }
        if role_attempt(&link) > attempt {
            return Err(denied());
        }
        // The wait projection can already be cleared when result settlement failed.
        if role_attempt(&link) == attempt
            && (super::control::connection_events::ci::waiting(&link)
                || link.runtime_handle["standInResult"]["status"] == "waiting_ci")
        {
            self.cancel_role_ci_waits(&link).await?;
        }
        if !self.is_busy_local_task(id)
            && matches!(
                link.status.as_str(),
                "done" | "failed" | "cancelled" | "archived"
            )
        {
            // A settled task may still owe an earlier stop's terminal cleanup.
            // Hold the send gate so no retry starts while it runs, then confirm
            // the task is still settled before reporting the stop.
            let gate = self.task_send_gate(id);
            let _send = gate.lock().await;
            let settled = || {
                !self.is_busy_local_task(id)
                    && self.local_task_link(id).is_some_and(|link| {
                        matches!(
                            link.status.as_str(),
                            "done" | "failed" | "cancelled" | "archived"
                        )
                    })
            };
            if settled() {
                let cleanup_thread_id = self.terminal_cleanup_thread(id);
                let stopped = self
                    .finish_cancelled_turn_terminals(
                        id,
                        cleanup_thread_id.as_deref(),
                        tokio::time::Instant::now() + Duration::from_secs(10),
                    )
                    .await;
                return Ok(stopped && settled());
            }
        }
        let result = self
            .cancel_task_with_stop_policy(
                json!({"taskId":id}),
                Duration::from_secs(10),
                true,
                Some(attempt),
            )
            .await?;
        Ok(result["cleanupPending"] != true && !self.is_busy_local_task(id))
    }

    pub(super) fn check_role_stop_attempt(
        &self,
        id: &str,
        expected: Option<u64>,
    ) -> Result<(), AppIpcError> {
        if let Some(attempt) = expected {
            let link = self
                .store
                .read_loaded_task(id, Clone::clone)
                .ok_or_else(denied)?;
            let owner = link.runtime_handle["origin"]["userId"]
                .as_i64()
                .ok_or_else(denied)?;
            if !owned_role_task(&link, owner, &self.device_id)
                || role_attempt(&link) > attempt
                || attempt
                    .checked_add(1)
                    .is_some_and(|next| self.role_attempt_is_admitted(&link, owner, next))
            {
                return Err(denied());
            }
        }
        Ok(())
    }

    pub(super) async fn accept_remote_role_cancellation(
        &self,
        payload: &Value,
    ) -> Result<Value, AppIpcError> {
        let user = super::runtime_owner::runtime_user(payload)?;
        self.verify_runtime_user(payload).await?;
        let id = required(payload, "taskId")?;
        let intent = &payload["intent"];
        let attempt = payload["attempt"].as_u64().unwrap_or(0);
        let root = validate_remote_intent(intent, id)?;
        let target = intent["targetDevice"].as_str().ok_or_else(denied)?;
        if target != self.device_id && self.cloud_device_id()?.as_str() != target {
            return Err(denied());
        }
        let source = intent["sourceRoute"].as_str().ok_or_else(denied)?;
        let connection = self.require_runtime_connection()?;
        let relay = self
            .open_role_relay(&connection, role_issue_budget(None))
            .await?;
        let verification = relay
            .verify_role_task(
                source,
                json!({"userId":user,"taskId":id,"intent":intent,"attempt":attempt,"cancel":true}),
            )
            .await;
        relay.close().await;
        if verification?["verified"] != true {
            return Err(denied());
        }
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let conversation = intent["roleDelegation"]["ancestors"][0]
            .as_str()
            .ok_or_else(denied)?;
        let gate = self.task_send_gate(&format!("stand-in-processing:{user}"));
        {
            let _guard = gate.lock().await;
            if self.local_task_link(id).is_some_and(|link| {
                !owned_role_task(&link, user, &self.device_id)
                    || !remote_role_intent_matches_link(&link, intent)
                    || role_attempt(&link) > attempt
            }) {
                return Err(denied());
            }
            store
                .reserve_verified_stand_in_role_request(id, user, root, intent, usize::MAX, attempt)
                .map_err(reservation_error)?;
            store
                .mark_inbound_stand_in_role_cancellation(id, user, attempt)
                .map_err(settings_error)?;
            store
                .request_stand_in_role_cancellation(
                    user,
                    &self.device_id,
                    conversation,
                    root,
                    Some(id),
                )
                .map_err(settings_error)?;
        }
        let stopped = self.stop_role_execution(user, id, attempt).await?;
        let dependents = store
            .has_pending_stand_in_role_descendant_cancellations(user, &self.device_id, root, id)
            .map_err(settings_error)?;
        let stopped = stopped && !dependents;
        let completed = if stopped
            && self
                .local_task_link(id)
                .is_some_and(|link| completed_role_attempt_status(&link, attempt).is_some())
        {
            self.remote_role_task_status(payload).await?
        } else {
            Value::Null
        };
        Ok(json!({"taskId":id,"stopped":stopped,"completed":completed,"attempt":attempt}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stopping_a_settled_role_retries_its_pending_terminal_cleanup() {
        use crate::runtime_work::handler::tests::{
            install_native_history, isolated_runtime_work_handler,
        };
        let (mut handler, root) = isolated_runtime_work_handler("role-stop-pending-terminals");
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: "role".into(),
            workspace_path: "/tmp/project".into(),
            runtime: "codex".into(),
            thread_id: Some("thread-1".into()),
            status: "done".into(),
            completed_at: Some(123),
            runtime_handle: json!({
                "origin":{"type":"stand_in_task","userId":7,"deviceId":"device-1",
                    "roleDelegation":{"ancestors":["lead"],"root":"role"}},
                "executionRequest":{"user_id":7,"standInDelegation":{"attempt":0}},
                "pendingTerminalCleanupThreadId":"thread-1"
            }),
            ..Default::default()
        });
        install_native_history(&mut handler, &root, vec![], None);
        let marker = |handler: &RuntimeWorkRpcHandler| {
            handler.local_task_link("role").unwrap().runtime_handle
                ["pendingTerminalCleanupThreadId"]
                .clone()
        };

        // An earlier stop's cleanup failed: a settled task is not stopped yet.
        assert!(!handler.stop_role_execution(7, "role", 0).await.unwrap());
        assert_eq!(marker(&handler), "thread-1");

        fs::write(root.join("thread_backgroundTerminals_clean.json"), "{}").unwrap();
        assert!(handler.stop_role_execution(7, "role", 0).await.unwrap());
        assert!(marker(&handler).is_null());
        // Once cleaned, confirming the stop again does not clean again.
        assert!(handler.stop_role_execution(7, "role", 0).await.unwrap());

        handler
            .codex_app_server
            .request("test/stop", json!({}))
            .await
            .unwrap();
        let requests = fs::read_to_string(root.join("requests.jsonl")).unwrap_or_default();
        let cleans = requests
            .lines()
            .filter(|line| line.contains("thread/backgroundTerminals/clean"))
            .count();
        let _ = fs::remove_dir_all(root);
        assert_eq!(cleans, 2);
    }

    #[tokio::test]
    async fn cancelling_a_completed_local_trigger_stops_only_its_current_attempt() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = {
            let _guard = crate::test_env::lock();
            let _home = super::super::tests::ScalarEnv::set(
                "WEGENT_EXECUTOR_HOME",
                root.path().to_str().unwrap(),
            );
            RuntimeWorkRpcHandler::new("mac", "unused")
        };
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let request = |id: &str| {
            json!({
                "requestId":id,"roleId":id,"sourceDevice":"mac","targetDevice":"mac",
                "sourceTaskId":"lead","message":"initial",
                "roleDelegation":{"ancestors":["lead"],"root":id},
                "issueDelegationGrant":{"userId":7,"rootTaskId":"lead","root":id}
            })
        };
        for id in ["build", "test"] {
            let intent = request(id);
            store
                .reserve_stand_in_role_request(id, 7, id, &intent, 16)
                .unwrap();
            store
                .record_stand_in_role_task_address(id, 7, 0, "mac")
                .unwrap();
            handler.upsert_local_task(RuntimeTaskLink {
                local_task_id: id.into(),
                status: "done".into(),
                completed_at: Some(123),
                runtime_handle: json!({
                    "origin":{"type":"stand_in_task","userId":7,"deviceId":"mac","standInId":id,
                        "sourceTaskId":"lead","roleDelegation":intent["roleDelegation"]},
                    "executionRequest":{"user_id":7,"standInDelegation":{"attempt":0}}
                }),
                ..Default::default()
            });
        }
        let mut target = request("test");
        target["followupRequestId"] = json!("review");
        target["preparedCoordination"] = json!({"scope":{"userId":7,"deviceId":"mac","runtimeTaskId":"lead","humanAssignmentId":"assignment"},
            "triggerTaskId":"build","triggerRoot":"build","triggerAttempt":0});
        store
            .continue_stand_in_role_request("test", 7, "owner", &target, Some(0))
            .unwrap();
        let cancel = || {
            handler.request_role_cancellation(
                json!({"userId":7,"taskId":"lead","root":"build","branchTaskId":"build"}),
            )
        };
        for _ in 0..2 {
            let result = cancel().await.unwrap();
            assert!(store.stand_in_role_request("test", 7).unwrap().unwrap()
                ["pendingPreparedCoordination"]
                .is_null());
            assert_eq!(result["taskIds"], json!([]));
            let saved = store.stand_in_role_request("build", 7).unwrap().unwrap();
            assert!(saved["cancelRequested"].is_null());
            assert!(saved["resultReceipt"].is_null());
            assert!(saved["resultStatus"].is_null());
            assert!(store.issue_role_attempt_stopped(7, "build", 0).unwrap());
        }
        let mut next = request("build");
        next["followupRequestId"] = json!("owner-rework");
        let (row, replayed) = store
            .continue_stand_in_role_request("build", 7, "owner", &next, Some(0))
            .unwrap();
        assert!(!replayed);
        assert_eq!(row["attempt"], 1);
        // The native link is still on attempt zero. It must not protect the new turn.
        assert!(!store.issue_role_attempt_stopped(7, "build", 1).unwrap());
        assert_eq!(cancel().await.unwrap()["taskIds"], json!(["build"]));
    }
}
