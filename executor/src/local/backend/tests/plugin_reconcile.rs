// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn diagnostic_deadlines_share_the_timer_anchor_across_late_observation_and_runtimes() {
    use super::super::reconcile_diagnostics::{Admission, ClockDomain, Schedule};
    let period = Duration::from_secs(90);
    for initial_advance in [Duration::from_secs(3600), Duration::ZERO] {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .start_paused(true)
            .build()
            .unwrap();
        runtime.block_on(async {
            tokio::time::advance(initial_advance).await;
            let clock = Arc::new(ClockDomain::default());
            let origin = clock.now();
            assert_eq!(origin.elapsed_ms, 0);
            let config = backend_config("diagnostic-clock-device");
            let (mut schedule, first) = Schedule::new(&config, 0, period, Arc::clone(&clock));
            assert_eq!(first.instant, origin.instant + period);
            assert_eq!(first.elapsed_ms, 90_000);

            tokio::time::advance(Duration::from_millis(17)).await;
            let late_observation = clock.now();
            assert_eq!(late_observation.elapsed_ms, 17);
            assert_eq!(first.elapsed_ms - late_observation.elapsed_ms, 89_983);
            assert_eq!(
                first.instant - late_observation.instant,
                Duration::from_millis(89_983)
            );

            tokio::time::advance(Duration::from_millis(89_983)).await;
            let tick = clock.now();
            assert_eq!(tick.elapsed_ms, first.elapsed_ms);
            tokio::time::advance(Duration::from_millis(23)).await;
            let next = schedule.tick(tick, Admission::Busy(clock.now()), period);
            assert_eq!(next.instant, tokio::time::Instant::now() + period);
            assert_eq!(next.elapsed_ms, 180_023);
            tokio::time::advance(period).await;
            assert_eq!(clock.now().elapsed_ms, next.elapsed_ms);
        });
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
                    requests.send(("builtin", headers["x-request-id"].to_str().unwrap().to_owned())).unwrap();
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
                    requests.send(("account", headers["x-request-id"].to_str().unwrap().to_owned())).unwrap();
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
        let guard = Arc::new(AsyncMutex::new(())).lock_owned().await;
        let mut worker = super::super::reconcile_diagnostics::Worker::new(
            &config,
            0,
            guard,
            Arc::new(super::super::reconcile_diagnostics::ClockDomain::default()),
        );
        let sequence = worker.sequence(client::PluginReconcileTrigger::Periodic);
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
                &sequence,
            ),
        )
        .await
        .expect("both plugin HTTP requests must finish promptly")
        .expect("builtin failure must not fail ordinary account reconciliation");
        worker.release();
        let builtin =
            if matches!(device_type, "cloud" | "remote") && record_id.is_some_and(|id| id > 0) {
                let (kind, id) = received.try_recv().unwrap();
                assert_eq!(kind, "builtin");
                Some(id)
            } else {
                None
            };
        let (kind, id) = received.try_recv().unwrap();
        assert_eq!(kind, "account");
        assert!(id.ends_with("-account"));
        if let Some(builtin) = builtin {
            assert_eq!(
                builtin.strip_suffix("-builtin"),
                id.strip_suffix("-account")
            );
            assert_ne!(
                builtin, id,
                "each HTTP phase needs its own request identity"
            );
        }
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
async fn reconnect_cancels_the_previous_plugin_sequence_before_registration() {
    use axum::{extract::Query, http::StatusCode, routing::post, Json};

    struct HandlerCompleted(Arc<Notify>);
    impl Drop for HandlerCompleted {
        fn drop(&mut self) {
            self.0.notify_one();
        }
    }

    for notify_close in [true, false] {
        let release = Arc::new(Notify::new());
        let held_handler_completed = Arc::new(Notify::new());
        let (requests, mut received) = tokio::sync::mpsc::unbounded_channel();
        let builtin_requests = requests.clone();
        let app = Router::new()
            .route(
                "/api/plugins/builtin/reconcile",
                post({
                    let release = release.clone();
                    let held_handler_completed = held_handler_completed.clone();
                    move |Json(body): Json<Value>| {
                        let (requests, release, held_handler_completed) = (
                            builtin_requests.clone(),
                            release.clone(),
                            held_handler_completed.clone(),
                        );
                        async move {
                            let id = body["deviceRecordId"].as_i64().unwrap();
                            let _completed = (id == 41)
                                .then(|| HandlerCompleted(held_handler_completed.clone()));
                            requests.send(("builtin", id)).unwrap();
                            if id == 41 {
                                release.notified().await;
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
                            let id = query["device_id"]
                                .strip_prefix("registered-route-")
                                .unwrap()
                                .parse::<i64>()
                                .unwrap();
                            requests.send(("account", id)).unwrap();
                            StatusCode::OK
                        }
                    },
                ),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config = backend_config("reported-device");
        config.backend_url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let transport = RuntimeWorkPollTransport::default();
        let runner = LocalBackendRunner::new_for_app_sidecar(config, transport.clone());
        runner.register_handlers();
        for id in [41, 42] {
            if id == 42 && notify_close {
                transport.close_handler.lock().unwrap().clone().unwrap()();
                assert!(!runner.connection_status.load(Ordering::Acquire));
                drop(
                    tokio::time::timeout(
                        Duration::from_secs(2),
                        runner.plugin_reconcile_lock.lock(),
                    )
                    .await
                    .expect("socket closure must cancel the old sequence without a reconnect"),
                );
            }
            *transport.register_ack.lock().unwrap() = Some(json!({
                "success": true,
                "device_route_id": format!("registered-route-{id}"),
                "device_record_id": id,
                "device_type": "cloud",
            }));
            tokio::time::timeout(Duration::from_secs(2), runner.connect_and_register())
                .await
                .expect("reconnect must retire old plugin HTTP work without its network timeout")
                .unwrap();
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(2), received.recv())
                    .await
                    .expect(
                        "new registration must acquire plugin admission before old HTTP releases"
                    )
                    .unwrap(),
                ("builtin", id)
            );
        }
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), received.recv())
                .await
                .expect("new registration must complete its ordinary account synchronization")
                .unwrap(),
            ("account", 42)
        );
        drop(
            tokio::time::timeout(Duration::from_secs(2), runner.plugin_reconcile_lock.lock())
                .await
                .expect("cancelled and completed work must release plugin admission"),
        );
        assert!(
            received.try_recv().is_err(),
            "old account synchronization must never start"
        );
        release.notify_one();
        tokio::time::timeout(Duration::from_secs(2), held_handler_completed.notified())
            .await
            .expect("the released old builtin handler must finish before observing stale work");
        assert!(
            tokio::time::timeout(Duration::from_millis(100), received.recv())
                .await
                .is_err(),
            "old account synchronization must not start after its builtin response releases"
        );
        server.abort();
    }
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
    let runner = LocalBackendRunner::new_for_app_sidecar(config, transport);
    for record_id in [41, 42, 43] {
        runner
            .publish_registered_connection(
                0,
                RegisteredDevice {
                    route_id: format!("registered-route-{record_id}"),
                    record_id: Some(record_id),
                    device_type: "cloud".to_owned(),
                },
            )
            .unwrap();
        runner.trigger_plugin_reconcile(client::PluginReconcileTrigger::Registration);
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
