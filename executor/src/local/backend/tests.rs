// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[path = "tests/runtime_event_replay.rs"]
mod runtime_event_replay;
use crate::config::device::UpdateConfig;
use axum::{
    extract::ws::{Message, WebSocket, WebSocketUpgrade},
    routing::get,
    Router,
};
use std::{
    ffi::OsString,
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering as AtomicOrdering},
        Mutex as TestMutex, MutexGuard,
    },
    time::Duration,
};

#[derive(Clone, Default)]
struct RuntimeWorkPollTransport {
    pull_calls: Arc<AtomicUsize>,
    accepted_tasks: Arc<AtomicUsize>,
    fail_first_pull: Arc<AtomicBool>,
    cleanup_enabled: Arc<AtomicBool>,
    claimed_cleanups: Arc<AtomicUsize>,
    accepted_cleanups: Arc<AtomicUsize>,
    disconnect_calls: Arc<AtomicUsize>,
    close_handler: Arc<TestMutex<Option<ConnectionClosedHandler>>>,
    close_during_registration: Arc<AtomicBool>,
    register_ack: Arc<TestMutex<Option<Value>>>,
    heartbeat_replies: Arc<TestMutex<std::collections::VecDeque<Value>>>,
    heartbeat_calls: Arc<AtomicUsize>,
    heartbeat_observer: Option<tokio::sync::mpsc::UnboundedSender<(Duration, Value)>>,
}

impl LocalBackendTransport for RuntimeWorkPollTransport {
    fn connect<'a>(&'a self, _config: &'a LocalBackendConfig) -> TransportFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }

    fn disconnect<'a>(&'a self) -> TransportFuture<'a, ()> {
        Box::pin(async move {
            self.disconnect_calls.fetch_add(1, AtomicOrdering::AcqRel);
            Ok(())
        })
    }

    fn call<'a>(
        &'a self,
        event: &'a str,
        payload: Value,
        timeout: Duration,
    ) -> TransportFuture<'a, Value> {
        Box::pin(async move {
            match event {
                "device:register" => {
                    if self
                        .close_during_registration
                        .swap(false, AtomicOrdering::AcqRel)
                    {
                        let on_close = self.close_handler.lock().unwrap().clone().unwrap();
                        on_close();
                    }
                    Ok(self
                        .register_ack
                        .lock()
                        .unwrap()
                        .clone()
                        .unwrap_or_else(|| json!({"success": true})))
                }
                "device:heartbeat" => {
                    self.heartbeat_calls.fetch_add(1, AtomicOrdering::AcqRel);
                    if let Some(observer) = &self.heartbeat_observer {
                        let _ = observer.send((timeout, payload));
                    }
                    let reply = self.heartbeat_replies.lock().unwrap().pop_front();
                    match reply {
                        Some(reply) => Ok(reply),
                        None => std::future::pending().await,
                    }
                }
                "runtime.tasks.pull" => {
                    assert!(payload["runner_catalog"]["models"].is_array());
                    let pull_index = self.pull_calls.fetch_add(1, AtomicOrdering::AcqRel);
                    if pull_index == 0 && self.fail_first_pull.swap(false, AtomicOrdering::AcqRel) {
                        return Err("first queued execution failed preflight".to_owned());
                    }
                    let task = if pull_index == 1 {
                        json!({
                            "execution_id": "execution-1",
                            "runtime_task_id": "runtime-task-1",
                            "payload": {"execution_id": "execution-1"},
                        })
                    } else {
                        Value::Null
                    };
                    let workspace_cleanup_intents =
                        if pull_index == 0 && self.cleanup_enabled.load(AtomicOrdering::Acquire) {
                            json!([{
                                "intent_id": "cleanup-1",
                                "issue_id": "issue-1",
                                "issue_version": 3,
                                "action": "release",
                                "runtime_task_ids": ["runtime-task-1"],
                            }])
                        } else {
                            json!([])
                        };
                    Ok(json!({
                        "success": true,
                        "task": task,
                        "workspace_cleanup_intents": workspace_cleanup_intents,
                    }))
                }
                "runtime.tasks.accept" => {
                    self.accepted_tasks.fetch_add(1, AtomicOrdering::AcqRel);
                    Ok(json!({"success": true}))
                }
                "runtime.workspace_cleanup.claim" => {
                    self.claimed_cleanups.fetch_add(1, AtomicOrdering::AcqRel);
                    Ok(json!({"success": true}))
                }
                "runtime.workspace_cleanup.accept" => {
                    self.accepted_cleanups.fetch_add(1, AtomicOrdering::AcqRel);
                    Ok(json!({"success": true}))
                }
                _ => Err(format!("unexpected transport call: {event}")),
            }
        })
    }

    fn emit<'a>(&'a self, _event: &'a str, _payload: Value) -> TransportFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }

    fn on(&self, _event: &str, _handler: EventHandler) {}

    fn on_close(&self, handler: ConnectionClosedHandler) {
        *self.close_handler.lock().unwrap() = Some(handler);
    }
}

struct BlockingCapacityRuntimeWorkHandler {
    capacity_calls: AtomicUsize,
    create_calls: AtomicUsize,
    first_capacity_started: Notify,
    release_first_capacity: Notify,
}

impl BlockingCapacityRuntimeWorkHandler {
    fn new() -> Self {
        Self {
            capacity_calls: AtomicUsize::new(0),
            create_calls: AtomicUsize::new(0),
            first_capacity_started: Notify::new(),
            release_first_capacity: Notify::new(),
        }
    }
}

impl RuntimeWorkHandler for BlockingCapacityRuntimeWorkHandler {
    fn handle_runtime_rpc<'a>(
        &'a self,
        data: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            match data.get("method").and_then(Value::as_str) {
                Some("runtime.runner.catalog") => Ok(json!({"models": []})),
                Some("runtime.capacity.get") => {
                    let call_index = self.capacity_calls.fetch_add(1, AtomicOrdering::AcqRel);
                    if call_index == 0 {
                        self.first_capacity_started.notify_one();
                        self.release_first_capacity.notified().await;
                    }
                    Ok(
                        json!({"limit": 1, "active": 1, "queued": 5, "categories": {"agent": {"limit": 1, "active": 0, "queued": 0}}}),
                    )
                }
                Some("runtime.tasks.create") => {
                    self.create_calls.fetch_add(1, AtomicOrdering::AcqRel);
                    Ok(json!({"success": true}))
                }
                method => Err(AppIpcError::new(
                    "unexpected_method",
                    format!("unexpected runtime method: {method:?}"),
                )),
            }
        })
    }
}

fn env_lock() -> MutexGuard<'static, ()> {
    crate::test_env::lock()
}

fn restore_env(key: &str, value: Option<OsString>) {
    if let Some(value) = value {
        env::set_var(key, value);
    } else {
        env::remove_var(key);
    }
}

fn backend_config(device_id: &str) -> LocalBackendConfig {
    LocalBackendConfig {
        authenticated_user_id: None,
        backend_url: "https://backend.example.com".to_string(),
        socket_url: "wss://socket.example.com".to_string(),
        auth_token: "token".to_string(),
        runtime_auth_token: "runtime-token".to_string(),
        device_id: device_id.to_string(),
        runtime_instance_id: "runtime-1".to_string(),
        device_name: "Cloud Device".to_string(),
        device_type: "remote".to_string(),
        app_device_id: String::new(),
        bind_shell: "claudecode".to_string(),
        executor_version: "1.0.0".to_string(),
        client_ip: "127.0.0.1".to_string(),
        runtime_transfer_host: "127.0.0.1".to_string(),
        heartbeat_interval: Duration::from_secs(30),
        heartbeat_timeout: Duration::from_secs(10),
        runtime_work_poll_interval: Duration::from_secs(5),
        registration_timeout: Duration::from_secs(10),
        reconnect_delay: Duration::from_secs(1),
        reconnect_delay_max: Duration::from_secs(30),
        configured_capabilities: Vec::new(),
        local_workspace_root: PathBuf::from("/tmp/workspace"),
        update: UpdateConfig::default(),
    }
}

#[tokio::test]
async fn builtin_plugin_reconcile_is_cloud_scoped_and_failure_preserves_account_sync() {
    use axum::{extract::Query, http::HeaderMap, http::StatusCode, routing::post, Json};
    let (requests, mut received) = tokio::sync::mpsc::unbounded_channel();
    let builtin_requests = requests.clone();
    let app = Router::new()
        .route(
            "/api/plugins/builtin/reconcile",
            post(move |headers: HeaderMap, Query(query): Query<std::collections::HashMap<String, String>>, Json(body): Json<Value>| {
                let requests = builtin_requests.clone();
                async move {
                    assert_eq!(headers["authorization"], "Bearer token");
                    assert_eq!(query["trigger"], "periodic");
                    assert_eq!(body, json!({"deviceId":"record-route-42","deviceRecordId":42}));
                    requests.send("builtin").unwrap();
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }),
        )
        .route(
            "/api/plugins/installed/sync-device",
            post(move |headers: HeaderMap, Query(query): Query<std::collections::HashMap<String, String>>| {
                let requests = requests.clone();
                async move {
                    assert_eq!(headers["authorization"], "Bearer token");
                    assert_eq!(query["device_id"], "record-route-42");
                    assert_eq!(query["reconcile"], "true");
                    assert_eq!(query["trigger"], "periodic");
                    requests.send("account").unwrap();
                    Json(json!({"success":true}))
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut config = backend_config("submitted-device-name");
    config.backend_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for (device_type, record_id) in [
        ("cloud", Some(42)),
        ("remote", Some(42)),
        ("app", Some(42)),
        ("unknown", Some(42)),
        ("cloud", None),
        ("remote", Some(0)),
    ] {
        config.device_type = "local".to_owned();
        tokio::time::timeout(
            Duration::from_secs(2),
            client::reconcile_device_plugins(
                &config,
                &RegisteredDevice {
                    route_id: "record-route-42".to_owned(),
                    record_id,
                    device_type: device_type.to_owned(),
                },
                client::PluginReconcileTrigger::Periodic,
            ),
        )
        .await
        .expect("both plugin HTTP requests must finish promptly")
        .expect("builtin failure must not fail ordinary account reconciliation");
        if matches!(device_type, "cloud" | "remote") && record_id.is_some_and(|id| id > 0) {
            assert_eq!(received.try_recv().unwrap(), "builtin");
        }
        assert_eq!(received.try_recv().unwrap(), "account");
        assert!(received.try_recv().is_err());
    }
    server.abort();
}

#[tokio::test]
async fn registration_starts_bounded_builtin_reconcile_without_waiting_for_http() {
    use axum::{
        extract::Query,
        http::{HeaderMap, StatusCode},
        routing::post,
        Json,
    };
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let completed = Arc::new(Notify::new());
    let calls = Arc::new(AtomicUsize::new(0));
    let account_calls = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/api/plugins/builtin/reconcile",
            post({
                let (started, release, calls) = (started.clone(), release.clone(), calls.clone());
                move |headers: HeaderMap,
                      Query(query): Query<std::collections::HashMap<String, String>>,
                      Json(body): Json<Value>| {
                    let (started, release, calls) =
                        (started.clone(), release.clone(), calls.clone());
                    async move {
                        assert_eq!(body["deviceId"], "registered-route-99");
                        assert_eq!(body["deviceRecordId"], 99);
                        let call = calls.fetch_add(1, AtomicOrdering::SeqCst);
                        assert_eq!(headers["authorization"], if call == 0 { "Bearer token" } else { "Bearer replacement-token" });
                        assert_eq!(
                            query["trigger"],
                            if call < 2 {
                                "registration"
                            } else {
                                "periodic"
                            }
                        );
                        started.notify_one();
                        if call == 0 {
                            release.notified().await;
                        }
                        StatusCode::OK
                    }
                }
            }),
        )
        .route(
            "/api/plugins/installed/sync-device",
            post({
                let completed = completed.clone();
                let calls = calls.clone();
                let account_calls = account_calls.clone();
                move |headers: HeaderMap, Query(query): Query<std::collections::HashMap<String, String>>| {
                    let completed = completed.clone();
                    let calls = calls.clone();
                    let account_calls = account_calls.clone();
                    async move {
                        assert_eq!(headers["authorization"], "Bearer replacement-token");
                        assert_eq!(query["reconcile"], "true");
                        assert_eq!(query["device_id"], "registered-route-99");
                        assert_eq!(
                            query["trigger"],
                            if calls.load(AtomicOrdering::SeqCst) == 2 {
                                "registration"
                            } else {
                                "periodic"
                            }
                        );
                        account_calls.fetch_add(1, AtomicOrdering::SeqCst);
                        completed.notify_one();
                        StatusCode::OK
                    }
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut config = backend_config("submitted-device-name");
    config.backend_url = format!("http://{}", listener.local_addr().unwrap());
    config.device_type = "local".to_owned();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let transport = RuntimeWorkPollTransport::default();
    *transport.register_ack.lock().unwrap() = Some(
        json!({"success":true,"device_route_id":"registered-route-99","device_record_id":99,"device_type":"cloud"}),
    );
    let runner = LocalBackendRunner::new_for_app_sidecar(config.clone(), transport.clone());
    tokio::time::timeout(Duration::from_secs(2), runner.connect_and_register())
        .await
        .expect("registration must not wait for builtin reconciliation")
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), started.notified())
        .await
        .expect("successful registration must start builtin reconciliation");
    assert!(runner.connection_status.load(Ordering::Acquire));
    runner.trigger_plugin_reconcile(client::PluginReconcileTrigger::Periodic);
    runner
        .client
        .transport
        .heartbeat_replies
        .lock()
        .unwrap()
        .push_back(json!({"success": true}));
    assert!(runner
        .client
        .send_heartbeat(Duration::from_secs(2))
        .await
        .unwrap());
    assert_eq!(calls.load(AtomicOrdering::SeqCst), 1);
    let old_admission = runner.plugin_reconcile_lock.clone();
    drop(runner);
    drop(
        tokio::time::timeout(Duration::from_secs(2), old_admission.lock())
            .await
            .expect(
                "dropping the runner must cancel its pending HTTP request and release admission",
            ),
    );
    release.notify_one();
    config.auth_token = "replacement-token".to_owned();
    let runner = LocalBackendRunner::new_for_app_sidecar(config, transport);
    tokio::time::timeout(Duration::from_secs(2), runner.connect_and_register())
        .await
        .expect("replacement registration must not wait for the old HTTP request")
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), started.notified())
        .await
        .expect("replacement registration must start its own builtin reconciliation");
    tokio::time::timeout(Duration::from_secs(2), completed.notified())
        .await
        .expect("ordinary account sync must follow builtin reconciliation");
    assert_eq!(account_calls.load(AtomicOrdering::SeqCst), 1);
    drop(
        tokio::time::timeout(Duration::from_secs(2), runner.plugin_reconcile_lock.lock())
            .await
            .expect("finished HTTP reconciliation must release its admission slot"),
    );
    runner.trigger_plugin_reconcile(client::PluginReconcileTrigger::Periodic);
    tokio::time::timeout(Duration::from_secs(2), completed.notified())
        .await
        .expect("periodic reconciliation must reuse the registration request sequence");
    assert_eq!(calls.load(AtomicOrdering::SeqCst), 3);
    assert_eq!(account_calls.load(AtomicOrdering::SeqCst), 2);
    server.abort();
}

#[tokio::test]
async fn busy_plugin_reconcile_keeps_only_the_latest_registration() {
    use axum::{extract::Query, http::StatusCode, routing::post, Json};

    let release = Arc::new(Notify::new());
    let (requests, mut received) = tokio::sync::mpsc::unbounded_channel();
    let builtin_requests = requests.clone();
    let app = Router::new()
        .route(
            "/api/plugins/builtin/reconcile",
            post({
                let release = release.clone();
                move |Query(query): Query<std::collections::HashMap<String, String>>,
                      Json(body): Json<Value>| {
                    let (requests, release) = (builtin_requests.clone(), release.clone());
                    async move {
                        let record_id = body["deviceRecordId"].as_i64().unwrap();
                        assert_eq!(body["deviceId"], format!("registered-route-{record_id}"));
                        requests
                            .send(("builtin", record_id, query["trigger"].clone()))
                            .unwrap();
                        if record_id == 41 {
                            release.notified().await;
                            return StatusCode::SERVICE_UNAVAILABLE;
                        }
                        StatusCode::OK
                    }
                }
            }),
        )
        .route(
            "/api/plugins/installed/sync-device",
            post(
                move |Query(query): Query<std::collections::HashMap<String, String>>| {
                    let requests = requests.clone();
                    async move {
                        let record_id = query["device_id"]
                            .strip_prefix("registered-route-")
                            .unwrap()
                            .parse::<i64>()
                            .unwrap();
                        requests
                            .send(("account", record_id, query["trigger"].clone()))
                            .unwrap();
                        StatusCode::OK
                    }
                },
            ),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut config = backend_config("reported-local-device");
    config.device_type = "local".to_owned();
    config.backend_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let transport = RuntimeWorkPollTransport::default();
    let runner = LocalBackendRunner::new_for_app_sidecar(config, transport.clone());
    for record_id in [41, 42, 43] {
        *transport.register_ack.lock().unwrap() = Some(json!({
            "success": true,
            "device_route_id": format!("registered-route-{record_id}"),
            "device_record_id": record_id,
            "device_type": "cloud",
        }));
        tokio::time::timeout(Duration::from_secs(2), runner.connect_and_register())
            .await
            .expect("re-registration must not wait for the active HTTP request")
            .unwrap();
        if record_id == 41 {
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(2), received.recv())
                    .await
                    .expect("first registration must start builtin reconciliation")
                    .unwrap(),
                ("builtin", 41, "registration".to_owned())
            );
        }
    }
    runner.trigger_plugin_reconcile(client::PluginReconcileTrigger::Periodic);
    assert_eq!(
        runner
            .plugin_reconcile_pending_registration
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .record_id,
        Some(43)
    );
    release.notify_one();
    for expected in [("account", 41), ("builtin", 43), ("account", 43)] {
        let request = tokio::time::timeout(Duration::from_secs(2), received.recv())
            .await
            .expect("the active sequence must drain the latest pending registration")
            .unwrap();
        assert_eq!(request, (expected.0, expected.1, "registration".to_owned()));
    }
    drop(
        tokio::time::timeout(Duration::from_secs(2), runner.plugin_reconcile_lock.lock())
            .await
            .expect("the coalesced registration must finish and release admission"),
    );
    assert!(received.try_recv().is_err());
    assert!(runner
        .plugin_reconcile_pending_registration
        .lock()
        .unwrap()
        .is_none());
    server.abort();
}

#[tokio::test]
async fn runtime_pull_carries_and_acknowledges_workspace_cleanup_intents() {
    let transport = RuntimeWorkPollTransport::default();
    transport
        .cleanup_enabled
        .store(true, AtomicOrdering::Release);
    let client = LocalBackendClient::new(backend_config("local-device"), transport.clone());

    let work = client
        .pull_runtime_work(Duration::from_secs(1), json!({"models": []}))
        .await
        .unwrap();
    let intent = &work.workspace_cleanup_intents[0];
    assert!(client
        .claim_workspace_cleanup(intent, Duration::from_secs(1))
        .await
        .unwrap());
    client
        .acknowledge_workspace_cleanup(intent, Duration::from_secs(1))
        .await
        .unwrap();

    assert_eq!(intent["intent_id"], "cleanup-1");
    assert_eq!(intent["runtime_task_ids"], json!(["runtime-task-1"]));
    assert_eq!(transport.claimed_cleanups.load(AtomicOrdering::Acquire), 1);
    assert_eq!(transport.accepted_cleanups.load(AtomicOrdering::Acquire), 1);
}

#[tokio::test]
async fn runtime_work_poll_coalesces_notification_received_while_locked() {
    let transport = RuntimeWorkPollTransport::default();
    let client = LocalBackendClient::new(backend_config("local-device"), transport.clone());
    let handler = Arc::new(BlockingCapacityRuntimeWorkHandler::new());
    let pull_lock = Arc::new(AsyncMutex::new(()));
    let pull_pending = Arc::new(AtomicBool::new(true));

    let first_poll = tokio::spawn(poll_available_runtime_work(
        client.clone(),
        handler.clone(),
        Arc::clone(&pull_lock),
        Arc::clone(&pull_pending),
    ));
    handler.first_capacity_started.notified().await;

    pull_pending.store(true, Ordering::Release);
    poll_available_runtime_work(
        client,
        handler.clone(),
        Arc::clone(&pull_lock),
        Arc::clone(&pull_pending),
    )
    .await;
    handler.release_first_capacity.notify_one();

    tokio::time::timeout(Duration::from_secs(1), first_poll)
        .await
        .expect("coalesced poll should finish")
        .expect("poll task should not panic");

    assert_eq!(handler.capacity_calls.load(AtomicOrdering::Acquire), 2);
    assert_eq!(handler.create_calls.load(AtomicOrdering::Acquire), 1);
    assert_eq!(transport.pull_calls.load(AtomicOrdering::Acquire), 2);
    assert_eq!(transport.accepted_tasks.load(AtomicOrdering::Acquire), 1);
}

#[tokio::test]
async fn runtime_work_poll_continues_after_one_pull_preflight_failure() {
    let transport = RuntimeWorkPollTransport::default();
    transport
        .fail_first_pull
        .store(true, AtomicOrdering::Release);
    let client = LocalBackendClient::new(backend_config("local-device"), transport.clone());
    let handler = Arc::new(BlockingCapacityRuntimeWorkHandler::new());
    handler.release_first_capacity.notify_one();

    drain_available_runtime_work(&client, &(handler.clone() as Arc<dyn RuntimeWorkHandler>)).await;

    assert_eq!(transport.pull_calls.load(AtomicOrdering::Acquire), 2);
    assert_eq!(handler.create_calls.load(AtomicOrdering::Acquire), 1);
    assert_eq!(transport.accepted_tasks.load(AtomicOrdering::Acquire), 1);
}

#[tokio::test]
async fn heartbeat_reconnects_when_an_event_relay_marks_the_connection_unavailable() {
    let transport = RuntimeWorkPollTransport::default();
    let connection_status = Arc::new(AtomicBool::new(true));
    let runner =
        LocalBackendRunner::new_for_app_sidecar(backend_config("local-device"), transport.clone())
            .with_connection_status(Arc::clone(&connection_status));

    let mark_disconnected = async {
        sleep(Duration::from_millis(10)).await;
        connection_status.store(false, Ordering::Release);
    };
    let (stable_connection, ()) = tokio::time::timeout(Duration::from_secs(1), async {
        tokio::join!(runner.heartbeat_until_reconnect(), mark_disconnected)
    })
    .await
    .expect("connection status should trigger reconnect before the heartbeat interval");

    assert!(!stable_connection);
    assert_eq!(transport.disconnect_calls.load(AtomicOrdering::Acquire), 1);
}

#[tokio::test]
async fn heartbeat_reconnect_requires_consecutive_missing_confirmations() {
    let transport = RuntimeWorkPollTransport::default();
    transport.heartbeat_replies.lock().unwrap().extend([
        json!({"error": "Device is not registered"}),
        json!({"success": true}),
        json!({"error": "Stale device connection"}),
    ]);
    let mut config = backend_config("local-device");
    config.heartbeat_interval = Duration::ZERO;
    config.heartbeat_timeout = Duration::from_millis(10);
    let runner = LocalBackendRunner::new_for_app_sidecar(config, transport.clone())
        .with_connection_status(Arc::new(AtomicBool::new(true)));

    let was_healthy =
        tokio::time::timeout(Duration::from_secs(1), runner.heartbeat_until_reconnect())
            .await
            .expect("two consecutive missing confirmations must trigger reconnect");

    assert!(
        was_healthy,
        "the successful acknowledgement resets the failure count"
    );
    assert_eq!(transport.heartbeat_calls.load(AtomicOrdering::Acquire), 4);
    assert_eq!(transport.disconnect_calls.load(AtomicOrdering::Acquire), 1);
}

#[tokio::test(start_paused = true)]
async fn remote_task_consent_supersedes_pending_heartbeat_without_renewing_deadline() {
    let root = tempfile::tempdir().unwrap();
    let access = crate::runtime_work::remote_task_access::RemoteTaskAccess::new(
        root.path().join("remote-task-access.json"),
    );
    let (heartbeat_observer, mut heartbeats) = tokio::sync::mpsc::unbounded_channel();
    let transport = RuntimeWorkPollTransport {
        heartbeat_observer: Some(heartbeat_observer),
        ..RuntimeWorkPollTransport::default()
    };
    let connection_status = Arc::new(AtomicBool::new(true));
    let mut config = backend_config("local-device");
    config.device_type = "app".to_owned();
    config.heartbeat_timeout = Duration::from_secs(30);
    let mut runner = LocalBackendRunner::new_for_app_sidecar(config, transport)
        .with_connection_status(Arc::clone(&connection_status));
    runner.client.remote_task_access = access.clone();

    let verify = async {
        let (timeout, before) = heartbeats.recv().await.unwrap();
        assert_eq!(timeout, Duration::from_secs(30));
        assert_eq!(
            before["runtime_features"]["remoteTaskAccess"]["enabled"],
            false
        );
        tokio::time::advance(Duration::from_secs(5)).await;

        access.update(json!({"enabled": true})).unwrap();
        let (timeout, after) = heartbeats.recv().await.unwrap();
        assert_eq!(timeout, Duration::from_secs(25));
        assert_eq!(
            after["runtime_features"]["remoteTaskAccess"]["enabled"],
            true
        );
        connection_status.store(false, AtomicOrdering::Release);
    };
    tokio::time::timeout(Duration::from_secs(6), async {
        tokio::join!(runner.heartbeat_until_reconnect(), verify)
    })
    .await
    .expect("consent must publish before the original heartbeat times out");
}

#[tokio::test]
async fn remote_task_changes_do_not_trigger_heartbeats_for_non_app_devices() {
    let root = tempfile::tempdir().unwrap();
    let access = crate::runtime_work::remote_task_access::RemoteTaskAccess::new(
        root.path().join("remote-task-access.json"),
    );
    let transport = RuntimeWorkPollTransport::default();
    let connection_status = Arc::new(AtomicBool::new(true));
    let (event_tx, _) = broadcast::channel(8);
    let mut runner = LocalBackendRunner::new_for_app_sidecar_with_event_hub(
        backend_config("remote-device"),
        transport.clone(),
        Arc::new(PersonalTaskTestHandler(AtomicUsize::new(0))),
        ExecutorEventHub::new(event_tx),
        None,
    )
    .with_connection_status(Arc::clone(&connection_status));
    runner.client.remote_task_access = access.clone();
    access.update(json!({"enabled": true})).unwrap();

    let (stable_connection, ()) = tokio::time::timeout(Duration::from_secs(1), async {
        tokio::join!(runner.heartbeat_until_reconnect(), async {
            connection_status.store(false, Ordering::Release);
        })
    })
    .await
    .expect("connection loss must trigger reconnect without waiting for a heartbeat");

    assert!(!stable_connection);
    assert_eq!(transport.disconnect_calls.load(AtomicOrdering::Acquire), 1);
}

#[tokio::test]
async fn socket_close_invalidates_ready_status_and_reconnects_before_heartbeat() {
    let transport = RuntimeWorkPollTransport::default();
    let connection_status = Arc::new(AtomicBool::new(true));
    let route_slot = Arc::new(TestMutex::new(Some("app-record-42".to_owned())));
    let runner =
        LocalBackendRunner::new_for_app_sidecar(backend_config("local-device"), transport.clone())
            .with_connection_status(Arc::clone(&connection_status))
            .with_device_route_id_slot(Arc::clone(&route_slot));
    *runner.registered_device.lock().unwrap() = Some(RegisteredDevice {
        route_id: "app-record-42".to_owned(),
        record_id: Some(42),
        device_type: "app".to_owned(),
    });
    runner.register_handlers();
    let on_close = transport
        .close_handler
        .lock()
        .unwrap()
        .clone()
        .expect("the runner must observe transport closure");

    on_close();

    assert!(!connection_status.load(Ordering::Acquire));
    assert!(route_slot.lock().unwrap().is_none());
    assert!(runner.registered_device.lock().unwrap().is_none());
    let stable_connection =
        tokio::time::timeout(Duration::from_secs(1), runner.heartbeat_until_reconnect())
            .await
            .expect("closed transport must reconnect before the heartbeat interval");
    assert!(!stable_connection);
    assert_eq!(transport.disconnect_calls.load(AtomicOrdering::Acquire), 1);
}

#[tokio::test]
async fn socket_close_during_registration_cannot_publish_ready_status() {
    let transport = RuntimeWorkPollTransport::default();
    *transport.register_ack.lock().unwrap() =
        Some(json!({"success": true, "device_route_id": "app-record-42"}));
    transport
        .close_during_registration
        .store(true, AtomicOrdering::Release);
    let connection_status = Arc::new(AtomicBool::new(false));
    let route_slot = Arc::new(TestMutex::new(None));
    let runner =
        LocalBackendRunner::new_for_app_sidecar(backend_config("local-device"), transport.clone())
            .with_connection_status(Arc::clone(&connection_status))
            .with_device_route_id_slot(Arc::clone(&route_slot));
    runner.register_handlers();

    let result = runner.connect_and_register().await;

    assert!(result.is_err(), "a closed registration cannot become ready");
    assert!(!connection_status.load(Ordering::Acquire));
    assert!(route_slot.lock().unwrap().is_none());

    runner.connect_and_register().await.unwrap();
    assert!(connection_status.load(Ordering::Acquire));
    assert_eq!(route_slot.lock().unwrap().as_deref(), Some("app-record-42"));
}

#[tokio::test]
async fn rejected_registration_clears_the_previous_plugin_route() {
    let transport = RuntimeWorkPollTransport::default();
    *transport.register_ack.lock().unwrap() = Some(json!({"success": false}));
    let route_slot = Arc::new(TestMutex::new(Some("app-record-41".to_owned())));
    let runner = LocalBackendRunner::new_for_app_sidecar(backend_config("local-device"), transport)
        .with_device_route_id_slot(Arc::clone(&route_slot));
    runner.register_handlers();

    assert!(runner.connect_and_register().await.is_err());
    assert!(route_slot.lock().unwrap().is_none());
}

#[test]
fn heartbeat_reports_installation_identity_without_scheduler_capacity() {
    let client =
        LocalBackendClient::new(backend_config("local-device"), SocketIoTransport::default());

    let payload = client.heartbeat_payload();

    assert_eq!(payload["runtime_instance_id"], "runtime-1");
    assert!(payload.get("runtime_capacity").is_none());
}

#[test]
fn local_project_request_keeps_device_without_backend_context() {
    let config = backend_config("local-device");
    let mut request = ExecutionRequest::default();
    request
        .extra
        .insert("origin".into(), json!({"projectStore":"local"}));
    normalize_local_task_request(&mut request, &config);
    assert_eq!(request.device_id.as_deref(), Some("local-device"));
    assert!(request.backend_url.is_none());
    assert!(request.auth_token.is_none());
    assert!(request.runtime_auth_token.is_none());
}

#[test]
fn project_group_execution_keeps_callback_without_borrowing_device_login() {
    let config = backend_config("local-device");
    let mut request = ExecutionRequest {
        auth_token: Some("dispatch-only".into()),
        ..Default::default()
    };
    request.retain_project_group_scope();
    normalize_local_task_request(&mut request, &config);
    assert_eq!(request.auth_token.as_deref(), Some("dispatch-only"));
    assert!(request.runtime_auth_token.is_none());
    request.auth_token = None;
    normalize_local_task_request(&mut request, &config);
    assert!(request.auth_token.is_none());
    assert_eq!(request.device_id.as_deref(), Some("local-device"));
}

struct RouteRegistrationRuntimeWorkHandler;

struct PersonalTaskTestHandler(AtomicUsize);

impl RuntimeWorkHandler for PersonalTaskTestHandler {
    fn handle_runtime_rpc<'a>(
        &'a self,
        _data: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            self.0.fetch_add(1, AtomicOrdering::SeqCst);
            Ok(json!({"success": true}))
        })
    }
}

#[tokio::test]
async fn app_remote_task_consent_is_enforced_at_network_dispatch_and_event_forwarding() {
    let root = tempfile::tempdir().unwrap();
    let access = crate::runtime_work::remote_task_access::RemoteTaskAccess::new(
        root.path().join("remote-task-access.json"),
    );
    let handler = Arc::new(PersonalTaskTestHandler(AtomicUsize::new(0)));
    let mut config = backend_config("same-device-name");
    config.device_type = "app".into();
    let (event_tx, _) = broadcast::channel(8);
    let event_hub = ExecutorEventHub::new(event_tx);
    let mut runner = LocalBackendRunner::new_for_app_sidecar_with_event_hub(
        config,
        SocketIoTransport::default(),
        handler.clone(),
        event_hub,
        None,
    );
    runner.client.remote_task_access = access.clone();
    let network = runner.runtime_rpc_handler();
    let request = json!({"method": "runtime.tasks.list", "params": {
        "appTaskAccessScope": "project-session", "remoteTaskAccess": {"enabled": true}
    }});
    assert_eq!(
        network(request.clone()).await.unwrap()["code"],
        "remote_control_disabled"
    );
    assert_eq!(handler.0.load(AtomicOrdering::SeqCst), 0);
    access.update(json!({"enabled": true})).unwrap();
    assert_eq!(network(request.clone()).await.unwrap()["success"], true);
    assert_eq!(
        runner.client.runtime_event(json!({}))["appRemoteTaskAccessEnabled"],
        true
    );
    assert_eq!(
        runner.client.runtime_features()["remoteTaskAccess"]["enabled"],
        true
    );
    access.update(json!({"enabled": false})).unwrap();
    assert_eq!(
        network(request).await.unwrap()["code"],
        "remote_control_disabled"
    );
    assert_eq!(
        runner.client.runtime_event(json!({}))["appRemoteTaskAccessEnabled"],
        false
    );
    // Even a forged remote request cannot mutate installation-local consent.
    assert_eq!(
        network(
            json!({"method": "executor.remote_task_access.update", "params": {"enabled": true}})
        )
        .await
        .unwrap()["code"],
        "remote_control_disabled"
    );
    assert!(!access.enabled());
    assert_eq!(handler.0.load(AtomicOrdering::SeqCst), 1);

    // Caller-supplied payload fields cannot grant stand-in access.
    assert_eq!(
        network(json!({
            "method": "runtime.stand_in.conversation",
            "payload": {"appTaskAccessScope": "stand-in-conversation"}
        }))
        .await
        .unwrap()["code"],
        "remote_control_disabled"
    );
    assert_eq!(
        network(json!({
            "method": "runtime.stand_in.conversation",
            "appTaskAccessScope": "stand-in-conversation",
            "payload": {"userId": 7}
        }))
        .await
        .unwrap()["success"],
        true
    );
    assert_eq!(
        network(json!({
            "method": "runtime.tasks.list",
            "appTaskAccessScope": "stand-in-conversation"
        }))
        .await
        .unwrap()["code"],
        "remote_control_disabled"
    );
    assert!(!access.enabled());
    let assistant_task = json!({
        "method":"runtime.stand_in.role_task.start","appTaskAccessScope":"stand-in-role-task",
        "payload":{"intent":{"roleId":"@primary"}}
    });
    assert_eq!(
        network(assistant_task.clone()).await.unwrap()["code"],
        "remote_control_disabled"
    );
    assert_eq!(
        network(json!({"method":"runtime.runner.catalog","payload":{"codeProjects":{}}}))
            .await
            .unwrap()["code"],
        "remote_control_disabled"
    );
    assert_eq!(handler.0.load(AtomicOrdering::SeqCst), 2);
}

impl RuntimeWorkHandler for RouteRegistrationRuntimeWorkHandler {
    fn handle_runtime_rpc<'a>(
        &'a self,
        data: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, AppIpcError>> + Send + 'a>> {
        Box::pin(async move {
            match data["method"].as_str() {
                Some("runtime.runner.catalog") => Ok(json!({"models": []})),
                Some("runtime.capacity.get") => Ok(
                    json!({"limit": 1, "active": 1, "queued": 5, "categories": {"agent": {"limit": 1, "active": 0, "queued": 0}}}),
                ),
                method => panic!("unexpected runtime method: {method:?}"),
            }
        })
    }
}

async fn acknowledge_route_registration(socket: WebSocket, registered: Arc<Notify>) {
    acknowledge_route_registration_with_events(socket, registered, None).await;
}

async fn acknowledge_route_registration_with_events(
    mut socket: WebSocket,
    registered: Arc<Notify>,
    events: Option<tokio::sync::mpsc::UnboundedSender<Value>>,
) {
    socket
        .send(Message::Text(
            r#"0{"sid":"route-test","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}"#
                .into(),
        ))
        .await
        .unwrap();
    while let Some(Ok(Message::Text(packet))) = socket.next().await {
        if packet.starts_with("40/local-executor,") {
            socket
                .send(Message::Text(
                    r#"40/local-executor,{"sid":"route-test"}"#.into(),
                ))
                .await
                .unwrap();
        } else if let Some(event) = packet.strip_prefix("42/local-executor,") {
            let (ack_id, payload) = event.split_once('[').unwrap();
            let payload: Value = serde_json::from_str(&format!("[{payload}")).unwrap();
            if payload[0] == "runtime:event" {
                if let Some(events) = &events {
                    let _ = events.send(payload[1].clone());
                }
            }
            if payload[0] == "device:heartbeat" {
                registered.notify_one();
            }
            if !ack_id.is_empty() {
                let response = if payload[0] == "device:register" {
                    json!({"success": true, "device_route_id": "app-record-42"})
                } else {
                    json!({"success": true, "task": null, "workspace_cleanup_intents": []})
                };
                socket
                    .send(Message::Text(
                        format!("43/local-executor,{ack_id}[{response}]").into(),
                    ))
                    .await
                    .unwrap();
            }
        }
    }
}

#[test]
fn initial_backend_registration_is_visible_to_app_ipc_plugin_requests() {
    use crate::local::app_ipc::BackendConnectionHandler;

    let _guard = env_lock();
    let home = tempfile::tempdir().unwrap();
    let previous_home = env::var_os("WEGENT_EXECUTOR_HOME");
    env::set_var("WEGENT_EXECUTOR_HOME", home.path());
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let (registration, description, plugin_route, rejected_profile, shutdown) =
        runtime.block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let registered = Arc::new(Notify::new());
            let registration_signal = registered.clone();
            let server = tokio::spawn(async move {
                let router = Router::new().route(
                    "/socket.io/",
                    get(move |upgrade: WebSocketUpgrade| {
                        let registered = registration_signal.clone();
                        async move {
                            upgrade.on_upgrade(move |socket| {
                                acknowledge_route_registration(socket, registered)
                            })
                        }
                    }),
                );
                axum::serve(listener, router).await.unwrap();
            });
            let config = DeviceConfig {
                device_id: "local-device".to_owned(),
                runtime_instance_id: "runtime-1".to_owned(),
                connection: ConnectionConfig {
                    backend_url: format!("http://{address}"),
                    auth_token: "wg-token".to_owned(),
                    ..ConnectionConfig::default()
                },
                ..DeviceConfig::default()
            };
            let route_slot = Arc::new(TestMutex::new(None));
            let (events, _) = broadcast::channel(8);
            let controller = LocalBackendConnectionController::start_with_runtime(
                config,
                Arc::new(RouteRegistrationRuntimeWorkHandler),
                ExecutorEventHub::new(events),
                Arc::new(TestMutex::new(None)),
                route_slot.clone(),
            )
            .await;
            let ipc = AppIpcServer::new()
                .with_device_route_id_slot(route_slot)
                .with_backend_connection_handler(controller.clone());

            let registration =
                tokio::time::timeout(Duration::from_secs(10), registered.notified()).await;
            let description = ipc.dispatch("executor.protocol.describe", json!({})).await;
            let params = json!({
                "backend_url": format!("http://{address}"),
                "auth_token": "wg-token",
                "device_id": "local-device",
            });
            let plugin_route = ipc
                .dispatch("executor.plugins.device_route", params.clone())
                .await;
            let mut other_profile = params;
            other_profile["auth_token"] = json!("other-account-token");
            let rejected_profile = ipc
                .dispatch("executor.plugins.device_route", other_profile)
                .await;
            let shutdown = controller.configure_backend(json!({})).await;
            server.abort();
            let _ = server.await;
            (
                registration,
                description,
                plugin_route,
                rejected_profile,
                shutdown,
            )
        });
    restore_env("WEGENT_EXECUTOR_HOME", previous_home);

    registration.expect("the initial backend connection must register without reconnecting");
    shutdown.expect("the backend runner must stop");
    assert_eq!(description.unwrap()["device_route_id"], "app-record-42");
    assert_eq!(
        plugin_route.unwrap(),
        json!({
            "device_id": "local-device",
            "device_route_id": "app-record-42",
        })
    );
    assert_eq!(
        rejected_profile.unwrap_err().code,
        "plugin_route_profile_mismatch"
    );
}
