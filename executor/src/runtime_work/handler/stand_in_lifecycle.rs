//! Stop intake before cancelling every identity conversation and delegated task.
use super::*;
use super::{
    personal_stand_in::{cloud_account_primary_device, cloud_account_role},
    stand_in::settings_error,
};

use crate::runtime_work::store::assistant_task_owner;

#[cfg(test)]
pub(super) fn fixture_execution_placement_relay(
    handler: &RuntimeWorkRpcHandler,
    backend: String,
    user: i64,
    device: &'static str,
    roles: &'static [&'static str],
    recorded: bool,
) -> Arc<wegent_execution_contracts::ipc::DeviceRoleRelay> {
    let relay: Arc<wegent_execution_contracts::ipc::DeviceRoleRelay> =
        Arc::new(move |request, _| {
            assert_eq!(request["method"], "runtime.stand_in.execution_placement");
            assert_eq!(request["device_id"], device);
            assert_eq!(request["params"]["userId"], user);
            assert!(roles.contains(&request["params"]["roleId"].as_str().unwrap()));
            Box::pin(async move {
                Ok(json!({"id":request["id"],"ok":true,"result":{"recorded":recorded}}))
            })
        });
    *handler.device_role_relay.lock().unwrap() =
        Some(crate::runtime_work::reader::DeviceRoleConnection {
            backend,
            relay: Arc::downgrade(&relay),
        });
    relay
}

#[derive(Default)]
pub(super) struct ExecutionPlacements {
    scope: Option<(String, i64, String)>,
    roles: std::collections::BTreeSet<String>,
}

pub(super) fn stand_in_owner(origin: &Value) -> Option<i64> {
    assistant_task_owner(origin).map(|(user, _)| user)
}

impl RuntimeWorkRpcHandler {
    fn stand_in_binding_instance(&self) -> Option<&str> {
        (std::env::var("WEWORK_DEVELOPMENT_ISOLATED").as_deref() == Ok("1"))
            .then_some(self.device_id.as_str())
    }

    pub(super) fn stand_in_binding(&self, payload: Value) -> Result<Value, AppIpcError> {
        let operation = payload["operation"].as_str().unwrap_or("get");
        LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(settings_error)?
            .stand_in_binding(
                self.stand_in_binding_instance(),
                operation,
                payload["version"].as_i64().unwrap_or(-1),
                payload["target"].clone(),
            )
            .map_err(settings_error)
    }

    pub(super) fn validate_stand_in_lifecycle(
        &self,
        request: &ExecutionRequest,
        task_id: &str,
    ) -> Result<(), AppIpcError> {
        let Some((user, role)) = self.assistant_turn_owner(request, task_id) else {
            return Ok(());
        };
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        Self::check_assistant_role_fence(&store, user, &role)?;
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        if settings["lifecycle"]["status"].is_null() {
            Ok(())
        } else {
            Err(AppIpcError::new(
                "stand_in_stopped",
                "The entire stand-in is stopped; bind it again before starting work",
            ))
        }
    }

    fn assistant_turn_owner(
        &self,
        request: &ExecutionRequest,
        task_id: &str,
    ) -> Option<(i64, String)> {
        let project = |origin: &Value| {
            assistant_task_owner(origin).map(|(user, role)| (user, role.to_owned()))
        };
        self.store
            .read_loaded_task(task_id, |task| project(&task.runtime_handle["origin"]))
            .flatten()
            .or_else(|| request.extra.get("origin").and_then(project))
    }

    fn assistant_placement_connection_matches(
        &self,
        connection: &ConnectionConfig,
    ) -> Result<bool, AppIpcError> {
        // Runtime credentials can renew on the same registered connection.
        // Placement uses the device relay or the account auth token.
        Ok(self.backend_connection_snapshot()?.is_some_and(|current| {
            current.backend_url == connection.backend_url
                && current.socket_url == connection.socket_url
                && current.auth_token == connection.auth_token
                && current.authenticated_user_id == connection.authenticated_user_id
                && current.authenticated_user_name == connection.authenticated_user_name
        }))
    }

    pub(super) async fn record_assistant_execution_placement(
        &self,
        request: &ExecutionRequest,
        task_id: &str,
    ) -> Result<(), AppIpcError> {
        let Some((user, role)) = self.assistant_turn_owner(request, task_id) else {
            return Ok(());
        };
        let Some(connection) = self
            .backend_connection_snapshot()?
            .filter(|connection| user > 0 && connection.authenticated_user_id == Some(user))
        else {
            return Ok(());
        };
        let relay = self
            .device_role_relay
            .lock()
            .expect("device role relay lock")
            .clone()
            .filter(|relay| {
                relay.backend == connection.backend_url && relay.relay.strong_count() > 0
            });
        let (device, relay) = match (self.cloud_device_id(), relay) {
            (Ok(device), Some(relay)) => (device, relay),
            (device, _) => {
                return self
                    .verify_assistant_placement_before_device_registration(
                        &connection,
                        &role,
                        device.ok().as_deref(),
                    )
                    .await;
            }
        };
        let scope = (connection.backend_url.clone(), user, device.clone());
        {
            let mut cache = self.assistant_execution_placements.lock().unwrap();
            if cache.scope.as_ref() != Some(&scope) {
                cache.scope = Some(scope.clone());
                cache.roles.clear();
            } else if cache.roles.contains(&role) {
                return Ok(());
            }
        }
        let budget =
            crate::workbench_control::read_budget::ReadBudget::new(Duration::from_secs(10));
        let placement = crate::runtime_work::reader::RuntimeReader::on_device(relay, budget)
            .record_assistant_placement(&device, user, &role)
            .await?;
        let recorded = placement["recorded"].as_bool().ok_or_else(|| {
            AppIpcError::new(
                "cloud_response_invalid",
                "Assistant placement receipt is missing",
            )
        })?;
        if !self.assistant_placement_connection_matches(&connection)?
            || self.cloud_device_id()? != device
        {
            return Err(AppIpcError::new(
                "permission_denied",
                "Assistant execution account or device changed",
            ));
        }
        // Local-only roles may be imported later and need to be registered at that point.
        if recorded {
            let mut cache = self.assistant_execution_placements.lock().unwrap();
            if cache.scope.as_ref() == Some(&scope) {
                cache.roles.insert(role);
            }
        }
        Ok(())
    }

    async fn verify_assistant_placement_before_device_registration(
        &self,
        connection: &ConnectionConfig,
        role: &str,
        device: Option<&str>,
    ) -> Result<(), AppIpcError> {
        let account = Self::cloud_assistant_account_on(connection, true).await?;
        if !self.assistant_placement_connection_matches(connection)? {
            return Err(AppIpcError::new(
                "permission_denied",
                "Assistant execution account changed",
            ));
        }
        let Some(account) = account else {
            return Ok(());
        };
        let definition = cloud_account_role(&account, role);
        if definition.is_some_and(|definition| definition["stopped"] == true)
            || account["retiredRoleIds"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|id| id == role))
        {
            return Err(AppIpcError::new(
                "stand_in_role_stopped",
                "This assistant is stopped",
            ));
        }
        let Some(definition) = definition else {
            return Ok(());
        };
        let runs_here = |id: &str| id == self.device_id || device == Some(id);
        let assigned = definition["bot"]["spec"]["execution_policy"]["environment_id"]
            .as_str()
            .or_else(|| cloud_account_primary_device(&account));
        let recorded = definition["executionDeviceHistory"]
            .as_array()
            .is_some_and(|history| history.iter().filter_map(Value::as_str).any(runs_here));
        if assigned.is_some_and(runs_here) || recorded {
            return Ok(());
        }
        Err(AppIpcError::new(
            "cloud_unavailable",
            "Wait for this Runtime to register its assistant execution device",
        ))
    }

    pub(super) fn validate_assistant_role_lifecycle(
        &self,
        request: &ExecutionRequest,
        task_id: &str,
    ) -> Result<(), AppIpcError> {
        let Some((user, role)) = self.assistant_turn_owner(request, task_id) else {
            return Ok(());
        };
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        Self::check_assistant_role_fence(&store, user, &role)
    }

    fn check_assistant_role_fence(
        store: &LocalTaskStore,
        user: i64,
        role: &str,
    ) -> Result<(), AppIpcError> {
        if store
            .assistant_is_stopped(user, role)
            .map_err(settings_error)?
        {
            return Err(AppIpcError::new(
                "stand_in_role_stopped",
                "This assistant is stopped",
            ));
        }
        Ok(())
    }

    pub(super) async fn personal_stand_in_lifecycle(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        self.personal_stand_in_lifecycle_with_timeout(payload, Duration::from_secs(10))
            .await
    }

    async fn personal_stand_in_lifecycle_with_timeout(
        &self,
        payload: Value,
        stop_timeout: Duration,
    ) -> Result<Value, AppIpcError> {
        let user = super::runtime_owner::runtime_user(&payload)?;
        let requested_operation = payload["operation"].as_str().unwrap_or_default();
        if matches!(requested_operation, "stopAssistant" | "startAssistant") {
            return self
                .change_assistant_lifecycle(payload, user, stop_timeout)
                .await;
        }
        let (operation, expected_version) = match requested_operation {
            // A separate operation makes older Executors reject a conditional
            // stop rather than ignore its version and stop a newer instance.
            "stopIfVersion" | "startIfVersion" => (
                if requested_operation == "stopIfVersion" { "stop" } else { "start" },
                Some(
                    payload["expectedVersion"]
                        .as_i64()
                        .filter(|version| *version >= 0)
                        .ok_or_else(|| {
                            AppIpcError::new(
                                "bad_request",
                                "expectedVersion must be a nonnegative integer for a conditional lifecycle operation",
                            )
                        })?,
                ),
            ),
            "start" | "stop" if payload.get("expectedVersion").is_none() => {
                (requested_operation, None)
            }
            _ => {
                return Err(AppIpcError::new(
                    "bad_request",
                    "Unknown or invalid lifecycle operation",
                ));
            }
        };
        let lifecycle = self.task_send_gate(&format!("stand-in-lifecycle:{user}"));
        let _lifecycle = lifecycle.lock().await;
        let processing = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let _processing = processing.lock().await;
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let tasks = {
            let _guard = self
                .stand_in_lifecycle_gate
                .lock()
                .expect("stand-in lifecycle gate poisoned");
            let settings = store
                .transition_personal_stand_in_with_version(
                    user,
                    &self.device_id,
                    operation,
                    expected_version,
                    self.stand_in_binding_instance(),
                )
                .map_err(settings_error)?;
            if operation == "start" || settings["lifecycle"]["status"] == "stopped" {
                return Ok(settings);
            }
            let tasks = self
                .store
                .list_task_summaries(true)
                .into_iter()
                .filter(|link| stand_in_owner(&link.runtime_handle["origin"]) == Some(user))
                .filter(|link| {
                    self.is_busy_local_task(&link.local_task_id)
                        || matches!(link.status.as_str(), "active" | "running" | "pending")
                })
                .map(|link| link.local_task_id)
                .collect::<Vec<_>>();
            let settings = store
                .remember_stand_in_stop_tasks(user, &self.device_id, &tasks)
                .map_err(settings_error)?;
            settings["lifecycle"]["tasks"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|task| task.as_str().map(str::to_owned))
                .collect::<Vec<_>>()
        };
        // A cancelled tool may need the processing gate to finish cleanup. The
        // durable stopping state already rejects intake, edits and new turns.
        drop(_processing);
        self.cancel_assistant_tasks(tasks, stop_timeout).await?;
        store
            .transition_personal_stand_in(user, &self.device_id, "stopped")
            .map_err(settings_error)
    }

    async fn change_assistant_lifecycle(
        &self,
        payload: Value,
        user: i64,
        stop_timeout: Duration,
    ) -> Result<Value, AppIpcError> {
        let role = payload["roleId"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 64)
            .ok_or_else(|| AppIpcError::new("bad_request", "Assistant ID is required"))?;
        let revision = payload["accountRevision"].as_str().ok_or_else(|| {
            AppIpcError::new("bad_request", "Assistant account revision is required")
        })?;
        let stopping = payload["operation"] == "stopAssistant";
        let lifecycle = self.task_send_gate(&format!("stand-in-lifecycle:{user}"));
        let _lifecycle = lifecycle.lock().await;
        let connection = self.require_runtime_connection()?;
        if self.connected_runtime_user(&connection).await? != user {
            return Err(super::stand_in_role_delegation::denied());
        }
        let account = Self::cloud_assistant_account_on(&connection, false)
            .await?
            .ok_or_else(|| AppIpcError::new("not_found", "Assistant account is unavailable"))?;
        if self.backend_connection_snapshot()?.as_ref() != Some(&connection) {
            return Err(super::stand_in_role_delegation::denied());
        }
        let definition = account["definitions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|definition| definition["roleId"] == role);
        if account["revision"] != revision
            || !definition.is_some_and(|definition| {
                if stopping {
                    definition["stopped"] == true
                } else {
                    definition["startPending"] == true
                }
            })
        {
            return Err(AppIpcError::new(
                "version_conflict",
                "Assistant lifecycle changed",
            ));
        }
        let processing = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let _processing = processing.lock().await;
        let queue = self.turn_queue_operation.lock().await;
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let tasks = {
            let _guard = self
                .stand_in_lifecycle_gate
                .lock()
                .expect("stand-in lifecycle gate poisoned");
            store
                .set_assistant_stopped(user, role, stopping)
                .map_err(settings_error)?;
            if !stopping {
                return Ok(json!({"roleId":role,"stopped":false}));
            }
            self.store
                .active_assistant_tasks(user, role)
                .map_err(|message| AppIpcError::new("stand_in_stop_incomplete", message))?
        };
        drop(queue);
        drop(_processing);
        self.cancel_assistant_tasks(tasks, stop_timeout).await?;
        Ok(json!({"roleId":role,"stopped":true}))
    }

    async fn cancel_assistant_tasks(
        &self,
        tasks: Vec<String>,
        stop_timeout: Duration,
    ) -> Result<(), AppIpcError> {
        // Cancellation uses the normal Runtime path, including queued turns and approvals.
        let results = stream::iter(tasks.into_iter().map(|task| async move {
            let result = self
                .cancel_task_with_stop_policy(json!({"taskId":task}), stop_timeout, true, None)
                .await;
            (task, result)
        }))
        .buffer_unordered(8)
        .collect::<Vec<_>>()
        .await;
        for (task, result) in results {
            let result = result?;
            if result["cleanupPending"] == true || self.is_busy_local_task(&task) {
                return Err(AppIpcError::new(
                    "stand_in_stop_incomplete",
                    "Task cancellation is not complete; retry stopping before rebinding",
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(root: &Path) -> (RuntimeWorkRpcHandler, LocalTaskStore) {
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.task_store_path = Arc::new(root.join("tasks.sqlite"));
        handler.store = RuntimeWorkStore::new(root.join("runtime.json"));
        handler.turn_queue_path = Arc::new(root.join("turn-queue.json"));
        handler.turn_scheduler.lock().unwrap().queued_turns.clear();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        (handler, store)
    }

    fn placement_request() -> ExecutionRequest {
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "origin".into(),
            json!({"type":"stand_in_identity","userId":7,"standInId":"solo"}),
        );
        request
    }

    #[test]
    fn assistant_execution_placement_accepts_credential_renewal_during_relay() {
        crate::test_env::run_with_executor_home(async {
            let connection = ConnectionConfig {
                backend_url: "http://backend.test".into(),
                socket_url: "http://socket.test".into(),
                auth_token: "account-test".into(),
                authenticated_user_id: Some(7),
                runtime_auth_token: "runtime-test".into(),
                ..Default::default()
            };
            for (current, device, allowed) in [
                (
                    ConnectionConfig {
                        runtime_auth_token: "renewed-test".into(),
                        ..connection.clone()
                    },
                    "device-7",
                    true,
                ),
                (
                    ConnectionConfig {
                        authenticated_user_id: Some(8),
                        ..connection.clone()
                    },
                    "device-7",
                    false,
                ),
                (
                    ConnectionConfig {
                        auth_token: "other-test".into(),
                        ..connection.clone()
                    },
                    "device-7",
                    false,
                ),
                (connection.clone(), "device-8", false),
            ] {
                let root = tempfile::tempdir().unwrap();
                let (mut handler, _) = fixture(root.path());
                handler.backend_connection = Arc::new(Mutex::new(Some(connection.clone())));
                let route = Arc::new(Mutex::new(Some("device-7".into())));
                handler.backend_device_route = Some(route.clone());
                let entered = Arc::new(tokio::sync::Notify::new());
                let release = Arc::new(tokio::sync::Notify::new());
                let relay: Arc<wegent_execution_contracts::ipc::DeviceRoleRelay> = Arc::new({
                    let entered = entered.clone();
                    let release = release.clone();
                    move |request, _| {
                        let entered = entered.clone();
                        let release = release.clone();
                        Box::pin(async move {
                            assert_eq!(request["method"], "runtime.stand_in.execution_placement");
                            assert_eq!(request["device_id"], "device-7");
                            assert_eq!(request["params"], json!({"userId":7,"roleId":"solo"}));
                            entered.notify_one();
                            release.notified().await;
                            Ok(json!({"id":request["id"],"ok":true,"result":{"recorded":true}}))
                        })
                    }
                });
                *handler.device_role_relay.lock().unwrap() =
                    Some(crate::runtime_work::reader::DeviceRoleConnection {
                        backend: connection.backend_url.clone(),
                        relay: Arc::downgrade(&relay),
                    });
                let request = placement_request();
                let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
                    tokio::join!(
                        handler.record_assistant_execution_placement(&request, "new-task"),
                        async {
                            entered.notified().await;
                            *handler.backend_connection.lock().unwrap() = Some(current);
                            *route.lock().unwrap() = Some(device.into());
                            release.notify_one();
                        }
                    )
                })
                .await
                .unwrap();
                if allowed {
                    result.unwrap();
                } else {
                    assert_eq!(result.unwrap_err().code, "permission_denied");
                }
            }
        });
    }

    #[test]
    fn assistant_execution_placement_accepts_credential_renewal_before_registration() {
        crate::test_env::run_with_executor_home(async {
            let root = tempfile::tempdir().unwrap();
            let (mut handler, _) = fixture(root.path());
            handler.backend_device_route = Some(Arc::new(Mutex::new(None)));
            let entered = Arc::new(tokio::sync::Notify::new());
            let release = Arc::new(tokio::sync::Notify::new());
            let router = axum::Router::new().route(
                "/api/v1/personal-assistant",
                axum::routing::get({
                    let entered = entered.clone();
                    let release = release.clone();
                    move |headers: axum::http::HeaderMap| async move {
                        assert_eq!(headers["authorization"], "Bearer account-test");
                        entered.notify_one();
                        release.notified().await;
                        axum::Json(json!({"assistant":{"definitions":[{
                            "roleId":"solo",
                            "bot":{"spec":{"execution_policy":{"environment_id":"mac"}}}
                        }]}}))
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let connection = ConnectionConfig {
                backend_url: format!("http://{}", listener.local_addr().unwrap()),
                auth_token: "account-test".into(),
                authenticated_user_id: Some(7),
                runtime_auth_token: "runtime-test".into(),
                ..Default::default()
            };
            handler.backend_connection = Arc::new(Mutex::new(Some(connection.clone())));
            let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let request = placement_request();
            let result = tokio::time::timeout(Duration::from_secs(5), async {
                let (result, ()) = tokio::join!(
                    handler.record_assistant_execution_placement(&request, "new-task"),
                    async {
                        entered.notified().await;
                        handler
                            .backend_connection
                            .lock()
                            .unwrap()
                            .as_mut()
                            .unwrap()
                            .runtime_auth_token = "renewed-test".into();
                        release.notify_one();
                    }
                );
                result
            })
            .await;
            server.abort();
            assert!(result.unwrap().is_ok());
        });
    }

    #[tokio::test]
    async fn whole_profile_stop_cancels_primary_roles_and_workers_but_not_other_work() {
        let root = tempfile::tempdir().unwrap();
        let (handler, store) = fixture(root.path());
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"] = json!([crate::test_env::stand_in_role("mac")]);
        settings["roles"][0]["enabled"] = json!(true);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        let origins = [
            ("primary", json!({"type":"stand_in_identity","userId":7})),
            (
                "role",
                json!({"type":"stand_in_identity","userId":7,"standInId":"default"}),
            ),
            (
                "worker",
                json!({"type":"stand_in_task","initiatedBy":"stand_in","userId":7}),
            ),
            (
                "other-account",
                json!({"type":"stand_in_identity","userId":8}),
            ),
            ("ordinary", json!({"type":"personal","userId":7})),
        ];
        let mut acknowledgements = Vec::new();
        let mut unrelated = Vec::new();
        for (id, origin) in origins {
            handler.upsert_local_task(RuntimeTaskLink {
                local_task_id: id.into(),
                runtime: "claudecode".into(),
                status: "active".into(),
                runtime_handle: json!({"origin":origin}),
                ..Default::default()
            });
            let (cancel, cancelled) = oneshot::channel();
            let (stopped, stop) = oneshot::channel();
            handler.start_local_task_execution(id.into(), cancel, stop);
            if matches!(id, "ordinary" | "other-account") {
                unrelated.push((id, cancelled, stopped));
            } else {
                let processing = handler.task_send_gate("stand-in-processing:7");
                acknowledgements.push(tokio::spawn(async move {
                    cancelled.await.unwrap();
                    let _cleanup = processing.lock().await;
                    stopped.send(()).unwrap();
                }));
            }
        }
        let result = handler
            .personal_stand_in_lifecycle(json!({"userId":7,"operation":"stop"}))
            .await
            .unwrap();
        assert_eq!(result["lifecycle"]["status"], "stopped");
        assert_eq!(result["primary"]["enabled"], false);
        assert_eq!(result["roles"][0]["enabled"], false);
        for id in ["primary", "role", "worker"] {
            assert!(!handler.is_busy_local_task(id));
        }
        for (id, mut cancelled, _) in unrelated {
            assert!(handler.is_busy_local_task(id));
            assert!(matches!(
                cancelled.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ));
        }
        for acknowledgement in acknowledgements {
            acknowledgement.await.unwrap();
        }
    }

    #[test]
    fn stopped_profiles_reject_direct_and_replayed_turns_without_blocking_ordinary_work() {
        let root = tempfile::tempdir().unwrap();
        let (handler, store) = fixture(root.path());
        store
            .transition_personal_stand_in(7, "mac", "stop")
            .unwrap();
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "origin".into(),
            json!({"type":"stand_in_identity","userId":7}),
        );
        assert_eq!(
            handler
                .validate_stand_in_lifecycle(&request, "identity")
                .unwrap_err()
                .code,
            "stand_in_stopped"
        );
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: "worker".into(),
            runtime_handle: json!({"origin":{"initiatedBy":"stand_in","userId":7}}),
            ..Default::default()
        });
        let plain = ExecutionRequest::default();
        assert!(handler
            .validate_stand_in_lifecycle(&plain, "worker")
            .is_err());
        assert!(handler
            .validate_stand_in_lifecycle(&plain, "ordinary")
            .is_ok());
    }

    #[tokio::test]
    async fn stop_cancels_all_queued_followups_and_the_active_turn_of_the_same_task() {
        let root = tempfile::tempdir().unwrap();
        let (handler, _) = fixture(root.path());
        let origin = json!({"initiatedBy":"stand_in","userId":7,"type":"stand_in_task"});
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: "worker".into(),
            runtime: "claudecode".into(),
            status: "active".into(),
            runtime_handle: json!({"origin":origin}),
            ..Default::default()
        });
        for _ in 0..2 {
            let mut request = ExecutionRequest::default();
            request.extra.insert("origin".into(), origin.clone());
            handler
                .turn_scheduler
                .lock()
                .unwrap()
                .queued_turns
                .push_back(SpawnTurnRequest::new(
                    "worker".into(),
                    "claudecode".into(),
                    request,
                ));
        }
        let (cancel, cancelled) = oneshot::channel();
        let (stopped, stop) = oneshot::channel();
        handler.start_local_task_execution("worker".into(), cancel, stop);
        let acknowledgement = tokio::spawn(async move {
            cancelled.await.unwrap();
            stopped.send(()).unwrap();
        });
        handler
            .personal_stand_in_lifecycle(json!({"userId":7,"operation":"stop"}))
            .await
            .unwrap();
        acknowledgement.await.unwrap();
        assert!(!handler.is_busy_local_task("worker"));
        assert!(handler
            .turn_scheduler
            .lock()
            .unwrap()
            .queued_turns
            .is_empty());
        assert!(
            super::super::turns::read_runtime_turn_queue(&handler.turn_queue_path)
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn stopping_is_idempotent_and_does_not_erase_configuration() {
        let root = tempfile::tempdir().unwrap();
        let (handler, store) = fixture(root.path());
        let first = handler
            .personal_stand_in_lifecycle(json!({"userId":7,"operation":"stop"}))
            .await
            .unwrap();
        let second = handler
            .personal_stand_in_lifecycle(json!({"userId":7,"operation":"stop"}))
            .await
            .unwrap();
        assert_eq!(first, second);
        let mut forged = second.clone();
        forged.as_object_mut().unwrap().remove("lifecycle");
        forged["primary"]["enabled"] = json!(true);
        assert!(store.save_personal_stand_in(7, "mac", forged).is_err());
        assert!(handler
            .personal_stand_in_lifecycle(json!({"userId":7,"operation":"start"}))
            .await
            .unwrap()["lifecycle"]
            .is_null());
    }

    #[tokio::test]
    async fn stale_stop_version_cannot_stop_restarted_assistant() {
        let root = tempfile::tempdir().unwrap();
        let (handler, store) = fixture(root.path());
        let initial = store.personal_stand_in(7, "mac").unwrap();
        let stop =
            json!({"userId":7,"operation":"stopIfVersion","expectedVersion":initial["version"]});
        let stopped = handler
            .personal_stand_in_lifecycle(stop.clone())
            .await
            .unwrap();
        assert_eq!(stopped["lifecycle"]["status"], "stopped");
        assert_eq!(
            handler.personal_stand_in_lifecycle(json!({"userId":7,"operation":"startIfVersion","expectedVersion":initial["version"]}))
                .await.unwrap_err().code,
            "version_conflict"
        );
        assert_eq!(store.personal_stand_in(7, "mac").unwrap(), stopped);
        let start =
            json!({"userId":7,"operation":"startIfVersion","expectedVersion":stopped["version"]});
        let target = json!({"userId":7,"deviceId":"mac"});
        let marked = handler
            .stand_in_binding(json!({"operation":"markStoppingWithGeneration","target":target}))
            .unwrap();
        assert_eq!(
            handler
                .personal_stand_in_lifecycle(start.clone())
                .await
                .unwrap_err()
                .code,
            "version_conflict"
        );
        assert_eq!(store.personal_stand_in(7, "mac").unwrap(), stopped);
        handler
            .stand_in_binding(json!({
                "operation":"clearStoppingIfGeneration", "target":target,
                "version":marked["stoppingTargetGenerations"]["7:mac"],
            }))
            .unwrap();
        let restarted = handler.personal_stand_in_lifecycle(start).await.unwrap();
        assert!(restarted["lifecycle"].is_null());
        assert_eq!(
            handler
                .personal_stand_in_lifecycle(stop)
                .await
                .unwrap_err()
                .code,
            "version_conflict"
        );
        for payload in [
            json!({"userId":7,"operation":"stopIfVersion"}),
            json!({"userId":7,"operation":"stopIfVersion","expectedVersion":-1}),
            json!({"userId":7,"operation":"stopIfVersion","expectedVersion":"1"}),
            json!({"userId":7,"operation":"startIfVersion"}),
            json!({"userId":7,"operation":"stop","expectedVersion":0}),
            json!({"userId":7,"operation":"start","expectedVersion":0}),
        ] {
            assert_eq!(
                handler
                    .personal_stand_in_lifecycle(payload)
                    .await
                    .unwrap_err()
                    .code,
                "bad_request"
            );
        }
        assert_eq!(store.personal_stand_in(7, "mac").unwrap(), restarted);
    }

    #[tokio::test]
    async fn cancellation_timeout_keeps_the_real_execution_locked_until_acknowledged() {
        let root = tempfile::tempdir().unwrap();
        let (handler, store) = fixture(root.path());
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: "worker".into(),
            runtime: "claudecode".into(),
            status: "active".into(),
            runtime_handle: json!({"origin":{"initiatedBy":"stand_in","userId":7}}),
            ..Default::default()
        });
        let (cancel, cancelled) = oneshot::channel();
        let (stopped, stop) = oneshot::channel();
        handler.start_local_task_execution("worker".into(), cancel, stop);
        let payload = json!({"userId":7,"operation":"stop"});
        let error = handler
            .personal_stand_in_lifecycle_with_timeout(payload.clone(), Duration::from_millis(20))
            .await
            .unwrap_err();
        assert_eq!(error.code, "stand_in_stop_incomplete");
        assert!(handler.is_active_local_task("worker"));
        cancelled.await.unwrap();
        let settings = store.personal_stand_in(7, "mac").unwrap();
        assert_eq!(settings["lifecycle"]["status"], "stopping");
        assert_eq!(settings["lifecycle"]["tasks"], json!(["worker"]));
        assert!(store
            .transition_personal_stand_in(7, "mac", "start")
            .is_err());
        stopped.send(()).unwrap();
        let result = handler
            .personal_stand_in_lifecycle_with_timeout(payload, Duration::from_millis(20))
            .await
            .unwrap();
        assert_eq!(result["lifecycle"]["status"], "stopped");
        assert!(!handler.is_active_local_task("worker"));
    }
}
