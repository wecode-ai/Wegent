use super::*;
use rusqlite::StatementStatus;

mod late_waits;

#[test]
fn due_observations_keep_temporary_provider_task_scopes() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    update(&path, Scope::All, |state| {
        state["observations"]["temporary"] =
            json!({"source":{"providerId":"temporary-connection:fixture"}});
        state["observations"]["shared"] = json!({"source":{"providerId":42}});
        state["observations"]["later"] = json!({"next_poll_at":200});
        for source in ["temporary", "shared", "later"] {
            for task in ["first", "second"] {
                state["operations"][format!("{source}:{task}")] =
                    json!({"task_id":task,"observation_id":source,"status":"armed"});
            }
        }
        for (source, user, status, expires) in [
            ("inquiry", json!(7), "waiting", 101),
            ("shared", json!(7), "waiting", 101),
            ("foreign", json!(8), "waiting", 101),
            ("malformed", json!(true), "waiting", 101),
            ("expired", json!(7), "waiting", 100),
            ("closed", json!(7), "closed", 101),
            ("later", json!(7), "waiting", 101),
        ] {
            state["inquiries"][source] = json!({"observation_id":source,"task_id":"inquiry-task","user_id":user,"status":status,"expires_at":expires});
        }
        Ok(())
    })
    .unwrap();
    assert_eq!(
        due_local_observations(&path, 100, |user| user == 7).unwrap(),
        std::collections::BTreeSet::from([
            ("inquiry".into(), None),
            ("shared".into(), None),
            ("temporary".into(), Some("first".into())),
            ("temporary".into(), Some("second".into())),
        ])
    );
    assert_eq!(
        due_local_observations(&path, 100, |_| false).unwrap(),
        std::collections::BTreeSet::from([
            ("shared".into(), None),
            ("temporary".into(), Some("first".into())),
            ("temporary".into(), Some("second".into())),
        ])
    );
    assert_eq!(
        due_local_observations(&path, 100, |_| true).unwrap().len(),
        5
    );
}

#[test]
fn inquiry_polling_skips_terminal_history_until_expiry() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    let now = now_ms();
    update(&path, Scope::All, |state| {
        for (id, status, expires) in [
            ("waiting", "waiting", Some(now + 60_000)),
            ("recovering", "recovered", Some(now + 60_000)),
            ("receipting", "receipting", Some(now + 60_000)),
            ("closed", "closed", Some(now + 60_000)),
            ("expired", "closed", Some(now - 1)),
            ("missing-expiry", "unknown", None),
        ] {
            state["inquiries"][id] = json!({"status":status,"expires_at":expires});
        }
        state["inquiries"]["retired"] =
            json!({"status":"closed","expires_at":now-1,"retired_at":now});
        state["operations"]["unrelated"] = json!({"status":"armed"});
        Ok(())
    })
    .unwrap();
    let selected = |maintenance| {
        read(&path, Scope::InquiryPolling(maintenance), |state| {
            assert!(state["operations"].as_object().unwrap().is_empty());
            let mut ids = state["inquiries"]
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>();
            ids.sort_unstable();
            Ok(ids)
        })
        .unwrap()
    };
    assert_eq!(selected(false), ["recovering", "waiting"]);
    assert_eq!(
        selected(true),
        [
            "expired",
            "missing-expiry",
            "receipting",
            "recovering",
            "waiting"
        ]
    );
}

#[test]
fn admission_write_waits_for_an_external_database_transaction() {
    use std::sync::mpsc;
    use std::thread;

    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    update(&path, Scope::Row("operations", "admission"), |state| {
        state["operations"]["admission"] = json!({"task_id":"task","status":"armed"});
        Ok(())
    })
    .unwrap();
    let writer = Connection::open(&path).unwrap();
    writer.execute_batch("BEGIN IMMEDIATE").unwrap();
    let (starting, started) = mpsc::channel();
    let (finished, completion) = mpsc::channel();
    thread::scope(|scope| {
        let path = path.as_path();
        let admission = scope.spawn(move || {
            starting.send(()).unwrap();
            finished
                .send(update(
                    path,
                    Scope::Row("operations", "admission"),
                    |state| {
                        state["operations"]["admission"]["status"] = json!("pending");
                        Ok(())
                    },
                ))
                .unwrap();
        });
        started.recv().unwrap();
        let while_locked = completion.recv_timeout(Duration::from_millis(750));
        writer.execute_batch("COMMIT").unwrap();
        admission.join().unwrap();
        assert!(
            matches!(&while_locked, Err(mpsc::RecvTimeoutError::Timeout)),
            "Admission must wait for the database writer: {while_locked:?}"
        );
        completion
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .unwrap();
    });
    assert_eq!(
        read(&path, Scope::Row("operations", "admission"), |state| {
            Ok(state["operations"]["admission"]["status"].clone())
        })
        .unwrap(),
        json!("pending")
    );
}

#[test]
fn legacy_data_is_ignored_and_cannot_block_the_new_store() {
    let root = tempfile::tempdir().unwrap();
    for (index, legacy) in [
        "{broken",
        "{\"version\":1,\"operations\":{\"old\":{}},\"observers\":[]}",
    ]
    .into_iter()
    .enumerate()
    {
        let path = root.path().join(format!("events-{index}.sqlite"));
        std::fs::write(path.with_extension("json"), legacy).unwrap();
        assert!(
            read(&path, Scope::Task("old"), |state| Ok(state["operations"]
                .as_object()
                .unwrap()
                .is_empty()))
            .unwrap()
        );
        assert_eq!(
            std::fs::read_to_string(path.with_extension("json")).unwrap(),
            legacy
        );
    }
}

#[test]
fn indexed_waits_and_reclamation_do_not_scan_archived_records() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    transact(&path, |state| {
        state["observations"]["source"] = json!({"events":[],"checkpoint":{}});
        for index in 0..2000 {
            state["operations"][format!("old-{index}")] = json!({"task_id":"task","status":"cancelled","observation_id":"source","events":[{"text":"x".repeat(1024)}]});
        }
        state["operations"]["current"] = json!({"task_id":"task","status":"armed","observation_id":"source","waiting_goal":{"objective":"wait"}});
        Ok(())
    }).unwrap();
    let connection = open(&path).unwrap();
    let mut query = connection
        .prepare("SELECT id FROM records WHERE section='operations' AND task=?1 AND waiting=1")
        .unwrap();
    assert_eq!(
        query
            .query_row(["task"], |row| row.get::<_, String>(0))
            .unwrap(),
        "current"
    );
    assert_eq!(query.get_status(StatementStatus::FullscanStep), 0);
    assert!(query.get_status(StatementStatus::VmStep) < 100);
    assert!(unreferenced(&path).unwrap().is_empty());
    update(&path, Scope::Row("operations", "current"), |state| {
        state["operations"]["current"]["status"] = json!("cancelled");
        Err::<(), _>(storage("injected failure"))
    })
    .unwrap_err();
    assert!(
        unreferenced(&path).unwrap().is_empty(),
        "A rolled-back cancellation cannot retire the collector"
    );
    update(&path, Scope::Row("operations", "current"), |state| {
        state["operations"]["current"]["status"] = json!("delivered");
        Ok(())
    })
    .unwrap();
    remove_unreferenced(&path, "source").unwrap();
    assert!(
        read(&path, Scope::Row("observations", "source"), |state| Ok(
            state["observations"].get("source").is_none()
        ))
        .unwrap()
    );
    assert_eq!(
        read(&path, Scope::Row("operations", "old-1999"), |state| Ok(
            state["operations"]["old-1999"]["events"][0]["text"]
                .as_str()
                .unwrap()
                .len()
        ))
        .unwrap(),
        1024
    );
}

#[test]
fn released_task_reads_only_its_pending_local_ci_wakeups() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    let waiting =
        json!({"task_id":"task","status":"pending","ci_binding":"bound","pending_wakeup":true});
    transact(&path, |state| {
        let rows = &mut state["operations"];
        rows["eligible"] = waiting.clone();
        rows["other"] = waiting.clone();
        rows["other"]["task_id"] = json!("other");
        rows["timer"] = json!({"task_id":"task","status":"pending","pending_wakeup":true});
        for i in 0..1024 {
            let mut row = waiting.clone();
            if i % 2 == 0 {
                row["cloud_subscription"] = json!({"id":format!("cloud-{i}")});
            } else {
                row["pending_wakeup"] = json!(false);
            }
            rows[format!("other-{i}")] = row;
        }
        Ok(())
    })
    .unwrap();
    let db = open(&path).unwrap();
    let found = load(&db, Scope::PendingTask("task", "")).unwrap();
    assert_eq!(found["operations"], json!({"eligible":waiting}));
    let mut query = db.prepare(PENDING_TASK_SQL).unwrap();
    let ids = query
        .query_map(["task", ""], |row| row.get::<_, String>(1))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(ids, ["eligible"]);
    assert!(query.get_status(StatementStatus::VmStep) < 100);
    db.execute("UPDATE records SET value=json_set(value,'$.pending_wakeup',json('true'),'$.cloud_subscription',NULL) WHERE task='task' AND id LIKE 'other-%'", []).unwrap();
    let mut next = db.prepare(PENDING_TASK_SQL).unwrap();
    let id: String = next
        .query_row(["task", "other-998"], |row| row.get(1))
        .unwrap();
    assert_eq!(id, "other-999");
    assert!(next.get_status(StatementStatus::VmStep) < 100);
    assert!(
        load(&db, Scope::PendingTask("task", "other-999")).unwrap()["operations"]
            .as_object()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn source_refcounts_follow_activation_cancellation_and_bounded_cleanup() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    for index in 0..100 {
        let id = format!("source-{index}");
        update(&path, Scope::Row("observations", &id), |state| {
            state["observations"][&id] =
                json!({"events":[{"text":"payload"}],"checkpoint":{"cursor":10}});
            Ok(())
        })
        .unwrap();
        update(&path, Scope::Row("observers", "ui"), |state| {
            state["observers"]["ui"] =
                json!({"id":"ui","status":"observing","observation_id":id,"expires_at":100});
            Ok(())
        })
        .unwrap();
        assert!(!unreferenced(&path).unwrap().contains(&id));
        for retired in unreferenced(&path).unwrap() {
            remove_unreferenced(&path, &retired).unwrap();
        }
        let count: i64 = open(&path)
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM records WHERE section='observations'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            count, 1,
            "Old activations must not accumulate collector histories"
        );
    }
    update(&path, Scope::Row("operations", "ci"), |state| {
        state["operations"]["ci"] = json!({"task_id":"task","ci_binding":"attempt",
            "observation_id":"source-99","status":"needs_attention"});
        Ok(())
    })
    .unwrap();
    update(&path, Scope::Row("observers", "ui"), |state| {
        state["observers"]["ui"]["status"] = json!("stopped");
        Ok(())
    })
    .unwrap();
    assert!(
        unreferenced(&path).unwrap().is_empty(),
        "An uncertain delivery retains its source"
    );
    update(&path, Scope::Row("operations", "ci"), |state| {
        state["operations"]["ci"]["delivery_rejected"] = json!(true);
        Ok(())
    })
    .unwrap();
    for retired in unreferenced(&path).unwrap() {
        remove_unreferenced(&path, &retired).unwrap();
    }
    assert_eq!(
        open(&path)
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM records WHERE section='observations'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}

#[test]
fn activation_preserves_a_batch_already_captured_by_another_collector() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    let pending = json!({"task_id":"task","observation_id":"source","status":"pending","events":[{"id":"captured"}]});
    transact(&path, |state| {
        state["observations"]["source"] = json!({"events":[],"checkpoint":{}});
        state["operations"]["wait"] = pending.clone();
        Ok(())
    })
    .unwrap();
    assert_eq!(
        update(&path, Scope::Activation("source", "wait"), |state| Ok(
            state["operations"]["wait"].clone()
        ))
        .unwrap(),
        pending
    );
    assert_eq!(
        read(&path, Scope::Row("operations", "wait"), |state| Ok(state
            ["operations"]["wait"]
            .clone()))
        .unwrap(),
        pending
    );
}

#[test]
fn failed_projection_rolls_back_subscription_and_collector_reference() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    transact(&path, |state| {
        state["observations"]["source"] = json!({"events":[]});
        for id in ["first", "second"] {
            state["operations"][id] =
                json!({"task_id":"task","observation_id":"source","status":"armed"});
        }
        Ok(())
    })
    .unwrap();
    open(&path)
        .unwrap()
        .execute(
            "UPDATE records SET metadata='invalid' WHERE section='operations' AND id='second'",
            [],
        )
        .unwrap();
    update_and_read(
        &path,
        Scope::Row("operations", "first"),
        |_, state| {
            state["operations"]["first"]["status"] = json!("cancelled");
            Ok(())
        },
        Scope::TaskProjection("task"),
    )
    .unwrap_err();
    assert_eq!(
        read(&path, Scope::Row("operations", "first"), |state| Ok(state
            ["operations"]["first"]["status"]
            .clone()))
        .unwrap(),
        "armed"
    );
    assert_eq!(
        open(&path)
            .unwrap()
            .query_row(
                "SELECT consumers FROM records WHERE section='observations' AND id='source'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        2
    );
}

#[test]
fn renewal_waits_for_an_in_process_collection_transaction() {
    use std::sync::mpsc;
    use std::thread;

    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    let (collecting, collection_started) = mpsc::channel();
    let (commit, release_collection) = mpsc::channel();
    let (renewing, renewal_started) = mpsc::channel();
    let (renewed, renewal_finished) = mpsc::channel();

    let path = path.as_path();
    thread::scope(|scope| {
        let collection = scope.spawn(move || {
            update(path, Scope::Row("observations", "source"), |state| {
                state["observations"]["source"] = json!({"sequence":1});
                collecting.send(()).unwrap();
                release_collection.recv().unwrap();
                Ok(())
            })
        });
        collection_started.recv().unwrap();
        let renewal = scope.spawn(move || {
            renewing.send(()).unwrap();
            renewed
                .send(update(path, Scope::Row("observers", "ui"), |state| {
                    state["observers"]["ui"] = json!({"expires_at": 90_000});
                    Ok(())
                }))
                .unwrap();
        });
        renewal_started.recv().unwrap();
        let while_collecting = renewal_finished.recv_timeout(Duration::from_millis(750));
        commit.send(()).unwrap();
        collection.join().unwrap().unwrap();
        renewal.join().unwrap();

        assert!(matches!(
            while_collecting,
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        renewal_finished.recv().unwrap().unwrap();
    });
}

#[test]
fn task_projection_releases_delivered_snapshots_without_deleting_receipts() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    let receipt = json!({
        "task_id": "task",
        "subscription_key": "wait",
        "status": "delivered",
        "source": {
            "kind": "repository",
            "providerId": "@wegent/dsh-connection-git/github",
            "name": "owner/repo",
            "profile": "[\"https://github.com\",\"fixture\"]",
            "monitoredObjects": [{"entityKind": "change_request", "number": 1}],
        },
        "resource_states": [{"data": {"summary": "x".repeat(16_384)}}],
        "handled_events": [{
            "topicId": "https://github.com/owner/repo/pull/1",
            "external": {"headSha": "head", "objectKind": "check_run", "conclusion": "failure"},
        }],
    });
    update(&path, Scope::All, |state| {
        state["operations"]["failure"] = receipt.clone();
        state["operations"]["success"] = receipt.clone();
        state["operations"]["success"]["handled_events"][0]["external"]["conclusion"] =
            json!("success");
        Ok(())
    })
    .unwrap();
    let connection = open(&path).unwrap();
    connection
        .execute_batch(
            "DROP INDEX records_ci_settlement;
             DROP INDEX records_task_binding;
             DROP INDEX records_task_projection;
             DROP INDEX records_task_active;
             DROP INDEX records_task_ci_waits;
             WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<2000)
             INSERT INTO records
             SELECT section, 'receipt-' || n, value, task, source, status, expires, cloud,
                    active, metadata, waiting, consuming, consumers, stop_pending, stop_attempt
             FROM records CROSS JOIN seq WHERE section='operations' AND id='success';",
        )
        .unwrap();
    drop(connection);
    prepare_existing(&path).unwrap();

    let connection = open(&path).unwrap();
    connection
        .execute(
            "INSERT INTO records SELECT section, 'cancel-' || id,
        json_object('status','cancelled','cloud_cancel_pending',json('true'),'ci_binding','prior'),
        'other',source,'cancelled',NULL,cloud,1,'null',0,0,0,0,stop_attempt
        FROM records WHERE id LIKE 'receipt-%'",
            [],
        )
        .unwrap();
    let mut pending = connection.prepare(PENDING_CI_SQL).unwrap();
    assert!(!pending
        .query_row(["other"], |row| row.get::<_, bool>(0))
        .unwrap());
    assert!(pending.get_status(StatementStatus::VmStep) < 200);
    connection.execute("UPDATE records SET value=json_set(value,'$.ci_settlement_pending',json('true')) WHERE id='cancel-receipt-1'", []).unwrap();
    assert!(has_pending_ci_settlement(&path, "other").unwrap());
    read(&path, Scope::TaskBinding("other", None), |state| {
        assert!(state["operations"].as_object().unwrap().is_empty());
        Ok(())
    })
    .unwrap();
    let mut active = connection.prepare(ACTIVE_TASK_WAITS_SQL).unwrap();
    assert!(!active.exists(["task"]).unwrap());
    assert!(
        active.get_status(StatementStatus::VmStep) < 200,
        "role cancellation must not scan completed delivery receipts"
    );
    let mut active = connection.prepare(ACTIVE_TASK_WAITS_SQL).unwrap();
    assert_eq!(
        active
            .query_map(["other"], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap(),
        ["cancel-receipt-1"]
    );
    assert!(
        active.get_status(StatementStatus::VmStep) < 200,
        "role cancellation must skip pending cloud acknowledgements"
    );
    let mut projection = connection.prepare(TASK_PROJECTION_SQL).unwrap();
    assert_eq!(
        projection
            .query_map(["task"], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap(),
        ["failure"]
    );
    assert!(
        projection.get_status(StatementStatus::VmStep) < 200,
        "projection must not scan omitted delivery receipts"
    );
    read(&path, Scope::TaskProjection("task"), |state| {
        let operations = state["operations"].as_object().unwrap();
        assert_eq!(operations.len(), 1);
        assert_eq!(
            operations["failure"]["handled_events"],
            receipt["handled_events"]
        );
        assert!(operations["failure"].get("resource_states").is_none());
        Ok(())
    })
    .unwrap();
    read(&path, Scope::Task("task"), |state| {
        assert_eq!(state["operations"]["failure"], receipt);
        assert_eq!(state["operations"]["receipt-2000"]["status"], "delivered");
        Ok(())
    })
    .unwrap();
}

#[test]
fn damaged_active_cleanup_blocks_only_its_own_task_after_restart() {
    use crate::runtime_work::handler::control::tests::EnvGuard;
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _env = EnvGuard::home(root.path().to_str().unwrap());
    let new_handler = || RuntimeWorkRpcHandler::new("control-test-device", "unused");
    let seed = new_handler();
    let path = seed.event_subscription_path();
    let operation = |task: &str, id: &str| {
        crate::runtime_work::handler::control::execution::continuation_operation_id(
            "control-test-device",
            task,
            &format!("connection-event:{id}"),
        )
    };
    let bad = seed.subscription_id("held", "bad");
    let sibling = seed.subscription_id("held", "sibling");
    let other = seed.subscription_id("healthy", "other");
    transact(&path, |state| {
        for (task, key) in [("held", "bad"), ("held", "sibling"), ("healthy", "other")] {
            let id = seed.subscription_id(task, key);
            state["operations"][&id] = json!({
                "task_id":task, "status":"cancelled", "ci_binding":"scope",
                "device_id":seed.device_id, "operation_id":operation(task, &id), "subscription_key":key
            });
        }
        Ok(())
    })
    .unwrap();
    drop(seed);
    let db = open(&path).unwrap();
    assert_eq!(
        db.execute(
            "UPDATE records SET value='{' WHERE section='operations' AND id=?1
         AND active=1 AND expires IS NULL",
            [&bad]
        )
        .unwrap(),
        1
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    for _ in 0..2 {
        let handler = new_handler();
        let error = runtime
            .block_on(handler.dispatch_conversation_connection_events(true, false))
            .unwrap_err();
        assert_eq!(error.code, "control_storage_failed");
        let record = |id| {
            read(&path, Scope::Row("operations", id), |s| {
                Ok(s["operations"][id].clone())
            })
        };
        assert_eq!(record(&bad).unwrap_err().code, "control_storage_failed");
        assert!(ci::queue_cleanup_pending(&record(&sibling).unwrap()));
        assert_eq!(
            record(&other).unwrap()["ci_queue_cleaned"],
            operation("healthy", &other)
        );
    }
}

#[test]
fn queue_recovery_isolates_malformed_legacy_cancellations_before_and_after_indexing() {
    let _lock = crate::test_env::lock();
    for limit in [1, 2] {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(recover_mixed_ci_queue(limit));
    }
}

async fn recover_mixed_ci_queue(limit: usize) {
    use crate::runtime_work::handler::{
        control::tests::EnvGuard,
        tests::native_history_test_support::install_native_model_discovery,
        turns::read_runtime_turn_state, RuntimeSettings,
    };
    let root = tempfile::tempdir().unwrap();
    let _env = EnvGuard::home(root.path().to_str().unwrap());
    let mut handler = RuntimeWorkRpcHandler::new("control-test-device", "unused");
    install_native_model_discovery(&mut handler, root.path());
    handler
        .startup_recovery_deferred
        .store(true, Ordering::Release);
    let path = handler.event_subscription_path();
    transact(&path, |state| {
        for task in ["healthy", "damaged"] {
            state["operations"][task] = json!({
                "task_id": task, "status": "cancelled", "operation_id": "old"
            });
            state["operations"][format!("new-{task}")] = json!({
                "task_id": task, "status": "pending", "operation_id": "new",
                "source":{"name":"Repository"}, "events":[{"id":"terminal","text":"Checks failed"}],
                "resource_event_keys":["a".repeat(64)]
            });
        }
        Ok(())
    })
    .unwrap();
    let turn = |task: &str, operation: &str| {
        let mut request = ExecutionRequest {
            subtask_id: format!("{task}-input"),
            prompt: json!(task),
            ..Default::default()
        };
        request.extra.insert("user_id".into(), json!(0));
        request
            .extra
            .insert("runtime_command_input".into(), json!({"prompt":task}));
        request.extra.insert(
            "origin".into(),
            json!({"type":"stand_in_task","sourceTaskId":"parent"}),
        );
        request
            .extra
            .insert("resource_event_keys".into(), json!(["a".repeat(64)]));
        request
            .extra
            .insert("runtime_command_id".into(), json!(operation));
        SpawnTurnRequest::new(task.into(), "codex".into(), request)
    };
    for task in ["damaged", "healthy"] {
        handler.queue_turn(turn(task, "new")).await.unwrap();
    }
    // The two commands were valid when queued. Damage only the unrelated
    // older receipt before recovery, never the command being admitted.
    open(&path)
        .unwrap()
        .execute_batch(
            "DROP INDEX records_task_operation;
         UPDATE records SET value='{' WHERE section='operations' AND id='damaged';",
        )
        .unwrap();
    assert!(needs_preparation(&path).unwrap());
    if limit == 2 {
        prepare_existing(&path).unwrap();
    }
    handler
        .check_ci_queue(|check| {
            check(&turn("healthy", "new"))?;
            assert_eq!(
                check(&turn("healthy", "old")).unwrap_err().code,
                "subscription_cancelled"
            );
            assert_eq!(
                check(&turn("damaged", "new")).unwrap_err().code,
                "control_storage_failed"
            );
            Ok(())
        })
        .unwrap();
    let mut reopened = RuntimeWorkRpcHandler::new("control-test-device", "unused");
    reopened.restore_startup_semaphore = Arc::new(tokio::sync::Semaphore::new(0));
    reopened.turn_scheduler.lock().unwrap().settings = RuntimeSettings::uniform(limit);
    assert_eq!(
        reopened
            .force_start_queued_turn("damaged")
            .await
            .unwrap_err()
            .code,
        "control_storage_failed"
    );
    let queue = || {
        read_runtime_turn_state(&reopened.turn_queue_path)
            .unwrap()
            .queued_turns
    };
    assert_eq!(queue().len(), 2);
    assert_eq!(needs_preparation(&path).unwrap(), limit == 1);
    assert!(reopened.drain_queued_turns().await.unwrap());
    let remaining = queue();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].local_task_id, "damaged");
    let next = reopened.drain_queued_turns().await;
    if limit == 1 {
        assert!(!next.unwrap());
    } else {
        assert_eq!(next.unwrap_err().code, "control_storage_failed");
    }
    assert_eq!(queue().len(), 1);
    prepare_existing(&path).unwrap();
    assert!(!needs_preparation(&path).unwrap());
}

#[test]
fn fail_resuming_goal_operations_uses_operation_index_and_batches_projection() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("events.sqlite");
    transact(&path, |state| {
        for index in 0..2000 {
            state["operations"][format!("history-{index}")] = json!({
                "task_id": "task",
                "status": "cancelled",
                "operation_id": format!("old-op-{index}"),
                "events": [{"text": "x".repeat(512)}],
            });
        }
        state["operations"]["target-1"] = json!({
            "task_id": "task",
            "subscription_key": "target-1",
            "status": "resuming_goal",
            "operation_id": "op-1",
        });
        state["operations"]["target-2"] = json!({
            "task_id": "task",
            "subscription_key": "target-2",
            "status": "resuming_goal",
            "operation_id": "op-2",
        });
        state["operations"]["guided"] = json!({
            "task_id": "task",
            "subscription_key": "guided",
            "status": "resuming_goal",
            "operation_id": "op-guided",
            "native_guidance": "accepted",
        });
        state["operations"]["reused"] = json!({
            "task_id": "task",
            "subscription_key": "reused",
            "status": "resuming_goal",
            "operation_id": "op-reused",
            "reused_operation_id": "earlier-op",
        });
        state["operations"]["other-resuming"] = json!({
            "task_id": "task",
            "subscription_key": "other-resuming",
            "status": "resuming_goal",
            "operation_id": "op-other",
        });
        Ok(())
    })
    .unwrap();

    // Simulate an existing v1 database opened before the operation expression index existed.
    let connection = open(&path).unwrap();
    connection
        .execute("DROP INDEX IF EXISTS records_task_operation", [])
        .unwrap();
    drop(connection);

    // Live recovery must never build an index on an existing database.
    assert!(fail_resuming_goal_operations(&path, "task", &["op-1"]).is_err());
    assert!(!has_task_operation_indexes(&open(&path).unwrap()).unwrap());
    prepare_existing(&path).unwrap();
    prepare_existing(&path).unwrap();
    assert!(fail_resuming_goal_operations(
        &path,
        "task",
        &["op-guided", "op-reused", "op-missing"]
    )
    .unwrap()
    .is_none());
    let connection = open(&path).unwrap();
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(
        version, 1,
        "index migration must preserve rollback compatibility"
    );
    let mut query = connection
        .prepare(concat!(
            "SELECT id FROM records \
             WHERE section='operations' AND task=?1 AND status='resuming_goal' AND ",
            matches_operation!()
        ))
        .unwrap();
    assert_eq!(
        query
            .query_row(params!["task", "op-1"], |row| row.get::<_, String>(0))
            .unwrap(),
        "target-1"
    );
    assert_eq!(query.get_status(StatementStatus::FullscanStep), 0);
    assert!(
        query.get_status(StatementStatus::VmStep) < 100,
        "lookup must stay O(log n) via records_task_operation"
    );
    drop(query);
    let mut cancelled = prepare_task_query(&connection, CANCELLED_OPERATION_SQL).unwrap();
    assert!(!cancelled
        .query_row(params!["task", "missing"], |row| row.get::<_, bool>(0))
        .unwrap());
    assert!(cancelled.get_status(StatementStatus::VmStep) < 100);
    drop(cancelled);
    drop(connection);

    let projected = fail_resuming_goal_operations(&path, "task", &["op-1", "op-2"])
        .unwrap()
        .expect("matching rows should return one batched task projection");
    let projected_ops = projected["operations"].as_object().unwrap();
    for id in ["target-1", "target-2"] {
        assert_eq!(projected_ops[id]["status"], "needs_attention");
        assert_eq!(projected_ops[id]["error_code"], "event_admission_failed");
        let saved = read(&path, Scope::Row("operations", id), |state| {
            Ok(state["operations"][id].clone())
        })
        .unwrap();
        assert_eq!(saved["status"], "needs_attention");
        assert_eq!(saved["error_code"], "event_admission_failed");
    }
    for untouched in ["guided", "reused", "other-resuming"] {
        let saved = read(&path, Scope::Row("operations", untouched), |state| {
            Ok(state["operations"][untouched].clone())
        })
        .unwrap();
        assert_eq!(saved["status"], "resuming_goal");
    }
}

#[test]
fn issue_assignment_receipts_follow_ci_settlement() {
    let _lock = crate::test_env::lock();
    for (terminal, expected, finish_at) in [
        ("delivered", "waiting_user", "before"),
        ("delivered", "waiting_user", "during"),
        ("delivered", "waiting_user", "after"),
        ("delivered", "waiting_user", "queued"),
        ("cancelled", "cancelled", "before"),
        ("cancelled", "cancelled", "late"),
        ("cancelled", "cancelled", "late_queued"),
        ("cancelled", "cancelled", "late_sole"),
        ("cancelled", "cancelled", "late_worktree"),
        ("delivered", "failed", "discarded"),
        ("cancelled", "cancelled", "visible"),
        ("cancelled", "cancelled", "replace"),
        ("cancelled", "cancelled", "next_replace"),
        ("needs_attention", "failed", "before"),
        ("needs_attention", "failed", "late"),
    ] {
        verify_issue_ci_receipt(terminal, expected, finish_at);
    }
}

fn verify_issue_ci_receipt(terminal: &str, expected: &str, finish_at: &str) {
    use crate::runtime_work::handler::{control::tests::EnvGuard, stand_in_outcome::Outcome};
    let root = tempfile::tempdir().unwrap();
    let _env = EnvGuard::home(root.path().to_str().unwrap());
    let database = root.path().join("runtime.sqlite");
    let open_handler = || {
        let mut handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
        handler.store =
            RuntimeWorkStore::open_device(root.path().join("runtime/index.json"), &database, true);
        handler
    };
    let mut handler = open_handler();
    let mut link = RuntimeTaskLink::new_pending(
        "caller".into(),
        root.path().to_string_lossy().into_owned(),
        "Issue".into(),
    );
    link.runtime_handle = json!({
        "origin":{"type":"issue_dispatch","initiatedBy":"stand_in","deviceId":handler.device_id,
            "runtimeTaskId":"caller","loopItemId":"123","publicConversation":true,
            "trigger":"assignment","projectStore":"cloud","userId":7,
            "roundId":"direct","assignmentId":"assignment","humanAssignmentId":"assignment",
            "cloudProjectId":"project","backendUrl":"https://backend.invalid"},
        "lastTurnId":"native-turn","executionRequest":{"runtime_command_id":"original",
            "standInReportTo":{"userId":7},"user_id":7}
    });
    let mut wait = json!({"task_id":"caller", "device_id":handler.device_id,
        "ci_binding":ci::binding(&link).unwrap(),"wait_for_event":true,"status":"armed"});
    handler.store.upsert_task(link);
    let checks = handler.subscription_id("caller", "checks");
    let checks = checks.as_str();
    handler.save_event_subscription(checks, &wait).unwrap();
    let other = if terminal == "cancelled" { "!" } else { "z" };
    let interrupt = "CREATE TRIGGER interrupt_write BEFORE UPDATE ON runtime_work_tasks
                    BEGIN SELECT RAISE(ABORT, 'projection interrupted'); END;";
    let sql = rusqlite::Connection::open(&database).unwrap();
    let finish_turn = |handler: &RuntimeWorkRpcHandler, outcome| {
        let turn = handler.start_local_task_execution(
            "caller".into(),
            tokio::sync::oneshot::channel().0,
            tokio::sync::oneshot::channel().1,
        );
        assert!(handler.finish_local_shell_task("caller", turn, "done", outcome));
    };
    if finish_at == "next_replace" {
        handler.save_event_subscription("trigger", &wait).unwrap();
        finish_turn(&handler, Outcome::Risk);
        late_waits::begin_next_turn(&handler, &wait);
    }
    let late = late_waits::interrupted(finish_at);
    if late {
        late_waits::interrupt_projection(&handler, &wait, other, finish_at, &sql, interrupt);
    } else if terminal != "delivered" {
        handler.save_event_subscription(other, &wait).unwrap();
    }
    finish_turn(&handler, Outcome::Risk);
    let waiting = handler.store.get_task("caller").unwrap();
    assert!(handler.stand_in_result_delivery(&waiting).is_none());
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let check_receipt = |handler: &RuntimeWorkRpcHandler, state: &str| {
        handler
            .queue_assignment_runtime_states("https://backend.invalid", 7, &store)
            .unwrap();
        let receipts = store.pending_assignment_receipts().unwrap();
        assert_eq!(receipts.len(), 1);
        assert_eq!(receipts[0].1["dispatch"]["state"], state);
        store
            .complete_assignment_receipt(&receipts[0].0, &receipts[0].1)
            .unwrap();
        handler
            .queue_assignment_runtime_states("https://backend.invalid", 7, &store)
            .unwrap();
        assert!(store.pending_assignment_receipts().unwrap().is_empty());
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    check_receipt(&handler, "running");
    if late || matches!(finish_at, "visible" | "discarded") {
        runtime.block_on(late_waits::close(
            &handler,
            wait,
            other,
            terminal,
            finish_at,
            open_handler,
        ));
        drop(handler);
        handler = open_handler();
        runtime
            .block_on(handler.dispatch_conversation_connection_events(true, false))
            .unwrap();
        let settled = handler.store.get_task("caller").unwrap();
        assert!(!ci::waiting(&settled));
        let status = &settled.runtime_handle["standInResult"]["status"];
        assert_eq!(status, expected, "{finish_at}");
    } else if terminal == "delivered" {
        // A cancellation from the first turn must not settle the next turn
        // even if both terminal writes are interrupted and replayed oldest first.
        let mut cancel = wait.clone();
        cancel["status"] = json!("cancelled");
        sql.execute_batch(interrupt).unwrap();
        assert_eq!(
            handler
                .save_event_subscription(checks, &cancel)
                .unwrap_err()
                .code,
            "control_storage_failed"
        );
        sql.execute_batch("DROP TRIGGER interrupt_write").unwrap();
        handler
            .store
            .try_update_task("caller", |link| {
                link.runtime_handle["executionRequest"]["runtime_command_id"] = json!("next");
                link.runtime_handle["lastTurnId"] = json!("next-turn");
            })
            .unwrap();
        handler.reconcile_ci_before_launch("caller").unwrap();
        assert_eq!(handler.store.read_task("caller", ci::waiting), Some(false));
        handler.save_event_subscription("next", &wait).unwrap();
        if finish_at == "before" {
            finish_turn(&handler, Outcome::Risk);
        }
        wait["status"] = json!(terminal);
        wait["reused_operation_id"] = json!("next");
        sql.execute_batch(interrupt).unwrap();
        assert_eq!(
            handler
                .save_event_subscription("next", &wait)
                .unwrap_err()
                .code,
            "control_storage_failed"
        );
        sql.execute_batch("DROP TRIGGER interrupt_write").unwrap();
        if finish_at == "during" {
            // The native turn ID becomes known after the terminal journal write
            // but before the projection can clear the wait from the task.
            handler
                .store
                .try_update_task("caller", |link| {
                    link.runtime_handle["lastTurnId"] = json!("completed-turn");
                })
                .unwrap();
            finish_turn(&handler, Outcome::Event("CI".into()));
        }
        handler.save_event_subscription(checks, &cancel).unwrap();
        assert_eq!(
            handler.store.get_task("caller").unwrap().runtime_handle["standInResult"]["status"],
            "waiting_ci"
        );
        handler.save_event_subscription("next", &wait).unwrap();
        if matches!(finish_at, "after" | "queued") {
            read(
                &handler.event_subscription_path(),
                Scope::ActiveOperations,
                |state| {
                    assert_eq!(state["operations"][checks]["ci_settlement_pending"], true);
                    Ok(())
                },
            )
            .unwrap();
            if finish_at == "queued" {
                handler
                    .store
                    .try_update_task("caller", |link| {
                        let mut request = runtime_event_request_from_link(link);
                        request
                            .extra
                            .insert("standInReportTo".into(), json!({"userId":7}));
                        request
                            .extra
                            .insert("runtime_command_id".into(), json!("queued"));
                        request
                            .extra
                            .insert("resource_event_keys".into(), json!(["a".repeat(64)]));
                        store_runtime_execution_request(&mut link.runtime_handle, &request);
                        assert!(link.runtime_handle["executionRequest"]
                            .get("resource_event_keys")
                            .is_none());
                    })
                    .unwrap();
            }
            finish_turn(&handler, Outcome::Event("CI".into()));
            runtime
                .block_on(handler.dispatch_conversation_connection_events(true, false))
                .unwrap();
        }
    } else {
        // Both journal transactions commit, but neither task projection does.
        // Vary both the terminal status and the ordering of the operation keys.
        sql.execute_batch(interrupt).unwrap();
        let first = if terminal == "cancelled" {
            "needs_attention"
        } else {
            "cancelled"
        };
        for (id, status) in [(other, first), (checks, terminal)] {
            wait["status"] = json!(status);
            wait["delivery_rejected"] = json!(status == "needs_attention");
            if status == "needs_attention" {
                wait["error_code"] = json!("assignment_revoked");
            } else {
                wait["error_code"] = Value::Null;
            }
            assert_eq!(
                handler.save_event_subscription(id, &wait).unwrap_err().code,
                "control_storage_failed"
            );
        }
        read(
            &handler.event_subscription_path(),
            Scope::ActiveOperations,
            |state| {
                let operations = &state["operations"];
                assert_eq!(operations.as_object().unwrap().len(), 2);
                assert_eq!(operations[other]["ci_settlement_pending"], true);
                assert_eq!(operations[other]["ci_settlement_owner"], false);
                assert_eq!(operations[checks]["ci_settlement_pending"], true);
                assert!(operations[checks]["ci_settlement_owner"].is_string());
                Ok(())
            },
        )
        .unwrap();
        if terminal == "needs_attention" {
            wait["status"] = json!("cancelled");
            assert_eq!(
                handler
                    .save_event_subscription(checks, &wait)
                    .unwrap_err()
                    .code,
                "invalid_event_subscription"
            );
        }
        sql.execute_batch("DROP TRIGGER interrupt_write").unwrap();
        drop(handler);
        handler = open_handler();
        if terminal == "needs_attention" {
            let interrupted = handler.store.get_task("caller").unwrap();
            runtime
                .block_on(handler.cancel_role_ci_waits(&interrupted))
                .unwrap();
            let recovered = handler.store.get_task("caller").unwrap();
            assert_eq!(
                recovered.runtime_handle["standInResult"]["status"],
                "failed"
            );
            assert_eq!(
                recovered.runtime_handle["standInResult"]["errorCode"],
                "assignment_revoked"
            );
        }
        runtime
            .block_on(handler.dispatch_conversation_connection_events(true, false))
            .unwrap();
    }
    read(
        &handler.event_subscription_path(),
        Scope::ActiveOperations,
        |state| {
            assert!(state["operations"].as_object().unwrap().is_empty());
            Ok(())
        },
    )
    .unwrap();
    check_receipt(&handler, late_waits::receipt(finish_at, expected));
    let settled = handler.store.get_task("caller").unwrap();
    let result = &settled.runtime_handle["standInResult"];
    if finish_at == "discarded" {
        assert_eq!(result["status"], "failed");
        assert_eq!(result["ciDeliveryRejected"], true);
        assert_eq!(result["errorCode"], "ci_command_discarded");
    } else if terminal == "delivered" {
        if finish_at != "before" {
            assert_eq!(result["businessOutcome"], "unconfirmed");
            assert_eq!(result["reportOnly"], false);
        } else {
            assert_eq!(result["businessOutcome"], "risk");
        }
        assert_eq!(result["status"], "done");
    } else if terminal == "needs_attention" || finish_at == "before" {
        // Earlier rejections remain visible with their reason even when a
        // different subscription closes the assignment.
        let subscriptions = settled.runtime_handle["connectionEventSubscriptions"]
            .as_array()
            .unwrap();
        assert!(subscriptions
            .iter()
            .any(|item| item["status"] == "needs_attention"
                && item["error_code"] == "assignment_revoked"));
        if expected == "failed" {
            assert_eq!(result["ciDeliveryRejected"], true);
            assert_eq!(result["errorCode"], "assignment_revoked");
        }
    }
    assert!(result.get("ciOutcome").is_none());
}

#[test]
fn goal_cancellation_cannot_be_overwritten_by_an_earlier_ci_projection() {
    use crate::runtime_work::handler::control::tests::EnvGuard;
    let _env_lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _env = EnvGuard::home(root.path().to_str().unwrap());
    let handler = RuntimeWorkRpcHandler::new("test-device", "/bin/false");
    let task = "assigned";
    let mut link = RuntimeTaskLink::new_pending(
        task.into(),
        root.path().to_string_lossy().into_owned(),
        "Issue".into(),
    );
    link.runtime_handle = json!({"origin":{"type":"stand_in_task","sourceTaskId":"parent","deviceId":handler.device_id}});
    let wait = json!({"task_id":task,"device_id":handler.device_id,"status":"armed",
        "ci_binding":ci::binding(&link).unwrap(),"wait_for_event":true,
        "waiting_goal":{"objective":"Check build"}});
    handler.store.upsert_task(link);
    assert!(std::panic::catch_unwind(|| {
        let _guard = lock_projection(task);
        panic!("interrupted projection");
    })
    .is_err());
    handler.save_event_subscription("checks", &wait).unwrap();
    assert_eq!(handler.store.read_task(task, ci::waiting), Some(true));

    std::thread::scope(|threads| {
        let projection = lock_projection(task);
        let snapshot = read(
            &handler.event_subscription_path(),
            Scope::TaskProjection(task),
            |state| Ok(state.clone()),
        )
        .unwrap();
        let (started, cancelling) = std::sync::mpsc::sync_channel(0);
        let runtime = &handler;
        let cancel = threads.spawn(move || {
            started.send(()).unwrap();
            runtime.cancel_connection_goal_waits(task, Some("paused"), None);
        });
        cancelling.recv().unwrap();
        assert!(handler.project_task_connection_subscriptions(&projection, snapshot));
        drop(projection);
        cancel.join().unwrap();
    });
    let current = handler.store.get_task(task).unwrap();
    assert!(!ci::waiting(&current));
    assert_eq!(
        current.runtime_handle["connectionEventSubscriptions"],
        json!([])
    );
}

#[test]
fn sequential_ci_wait_cancellations_keep_observed_closure_indexed_and_settle_once() {
    use crate::runtime_work::handler::{control::tests::EnvGuard, stand_in_outcome::Outcome};
    let _env_lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _env = EnvGuard::home(root.path().to_str().unwrap());
    let database = root.path().join("runtime.sqlite");
    let mut handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
    handler.store =
        RuntimeWorkStore::open_device(root.path().join("runtime/index.json"), &database, true);
    let mut link = RuntimeTaskLink::new_pending(
        "caller".into(),
        root.path().to_string_lossy().into_owned(),
        "Issue".into(),
    );
    link.runtime_handle = json!({
        "origin":{"type":"stand_in_task","initiatedBy":"stand_in","deviceId":handler.device_id,
            "sourceTaskId":"parent","standInId":"developer","userId":7,
            "roleDelegation":{"ancestors":["parent"],"root":"caller"}},
        "lastTurnId":"native-turn",
        "executionRequest":{"runtime_command_id":"original","user_id":7,
            "standInDelegation":{"userId":7,"sourceTaskId":"parent","attempt":0,
                "roleDelegation":{"ancestors":["parent"],"root":"caller"}}}
    });
    let binding = ci::binding(&link).unwrap();
    let mut wait = json!({
        "task_id":"caller","device_id":handler.device_id,
        "ci_binding":binding,"wait_for_event":true,"status":"pending"
    });
    handler.store.upsert_task(link);
    let ids: Vec<String> = (0..12).map(|index| format!("wait-{index:02}")).collect();
    for id in &ids {
        handler.save_event_subscription(id, &wait).unwrap();
    }
    let sql = rusqlite::Connection::open(&database).unwrap();
    sql.execute_batch(
        "CREATE TRIGGER interrupt_late BEFORE UPDATE ON runtime_work_tasks
         BEGIN SELECT RAISE(ABORT, 'late wait projection interrupted'); END;",
    )
    .unwrap();
    // Seed non-CI waits and many armed late waits whose IDs both precede and
    // interleave the observed waits, all committed after the observed prefix.
    let late_ids: Vec<String> = (0..80)
        .map(|index| {
            if index % 2 == 0 {
                format!("a-late-{index:03}")
            } else {
                format!("wait-{:02}-late-{index:03}", index % ids.len())
            }
        })
        .collect();
    let mut late_wait = wait.clone();
    late_wait["status"] = json!("armed");
    transact(&handler.event_subscription_path(), |state| {
        for index in 0..100 {
            state["operations"][format!("non-ci-{index:03}")] = json!({
                "task_id":"caller","device_id":handler.device_id,
                "status":"armed","wait_for_event":false
            });
        }
        Ok(())
    })
    .unwrap();
    for late_id in &late_ids {
        assert_eq!(
            handler
                .save_event_subscription(late_id, &late_wait)
                .unwrap_err()
                .code,
            "control_storage_failed"
        );
    }
    sql.execute_batch("DROP TRIGGER interrupt_late").unwrap();
    let turn = handler.start_local_task_execution(
        "caller".into(),
        tokio::sync::oneshot::channel().0,
        tokio::sync::oneshot::channel().1,
    );
    assert!(handler.finish_local_shell_task("caller", turn, "done", Outcome::Risk));
    let waiting = handler.store.get_task("caller").unwrap();
    assert_eq!(
        waiting.runtime_handle["standInResult"]["status"],
        "waiting_ci"
    );
    assert_eq!(
        waiting.runtime_handle["standInResult"]["ciWaits"]
            .as_object()
            .unwrap()
            .len(),
        ids.len()
    );
    let observed_seq = waiting.runtime_handle["standInResult"]["ciWaitsSeq"]
        .as_u64()
        .unwrap();
    assert_eq!(observed_seq, ids.len() as u64);
    handler
        .save_event_subscription(late_ids.last().unwrap(), &late_wait)
        .unwrap();

    // Verify covering index lookup returns the lowest-sequence active sibling
    // in O(log(N+M)) without scanning non-CI or higher-sequence late waits.
    {
        let connection = open(&handler.event_subscription_path()).unwrap();
        let mut query = connection
            .prepare(
                "SELECT id,
                        CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata,'$.ci_wait_seq'),0) ELSE 0 END
                 FROM records INDEXED BY records_task_ci_waits
                 WHERE section='operations' AND active=1 AND task=?1
                   AND status IN ('preparing','armed','pending')
                   AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.ci_binding') END=?2
                   AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.wait_for_event')=1 ELSE 0 END
                   AND id<>?3
                 ORDER BY CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata,'$.ci_wait_seq'),0) ELSE 0 END ASC, id ASC
                 LIMIT 1",
            )
            .unwrap();
        let (next_id, next_seq) = query
            .query_row(
                params!["caller", binding.as_str().unwrap(), "wait-00"],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64)),
            )
            .unwrap();
        assert_eq!(next_id, "wait-01");
        assert!(next_seq <= observed_seq);
        assert_eq!(query.get_status(StatementStatus::FullscanStep), 0);
        assert!(query.get_status(StatementStatus::VmStep) < 100);
    }

    wait["status"] = json!("cancelled");
    for (index, id) in ids.iter().enumerate() {
        handler.save_event_subscription(id, &wait).unwrap();
        read(
            &handler.event_subscription_path(),
            Scope::Row("operations", id),
            |state| {
                let saved = &state["operations"][id];
                let last = index + 1 == ids.len();
                assert_eq!(saved["ci_settlement_pending"] == true, last);
                if last {
                    assert_eq!(saved["ci_settlement_owner"], json!(id));
                    assert_eq!(
                        saved["ci_settlement_waits"],
                        waiting.runtime_handle["standInResult"]["ciWaits"]
                    );
                } else {
                    assert!(saved.get("ci_settlement_waits").is_none());
                }
                Ok(())
            },
        )
        .unwrap();
    }
    assert_eq!(
        handler.store.get_task("caller").unwrap().runtime_handle["standInResult"]["status"],
        "waiting_ci"
    );
    for late_id in &late_ids {
        handler.save_event_subscription(late_id, &wait).unwrap();
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime
        .block_on(handler.dispatch_conversation_connection_events(true, false))
        .unwrap();
    let settled = handler.store.get_task("caller").unwrap();
    assert!(!ci::waiting(&settled));
    assert_eq!(
        settled.runtime_handle["standInResult"]["status"],
        "cancelled"
    );
}
