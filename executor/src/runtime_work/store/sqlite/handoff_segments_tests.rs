// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn test_db() -> TaskDatabase {
    let connection = Connection::open_in_memory().unwrap();
    connection
        .pragma_update(None, "foreign_keys", true)
        .unwrap();
    connection.execute_batch(super::super::SCHEMA).unwrap();
    connection
        .execute_batch(super::super::SYNC_ENROLLMENTS_SCHEMA)
        .unwrap();
    connection
        .execute_batch(super::super::SYNC_INITIAL_TURNS_SCHEMA)
        .unwrap();
    connection
        .execute_batch(super::super::SYNC_TURN_PROVENANCE_SCHEMA)
        .unwrap();
    connection
        .execute_batch(super::super::PORTABLE_TURNS_SCHEMA)
        .unwrap();
    connection
        .execute_batch(super::super::TURN_REVISIONS_SCHEMA)
        .unwrap();
    super::super::visible_transcript::ensure(&connection).unwrap();
    portable_sync_feed::ensure(&connection).unwrap();
    ensure(&connection).unwrap();
    TaskDatabase {
        connection,
        checkpointing: false,
    }
}

// Assert the actual startup cache and full paged history independently.
fn reopened_history(
    store: &crate::runtime_work::store::RuntimeWorkStore,
    id: &str,
    active: usize,
) -> crate::runtime_work::store::RuntimeTaskLink {
    let mut task = store.get_task(id).unwrap();
    assert_eq!(
        task.runtime_handle["messages"]
            .as_array()
            .map_or(0, Vec::len),
        active
    );
    let (messages, total) = store
        .read_visible_messages_in_position_range(id, 0, 32)
        .unwrap();
    assert_eq!(messages.len(), total);
    task.runtime_handle["messages"] = Value::Array(messages);
    task
}

fn insert_task(db: &TaskDatabase, task_id: &str) {
    db.connection
        .execute(
            "INSERT INTO runtime_work_tasks(task_id, metadata, has_messages) VALUES (?1, ?2, 0)",
            params![task_id, b"{}".as_slice()],
        )
        .unwrap();
}

fn sample_commit(
    task_id: &str,
    expected: Option<&str>,
    new_seg: &str,
    client_msg: &str,
) -> HandoffCommitRequest {
    HandoffCommitRequest {
        task_id: task_id.to_owned(),
        expected_segment_id: expected.map(str::to_owned),
        initial_segment: HandoffInitialSegmentSeed {
            segment_id: "seg-0".to_owned(),
            runtime: "codex".to_owned(),
            provider_instance_id: None,
            provider_revision: None,
            model_label: "Codex · GPT-5.4".to_owned(),
            native_session_id: Some("thread-0".to_owned()),
            baseline_commit_oid: Some("abc123".to_owned()),
            start_ordinal: Some(0),
            end_ordinal: Some(3),
            started_at: 1000,
        },
        freeze_outgoing_session_id: Some("thread-0".to_owned()),
        freeze_outgoing_end_ordinal: Some(3),
        new_segment_id: new_seg.to_owned(),
        new_runtime: "claude_code".to_owned(),
        new_provider_instance_id: None,
        new_provider_revision: None,
        new_model_label: "Claude Sonnet".to_owned(),
        baseline_commit_oid: Some("def456".to_owned()),
        new_start_ordinal: Some(4),
        source_client_message_id: Some(client_msg.to_owned()),
        request_fingerprint: "fp-1".to_owned(),
        first_turn_id: "turn-1".to_owned(),
        launch_token: "boot-old:exec-1".to_owned(),
        handoff_reason: "provider_switch".to_owned(),
        handoff_meta: Some(serde_json::json!({"estimatedTokens": 2400, "omittedTurns": 0})),
        materialize_messages: Vec::new(),
        retry_input: br#"{"message":"original","prompt":"original"}"#.to_vec(),
        task_metadata_patch: None,
        now_ms: 2000,
    }
}

#[test]
fn commit_cas_idempotency_and_fingerprint_conflict() {
    let mut db = test_db();
    insert_task(&db, "task-1");

    // Wrong expected segment on fresh task fails CAS with zero mutation.
    let wrong = sample_commit("task-1", Some("seg-999"), "seg-1", "msg-1");
    assert_eq!(
        db.commit_handoff_segment(&wrong).unwrap(),
        HandoffCommitOutcome::SegmentConflict {
            actual_segment_id: None
        }
    );
    assert!(db.handoff_segments_for_task("task-1").unwrap().is_empty());

    // Valid initial commit creates frozen seg-0 and active seg-1.
    let valid = sample_commit("task-1", None, "seg-1", "msg-1");
    let HandoffCommitOutcome::Committed {
        segment,
        handoff_count,
    } = db.commit_handoff_segment(&valid).unwrap()
    else {
        panic!("expected committed");
    };
    assert_eq!(handoff_count, 1);
    assert_eq!(
        db.frozen_codex_threads(&["thread-0", "unrelated"]).unwrap(),
        std::collections::HashSet::from(["thread-0".to_owned()])
    );
    assert_eq!(segment.segment_id, "seg-1");
    assert!(db.handoff_retry_bytes("task-1", "seg-1").unwrap().is_some());
    assert!(!serde_json::to_string(&segment)
        .unwrap()
        .contains("original"));
    assert_eq!(
        segment.execution_state,
        HandoffExecutionState::PendingLaunch
    );
    assert_eq!(
        db.frozen_handoff_end_and_count("task-1")
            .unwrap()
            .map(|(end, _)| end),
        Some(3)
    );

    // Same client msg + same fingerprint replays idempotently.
    assert!(matches!(
        db.commit_handoff_segment(&valid).unwrap(),
        HandoffCommitOutcome::Replayed(seg) if seg.segment_id == "seg-1"
    ));

    // Same client msg + different fingerprint is rejected.
    let mut tampered = valid.clone();
    tampered.request_fingerprint = "fp-different".to_owned();
    assert_eq!(
        db.commit_handoff_segment(&tampered).unwrap(),
        HandoffCommitOutcome::IdempotencyConflict
    );
}

#[test]
fn unfinished_recovery_uses_partial_index_and_protects_live_boot() {
    let mut db = test_db();
    for i in 0..200 {
        let id = format!("task-{i:04}");
        insert_task(&db, &id);
        let mut req = sample_commit(&id, None, "seg-1", &format!("msg-{i}"));
        req.launch_token = if i == 199 {
            "boot-current:exec-live".to_owned()
        } else {
            format!("boot-old:exec-{i}")
        };
        db.commit_handoff_segment(&req).unwrap();
        if i < 198 {
            db.mark_handoff_segment_running(&id, "seg-1", &req.launch_token)
                .unwrap();
            db.finish_handoff_segment_first_turn(
                &id,
                "seg-1",
                HandoffExecutionState::Completed,
                Some(&format!("sess-{i}")),
            )
            .unwrap();
        }
    }

    let plan: String = db
        .connection
        .query_row(
            &format!("EXPLAIN QUERY PLAN {}", *lifecycle::UNFINISHED_PAGE),
            params!["running", "task-0180", 1, 32],
            |row| row.get(3),
        )
        .unwrap();
    assert!(plan.contains("SEARCH"), "unexpected plan: {plan}");
    assert!(plan.contains(UNFINISHED_INDEX), "unexpected plan: {plan}");
    assert!(
        plan.contains("(task_id,segment_seq)>"),
        "unexpected plan: {plan}"
    );

    // Recovery must mark task-0198 (old boot) as recovery_required,
    // and leave task-0199 (current boot) untouched!
    let mut pending = db.unfinished_handoff_page(32, None).unwrap();
    assert_eq!(pending.len(), 2);
    pending.retain(|attempt| attempt.foreign_owner("boot-current").unwrap().is_some());
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].task_id, "task-0198");
    assert!(db
        .recover_handoff_batch(&pending)
        .unwrap()
        .errors
        .is_empty());
    assert_eq!(
        db.active_handoff_segment("task-0198")
            .unwrap()
            .unwrap()
            .execution_state,
        HandoffExecutionState::RecoveryRequired
    );
    assert!(db
        .unfinished_handoff_for_task("task-0198")
        .unwrap()
        .is_none());

    let live = db.active_handoff_segment("task-0199").unwrap().unwrap();
    assert_eq!(live.execution_state, HandoffExecutionState::PendingLaunch);

    // The running range starts at its first task, not the last pending task.
    let task = "task-0000-extra";
    insert_task(&db, task);
    let request = sample_commit(task, None, "seg-1", "extra");
    db.commit_handoff_segment(&request).unwrap();
    assert!(db
        .mark_handoff_segment_running(task, "seg-1", &request.launch_token)
        .unwrap());
    let read = |cursor| db.unfinished_handoff_page(1, cursor).unwrap();
    let first = read(None);
    assert_eq!(first[0].task_id, live.task_id);
    let second = read(Some((
        "pending_launch".into(),
        live.task_id,
        live.segment_seq,
    )));
    assert_eq!(second[0].task_id, task);
    assert!(read(Some(("running".into(), task.into(), second[0].segment_seq))).is_empty());

    // Failure after updating one segment rolls back just that row. Sibling
    // recoveries in the same transaction must still commit.
    insert_task(&db, "broken");
    db.commit_handoff_segment(&sample_commit("broken", None, "seg-1", "broken-msg"))
        .unwrap();
    db.connection
        .execute(
            "UPDATE runtime_work_tasks SET metadata=X'FF' WHERE task_id='broken'",
            [],
        )
        .unwrap();
    let mut batch = db.unfinished_handoff_page(32, None).unwrap();
    batch.retain(|attempt| attempt.foreign_owner("boot-current").unwrap().is_some());
    assert_eq!(batch.len(), 2);
    let batch_outcome = db.recover_handoff_batch(&batch).unwrap();
    assert_eq!(batch_outcome.errors.len(), 1);
    assert_eq!(batch_outcome.errors[0].0, "broken");
    assert!(db.unfinished_handoff_for_task("broken").unwrap().is_some());
    assert_eq!(
        db.active_handoff_segment(task)
            .unwrap()
            .unwrap()
            .execution_state,
        HandoffExecutionState::RecoveryRequired
    );
}

#[test]
fn frozen_segment_messages_survive_clear_and_task_truncation() {
    use crate::runtime_work::store::RuntimeWorkStore;
    let dir = tempfile::tempdir().unwrap();
    let index_path = dir.path().join("index.json");
    let db_path = dir.path().join("tasks.sqlite");
    let open = || RuntimeWorkStore::open_device(index_path.clone(), &db_path, false);
    let store = RuntimeWorkStore::open_device(index_path.clone(), &db_path, true);
    store.upsert_task(RuntimeTaskLink {
        local_task_id: "task-frozen".to_owned(),
        runtime: "claude_code".to_owned(),
        runtime_handle: serde_json::json!({
            "messages": [
                {"id": "m0", "role": "user", "content": "first", "attachments": [{"id": 1, "local_path": "image.png"}]},
                {"id": "m1", "role": "assistant", "content": "reply"}
            ]
        }),
        ..Default::default()
    });

    assert_eq!(
        store
            .task_attachment_path("task-frozen", Some(1), None)
            .unwrap()
            .1,
        "image.png"
    );
    let mut req = sample_commit("task-frozen", None, "seg-1", "msg-1");
    req.initial_segment.end_ordinal = Some(1);
    req.freeze_outgoing_end_ordinal = Some(1);
    req.new_start_ordinal = Some(2);
    store.commit_handoff_segment(req).unwrap();

    assert_eq!(
        store
            .task_attachment_path("task-frozen", Some(1), None)
            .unwrap_err()
            .code,
        "workspace_access_denied"
    );

    // Append an active message in seg-1 (active-only buffer after commit), then clear it.
    store.update_task_with_transcript("task-frozen", |t| {
        assert!(t.runtime_handle.get("messages").is_none());
        t.runtime_handle["messages"] =
            serde_json::json!([{"id": "m2", "role": "user", "content": "seg1"}]);
    });
    // An intermediate upgrade added the column but left existing segments at zero.
    Connection::open(&db_path)
        .unwrap()
        .execute("UPDATE runtime_work_handoff_segments SET frozen_message_count=0 WHERE ended_at IS NOT NULL", [])
        .unwrap();
    for _ in 0..2 {
        let reader = open();
        let history = reopened_history(&reader, "task-frozen", 1);
        assert_eq!(
            history.runtime_handle["messages"].as_array().unwrap().len(),
            3
        );
        assert_eq!(
            reader.get_task("task-frozen").unwrap().runtime_handle["messages"][0]["id"],
            "m2"
        );
        let db = TaskDatabase::open_migrated(&db_path).unwrap().unwrap();
        assert_eq!(
            frozen_end_and_count_in_tx(&db.connection, "task-frozen").unwrap(),
            Some((1, 2))
        );
    }
    // Attempting to overwrite runtime_handle.messages with an empty array must
    // preserve frozen ordinals <= 1 in SQLite and only drop active ordinal 2.
    store.update_task_with_transcript("task-frozen", |t| {
        t.runtime_handle["messages"] = serde_json::json!([]);
    });
    // Older segment rows have an end ordinal but no visible count.
    Connection::open(&db_path)
        .unwrap()
        .execute_batch("ALTER TABLE runtime_work_handoff_segments DROP COLUMN frozen_message_count")
        .unwrap();
    let restored = open();
    let reloaded = reopened_history(&restored, "task-frozen", 0);
    let ids: Vec<&str> = reloaded.runtime_handle["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert_eq!(ids, vec!["m0", "m1"]);

    // A corrupt count must isolate only its task, for a peer refresh and cold startup.
    restored
        .try_upsert_task(RuntimeTaskLink::new_pending(
            "healthy".into(),
            String::new(),
            "Healthy".into(),
        ))
        .unwrap();
    restored
        .try_update_task("task-frozen", |task| {
            task.runtime_handle["delegatedCiWait"] =
                serde_json::json!({"scope":{"first":true,"keep":true}});
            task.runtime_handle["connectionEventSubscriptions"] = serde_json::json!([
                {"subscription_key":"first","wait_for_event":true,"status":"armed"},
                {"subscription_key":"keep","wait_for_event":true,"status":"armed"}
            ]);
        })
        .unwrap()
        .unwrap();
    let peer = open();
    assert!(peer.get_task("task-frozen").is_some());
    assert!(restored
        .remove_ci_wait("task-frozen", "scope", "first", "first", "keep")
        .unwrap());
    let db = TaskDatabase::open_migrated(&db_path).unwrap().unwrap();
    let mut pending_peer = Some(peer);
    for count in [1, 3, -1] {
        db.connection.execute(
            "UPDATE runtime_work_handoff_segments SET frozen_message_count=?1 WHERE task_id='task-frozen' AND segment_seq=0",
            [count],
        ).unwrap();
        // The pending wait removal is delivered once, before the first cold reopen.
        for reader in pending_peer
            .take()
            .into_iter()
            .chain(std::iter::once_with(open))
        {
            assert!(reader.get_task("task-frozen").is_none());
            assert!(reader.task_index_is_readable());
            assert_eq!(reader.get_task("healthy").unwrap().title, "Healthy");
        }
        assert_eq!(
            db.frozen_handoff_end_and_count("task-frozen")
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        assert!(db.export_legacy(&dir.path().join("export.json")).is_err());
    }
}

#[test]
fn first_prompt_after_a_frozen_prefix_follows_old_writer_replacements() {
    use serde_json::json;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.sqlite");
    let store = RuntimeWorkStore::open_device(dir.path().join("index.json"), &path, true);
    let mut messages: Vec<_> = (0..260)
        .map(|i| json!({"id":format!("reply-{i}"), "role":"assistant", "content":"Reply"}))
        .collect();
    messages[1] = json!({"role":"user","suppressedUserMessage":true,"content":"Hidden"});
    store.upsert_task(RuntimeTaskLink {
        local_task_id: "imported".into(),
        runtime: "claude_code".into(),
        runtime_handle: json!({"messages":messages}),
        ..Default::default()
    });
    let mut request = sample_commit("imported", None, "next", "follow-up");
    request.initial_segment.end_ordinal = Some(259);
    request.freeze_outgoing_end_ordinal = Some(259);
    request.new_start_ordinal = Some(260);
    store.commit_handoff_segment(request).unwrap();
    let first = || store.read_first_user_message("imported").unwrap();
    let navigation_steps = || {
        let state = store.sqlite.as_ref().unwrap().lock().unwrap();
        let query = state
            .database
            .connection
            .prepare_cached(history::NAVIGATION_PAGE)
            .unwrap();
        query.reset_status(rusqlite::StatementStatus::VmStep)
    };
    assert!(first().is_none());
    assert!(navigation_steps() > 0);
    let peer = RuntimeWorkStore::open_device(dir.path().join("index.json"), &path, false);
    for id in ["other-a", "other-b"] {
        peer.try_upsert_task(RuntimeTaskLink {
            local_task_id: id.into(),
            runtime: "claude_code".into(),
            runtime_handle: json!({"messages":[{"role":"user","content":"Different thread"}]}),
            ..Default::default()
        })
        .unwrap();
        assert!(first().is_none());
        assert_eq!(navigation_steps(), 0, "a peer rescanned the sealed prefix");
    }
    store.update_task_with_transcript("imported", |task| {
        task.runtime_handle["messages"] = json!([{"id":"new","role":"user","content":"New"}]);
    });
    assert_eq!(first().unwrap()["content"], "New");
    assert_eq!(first().unwrap()["content"], "New");

    // A prior build may rewrite the same number of messages without a preview.
    let db = Connection::open(path).unwrap();
    db.execute_batch(
        "BEGIN;
         DELETE FROM runtime_work_message_navigation WHERE task_id='imported' AND ordinal=256;
         UPDATE runtime_work_messages SET payload=CAST('{\"role\":\"user\",\"content\":\"Original\"}' AS BLOB)
           WHERE task_id='imported' AND ordinal=256;
         COMMIT;"
    ).unwrap();
    assert_eq!(first().unwrap()["content"], "Original");
}

#[test]
fn non_contiguous_frozen_ordinals_support_append_and_edit_without_collision_or_deletion() {
    let dir = tempfile::tempdir().unwrap();
    let index_path = dir.path().join("index.json");
    let db_path = dir.path().join("tasks.sqlite");
    {
        let store = crate::runtime_work::store::RuntimeWorkStore::open_device(
            index_path.clone(),
            &db_path,
            true,
        );
        store.upsert_task(RuntimeTaskLink {
            local_task_id: "task-sparse".to_owned(),
            runtime: "claude_code".to_owned(),
            runtime_handle: serde_json::json!({
                "messages": [
                    {"id": "m0", "role": "user", "content": "first"},
                    {"id": "m1", "role": "assistant", "content": "second"}
                ]
            }),
            ..Default::default()
        });
    }

    // Create an explicit ordinal gap in frozen rows: ordinals [0, 5] (`frozen_end = 5`, `frozen_count = 2`).
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE runtime_work_messages SET ordinal = 5 WHERE task_id = 'task-sparse' AND ordinal = 1",
            [],
        )
        .unwrap();
    }

    let store = crate::runtime_work::store::RuntimeWorkStore::open_device(
        index_path.clone(),
        &db_path,
        false,
    );
    let mut req = sample_commit("task-sparse", None, "seg-1", "msg-1");
    req.initial_segment.end_ordinal = Some(5);
    req.freeze_outgoing_end_ordinal = Some(5);
    req.new_start_ordinal = Some(6);
    store.commit_handoff_segment(req).unwrap();

    // Append m2 (ord 6) and m3 (ord 7) in active-only post-handoff mode.
    store.update_task_with_transcript("task-sparse", |t| {
        assert!(t.runtime_handle.get("messages").is_none());
        t.runtime_handle["messages"] = serde_json::json!([
            {"id": "m2", "role": "user", "content": "active-1"},
            {"id": "m3", "role": "assistant", "content": "active-2"}
        ]);
    });
    // Append m4: must insert at ordinal 8 without UNIQUE collision on ordinal 6.
    store.update_task_with_transcript("task-sparse", |t| {
        t.runtime_handle["messages"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({"id": "m4", "role": "user", "content": "active-3"}));
    });
    // Edit m3 (active slice index 1): must preserve m2 (ordinal 6) and update m3 in place.
    store.update_task_with_transcript("task-sparse", |t| {
        let msgs = t.runtime_handle["messages"].as_array_mut().unwrap();
        msgs[1] =
            serde_json::json!({"id": "m3", "role": "assistant", "content": "active-2-edited"});
        msgs.truncate(2);
    });

    let reloaded = reopened_history(
        &crate::runtime_work::store::RuntimeWorkStore::open_device(index_path, &db_path, false),
        "task-sparse",
        2,
    );
    let summary: Vec<(&str, &str)> = reloaded.runtime_handle["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| (m["id"].as_str().unwrap(), m["content"].as_str().unwrap()))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("m0", "first"),
            ("m1", "second"),
            ("m2", "active-1"),
            ("m3", "active-2-edited"),
        ]
    );
}

#[test]
fn retry_seeks_the_failed_turn_and_its_presentation_in_a_long_task() {
    let db = test_db();
    insert_task(&db, "task");
    db.connection.execute_batch(
        "WITH RECURSIVE ids(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ids WHERE n<511)
         INSERT INTO runtime_work_messages(task_id, ordinal, turn_id, payload)
         SELECT 'task',n,'turn-'||n,CAST(json_object('role','user','clientUserMessageId','message-'||n) AS BLOB)
         FROM ids;
         INSERT INTO runtime_work_presentations(task_id, ordinal, client_id, payload)
         SELECT task_id,ordinal,'message-'||ordinal,CAST(json_object('ensureVisible',json('true')) AS BLOB)
         FROM runtime_work_messages;"
    ).unwrap();
    let mut statement = db.connection.prepare(RETIRE_RETRY_PRESENTATIONS).unwrap();
    let changed = statement
        .query_map(
            params!["task", "turn-511", None::<String>, "segment"],
            |row| row.get::<_, usize>(0),
        )
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(changed, [511]);
    let steps = statement.get_status(rusqlite::StatementStatus::VmStep);
    assert!(
        steps < 1024,
        "retry scanned unrelated history: {steps} VM steps"
    );
}

#[test]
fn retry_from_failed_or_recovery_required_transitions_with_fresh_turn_and_launch_token() {
    let mut db = test_db();
    insert_task(&db, "task-retry");
    db.connection
        .execute(
            "INSERT INTO runtime_work_sync_enrollments(task_id, account_scope) VALUES ('task-retry', 'acct-1')",
            [],
        )
        .unwrap();
    db.connection
        .execute(
            "INSERT INTO runtime_work_portable_lineage(task_id, native_session_id, tainted) VALUES ('task-retry', 'thread-0', 0)",
            [],
        )
        .unwrap();
    let mut req = sample_commit("task-retry", None, "seg-1", "msg-retry");
    req.new_runtime = "codex".to_owned();
    db.connection.execute("UPDATE runtime_work_sync_enrollments SET account_scope=CAST(x'FF' AS TEXT) WHERE task_id='task-retry'",[]).unwrap();
    assert!(db.commit_handoff_segment(&req).is_err());
    assert!(db.active_handoff_segment("task-retry").unwrap().is_none());
    db.connection.execute("UPDATE runtime_work_sync_enrollments SET account_scope='acct-1' WHERE task_id='task-retry'",[]).unwrap();
    db.commit_handoff_segment(&req).unwrap();

    db.connection
        .execute(
            "INSERT INTO runtime_work_presentations(task_id, ordinal, client_id, payload)
         VALUES ('task-retry', 0, 'msg-retry', ?1)",
            [
                serde_json::to_vec(&serde_json::json!({"turnId":"native","ensureVisible":true}))
                    .unwrap(),
            ],
        )
        .unwrap();
    // Transition pending_launch -> failed -> pending_launch (explicit retry) -> running.
    assert!(db
        .finish_handoff_segment_first_turn(
            "task-retry",
            "seg-1",
            HandoffExecutionState::Failed,
            None,
        )
        .unwrap());
    // Post-schedule mark_running must NEVER overwrite `failed` back to `running`!
    assert!(!db
        .mark_handoff_segment_running("task-retry", "seg-1", &req.launch_token)
        .unwrap());
    // Explicit retry transitions failed -> pending_launch with fresh launch_token and
    // fresh first_turn_id (including lineage table), while preserving the original
    // `source_client_message_id` divider anchor so failed attempt 1 stays inside seg-1.
    assert!(!db
        .prepare_handoff_segment_for_retry(
            "task-retry",
            ("seg-1", "stale-attempt"),
            "boot-2:stale",
            "stale-retry",
            Some("stale-message"),
        )
        .unwrap());
    assert!(db
        .prepare_handoff_segment_for_retry(
            "task-retry",
            ("seg-1", &req.first_turn_id),
            "boot-2:retry-1",
            "turn-retry-1",
            Some("msg-retry-2"),
        )
        .unwrap());
    assert!(
        !db.settle_unfinished_handoff(
            "task-retry",
            "seg-1",
            &req.launch_token,
            HandoffExecutionState::RecoveryRequired
        )
        .unwrap()
        .changed
    );
    assert!(db
        .mark_handoff_segment_running("task-retry", "seg-1", "boot-2:retry-1")
        .unwrap());
    let active = db.active_handoff_segment("task-retry").unwrap().unwrap();
    assert_eq!(active.execution_state, HandoffExecutionState::Running);
    assert_eq!(active.launch_token.as_deref(), Some("boot-2:retry-1"));
    let visible: bool = db.connection.query_row(
        "SELECT json_extract(CAST(payload AS TEXT), '$.ensureVisible') FROM runtime_work_presentations
         WHERE task_id='task-retry' AND client_id='msg-retry'", [], |row| row.get(0)
    ).unwrap();
    assert!(!visible);
    assert_eq!(active.first_turn_id.as_deref(), Some("turn-retry-1"));
    assert_eq!(
        active.source_client_message_id.as_deref(),
        Some("msg-retry")
    );
    // Lineage table must also bind against the fresh first_turn_id (`turn-retry-1`),
    // NOT the stale failed `turn-1`.
    let lineage_turn_id: String = db
        .connection
        .query_row(
            "SELECT first_turn_id FROM runtime_work_portable_lineage_segments
             WHERE task_id = 'task-retry' AND segment_id = 'seg-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(lineage_turn_id, "turn-retry-1");

    let finish = |db: &mut TaskDatabase, token: &str, thread: &str| {
        db.commit_codex_handoff_session("task-retry", "seg-1", token, thread)
    };
    let token = "boot-2:retry-1";
    assert!(finish(&mut db, &req.launch_token, "stale").is_err());
    db.connection.execute_batch(
        "CREATE TRIGGER reject_lineage BEFORE UPDATE OF binding_state ON runtime_work_portable_lineage_segments
         BEGIN SELECT RAISE(ABORT, 'reject lineage write'); END;",
    ).unwrap();
    assert!(finish(&mut db, token, "sess-1").is_err());
    let pending = db.active_handoff_segment("task-retry").unwrap().unwrap();
    assert_eq!(pending.execution_state, HandoffExecutionState::Running);
    assert!(pending.native_session_id.is_none());
    assert_eq!(
        db.handoff_retry_bytes("task-retry", "seg-1").unwrap(),
        Some(req.retry_input.clone())
    );
    db.connection
        .execute_batch("DROP TRIGGER reject_lineage")
        .unwrap();
    assert!(finish(&mut db, token, "sess-1").unwrap());
    // The native notification and the RPC receipt describe the same launch.
    assert!(!finish(&mut db, token, "sess-1").unwrap());
    assert!(finish(&mut db, token, "other-session").is_err());
    let bound: bool = db.connection.query_row(
        "SELECT s.execution_state='completed' AND s.native_session_id='sess-1' AND s.retry_input IS NULL
                AND p.binding_state='bound' AND p.native_session_id=s.native_session_id AND l.tainted=0
         FROM runtime_work_handoff_segments s JOIN runtime_work_portable_lineage_segments p
           USING (task_id, segment_id) JOIN runtime_work_portable_lineage l USING (task_id)
         WHERE s.task_id='task-retry' AND s.segment_id='seg-1'",
        [], |row| row.get(0),
    ).unwrap();
    assert!(bound);

    // Completed segment cannot transition back to retry or running.
    assert!(!db
        .prepare_handoff_segment_for_retry(
            "task-retry",
            ("seg-1", "turn-retry-1"),
            "boot-2:retry-2",
            "turn-retry-2",
            None,
        )
        .unwrap());
    assert!(!db
        .mark_handoff_segment_running("task-retry", "seg-1", "boot-2:retry-2")
        .unwrap());

    let failed = sample_commit("task-retry", Some("seg-1"), "seg-2", "second");
    db.commit_handoff_segment(&failed).unwrap();
    assert!(db
        .finish_handoff_segment_first_turn(
            "task-retry",
            "seg-2",
            HandoffExecutionState::Failed,
            None
        )
        .unwrap());
    let next = sample_commit("task-retry", Some("seg-2"), "seg-3", "third");
    assert!(matches!(
        db.commit_handoff_segment(&next).unwrap(),
        HandoffCommitOutcome::Committed { .. }
    ));
    assert!(!db
        .prepare_handoff_segment_for_retry(
            "task-retry",
            ("seg-2", &failed.first_turn_id),
            "stale-token",
            "stale-turn",
            None
        )
        .unwrap());
    assert_eq!(
        db.active_handoff_segment("task-retry")
            .unwrap()
            .unwrap()
            .segment_id,
        "seg-3"
    );
}

#[test]
fn acp_handoff_persists_the_reply_and_provider_scoped_session_together() {
    use serde_json::json;

    let home = tempfile::tempdir().unwrap();
    let index = home.path().join("index.json");
    let database = home.path().join("tasks.sqlite");
    let store = RuntimeWorkStore::open_device(index.clone(), &database, true);
    let mut initial = RuntimeTaskLink::new_pending_with_runtime(
        "task".into(),
        ".".into(),
        "Task".into(),
        "claude_code",
    );
    initial.runtime_handle["messages"] = json!([
        {"id":"question","role":"user","turnId":"first","content":"Question"}
    ]);
    store
        .try_create_scoped_task(initial, "scope", "first")
        .unwrap();
    store
        .bind_initial_portable_session("task", "first", "thread-0")
        .unwrap();
    store
        .record_shell_outcome(
            "task",
            "first",
            json!({"id":"answer","role":"assistant","turnId":"first","content":"Answer"}),
            100,
            Some(PortableTurnStatus::Completed),
        )
        .unwrap();

    let mut request = sample_commit("task", None, "seg-1", "msg-1");
    request.initial_segment.runtime = "claude_code".into();
    request.new_runtime = "acp".into();
    request.new_provider_instance_id = Some("provider".into());
    request.new_provider_revision = Some("revision".into());
    request.task_metadata_patch = Some(HandoffTaskMetadataPatch {
        source_revision: store.get_task("task").unwrap().snapshot_revision,
        retain_goal_turns: false,
        runtime: request.new_runtime.clone(),
        provider_instance_id: request.new_provider_instance_id.clone(),
        provider_revision: request.new_provider_revision.clone(),
        model_selection: None,
        permission_profile: None,
        claude_executable: None,
        claude_mode: None,
        execution_request: Value::Null,
    });
    let token = request.launch_token.clone();
    assert!(matches!(
        store.commit_handoff_segment(request).unwrap(),
        HandoffCommitOutcome::Committed { .. }
    ));
    let lineage = r#"["provider","revision","session"]"#;
    let finish = || {
        store.record_shell_outcome_if(
            "task",
            "turn-1",
            json!({"id":"reply","role":"assistant","turnId":"turn-1","content":"Ready"}),
            2001,
            Some(PortableTurnStatus::Completed),
            Some(HandoffWrite::Bind(HandoffSessionCommit {
                segment: "seg-1",
                token: &token,
                session: "session",
                runtime: "acp",
                portable_session: lineage,
            })),
            |_| true,
            |task| task.runtime_handle["executorSession"] = json!({"sessionId":"session"}),
        )
    };
    let db = Connection::open(&database).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_lineage BEFORE UPDATE OF binding_state ON runtime_work_portable_lineage_segments
         BEGIN SELECT RAISE(ABORT, 'reject lineage write'); END;",
    ).unwrap();
    assert!(finish().is_err());
    assert!(store.get_task("task").unwrap().runtime_handle["executorSession"].is_null());
    assert!(store.handoff_retry_input("task", "seg-1").is_ok());
    assert_eq!(
        store.portable_turn("task", "turn-1").unwrap().unwrap()["status"],
        "not_committed"
    );

    db.execute_batch("DROP TRIGGER reject_lineage").unwrap();
    assert!(finish().unwrap().is_some());
    let reopened = RuntimeWorkStore::open_device(index, &database, false);
    let segment = reopened.active_handoff_segment("task").unwrap().unwrap();
    assert_eq!(segment.execution_state, HandoffExecutionState::Completed);
    assert_eq!(segment.native_session_id.as_deref(), Some("session"));
    assert_eq!(
        reopened.get_task("task").unwrap().runtime_handle["executorSession"]["sessionId"],
        "session"
    );
    assert_eq!(
        reopened.portable_turn("task", "turn-1").unwrap().unwrap()["status"],
        "completed"
    );
    reopened
        .enroll_portable_continuation("task", "follow-up", "scope", "next")
        .unwrap();
    assert!(reopened
        .deliver_portable_continuation("task", "follow-up", Some(lineage), Some(("scope", "next")))
        .unwrap());
}

#[test]
fn legacy_claude_edits_follow_the_active_segment_across_reopens() {
    use serde_json::json;

    let home = tempfile::tempdir().unwrap();
    let index = home.path().join("index.json");
    let path = home.path().join("tasks.sqlite");
    let open = || RuntimeWorkStore::open_device(index.clone(), &path, false);
    let store = RuntimeWorkStore::open_device(index.clone(), &path, true);
    store.upsert_task(RuntimeTaskLink::new_pending_with_runtime(
        "task".into(),
        ".".into(),
        "Task".into(),
        "codex",
    ));
    let mut request = sample_commit("task", None, "seg-1", "original");
    request.materialize_messages = vec![json!({"id":"start","role":"user","content":"Start"})];
    let patch = HandoffTaskMetadataPatch {
        source_revision: store.get_task("task").unwrap().snapshot_revision,
        retain_goal_turns: false,
        runtime: request.new_runtime.clone(),
        provider_instance_id: None,
        provider_revision: None,
        model_selection: None,
        permission_profile: None,
        claude_executable: None,
        claude_mode: None,
        execution_request: Value::Null,
    };
    request.task_metadata_patch = Some(patch.clone());
    let token = request.launch_token.clone();
    assert!(matches!(
        store.commit_handoff_segment(request).unwrap(),
        HandoffCommitOutcome::Committed { .. }
    ));
    let session = |id: &str, turn: &str| {
        json!({"agent":"ClaudeCode","runtimeTaskId":"task","sessionId":id,
            "lastUserInput":{"turnId":turn}})
    };
    let reply = |turn: &str| json!({"id":format!("reply-{turn}"),"role":"assistant","turnId":turn,"content":"Done"});
    store
        .record_shell_outcome_if(
            "task",
            "turn-1",
            reply("turn-1"),
            2001,
            Some(PortableTurnStatus::Completed),
            Some(HandoffWrite::Bind(HandoffSessionCommit {
                segment: "seg-1",
                token: &token,
                session: "a",
                runtime: "claude_code",
                portable_session: "a",
            })),
            |_| true,
            |task| task.runtime_handle["executorSession"] = session("a", "turn-1"),
        )
        .unwrap()
        .unwrap();
    let mut legacy = TaskDatabase::open_migrated(&path).unwrap().unwrap();
    let mut legacy_edit = |source: &str, previous: &str, next: &str| {
        let turn = format!("edit:{next}");
        let user = json!({"id":next,"role":"user","turnId":turn,"clientUserMessageId":next});
        // The pre-handoff writer persists the fork and revision tip together,
        // without segment identity or a presentation-retirement watermark.
        let metadata = PersistedRuntimeTask {
            local_task_id: "task".into(),
            runtime: "claude_code".into(),
            runtime_handle: json!({"executorSession":session(next,&turn),
                "lastTurnId":turn,"lastShellRevisionTurnId":turn}),
            snapshot_revision: Some(next_snapshot_revision(
                legacy
                    .binding_task("task")
                    .unwrap()
                    .unwrap()
                    .snapshot_revision
                    .as_deref(),
            )),
            ..Default::default()
        };
        let mut generation = legacy.generation().unwrap();
        legacy
            .record_turn(
                &mut generation,
                &metadata,
                IncrementalWrite {
                    handoff: None,
                    turn: Some((&format!("reply-{turn}"), &turn, &reply(&turn))),
                    revision: Some(TurnRevision {
                        retired: None,
                        source_turn_id: source,
                        source_session_id: previous,
                        user: &user,
                    }),
                    presentation: None,
                    clear_messages: false,
                    allow_duplicate_message: false,
                    fallback_local_execution: None,
                    role_receipt: None,
                    removed_workspaces: &[],
                    terminal_status: Some(PortableTurnStatus::Completed),
                    changed: true,
                },
            )
            .unwrap()
            .unwrap();
        generation
    };
    for next in ["b", "c"] {
        let generation = if next == "b" {
            let generation = legacy_edit("turn-1", "a", "b");
            // A live peer's first metadata write must not erase the repair signal.
            store
                .update_task("task", |task| task.title = "Renamed".into())
                .unwrap();
            generation
        } else {
            legacy_edit("edit:b", "b", "middle");
            legacy_edit("edit:middle", "middle", "c")
        };
        let turn = format!("edit:{next}");
        for reader in [&store, &open()] {
            let task = reader.get_task("task").unwrap();
            assert_eq!(task.runtime_handle["executorSession"], session(next, &turn));
            let active = reader.active_handoff_segment("task").unwrap().unwrap();
            assert_eq!(active.native_session_id.as_deref(), Some(next));
            assert_eq!(active.first_turn_id.as_deref(), Some(turn.as_str()));
            assert_eq!(active.source_client_message_id.as_deref(), Some("original"));
            let meta = active.handoff_meta.unwrap();
            assert_eq!(meta["shellRevisionClientMessageId"], next);
            assert_eq!(meta["shellRevisionGeneration"], generation);
        }
    }
    open()
        .record_shell_turn_revision(
            "task",
            ShellTurnRevision {
                source_turn_id: "edit:c",
                source_session_id: "c",
                replacement_turn_id: "edit:d",
                replacement_session: session("d", "edit:d"),
                user: json!({"id":"d","role":"user","turnId":"edit:d","clientUserMessageId":"d"}),
                reply: reply("edit:d"),
                presentation: None,
                timestamp: 2004,
            },
        )
        .unwrap()
        .unwrap();
    // Editing a later turn moves only the session. A subsequent handoff must
    // freeze that fork while preserving the visible first prompt and receipt.
    store
        .record_shell_outcome_if(
            "task",
            "later",
            reply("later"),
            2005,
            Some(PortableTurnStatus::Completed),
            None,
            |_| true,
            |task| task.runtime_handle["executorSession"] = session("d", "later"),
        )
        .unwrap()
        .unwrap();
    let generation = legacy_edit("later", "d", "e");
    let mut switch = sample_commit("task", Some("seg-1"), "seg-2", "switch");
    switch.initial_segment.runtime = "claude_code".into();
    switch.freeze_outgoing_session_id = Some("e".into());
    switch.first_turn_id = "turn-2".into();
    switch.new_runtime = "codex".into();
    switch.task_metadata_patch = Some(HandoffTaskMetadataPatch {
        source_revision: legacy
            .binding_task("task")
            .unwrap()
            .unwrap()
            .snapshot_revision,
        runtime: switch.new_runtime.clone(),
        ..patch
    });
    assert!(matches!(
        store.commit_handoff_segment(switch).unwrap(),
        HandoffCommitOutcome::Committed { .. }
    ));
    let frozen = open()
        .handoff_segment_by_id("task", "seg-1")
        .unwrap()
        .unwrap();
    assert!(frozen.ended_at.is_some());
    assert_eq!(frozen.native_session_id.as_deref(), Some("e"));
    assert_eq!(frozen.first_turn_id.as_deref(), Some("edit:d"));
    assert_eq!(frozen.source_client_message_id.as_deref(), Some("original"));
    let meta = frozen.handoff_meta.unwrap();
    assert_eq!(meta["shellRevisionClientMessageId"], "d");
    assert_eq!(meta["shellRevisionGeneration"], generation);
}

#[test]
fn open_migrated_ensures_handoff_and_portable_lineage_segment_tables() {
    let dir = tempfile::tempdir().unwrap();
    let index_path = dir.path().join("index.json");
    let db_path = dir.path().join("tasks.sqlite");
    {
        let store = crate::runtime_work::store::RuntimeWorkStore::open_device(
            index_path.clone(),
            &db_path,
            true,
        );
        store.upsert_task(RuntimeTaskLink {
            local_task_id: "task-upgrade".to_owned(),
            runtime: "codex".to_owned(),
            ..Default::default()
        });
    }
    // Simulate a pre-handoff migrated SQLite database that already has `runtime_work_import`
    // and `runtime_work_portable_lineage`, but predates the new segment tables.
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "DROP TABLE IF EXISTS runtime_work_handoff_segments;
             DROP TABLE IF EXISTS runtime_work_portable_lineage_segments;",
        )
        .unwrap();
    }
    // Reopening through the `open_migrated` fast path MUST recreate both tables cleanly.
    let reopened =
        crate::runtime_work::store::RuntimeWorkStore::open_device(index_path, &db_path, false);
    assert!(reopened
        .handoff_segments_for_task("task-upgrade", None)
        .unwrap()
        .is_empty());
    let req = sample_commit("task-upgrade", None, "seg-1", "msg-upgrade");
    assert!(matches!(
        reopened.commit_handoff_segment(req).unwrap(),
        HandoffCommitOutcome::Committed { .. }
    ));
    drop(reopened);
    // Preview databases had a boundary index without the predicate columns.
    Connection::open(&db_path)
        .unwrap()
        .execute_batch("DROP INDEX runtime_work_handoff_visible_boundary;
            CREATE INDEX runtime_work_handoff_boundary ON runtime_work_handoff_segments(task_id, segment_seq DESC)
            WHERE ended_at IS NOT NULL AND end_ordinal IS NOT NULL;")
        .unwrap();
    let migrated = TaskDatabase::open_migrated(&db_path).unwrap().unwrap();
    assert!(migrated
        .frozen_handoff_end_and_count("task-upgrade")
        .unwrap()
        .is_some());
    assert!(has_lookup_indexes(&migrated.connection).unwrap());
    drop(migrated);
    // A preview database can already contain frozen sessions without the
    // task-scoped deletion indexes. Reopening must keep those sessions usable.
    Connection::open(&db_path)
        .unwrap()
        .execute_batch(
            "DROP INDEX runtime_work_handoff_acp_provider;
             DROP INDEX runtime_work_handoff_codex_by_task;",
        )
        .unwrap();
    let db = TaskDatabase::open_migrated(&db_path).unwrap().unwrap();
    assert_eq!(
        db.archived_codex_history("task-upgrade").unwrap(),
        ["thread-0"]
    );
    assert!(!db.used_acp_provider("task-upgrade", "local", "v1").unwrap());
}

#[test]
fn write_replaced_task_preserves_active_rows_and_avoids_frozen_duplication() {
    let dir = tempfile::tempdir().unwrap();
    let index_path = dir.path().join("index.json");
    let db_path = dir.path().join("tasks.sqlite");
    let store = crate::runtime_work::store::RuntimeWorkStore::open_device(
        index_path.clone(),
        &db_path,
        true,
    );
    store.upsert_task(RuntimeTaskLink {
        local_task_id: "task-codex-handoff".to_owned(),
        runtime: "codex".to_owned(),
        ..Default::default()
    });

    // 1. Codex -> ACP handoff materializes 2 frozen messages into SQLite and clears
    //    in-memory `messages` unconditionally so post-handoff segments run in active-only mode.
    let mut req = sample_commit("task-codex-handoff", None, "seg-1", "msg-h1");
    req.initial_segment.runtime = "codex".to_owned();
    req.new_runtime = "acp".to_owned();
    req.materialize_messages = vec![
        serde_json::json!({"id": "c0", "role": "user", "content": "codex-u0"}),
        serde_json::json!({"id": "c1", "role": "assistant", "content": "codex-a1"}),
    ];
    store.commit_handoff_segment(req).unwrap();
    store.update_task_metadata("task-codex-handoff", |t| {
        t.runtime = "acp".to_owned();
    });
    let in_mem = store.get_task("task-codex-handoff").unwrap();
    assert!(in_mem.runtime_handle.get("messages").is_none());
    let frozen_ids: Vec<String> = store
        .read_frozen_handoff_messages("task-codex-handoff", 20)
        .unwrap()
        .into_iter()
        .filter_map(|m| m["id"].as_str().map(str::to_owned))
        .collect();
    assert_eq!(frozen_ids, vec!["c0", "c1"]);

    // 2. Active-only buffer growing past `frozen_count` (3 active rows > 2 frozen rows) and
    //    editing an earlier active message must NEVER slice off/delete active rows in SQLite.
    store.update_task_with_transcript("task-codex-handoff", |t| {
        t.runtime_handle["messages"] = serde_json::json!([
            {"id": "a0", "role": "user", "content": "active-0"},
            {"id": "a1", "role": "assistant", "content": "active-1"},
            {"id": "a2", "role": "user", "content": "active-2"}
        ]);
    });
    store.update_task_with_transcript("task-codex-handoff", |t| {
        t.runtime_handle["messages"] = serde_json::json!([
            {"id": "a0", "role": "user", "content": "active-0-edited"},
            {"id": "a1", "role": "assistant", "content": "active-1"},
            {"id": "a2", "role": "user", "content": "active-2"}
        ]);
    });
    let after_active_edit = reopened_history(
        &crate::runtime_work::store::RuntimeWorkStore::open_device(
            index_path.clone(),
            &db_path,
            false,
        ),
        "task-codex-handoff",
        3,
    );
    let ids_after_active_edit: Vec<(&str, &str)> = after_active_edit.runtime_handle["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| (m["id"].as_str().unwrap(), m["content"].as_str().unwrap()))
        .collect();
    assert_eq!(
        ids_after_active_edit,
        vec![
            ("c0", "codex-u0"),
            ("c1", "codex-a1"),
            ("a0", "active-0-edited"),
            ("a1", "active-1"),
            ("a2", "active-2"),
        ]
    );

    // 3. Upserting a full frozen-prefixed message array when `previous` had fewer rows
    //    must NEVER duplicate frozen rows in SQLite.
    let mut full_reloaded = after_active_edit.clone();
    full_reloaded.runtime_handle["messages"]
        .as_array_mut()
        .unwrap()
        .push(serde_json::json!({"id": "a3", "role": "assistant", "content": "active-3"}));
    store.upsert_task(full_reloaded);
    let after_full_upsert = reopened_history(
        &crate::runtime_work::store::RuntimeWorkStore::open_device(index_path, &db_path, false),
        "task-codex-handoff",
        4,
    );
    let ids_after_upsert: Vec<&str> = after_full_upsert.runtime_handle["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert_eq!(ids_after_upsert, vec!["c0", "c1", "a0", "a1", "a2", "a3"]);
}

#[test]
fn codex_to_codex_to_claude_handoff_and_empty_previous_never_duplicate_frozen_rows() {
    let dir = tempfile::tempdir().unwrap();
    let index_path = dir.path().join("index.json");
    let db_path = dir.path().join("tasks.sqlite");
    let store = crate::runtime_work::store::RuntimeWorkStore::open_device(
        index_path.clone(),
        &db_path,
        true,
    );
    store.upsert_task(RuntimeTaskLink {
        local_task_id: "task-c2c2cl".to_owned(),
        runtime: "codex".to_owned(),
        ..Default::default()
    });

    // Hop 1: Codex -> Codex materializes [m0, m1] and mirrors them into in-memory messages.
    let mut req1 = sample_commit("task-c2c2cl", None, "seg-1", "msg-c1");
    req1.initial_segment.runtime = "codex".to_owned();
    req1.new_runtime = "codex".to_owned();
    req1.materialize_messages = vec![
        serde_json::json!({"id": "m0", "role": "user", "content": "hop0-u"}),
        serde_json::json!({"id": "m1", "role": "assistant", "content": "hop0-a"}),
    ];
    store.commit_handoff_segment(req1).unwrap();
    store
        .finish_handoff_segment_first_turn(
            "task-c2c2cl",
            "seg-1",
            HandoffExecutionState::Completed,
            Some("thread-1"),
        )
        .unwrap();

    // Hop 2: Codex -> Claude materializes [m2, m3] in SQLite (`codex` clears in-memory
    // messages to keep `metadata_only` fast paths intact; SQLite holds `[m0, m1, m2, m3]`).
    let mut req2 = sample_commit("task-c2c2cl", Some("seg-1"), "seg-2", "msg-c2");
    req2.new_runtime = "claude_code".to_owned();
    req2.materialize_messages = vec![
        serde_json::json!({"id": "m2", "role": "user", "content": "hop1-u"}),
        serde_json::json!({"id": "m3", "role": "assistant", "content": "hop1-a"}),
    ];
    store.commit_handoff_segment(req2).unwrap();
    store.update_task_metadata("task-c2c2cl", |t| {
        t.runtime = "claude_code".to_owned();
    });
    let frozen_ids: Vec<String> = store
        .read_frozen_handoff_messages("task-c2c2cl", 20)
        .unwrap()
        .into_iter()
        .filter_map(|m| m["id"].as_str().map(str::to_owned))
        .collect();
    assert_eq!(frozen_ids, vec!["m0", "m1", "m2", "m3"]);

    // Simulate `previous_messages == []` in memory followed by a full frozen-prefixed write:
    // must NOT hit `is_pure_append` and duplicate [m0..m3].
    store.update_task_with_transcript("task-c2c2cl", |t| {
        t.runtime_handle["messages"] = serde_json::json!([]);
    });
    store.update_task_with_transcript("task-c2c2cl", |t| {
        t.runtime_handle["messages"] = serde_json::json!([
            {"id": "m0", "role": "user", "content": "hop0-u"},
            {"id": "m1", "role": "assistant", "content": "hop0-a"},
            {"id": "m2", "role": "user", "content": "hop1-u"},
            {"id": "m3", "role": "assistant", "content": "hop1-a"},
            {"id": "m4", "role": "user", "content": "hop2-u"}
        ]);
    });
    let reloaded = reopened_history(
        &crate::runtime_work::store::RuntimeWorkStore::open_device(index_path, &db_path, false),
        "task-c2c2cl",
        1,
    );
    let final_ids: Vec<&str> = reloaded.runtime_handle["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert_eq!(final_ids, vec!["m0", "m1", "m2", "m3", "m4"]);
}

#[test]
fn sync_enrolled_codex_handoff_hides_portable_shadow_rows_without_breaking_fks() {
    let dir = tempfile::tempdir().unwrap();
    let index_path = dir.path().join("index.json");
    let db_path = dir.path().join("tasks.sqlite");
    let store = crate::runtime_work::store::RuntimeWorkStore::open_device(
        index_path.clone(),
        &db_path,
        true,
    );
    store.upsert_task(RuntimeTaskLink {
        local_task_id: "task-sync-codex".to_owned(),
        runtime: "codex".to_owned(),
        ..Default::default()
    });

    // Seed portable shadow rows through the REAL production write path (`record_shell_message`),
    // populating both SQLite and in-memory `runtime_handle["messages"]`.
    store
        .record_shell_message(
            "task-sync-codex",
            "req-1",
            Some(serde_json::json!({
                "id": "user-req-1", "role": "user", "turnId": "req-1", "content": "hi"
            })),
            None,
            |_| {},
        )
        .unwrap();
    store
        .record_shell_message(
            "task-sync-codex",
            "native-1",
            Some(serde_json::json!({
                "id": "assistant-native-1", "role": "assistant", "turnId": "native-1", "content": "hello"
            })),
            None,
            |_| {},
        )
        .unwrap();

    // Hand off Codex -> Claude with canonical Codex item IDs (`item-u0`, `item-a0`).
    let mut req = sample_commit("task-sync-codex", None, "seg-1", "msg-h1");
    req.initial_segment.runtime = "codex".to_owned();
    req.new_runtime = "claude_code".to_owned();
    req.materialize_messages = vec![
        serde_json::json!({"id": "item-u0", "role": "user", "turnId": "native-1", "content": "hi"}),
        serde_json::json!({"id": "item-a0", "role": "assistant", "turnId": "native-1", "content": "hello"}),
    ];
    store.commit_handoff_segment(req).unwrap();
    store.update_task_metadata("task-sync-codex", |t| {
        t.runtime = "claude_code".to_owned();
    });

    // Immediately after commit (pre-restart), in-memory `runtime_handle["messages"]` MUST
    // be cleared so retired shadow rows are never retained and seg-1 runs active-only.
    assert!(store
        .get_task("task-sync-codex")
        .unwrap()
        .runtime_handle
        .get("messages")
        .is_none());

    // Pre-restart transcript append + in-place edit MUST NOT re-insert shadow rows or
    // duplicate frozen canonical rows into SQLite.
    store.update_task_with_transcript("task-sync-codex", |t| {
        t.runtime_handle["messages"] =
            serde_json::json!([{"id": "pre-u", "role": "user", "content": "pre-restart"}]);
    });
    store.update_task_with_transcript("task-sync-codex", |t| {
        let msgs = t.runtime_handle["messages"].as_array_mut().unwrap();
        msgs[0] =
            serde_json::json!({"id": "pre-u", "role": "user", "content": "pre-restart-edited"});
    });

    // Visible frozen messages must contain ONLY the canonical Codex items (no duplicates),
    // while underlying `runtime_work_messages` preserves the portable shadow rows for FKs.
    let (visible_rows, _) = store
        .read_frozen_handoff_messages_before("task-sync-codex", None, 20)
        .unwrap();
    let visible_ids: Vec<&str> = visible_rows
        .iter()
        .filter_map(|(_, m)| m["id"].as_str())
        .collect();
    assert_eq!(visible_ids, vec!["item-u0", "item-a0"]);
    assert_eq!(visible_rows[0].1["messageIndex"], 0);
    assert_eq!(visible_rows[1].1["messageIndex"], 1);

    // Reopen across simulated restart: reloaded `runtime_handle["messages"]` MUST exclude
    // hidden portable shadow rows, and a post-restart non-pure-append edit on Seg-1 must
    // preserve exact deduplicated visible messages without duplicating/triplicating history.
    let reopened = crate::runtime_work::store::RuntimeWorkStore::open_device(
        index_path.clone(),
        &db_path,
        false,
    );
    let reloaded = reopened_history(&reopened, "task-sync-codex", 1);
    let reloaded_ids: Vec<&str> = reloaded.runtime_handle["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert_eq!(reloaded_ids, vec!["item-u0", "item-a0", "pre-u"]);

    reopened.update_task_with_transcript("task-sync-codex", |t| {
        let msgs = t.runtime_handle["messages"].as_array_mut().unwrap();
        msgs.push(serde_json::json!({"id": "seg1-u", "role": "user", "content": "followup"}));
        msgs.push(serde_json::json!({"id": "seg1-a", "role": "assistant", "content": "draft"}));
    });
    reopened.update_task_with_transcript("task-sync-codex", |t| {
        let msgs = t.runtime_handle["messages"].as_array_mut().unwrap();
        msgs[2] = serde_json::json!({"id": "seg1-a", "role": "assistant", "content": "final"});
    });
    let conn = Connection::open(&db_path).unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT m.payload FROM runtime_work_visible_messages v
             JOIN runtime_work_messages m USING (task_id, ordinal)
             WHERE v.task_id = 'task-sync-codex' ORDER BY v.position ASC",
        )
        .unwrap();
    let visible_after_edit: Vec<String> = stmt
        .query_map([], |row| row.get::<_, Vec<u8>>(0))
        .unwrap()
        .map(|raw| {
            serde_json::from_slice::<serde_json::Value>(&raw.unwrap()).unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    assert_eq!(
        visible_after_edit,
        vec!["item-u0", "item-a0", "pre-u", "seg1-u", "seg1-a"]
    );
    let raw_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM runtime_work_messages WHERE task_id = 'task-sync-codex'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(raw_count, 7);

    // Verify EXPLAIN QUERY PLAN for presentation lookup and first frozen message lookup.
    let restore_plan = conn
        .prepare(&format!(
            "EXPLAIN QUERY PLAN {}",
            super::super::RESTORE_HANDOFF_MESSAGES
        ))
        .unwrap()
        .query_map(params![r#"["task-sync-codex"]"#, false], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert!(
        restore_plan
            .iter()
            .any(|line| line.contains("SEARCH v") && line.contains("position>")),
        "{restore_plan:?}"
    );
    assert!(
        !restore_plan
            .iter()
            .any(|line| line.contains("TEMP B-TREE") || line.starts_with("SCAN t")),
        "{restore_plan:?}"
    );
    let pres_plan: Vec<String> = conn
        .prepare(&format!(
            "EXPLAIN QUERY PLAN {}",
            history::PRESENTATIONS_FOR_PAGE
        ))
        .unwrap()
        .query_map(params!["task-sync-codex", r#"["c1","c2"]"#], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert!(
        pres_plan
            .iter()
            .any(|line| line.contains("USING INDEX runtime_work_presentation_id")),
        "presentation lookup must use runtime_work_presentation_id index, got: {pres_plan:?}"
    );

    let first_frozen_plan: Vec<String> = conn
        .prepare(
            "EXPLAIN QUERY PLAN
             SELECT m.payload
             FROM runtime_work_visible_messages v
             CROSS JOIN runtime_work_messages m
             WHERE v.task_id = 'task-sync-codex' AND v.ordinal <= 5
               AND m.task_id = v.task_id AND m.ordinal = v.ordinal
             ORDER BY v.ordinal ASC LIMIT 1",
        )
        .unwrap()
        .query_map([], |row| row.get::<_, String>(3))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert!(
        first_frozen_plan
            .iter()
            .any(|line| line.contains("SEARCH v USING") && line.contains("ordinal")),
        "first_frozen_message_id must seek (task_id, ordinal) index, got: {first_frozen_plan:?}"
    );
}

#[test]
fn corrupt_handoff_meta_blob_is_isolated_without_blocking_sibling_recovery() {
    let mut db = test_db();
    insert_task(&db, "task-corrupt-meta");
    insert_task(&db, "task-healthy-meta");
    let corrupt_req = sample_commit("task-corrupt-meta", None, "seg-corrupt", "msg-c");
    let healthy_req = sample_commit("task-healthy-meta", None, "seg-healthy", "msg-h");
    db.commit_handoff_segment(&corrupt_req).unwrap();
    db.commit_handoff_segment(&healthy_req).unwrap();

    // Inject malformed JSON bytes directly into one historical row's handoff_meta BLOB.
    db.connection
        .execute(
            "UPDATE runtime_work_handoff_segments
             SET handoff_meta = X'7B626164'
             WHERE task_id = 'task-corrupt-meta' AND segment_id = 'seg-corrupt'",
            [],
        )
        .unwrap();

    let stale = db.unfinished_handoff_page(64, None).unwrap();
    let corrupt = stale
        .iter()
        .find(|s| s.task_id == "task-corrupt-meta")
        .expect("corrupt row must still be discovered for recovery");
    assert!(db
        .active_handoff_segment(&corrupt.task_id)
        .unwrap()
        .unwrap()
        .handoff_meta
        .is_none());
    let healthy = stale
        .iter()
        .find(|s| s.task_id == "task-healthy-meta")
        .expect("healthy sibling row must not be blocked by corrupt metadata");
    assert!(db
        .active_handoff_segment(&healthy.task_id)
        .unwrap()
        .unwrap()
        .handoff_meta
        .is_some());

    // Corrupt history remains visible, but a retry cannot replace the stored policy.
    let active_corrupt = db
        .active_handoff_segment("task-corrupt-meta")
        .unwrap()
        .expect("active_handoff_segment must tolerate corrupt handoff_meta");
    assert!(active_corrupt.handoff_meta.is_none());
    let listed = db.handoff_segments_for_task("task-corrupt-meta").unwrap();
    assert_eq!(listed.len(), 2);
    assert!(
        db.settle_unfinished_handoff(
            "task-corrupt-meta",
            "seg-corrupt",
            &corrupt_req.launch_token,
            HandoffExecutionState::RecoveryRequired
        )
        .unwrap()
        .changed
    );
    for invalid in [b"{bad".as_slice(), b"[]", b"null"] {
        db.connection
            .execute(
                "UPDATE runtime_work_handoff_segments SET handoff_meta=?1
            WHERE task_id='task-corrupt-meta' AND segment_id='seg-corrupt'",
                [invalid],
            )
            .unwrap();
        let err = db
            .prepare_handoff_segment_for_retry(
                "task-corrupt-meta",
                ("seg-corrupt", &corrupt_req.first_turn_id),
                "boot-new:retry",
                "turn-retry",
                Some("msg-c-retry"),
            )
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        let after = db
            .active_handoff_segment("task-corrupt-meta")
            .unwrap()
            .unwrap();
        assert_eq!(
            after.execution_state,
            HandoffExecutionState::RecoveryRequired
        );
        assert_eq!(after.first_turn_id, active_corrupt.first_turn_id);
        assert_eq!(after.launch_token, active_corrupt.launch_token);
        let stored: Vec<u8> = db.connection.query_row(
            "SELECT handoff_meta FROM runtime_work_handoff_segments WHERE task_id='task-corrupt-meta' AND segment_id='seg-corrupt'", [], |row| row.get(0)).unwrap();
        assert_eq!(stored, invalid);
    }
    assert!(
        db.settle_unfinished_handoff(
            "task-healthy-meta",
            "seg-healthy",
            &healthy_req.launch_token,
            HandoffExecutionState::RecoveryRequired
        )
        .unwrap()
        .changed
    );
    assert!(db
        .prepare_handoff_segment_for_retry(
            "task-healthy-meta",
            ("seg-healthy", &healthy_req.first_turn_id),
            "boot-new:retry",
            "turn-retry",
            Some("msg-h-retry"),
        )
        .unwrap());
    db.finish_handoff_segment_first_turn(
        "task-healthy-meta",
        "seg-healthy",
        HandoffExecutionState::Completed,
        Some("sess-recovered"),
    )
    .unwrap();
    let follow_req = sample_commit(
        "task-healthy-meta",
        Some("seg-healthy"),
        "seg-healthy-2",
        "msg-c2",
    );
    assert!(matches!(
        db.commit_handoff_segment(&follow_req).unwrap(),
        HandoffCommitOutcome::Committed { .. }
    ));
}

#[test]
fn handoff_page_seeks_only_visible_boundaries_and_latest_presentations() {
    let db = test_db();
    insert_task(&db, "history");
    db.connection.execute_batch("
        WITH RECURSIVE series(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM series WHERE n<199)
        INSERT INTO runtime_work_handoff_segments(task_id,segment_seq,segment_id,runtime,model_label,source_client_message_id,first_turn_id,execution_state,handoff_reason,handoff_meta,started_at)
        SELECT 'history',n,'seg-'||n,'codex','model','msg-'||n,'turn-'||n,'completed','switch',
          CAST(json_object('retryClientMessageId','retry-'||n) AS BLOB),n FROM series;
        INSERT INTO runtime_work_presentations VALUES ('history',1,'a',x'01'),('history',2,'b',x'02'),('history',3,'a',x'03');
    ").unwrap();
    let ids = r#"["msg-3","turn-22","retry-100","msg-100"]"#;
    let visible = db
        .handoff_segment_raw_rows_for_task("history", Some("[170,0,170,17]"))
        .unwrap();
    assert_eq!(
        visible
            .iter()
            .map(|row| row.segment_seq)
            .collect::<Vec<_>>(),
        [0, 17, 170, 199]
    );
    let plan = db
        .connection
        .prepare(&format!(
            "EXPLAIN QUERY PLAN {}",
            VISIBLE_SEGMENTS.replace("{columns}", SELECT_COLUMNS)
        ))
        .unwrap()
        .query_map(params!["history", "[0,17,170]"], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert!(
        plan.iter()
            .any(|line| line.contains("SEARCH s USING PRIMARY KEY (task_id=? AND segment_seq=?)")),
        "{plan:?}"
    );
    let page = db.handoff_page_rows("history", ids).unwrap();
    assert_eq!(
        page.iter().map(|r| r.segment_seq).collect::<Vec<_>>(),
        [2, 3, 21, 22, 99, 100, 198, 199]
    );
    let plan = db
        .connection
        .prepare(&format!(
            "EXPLAIN QUERY PLAN {}",
            PAGE_SEGMENTS.replace("{columns}", SELECT_COLUMNS)
        ))
        .unwrap()
        .query_map(params!["history", ids], |row| row.get::<_, String>(3))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    for index in ["by_client_msg", "handoff_turn", "handoff_retry"] {
        assert!(
            plan.iter()
                .any(|line| line.contains("SEARCH s") && line.contains(index)),
            "{plan:?}"
        );
    }
    assert_eq!(
        db.read_presentation_blobs_for_client_ids("history", r#"["b","missing","a"]"#)
            .unwrap(),
        [vec![2u8], vec![3u8]]
    );
}
