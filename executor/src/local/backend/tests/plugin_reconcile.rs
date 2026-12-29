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
async fn plugin_reconcile_uses_one_account_request_for_every_registered_device_type() {
    use axum::{extract::Query, http::HeaderMap, http::StatusCode, routing::post, Json};
    let (requests, mut received) = tokio::sync::mpsc::unbounded_channel();
    let builtin_requests = requests.clone();
    let app = Router::new()
        .route(
            "/api/plugins/builtin/reconcile",
            post(move || {
                let requests = builtin_requests.clone();
                async move {
                    requests.send(("builtin", String::new())).unwrap();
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
                    assert_eq!(query["healthy"], "true");
                    assert_eq!(query["applied_revision"], "0");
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
                Some(0),
            ),
        )
        .await
        .expect("the ordinary plugin HTTP request must finish promptly")
        .expect("every registered device uses ordinary account reconciliation");
        worker.release();
        let (kind, id) = received.try_recv().unwrap();
        assert_eq!(kind, "account");
        assert!(id.ends_with("-account"));
        assert!(received.try_recv().is_err());
    }
    server.abort();
}

#[tokio::test]
async fn registration_starts_bounded_plugin_reconcile_without_waiting_for_http() {
    use axum::{
        extract::Query,
        http::{HeaderMap, StatusCode},
        routing::post,
    };
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let completed = Arc::new(Notify::new());
    let calls = Arc::new(AtomicUsize::new(0));
    let completed_calls = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route(
        "/api/plugins/installed/sync-device",
        post({
            let (started, release, completed, calls, completed_calls) = (
                started.clone(),
                release.clone(),
                completed.clone(),
                calls.clone(),
                completed_calls.clone(),
            );
            move |headers: HeaderMap,
                  Query(query): Query<std::collections::HashMap<String, String>>| {
                let (started, release, completed, calls, completed_calls) = (
                    started.clone(),
                    release.clone(),
                    completed.clone(),
                    calls.clone(),
                    completed_calls.clone(),
                );
                async move {
                    let call = calls.fetch_add(1, AtomicOrdering::SeqCst);
                    assert_eq!(
                        headers["authorization"],
                        if call == 0 {
                            "Bearer token"
                        } else {
                            "Bearer replacement-token"
                        }
                    );
                    assert!(headers["x-request-id"]
                        .to_str()
                        .unwrap()
                        .ends_with("-account"));
                    assert_eq!(query["reconcile"], "true");
                    assert_eq!(query["device_id"], "registered-route-99");
                    assert_eq!(
                        query["trigger"],
                        if call < 2 { "registration" } else { "periodic" }
                    );
                    assert_eq!(
                        query.get("healthy").map(String::as_str),
                        (call >= 2).then_some("false")
                    );
                    assert!(!query.contains_key("applied_revision"));
                    started.notify_one();
                    if call == 0 {
                        release.notified().await;
                    } else {
                        completed_calls.fetch_add(1, AtomicOrdering::SeqCst);
                        completed.notify_one();
                    }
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
        .expect("registration must not wait for plugin reconciliation")
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), started.notified())
        .await
        .expect("successful registration must start ordinary plugin reconciliation");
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
            .expect("dropping the runner must cancel pending HTTP and release admission"),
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
        .expect("replacement registration must start its own plugin reconciliation");
    tokio::time::timeout(Duration::from_secs(2), completed.notified())
        .await
        .expect("replacement account synchronization must complete");
    assert_eq!(completed_calls.load(AtomicOrdering::SeqCst), 1);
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
    assert_eq!(completed_calls.load(AtomicOrdering::SeqCst), 2);
    server.abort();
}

#[tokio::test]
async fn reconnect_cancels_the_previous_plugin_sequence_before_registration() {
    use axum::{extract::Query, http::StatusCode, routing::post};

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
        let app = Router::new().route(
            "/api/plugins/installed/sync-device",
            post({
                let release = release.clone();
                let held_handler_completed = held_handler_completed.clone();
                move |Query(query): Query<std::collections::HashMap<String, String>>| {
                    let (requests, release, held_handler_completed) = (
                        requests.clone(),
                        release.clone(),
                        held_handler_completed.clone(),
                    );
                    async move {
                        assert_eq!(query["reconcile"], "true");
                        let id = query["device_id"]
                            .strip_prefix("registered-route-")
                            .unwrap()
                            .parse::<i64>()
                            .unwrap();
                        let _completed =
                            (id == 41).then(|| HandlerCompleted(held_handler_completed));
                        requests.send(("account", id)).unwrap();
                        if id == 41 {
                            release.notified().await;
                        }
                        StatusCode::OK
                    }
                }
            }),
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
                ("account", id)
            );
        }
        drop(
            tokio::time::timeout(Duration::from_secs(2), runner.plugin_reconcile_lock.lock())
                .await
                .expect("cancelled and completed work must release plugin admission"),
        );
        assert!(
            received.try_recv().is_err(),
            "each registration must issue exactly one request"
        );
        release.notify_one();
        tokio::time::timeout(Duration::from_secs(2), held_handler_completed.notified())
            .await
            .expect("the released old account handler must finish before observing stale work");
        assert!(
            tokio::time::timeout(Duration::from_millis(100), received.recv())
                .await
                .is_err(),
            "retired registration must not issue follow-up requests after its response releases"
        );
        server.abort();
    }
}

#[tokio::test]
async fn busy_plugin_reconcile_keeps_only_the_latest_registration() {
    use axum::{extract::Query, http::StatusCode, routing::post};

    let release = Arc::new(Notify::new());
    let (requests, mut received) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route(
        "/api/plugins/installed/sync-device",
        post({
            let release = release.clone();
            move |Query(query): Query<std::collections::HashMap<String, String>>| {
                let (requests, release) = (requests.clone(), release.clone());
                async move {
                    assert_eq!(query["reconcile"], "true");
                    let record_id = query["device_id"]
                        .strip_prefix("registered-route-")
                        .unwrap()
                        .parse::<i64>()
                        .unwrap();
                    requests
                        .send(("account", record_id, query["trigger"].clone()))
                        .unwrap();
                    if record_id == 41 {
                        release.notified().await;
                        return StatusCode::SERVICE_UNAVAILABLE;
                    }
                    StatusCode::OK
                }
            }
        }),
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
                    .expect("first registration must start account reconciliation")
                    .unwrap(),
                ("account", 41, "registration".to_owned())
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
    let request = tokio::time::timeout(Duration::from_secs(2), received.recv())
        .await
        .expect("the failed active request must drain the latest pending registration")
        .unwrap();
    assert_eq!(request, ("account", 43, "registration".to_owned()));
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
