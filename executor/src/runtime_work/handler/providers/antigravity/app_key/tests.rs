// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[path = "billing_store_tests.rs"]
mod billing_store;

#[test]
fn key_loss_only_invalidates_the_matching_connection() {
    use super::super::{persist_provider, provider_generation, read_catalog, AcpProvider};

    crate::test_env::run_with_executor_home(async {
        let app = AcpProvider::antigravity_app();
        let subscription = AcpProvider::antigravity();
        let mut available = Discovery::available_for_test();
        persist_provider(&subscription, &available, None).unwrap();
        assert!(
            matches!(persist_provider(&app, &available, None), Err(e) if e.code == "bad_request")
        );
        // Finish an older probe after a failed read, including when no row
        // exists yet or another failure leaves the disconnected row unchanged.
        let stale_probe = |generation: Option<&str>| {
            let mut probe = Discovery::available_for_test();
            probe.app_key_read = Some(ReadVersion::observe(false).unwrap());
            ReadVersion::observe(true).unwrap();
            assert!(
                matches!(persist_provider(&app, &probe, generation), Err(e) if e.code == "app_key_unavailable")
            );
            let (_, models) = read_catalog(true, true).unwrap();
            assert_eq!(models.len(), 1);
            assert_eq!(models[0]["provider_instance_id"], subscription.id);
        };
        stale_probe(None);
        assert!(provider_generation(ID).unwrap().is_none());
        available.app_key_read = Some(ReadVersion::observe(false).unwrap());
        persist_provider(&app, &available, None).unwrap();
        let old = provider_generation(ID).unwrap().unwrap();
        let (mut cleanup, fence) = mark_unavailable(&old).unwrap().unwrap();
        let disconnected = provider_generation(ID).unwrap().unwrap();
        assert_ne!(disconnected, old);
        assert!(
            matches!(persist_provider(&app, &available, Some(&old)),Err(e) if e.code == "acp_provider_update_conflict")
        );
        for _ in 0..2 {
            mark_unavailable(&disconnected).unwrap();
            let (providers, models) = read_catalog(true, true).unwrap();
            let app = providers.iter().find(|p| p["id"] == ID).unwrap();
            assert_eq!(app["error"], "app_key_unavailable");
            assert_eq!(models.len(), 1);
            assert_eq!(models[0]["provider_instance_id"], subscription.id);
        }
        assert_eq!(fence, disconnected);
        assert!(model_index::pinned_model(ID, "test-model")
            .unwrap()
            .is_none());
        assert!(model_index::pinned_labels(ID, "test-model")
            .unwrap()
            .is_none());
        assert!(model_index::default_model(Some(ID)).unwrap().is_none());
        assert_eq!(
            model_index::default_model(None).unwrap().unwrap()["provider_instance_id"],
            subscription.id
        );
        for name in ["test-model", "test"] {
            assert!(model_index::search(name, Some(ID)).unwrap().is_empty());
            let page = model_index::search_page(name, None, None).unwrap();
            assert_eq!(page.models.len(), 1);
            assert_eq!(page.models[0]["provider_instance_id"], subscription.id);
        }
        let (inventory, _) = read_catalog(false, false).unwrap();
        assert!(inventory
            .iter()
            .any(|p| p["id"] == ID && p["error"] == "app_key_unavailable"));
        stale_probe(Some(&disconnected));
        available.app_key_read = Some(ReadVersion::observe(false).unwrap());
        persist_provider(&app, &available, Some(&disconnected)).unwrap();
        clean_invalidated_models(&mut cleanup, &fence).unwrap();
        assert!(model_index::default_model(None).unwrap().is_none());
        assert!(model_index::pinned_model(ID, "test-model")
            .unwrap()
            .is_some());
        mark_unavailable(&disconnected).unwrap();
        let (providers, models) = read_catalog(true, true).unwrap();
        assert!(providers
            .iter()
            .any(|p| p["id"] == ID && p["available"] == true));
        assert!(models.iter().any(|m| m["provider_instance_id"] == ID));
        let generation = provider_generation(ID).unwrap();
        assert!(
            matches!(new_chat_revision(&subscription.id),Err(error) if error.code=="provider_binding_changed")
        );
        persist_billing(None).unwrap();
        assert_eq!(
            new_chat_revision(&subscription.id).unwrap(),
            subscription.revision()
        );
        assert!(
            matches!(persist_provider(&app, &available, generation.as_deref()),Err(e) if e.code == "acp_provider_update_conflict")
        );
        assert!(!billing(&provider_db().unwrap()).unwrap().0);
    });
}

#[test]
fn key_loss_defers_search_cleanup_and_invalidates_open_pages() {
    use super::super::{persist_provider, provider_generation, AcpProvider};
    crate::test_env::run_with_executor_home(async {
        let app = AcpProvider::antigravity_app();
        let mut available = Discovery::available_for_test();
        persist_provider(&AcpProvider::opencode(), &available, None).unwrap();
        available.models = (0..65)
            .map(|n| {
                let mut model = available.models[0].clone();
                model.id = format!("example-{n}");
                model
            })
            .collect();
        available.app_key_read = Some(ReadVersion::observe(false).unwrap());
        persist_provider(&app, &available, None).unwrap();
        persist_provider(
            &AcpProvider::antigravity(),
            &Discovery::available_for_test(),
            None,
        )
        .unwrap();
        let cursor = model_index::search_page("example", Some(ID), None)
            .unwrap()
            .next_cursor
            .unwrap();
        let old = provider_generation(ID).unwrap().unwrap();
        let (mut db, fence) = mark_unavailable(&old).unwrap().unwrap();
        let count = |db: &Connection| {
            db.query_row(
                "SELECT count(*) FROM provider_model_search_keys WHERE provider_id=?1",
                [ID],
                |row| row.get::<_, usize>(0),
            )
            .unwrap()
        };
        assert_eq!(count(&db), 65);
        // Hold off background deletion so both sides of the disabled FTS
        // interval must remain searchable while all 65 stale keys still exist.
        let barrier = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        for query in ["Test model", "est"] {
            let page = model_index::search_page(query, None, None).unwrap();
            assert_eq!(page.models.len(), 2);
            let all = model_index::search(query, None).unwrap();
            assert_eq!(all.len(), 2);
            assert_eq!(all[0]["provider_instance_id"], AcpProvider::opencode().id);
            assert_eq!(
                all[1]["provider_instance_id"],
                AcpProvider::antigravity().id
            );
            assert!(page.models.iter().all(|m| m["provider_instance_id"] != ID));
            assert!(model_index::search_page(query, Some(ID), None)
                .unwrap()
                .models
                .is_empty());
        }
        drop(barrier);
        assert!(
            matches!(model_index::search_page("example", Some(ID), Some(&cursor)),
            Err(error) if error.code == "configuration_changed")
        );
        assert!(mark_unavailable(&fence).unwrap().is_none());
        assert!(
            matches!(persist_billing(Some((fence.clone(), 0, ReadVersion::observe(false).unwrap()))),
            Err(error) if error.code == "acp_provider_update_conflict")
        );
        tokio::time::timeout(Duration::from_secs(2), async {
            while count(&db) != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("search must resume interrupted cleanup");
        assert_eq!(provider_generation(ID).unwrap().unwrap(), fence);
    });
}

#[test]
fn requires_a_single_well_formed_keyring_value() {
    assert_eq!(
        decode_key(b"go-keyring-base64:ZXhhbXBsZQ==").unwrap(),
        b"example"
    );
    for data in [
        "",
        "example",
        "go-keyring-base64:",
        "go-keyring-base64:!",
        "go-keyring-base64:Cg==",
    ] {
        assert_eq!(decode_key(data.as_bytes()), Err(UNAVAILABLE));
    }
}

#[test]
fn prediction_key_read_yields_when_busy_and_coalesces_with_foreground_turns() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    crate::test_env::run_with_executor_home(async {
        let entered = Arc::new(std::sync::Barrier::new(2));
        let release = Arc::new(std::sync::Barrier::new(2));
        let calls = Arc::new(AtomicUsize::new(0));

        // Prediction starts an in-flight read and is then cancelled (drops its receiver).
        let prediction_rx = acquire_or_start_key_read(true, {
            let entered = Arc::clone(&entered);
            let release = Arc::clone(&release);
            let calls = Arc::clone(&calls);
            move || {
                calls.fetch_add(1, Ordering::SeqCst);
                entered.wait();
                release.wait();
                Ok(b"coalesced-key".to_vec())
            }
        })
        .unwrap()
        .expect("idle prediction starts read");
        entered.wait();
        drop(prediction_rx);

        // Another prediction yields immediately while the Keychain read is in flight.
        let yielded = acquire_or_start_key_read(true, || {
            panic!("yielding prediction must not start a second Keychain read");
        })
        .unwrap();
        assert!(yielded.is_none());

        // A foreground turn joins the in-flight read instead of failing with app_key_pending.
        let foreground_rx = acquire_or_start_key_read(false, || {
            panic!("coalesced foreground turn must not start a duplicate Keychain read");
        })
        .unwrap()
        .expect("foreground turn joins in-flight read");
        let foreground = tokio::spawn(await_shared_key_read(foreground_rx, Duration::from_secs(5)));
        release.wait();

        let (key, _version) = foreground.await.unwrap().unwrap();
        assert_eq!(key.unwrap(), b"coalesced-key");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Subsequent reads are never served from a stale cache.
        let fresh_rx = acquire_or_start_key_read(false, {
            let calls = Arc::clone(&calls);
            move || {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(UNAVAILABLE)
            }
        })
        .unwrap()
        .expect("subsequent turn starts fresh read");
        let (fresh_key, _) = await_shared_key_read(fresh_rx, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(fresh_key, Err(UNAVAILABLE));
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    });
}

#[cfg(target_os = "macos")]
#[test]
fn keychain_tracks_replacement_removal_and_ambiguity() {
    use security_framework::os::macos::keychain::CreateOptions;
    let root = tempfile::tempdir().unwrap();
    let chain = CreateOptions::new()
        .password("test-only")
        .create(root.path().join("isolated.keychain"))
        .unwrap();
    let service = "antigravity.byok";
    assert_eq!(read_from(&chain), Err(UNAVAILABLE));
    for _ in 0..2 {
        chain
            .set_generic_password(service, "sample", b"go-keyring-base64:Zmlyc3Q=")
            .unwrap();
        assert_eq!(read_from(&chain).unwrap(), b"first");
        chain
            .set_generic_password(service, "sample", b"go-keyring-base64:c2Vjb25k")
            .unwrap();
        assert_eq!(read_from(&chain).unwrap(), b"second");
        chain
            .find_generic_password(service, "sample")
            .unwrap()
            .1
            .delete();
        assert_eq!(read_from(&chain), Err(UNAVAILABLE));
    }
    for name in ["one", "two"] {
        chain
            .set_generic_password(service, name, b"go-keyring-base64:Zmlyc3Q=")
            .unwrap();
    }
    assert_eq!(read_from(&chain), Err(UNAVAILABLE));
}

#[cfg(target_os = "macos")]
pub(super) use native::{keychain_path, model_port};

#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use crate::runtime_work::handler::RuntimeWorkRpcHandler;
    use axum::{http::HeaderMap, routing::post, Router};
    use security_framework::os::macos::keychain::CreateOptions;
    use serde_json::json;
    use std::{
        path::PathBuf,
        sync::{
            atomic::{AtomicUsize, Ordering},
            OnceLock,
        },
        time::Duration,
    };
    use tokio::sync::broadcast;

    // This binary never opens a user's login keychain, even if a test omits setup.
    static FIXTURE: OnceLock<(PathBuf, u16)> = OnceLock::new();
    static ON_KEYCHAIN_READ: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>> =
        std::sync::Mutex::new(None);
    static REQUESTS: AtomicUsize = AtomicUsize::new(0);
    static MEDIUM_REQUESTS: AtomicUsize = AtomicUsize::new(0);

    pub(crate) fn keychain_path() -> Result<PathBuf, &'static str> {
        let on_read = ON_KEYCHAIN_READ.lock().unwrap().take();
        if let Some(on_read) = on_read {
            on_read();
        }
        FIXTURE
            .get()
            .map(|(path, _)| path.clone())
            .ok_or(UNAVAILABLE)
    }

    pub(crate) fn model_port() -> Result<u16, &'static str> {
        FIXTURE.get().map(|(_, port)| *port).ok_or(UNAVAILABLE)
    }

    async fn gemini(
        headers: HeaderMap,
        uri: axum::http::Uri,
        body: axum::body::Bytes,
    ) -> ([(axum::http::HeaderName, &'static str); 1], String) {
        REQUESTS.fetch_add(1, Ordering::Relaxed);
        let request: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let reply = match headers["x-goog-api-key"].to_str().unwrap() {
            "first" => "turn-one",
            "second" => {
                if uri.path() == "/v1beta/models/gemini-4-argon:streamGenerateContent" {
                    assert_eq!(
                        request["generationConfig"]["thinkingConfig"]["thinkingLevel"],
                        "MEDIUM"
                    );
                    MEDIUM_REQUESTS.fetch_add(1, Ordering::Relaxed);
                }
                "turn-two"
            }
            "third" => "recovered",
            _ => panic!("Model request used an unexpected credential"),
        };
        let history = request["contents"].to_string();
        assert!(!history.contains("OUTDATED_QUESTION") && !history.contains("outdated-notes.txt"));
        let reply = if history.contains("CROSS_FORK") {
            assert_eq!(reply, "recovered");
            assert!(history.contains("MAIN_SEED") && history.contains("cross-forked"));
            assert!(history.contains("CROSS_CONTINUE"));
            assert_eq!(history.matches("Side conversation boundary.").count(), 1);
            "cross-resumed"
        } else if history.contains("BACK_TO_KEY") {
            assert_eq!(reply, "recovered");
            assert!(
                history.contains("SUBSCRIPTION_START") && history.contains("subscription-started")
            );
            "subscription-to-key"
        } else if history.contains("KEY_ROUND") {
            assert_eq!(reply, "recovered");
            assert!(history.contains("MAIN_SEED") && history.contains("turn-one"));
            assert!(history.contains("SUB_ROUND_1") && history.contains("subscription-one"));
            if history.contains("KEY_ROUND_2") {
                assert!(history.contains("SUB_ROUND_2") && history.contains("subscription-two"));
                "key-two"
            } else {
                "key-one"
            }
        } else if history.contains("SIDE_QUESTION") {
            assert!(history.contains("MAIN_SEED") && history.contains("turn-one"));
            assert!(history.contains("Side conversation boundary."));
            assert!(
                history.contains("Available attachments:") && history.contains("side-notes.txt")
            );
            assert!(!history.contains("MAIN_CONTINUATION"));
            if history.contains("SIDE_CONTINUATION") {
                assert_eq!(history.matches("Side conversation boundary.").count(), 1);
                assert_eq!(reply, "turn-two");
                assert!(history.contains("side-one"));
                "side-two"
            } else {
                assert_eq!(reply, "turn-one");
                "side-one"
            }
        } else {
            reply
        };
        let data = json!({
            "candidates":[{"content":{"role":"model","parts":[{"text":reply}]},"finishReason":"STOP","index":0}],
            "usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1,"totalTokenCount":3}
        });
        (
            [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
            format!("data: {data}\n\n"),
        )
    }

    async fn subscription(
        body: axum::body::Bytes,
    ) -> ([(axum::http::HeaderName, &'static str); 1], String) {
        let request: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let history = request["messages"].to_string();
        assert!(!history.contains("INTERRUPTED"));
        let reply = if history.contains("SUBSCRIPTION_START") {
            assert!(!history.contains("MAIN_SEED"));
            "subscription-started"
        } else {
            assert!(history.contains("MAIN_SEED") && history.contains("turn-one"));
            assert!(history.contains("MAIN_CONTINUATION") && history.contains("recovered"));
            assert!(!history.contains("SIDE_QUESTION"));
            if history.contains("CROSS_FORK") {
                assert!(history.contains("subscription-one"));
                assert_eq!(history.matches("Side conversation boundary.").count(), 1);
                "cross-forked"
            } else if history.contains("SUB_ROUND_2") {
                assert!(history.contains("KEY_ROUND_1") && history.contains("key-one"));
                "subscription-two"
            } else {
                assert!(history.contains("SUB_ROUND_1"));
                "subscription-one"
            }
        };
        let mut chunk = json!({"id":"chunk","model":request["model"],"created":1,"object":"chat.completion.chunk",
            "choices":[{"index":0,"delta":{"role":"assistant","content":reply},"finish_reason":null}]});
        let first = chunk.to_string();
        chunk["choices"][0] = json!({"index":0,"delta":{},"finish_reason":"stop"});
        (
            [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
            format!("data: {first}\n\ndata: {chunk}\n\ndata: [DONE]\n\n"),
        )
    }

    async fn wait_for_reply(
        handler: &RuntimeWorkRpcHandler,
        events: &mut broadcast::Receiver<serde_json::Value>,
        task_id: &str,
        reply: &str,
    ) -> Option<String> {
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                events.recv().await.unwrap();
                let Some(link) = handler.local_task_link(task_id) else {
                    continue;
                };
                let failure = match reply {
                    "missing" | "edited-missing" | "retry-missing" => Some(UNAVAILABLE),
                    "history-conflict" => Some("Could not open the original Antigravity conversation with the selected billing method."),
                    "billing-changed" => {
                        Some("Antigravity billing changed before sending. Please retry.")
                    }
                    "source-changed" => {
                        Some("The source conversation changed. Open a new side chat.")
                    }
                    _ => None,
                };
                let expected_status = if failure.is_some() { "failed" } else { "done" };
                if link.status == expected_status
                    && crate::runtime_work::runtime_handle_messages::cached_messages(&link)
                        .iter()
                        .any(|m| {
                            m["role"] == "assistant"
                                && (reply != "edited-missing"
                                    || m["subtaskId"] == "edited-question")
                                && (reply != "retry-missing" || m["subtaskId"] == "failed-retry")
                                && if let Some(error) = failure {
                                    m["error"] == error
                                } else {
                                    m["content"].as_str().is_some_and(|s| s.trim() == reply)
                                }
                        })
                {
                    let owner = if task_id == "subscription-task" {
                        "antigravity"
                    } else {
                        ID
                    };
                    assert_eq!(link.runtime_handle["providerInstanceId"], owner);
                    return link.runtime_handle["executorSession"]["sessionId"]
                        .as_str()
                        .map(str::to_owned);
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("Timed out waiting for {task_id} to persist {reply}"))
    }

    #[test]
    #[ignore = "Runs with a pinned macOS agy binary in the native Executor platform job"]
    fn app_key_native_acp_protocol() {
        crate::test_env::run_with_executor_home(async {
            let root = tempfile::tempdir().unwrap();
            let _home = crate::test_env::ScalarEnv::set("HOME", root.path().to_str().unwrap());
            let workspace = root.path().join("workspace");
            std::fs::create_dir(&workspace).unwrap();
            let path = root.path().join("app.keychain");
            let chain = CreateOptions::new()
                .password("test-only")
                .create(&path)
                .unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            FIXTURE
                .set((path, listener.local_addr().unwrap().port()))
                .unwrap();
            let server = tokio::spawn(async move {
                let app = Router::new()
                    .route("/v1beta/models/{operation}", post(gemini))
                    .route("/v1/chat/completions", post(subscription));
                axum::serve(listener, app).await.unwrap();
            });
            let (tx, mut events) = broadcast::channel(128);
            let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                "device", "unused", tx, None, None,
            );
            let save = json!({
                "kind":ID,"executable":std::env::var("WEWORK_E2E_ANTIGRAVITY_BINARY").unwrap(),
                "args":["ignored"],"label":"untrusted","expectedAppKey":false
            });
            let edit = || {
                let (providers, _) = super::super::super::read_catalog(true, false).unwrap();
                let app = providers.iter().find(|p| p["id"] == ID).unwrap();
                let mut request = save.clone();
                request["id"] = json!(ID);
                request["expectedAppKey"] = json!(true);
                request["expectedGeneration"] = app["connection_generation"].clone();
                request
            };
            let method = "runtime.runner.acp_provider.save";
            let failed = handler.dispatch_method(method, save.clone()).await.unwrap();
            assert_eq!(failed["error"], "app_key_unavailable");
            assert!(handler.resolve_acp_provider(ID).is_err());
            let service = "antigravity.byok";
            chain
                .set_generic_password(service, "sample", b"go-keyring-base64:Zmlyc3Q=")
                .unwrap();
            let descriptor = handler.dispatch_method(method, save.clone()).await.unwrap();
            assert_eq!(descriptor["available"], true, "{descriptor}");
            assert_eq!(descriptor["label"], LABEL);
            assert_eq!(descriptor["use_for_new_chats"], true);
            assert_eq!(descriptor["args"], json!(["acp"]));
            let catalog = handler
                .dispatch_method("runtime.runner.catalog", json!({"includeCodex":false}))
                .await
                .unwrap();
            let model = catalog["models"]
                .as_array()
                .unwrap()
                .iter()
                .find(|model| model["provider_instance_id"] == ID && model["is_default"] == true)
                .unwrap();
            assert_eq!(model["account_label"], LABEL);
            let medium = catalog["models"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| {
                    m["provider_instance_id"] == ID && m["model_id"] == "gemini-4-argon-medium"
                })
                .expect("The pinned CLI must offer the intermediate effort");
            let mut session_id = None;
            let mut side_session = None;
            for reply in ["turn-one", "turn-two", "missing", "recovered"] {
                match reply {
                    "turn-two" => {
                        // Changing the default must not rebind an existing conversation.
                        let revision = super::super::super::provider_model_revision().unwrap();
                        for enabled in [false, true, false] {
                            let result = handler
                                .dispatch_method(
                                    method,
                                    json!({"id":ID,"kind":ID,"useForNewChats":enabled}),
                                )
                                .await
                                .unwrap();
                            assert_eq!(result["use_for_new_chats"], enabled);
                            let billing = handler
                                .dispatch_method(
                                    "runtime.runner.catalog",
                                    json!({"inventoryOnly":true,"billingOnly":true}),
                                )
                                .await
                                .unwrap();
                            assert_eq!(billing, json!({"models":[],"antigravity_app_key":enabled}));
                            assert_eq!(
                                super::super::super::provider_model_revision().unwrap(),
                                revision
                            );
                        }
                        let stale = handler.dispatch_method("runtime.tasks.create", json!({
                            "taskId":"stale-draft","runtime":"acp","workspacePath":workspace,
                            "providerInstanceId":ID,"message":"Say hello","title":"Stale draft",
                            "executionRequest":{"task_id":"stale-draft","subtask_id":"old","prompt":"Say hello",
                              "project_workspace_path":workspace,"new_session":true,
                              "bot":[{"shell_type":"Acp","name":"Example"}],"model_config":{"model_id":model["model_id"]}}
                        })).await;
                        assert!(
                            matches!(stale,Err(error) if error.code == "provider_binding_changed")
                        );
                        let select = json!({"id":ID,"kind":ID,"useForNewChats":false});
                        let inventory = handler
                            .dispatch_method(
                                "runtime.runner.catalog",
                                json!({"inventoryOnly":true}),
                            )
                            .await
                            .unwrap();
                        let app = inventory["provider_instances"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .find(|p| p["id"] == ID)
                            .unwrap();
                        assert_eq!(app["available"], true);
                        assert_eq!(app["use_for_new_chats"], false);
                        let generation = super::super::super::provider_generation(ID).unwrap();
                        let versions = current_versions().unwrap();
                        let stale_edit = edit();
                        let result = handler.dispatch_method(method, stale_edit).await;
                        assert!(
                            matches!(result, Err(error) if error.code == "acp_provider_update_conflict")
                        );
                        handler.dispatch_method(method, select).await.unwrap();
                        assert_eq!(current_versions().unwrap(), versions);
                        assert_eq!(
                            super::super::super::provider_generation(ID).unwrap(),
                            generation
                        );
                        handler
                            .dispatch_method(
                                method,
                                json!({"id":ID,"kind":ID,"useForNewChats":true}),
                            )
                            .await
                            .unwrap();
                        chain
                            .set_generic_password(service, "sample", b"go-keyring-base64:c2Vjb25k")
                            .unwrap();
                    }
                    "missing" => chain
                        .find_generic_password(service, "sample")
                        .unwrap()
                        .1
                        .delete(),
                    "recovered" => {
                        let missing = handler
                            .dispatch_method(
                                method,
                                json!({"id":ID,"kind":ID,"useForNewChats":true}),
                            )
                            .await
                            .unwrap();
                        assert_eq!(missing["error"], "app_key_unavailable");
                        chain
                            .set_generic_password(service, "sample", b"go-keyring-base64:dGhpcmQ=")
                            .unwrap();
                        let reconnect = edit();
                        let restored = handler.dispatch_method(method, reconnect).await.unwrap();
                        assert_eq!(restored["available"], true);
                        assert_eq!(restored["use_for_new_chats"], true);
                    }
                    _ => {}
                }
                let before = REQUESTS.load(Ordering::Relaxed);
                let create = session_id.is_none();
                let selected = if create { model } else { medium };
                let operation = if create {
                    "runtime.tasks.create"
                } else {
                    "runtime.tasks.send"
                };
                let payload = |task_id: &str, prompt: &str| {
                    json!({
                        "taskId":task_id,"runtime":"acp","workspacePath":workspace,
                        "providerInstanceId":ID,"message":prompt,"title":"Local test",
                        "executionRequest":{
                            "task_id":task_id,"subtask_id":format!("{task_id}-{reply}"),"prompt":prompt,
                            "project_workspace_path":workspace, "new_session":create,
                            "bot":[{"shell_type":"Acp","name":"Example"}],
                            "model_config":{"model_id":selected["model_id"]}
                        }
                    })
                };
                let main = "app-key-task";
                let result = handler
                    .dispatch_method(
                        operation,
                        payload(
                            main,
                            if create {
                                "MAIN_SEED"
                            } else {
                                "MAIN_CONTINUATION"
                            },
                        ),
                    )
                    .await
                    .unwrap();
                assert_eq!(result["accepted"], true, "{result}");
                let session = wait_for_reply(&handler, &mut events, main, reply)
                    .await
                    .unwrap();
                assert_eq!(session_id.get_or_insert_with(|| session.clone()), &session);
                if reply == "turn-two" {
                    assert!(
                        MEDIUM_REQUESTS.load(Ordering::Relaxed) > 0,
                        "Second key must reach Argon at medium effort"
                    );
                }
                if reply == "missing" {
                    assert_eq!(REQUESTS.load(Ordering::Relaxed), before);
                    let catalog = handler
                        .dispatch_method("runtime.runner.catalog", json!({"includeCodex":false}))
                        .await
                        .unwrap();
                    assert!(!catalog["models"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|m| m["provider_instance_id"] == ID));
                } else {
                    assert!(REQUESTS.load(Ordering::Relaxed) > before);
                }
                if matches!(reply, "turn-one" | "turn-two") {
                    let side = "temporary-chat";
                    let mut repeated_create = None;
                    let mut request = payload(
                        side,
                        if create {
                            "SIDE_QUESTION"
                        } else {
                            "SIDE_CONTINUATION"
                        },
                    );
                    if create {
                        request["ephemeral"] = json!(true);
                        request["executionRequest"]["ephemeral"] = json!(true);
                        request["sideSource"] = json!({"deviceId":"device","taskId":main,"runtime":"acp","workspacePath":workspace});
                        let attachment = workspace.join("side-notes.txt");
                        std::fs::write(&attachment, "Example notes").unwrap();
                        request["attachments"] = json!([{
                            "id": -1, "filename": "side-notes.txt", "local_path": attachment, "mime_type": "text/plain"
                        }]);
                        request["executionRequest"]["attachments"] = request["attachments"].clone();
                        for (key, value) in
                            [("deviceId", "another-device"), ("taskId", "unknown-task")]
                        {
                            let mut invalid = request.clone();
                            invalid["sideSource"][key] = json!(value);
                            let rejected = handler.dispatch_method(operation, invalid).await;
                            assert!(
                                matches!(rejected, Err(error) if error.code == "side_source_unavailable")
                            );
                            assert!(handler.local_task_link(side).is_none());
                        }
                        // An account switch while the keychain is open invalidates this launch,
                        // even when the original account has already signed back in.
                        handler.set_portable_scope(Some("example-a"));
                        let during_read = handler.clone();
                        *ON_KEYCHAIN_READ.lock().unwrap() = Some(Box::new(move || {
                            during_read.set_portable_scope(Some("example-b"));
                            during_read.set_portable_scope(Some("example-a"));
                        }));
                        let before_fork = REQUESTS.load(Ordering::Relaxed);
                        let mut stale = request.clone();
                        stale["taskId"] = json!("stale-side");
                        stale["executionRequest"]["task_id"] = json!("stale-side");
                        stale["executionRequest"]["subtask_id"] = json!("stale-attempt");
                        let stale = handler.dispatch_method(operation, stale).await.unwrap();
                        assert_eq!(stale["accepted"], true);
                        assert_eq!(
                            wait_for_reply(&handler, &mut events, "stale-side", "source-changed")
                                .await,
                            None
                        );
                        assert_eq!(REQUESTS.load(Ordering::Relaxed), before_fork);
                        // Losing the key before the fork must not turn a retry into a blank chat.
                        chain
                            .find_generic_password(service, "sample")
                            .unwrap()
                            .1
                            .delete();
                        let mut original = request.clone();
                        original["message"] = json!("OUTDATED_QUESTION");
                        original["executionRequest"]["prompt"] = original["message"].clone();
                        original["attachments"][0]["filename"] = json!("outdated-notes.txt");
                        original["executionRequest"]["attachments"] =
                            original["attachments"].clone();
                        repeated_create = Some(original.clone());
                        let failed = handler.dispatch_method(operation, original).await.unwrap();
                        assert_eq!(failed["accepted"], true);
                        assert_eq!(
                            wait_for_reply(&handler, &mut events, side, "missing").await,
                            None
                        );
                        chain
                            .set_generic_password(service, "sample", b"go-keyring-base64:Zmlyc3Q=")
                            .unwrap();
                        let reconnect = edit();
                        let restored = handler.dispatch_method(method, reconnect).await.unwrap();
                        assert_eq!(restored["available"], true);
                        chain
                            .find_generic_password(service, "sample")
                            .unwrap()
                            .1
                            .delete();
                        request.as_object_mut().unwrap().remove("sideSource");
                        request["executionRequest"]["subtask_id"] = json!("edited-question");
                        request["executionRequest"]["new_session"] = json!(false);
                        let edited = handler
                            .dispatch_method("runtime.tasks.send", request)
                            .await
                            .unwrap();
                        assert_eq!(edited["accepted"], true);
                        assert_eq!(
                            wait_for_reply(&handler, &mut events, side, "edited-missing").await,
                            None
                        );
                        chain
                            .set_generic_password(service, "sample", b"go-keyring-base64:Zmlyc3Q=")
                            .unwrap();
                        let reconnect = edit();
                        assert_eq!(
                            handler.dispatch_method(method, reconnect).await.unwrap()["available"],
                            true
                        );
                        request = payload(side, "Continue the unfinished work from the previous turn. Use the existing conversation context and do not repeat work that is already complete.");
                        request["retrySourceTurnId"] = json!("edited-question");
                        request["clientUserMessageId"] =
                            json!("runtime-retry-continuation-example");
                        request["executionRequest"]["subtask_id"] = json!("side-retry");
                        request["executionRequest"]["new_session"] = json!(false);
                        // A failed retry still points at the edited question, not the continuation text.
                        chain
                            .find_generic_password(service, "sample")
                            .unwrap()
                            .1
                            .delete();
                        let mut retry = request.clone();
                        retry["executionRequest"]["subtask_id"] = json!("failed-retry");
                        retry["clientUserMessageId"] = json!("runtime-retry-continuation-failed");
                        let failed = handler
                            .dispatch_method("runtime.tasks.send", retry)
                            .await
                            .unwrap();
                        assert_eq!(failed["accepted"], true);
                        assert_eq!(
                            wait_for_reply(&handler, &mut events, side, "retry-missing").await,
                            None
                        );
                        let pending = handler.local_task_link(side).unwrap();
                        assert!(pending.runtime_handle["executorSession"]
                            .get("pendingSideInputs")
                            .is_none());
                        chain
                            .set_generic_password(service, "sample", b"go-keyring-base64:Zmlyc3Q=")
                            .unwrap();
                        let reconnect = edit();
                        assert_eq!(
                            handler.dispatch_method(method, reconnect).await.unwrap()["available"],
                            true
                        );
                        request["retrySourceTurnId"] = json!("failed-retry");
                    }
                    let result = handler
                        .dispatch_method("runtime.tasks.send", request)
                        .await
                        .unwrap();
                    assert_eq!(result["accepted"], true, "{result}");
                    let id = wait_for_reply(
                        &handler,
                        &mut events,
                        side,
                        if create { "side-one" } else { "side-two" },
                    )
                    .await
                    .unwrap();
                    assert_ne!(id, session);
                    assert_eq!(side_session.get_or_insert_with(|| id.clone()), &id);
                    if let Some(repeated) = repeated_create {
                        let result = handler.dispatch_method(operation, repeated).await;
                        assert!(
                            matches!(result, Err(error) if error.code == "task_already_exists")
                        );
                    }
                    let link = handler.local_task_link(side).unwrap();
                    assert_eq!(link.runtime_handle["executorSession"]["sessionId"], id);
                    assert!(link.runtime_handle["executorSession"]
                        .get("pendingSideScope")
                        .is_none());
                    assert!(link.ephemeral);
                    assert!(link.runtime_handle["executorSession"]
                        .get("pendingSideBoundary")
                        .is_none());
                    assert_eq!(std::path::Path::new(&link.workspace_path), workspace);
                }
            }
            // The real CLI uses its isolated subscription profile with a local
            // model gateway. The App Key profile can only reach the Gemini route.
            let profiles = super::super::super::antigravity_profile_root();
            let config = profiles.join("default/config");
            std::fs::create_dir_all(&config).unwrap();
            std::fs::write(config.join("config.json"), json!({
                "gateway":{"enabled":true,"url":format!("http://127.0.0.1:{}", model_port().unwrap()),"apiKey":"test-only","wireProtocol":"openai"},
                "models":{"defaultModelId":medium["model_id"],"list":[{"modelId":medium["model_id"],"maxTokens":262144,"maxOutputTokens":8192}]}
            }).to_string()).unwrap();
            let account = "antigravity";
            let connected = handler
                .dispatch_method(
                    method,
                    json!({
                        "id":account, "kind":account, "executable":save["executable"]
                    }),
                )
                .await
                .unwrap();
            assert_eq!(connected["available"], true, "{connected}");
            let mut subscription_id = None;
            let mut fork_id = None;
            for (app_key, task_id, prompt, reply) in [
                (true, "app-key-task", "INTERRUPTED", "billing-changed"),
                (false, "app-key-task", "SUB_ROUND_1", "subscription-one"),
                (false, "cross-fork", "CROSS_FORK", "cross-forked"),
                (true, "app-key-task", "KEY_ROUND_1", "key-one"),
                (true, "cross-fork", "CROSS_CONTINUE", "cross-resumed"),
                (false, "app-key-task", "SUB_ROUND_2", "subscription-two"),
                (
                    false,
                    "subscription-task",
                    "SUBSCRIPTION_START",
                    "subscription-started",
                ),
                (
                    true,
                    "subscription-task",
                    "BLOCKED_TURN",
                    "history-conflict",
                ),
                (
                    true,
                    "subscription-task",
                    "BACK_TO_KEY",
                    "subscription-to-key",
                ),
                (true, "app-key-task", "KEY_ROUND_2", "key-two"),
            ] {
                let selected = handler
                    .dispatch_method(method, json!({"id":ID,"kind":ID,"useForNewChats":app_key}))
                    .await
                    .unwrap();
                assert_eq!(selected["use_for_new_chats"], app_key);
                let (owner, expected) = match task_id {
                    "subscription-task" => (account, &mut subscription_id),
                    "cross-fork" => (ID, &mut fork_id),
                    _ => (ID, &mut session_id),
                };
                let create = expected.is_none();
                let mut payload = json!({
                    "taskId":task_id,"runtime":"acp","workspacePath":workspace,"providerInstanceId":owner,
                    "message":prompt,"title":"Billing test","executionRequest":{
                        "task_id":task_id,"subtask_id":reply,"prompt":prompt,"new_session":create,"project_workspace_path":workspace,
                        "bot":[{"shell_type":"Acp","name":"Example"}],"model_config":{"model_id":medium["model_id"]}
                    }
                });
                if task_id == "cross-fork" && create {
                    payload["ephemeral"] = json!(true);
                    payload["executionRequest"]["ephemeral"] = json!(true);
                    payload["sideSource"] = json!({"deviceId":"device","taskId":"app-key-task","runtime":"acp","workspacePath":workspace});
                }
                let before = REQUESTS.load(Ordering::Relaxed);
                if reply == "billing-changed" {
                    *ON_KEYCHAIN_READ.lock().unwrap() =
                        Some(Box::new(|| persist_billing(None).unwrap()));
                }
                // A conflicting file must survive untouched, and the same chat
                // must remain resumable once the external conflict is resolved.
                let conflict = (reply == "history-conflict").then(|| {
                    let id = expected.as_deref().unwrap();
                    let path = profiles
                        .join(ID)
                        .join("antigravity-acp/conversations")
                        .join(format!("{id}.db"));
                    assert!(!path.try_exists().unwrap());
                    std::fs::write(&path, b"other session").unwrap();
                    path
                });
                let operation = if create {
                    "runtime.tasks.create"
                } else {
                    "runtime.tasks.send"
                };
                let result = handler.dispatch_method(operation, payload).await.unwrap();
                assert_eq!(result["accepted"], true, "{result}");
                let native = wait_for_reply(&handler, &mut events, task_id, reply)
                    .await
                    .unwrap();
                assert_eq!(expected.get_or_insert_with(|| native.clone()), &native);
                if reply == "billing-changed" {
                    assert_eq!(REQUESTS.load(Ordering::Relaxed), before);
                }
                if let Some(path) = conflict {
                    assert_eq!(REQUESTS.load(Ordering::Relaxed), before);
                    assert_eq!(std::fs::read(&path).unwrap(), b"other session");
                    std::fs::remove_file(path).unwrap();
                }
            }
            assert_ne!(session_id, fork_id);
            let (providers, _) = super::super::super::read_catalog(true, false).unwrap();
            let app = providers.iter().find(|p| p["id"] == ID).unwrap();
            handler
                .dispatch_method(
                    "runtime.runner.acp_provider.remove",
                    json!({"id":ID, "expectedGeneration":app["connection_generation"]}),
                )
                .await
                .unwrap();
            assert!(handler.resolve_acp_provider(ID).is_err());
            assert_eq!(read_from(&chain).unwrap(), b"third");
            server.abort();
        });
    }
}
