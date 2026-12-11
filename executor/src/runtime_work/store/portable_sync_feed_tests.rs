// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn initialize(connection: &Connection) {
    connection
        .execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE runtime_work_sync_enrollments (task_id TEXT PRIMARY KEY, account_scope TEXT);
             CREATE TABLE runtime_work_sync_initial_turns (task_id TEXT PRIMARY KEY, turn_id TEXT);
             CREATE TABLE runtime_work_sync_turn_provenance (task_id TEXT PRIMARY KEY);
             CREATE TABLE runtime_work_messages (
                task_id TEXT, ordinal INTEGER, turn_id TEXT, payload BLOB,
                PRIMARY KEY (task_id, ordinal)
             );
             CREATE INDEX runtime_work_messages_by_turn
                 ON runtime_work_messages(task_id, turn_id, ordinal);
             CREATE TABLE runtime_work_portable_turns (
                 task_id TEXT, turn_id TEXT, status TEXT, assistant_text TEXT, message_ordinal INTEGER,
                 PRIMARY KEY (task_id, turn_id)
             );",
        )
        .unwrap();
    ensure(connection).unwrap();
}

fn insert(
    tx: &Transaction<'_>,
    task: &str,
    scope: &str,
    verified: bool,
    first_role: &str,
    status: &str,
) {
    tx.execute(
        "INSERT INTO runtime_work_sync_enrollments VALUES (?1, ?2)",
        params![task, scope],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO runtime_work_sync_initial_turns VALUES (?1, 'turn')",
        [task],
    )
    .unwrap();
    if verified {
        tx.execute(
            "INSERT INTO runtime_work_sync_turn_provenance VALUES (?1)",
            [task],
        )
        .unwrap();
    }
    tx.execute(
        "INSERT INTO runtime_work_messages VALUES (?1, 0, 'turn', ?2)",
        params![
            task,
            serde_json::to_vec(&serde_json::json!({
                "role": first_role, "content": "question"
            }))
            .unwrap()
        ],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO runtime_work_portable_turns VALUES (?1, 'turn', ?2, 'answer', 1)",
        params![task, status],
    )
    .unwrap();
    record(tx, task, "turn", None).unwrap();
}

#[test]
fn portable_feed_reads_only_complete_verified_turns_by_account() {
    let mut connection = Connection::open_in_memory().unwrap();
    initialize(&connection);
    let tx = connection.transaction().unwrap();
    insert(&tx, "a1", "a", true, "user", "completed");
    insert(&tx, "b1", "b", true, "user", "completed");
    insert(&tx, "a2", "a", true, "user", "completed");
    insert(&tx, "unverified", "a", false, "user", "completed");
    insert(&tx, "cancelled", "a", true, "user", "cancelled");
    insert(
        &tx,
        "missing-user-message",
        "a",
        true,
        "assistant",
        "completed",
    );
    record(&tx, "a1", "turn", None).unwrap();
    tx.commit().unwrap();

    let first = page(&connection, "a", None, 1).unwrap();
    assert_eq!(first.items.len(), 1);
    assert_eq!(first.items[0].task_id, "a1");
    assert_eq!(first.items[0].turn_id, "turn");
    let next = page(&connection, "a", Some(&first.next_cursor), 10).unwrap();
    assert_eq!(next.items.len(), 1);
    assert_eq!(next.items[0].task_id, "a2");
    let receipt = &next.items[0].receipt_id;
    assert_eq!(
        read(&connection, "a", receipt).unwrap().unwrap(),
        Turn {
            user_text: "question".into(),
            assistant_text: "answer".into(),
            status: "completed".into(),
        }
    );
    assert_eq!(read(&connection, "b", receipt).unwrap(), None);
    assert!(contains(&connection, "a", receipt).unwrap());
    assert!(!contains(&connection, "b", receipt).unwrap());
    let wrong_scope = page(&connection, "b", Some(&next.next_cursor), 1).unwrap();
    assert!(wrong_scope.reset_required);
    assert!(wrong_scope.items.is_empty());

    connection
        .execute(
            "DELETE FROM runtime_work_sync_turn_provenance WHERE task_id = 'a2'",
            [],
        )
        .unwrap();
    assert_eq!(read(&connection, "a", receipt).unwrap(), None);
    assert!(!contains(&connection, "a", receipt).unwrap());
    assert!(
        page(&connection, "a", Some(&next.next_cursor), 1)
            .unwrap()
            .reset_required
    );
}

#[test]
fn migrating_an_existing_feed_keeps_its_receipts_without_inventing_native_identity() {
    let mut connection = Connection::open_in_memory().unwrap();
    initialize(&connection);
    let tx = connection.transaction().unwrap();
    insert(&tx, "existing", "a", true, "user", "completed");
    tx.commit().unwrap();
    let receipt = page(&connection, "a", None, 1).unwrap().items[0]
        .receipt_id
        .clone();

    connection
        .execute_batch(
            "ALTER TABLE runtime_work_portable_feed DROP COLUMN native_session_id;
             ALTER TABLE runtime_work_portable_feed DROP COLUMN native_turn_id;",
        )
        .unwrap();
    ensure(&connection).unwrap();
    ensure(&connection).unwrap();

    let row: (String, Option<String>, Option<String>) = connection
        .query_row(
            "SELECT receipt_id, native_session_id, native_turn_id
             FROM runtime_work_portable_feed WHERE task_id = 'existing'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(row, (receipt, None, None));
}

#[test]
fn portable_feed_detects_rollback_even_when_sequence_was_reused() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("current.sqlite");
    let backup = home.path().join("backup.sqlite");
    let connection = Connection::open(&path).unwrap();
    initialize(&connection);
    drop(connection);
    std::fs::copy(&path, &backup).unwrap();

    let append = |task: &str| {
        let mut connection = Connection::open(&path).unwrap();
        connection
            .execute_batch("PRAGMA foreign_keys = ON")
            .unwrap();
        ensure(&connection).unwrap();
        let tx = connection.transaction().unwrap();
        insert(&tx, task, "a", true, "user", "completed");
        tx.commit().unwrap();
        page(&connection, "a", None, 1).unwrap()
    };
    let original_page = append("task");
    let original = original_page.next_cursor;
    let reopened = Connection::open(&path).unwrap();
    let existing = page(&reopened, "a", Some(&original), 1).unwrap();
    assert_eq!(existing.next_cursor, original);
    assert!(!existing.reset_required);
    assert!(existing.items.is_empty());
    let tx = reopened.unchecked_transaction().unwrap();
    insert(&tx, "rolled-back", "a", true, "user", "completed");
    drop(tx);
    assert!(page(&reopened, "a", Some(&original), 1)
        .unwrap()
        .items
        .is_empty());
    drop(reopened);

    std::fs::copy(&backup, &path).unwrap();
    let replacement_page = append("task");
    assert_eq!(
        replacement_page.items[0].receipt_id,
        original_page.items[0].receipt_id
    );
    let replacement = replacement_page.next_cursor;
    assert_eq!(replacement.epoch, original.epoch);
    assert_eq!(replacement.sequence, original.sequence);
    assert_ne!(replacement.anchor, original.anchor);
    let restored = Connection::open(&path).unwrap();
    assert!(
        page(&restored, "a", Some(&original), 1)
            .unwrap()
            .reset_required
    );
}

#[test]
fn completed_continuations_keep_order_and_account_switches_close_the_session() {
    let mut connection = Connection::open_in_memory().unwrap();
    initialize(&connection);
    let tx = connection.transaction().unwrap();
    insert(&tx, "task", "a", true, "user", "completed");
    bind_initial_session(&tx, "task", "turn", "native-session").unwrap();
    record(
        &tx,
        "task",
        "turn",
        Some(NativeTurn {
            session: "native-session",
            turn: "original-native-turn",
        }),
    )
    .unwrap();
    tx.commit().unwrap();

    let append = |db: &mut Connection, turn: &str, ordinal: i64, session: &str| {
        let tx = db.transaction().unwrap();
        tx.execute(
            "INSERT INTO runtime_work_messages VALUES (?1, ?2, ?3, ?4)",
            params![
                "task",
                ordinal,
                turn,
                br#"{"role":"user","content":"continued"}"#.as_slice()
            ],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO runtime_work_portable_turns VALUES (?1, ?2, 'completed', 'continued reply', ?3)",
            params!["task", turn, ordinal + 1],
        ).unwrap();
        record(&tx, "task", turn, Some(NativeTurn { session, turn })).unwrap();
        tx.commit().unwrap();
    };
    enroll_continuation(&connection, "task", "next", "a", "one").unwrap();
    deliver_continuation(
        &connection,
        "task",
        "next",
        Some("native-session"),
        Some(("a", "one")),
    )
    .unwrap();
    append(&mut connection, "next", 2, "native-session");

    let native_ids = |db: &Connection, turn: &str| {
        db.query_row(
            "SELECT native_session_id, native_turn_id FROM runtime_work_portable_feed
                 WHERE task_id = 'task' AND turn_id = ?1",
            [turn],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                ))
            },
        )
        .unwrap()
    };
    assert_eq!(native_ids(&connection, "turn"), (None, None));
    assert_eq!(
        native_ids(&connection, "next"),
        (Some("native-session".into()), Some("next".into()))
    );

    enroll_continuation(&connection, "task", "other-session", "a", "one").unwrap();
    assert!(deliver_continuation(
        &connection,
        "task",
        "other-session",
        Some("native-session"),
        Some(("a", "one")),
    )
    .unwrap());
    append(
        &mut connection,
        "other-session",
        4,
        "unrelated-native-session",
    );
    assert_eq!(native_ids(&connection, "other-session"), (None, None));

    enroll_continuation(&connection, "task", "queued", "a", "one").unwrap();
    deliver_continuation(
        &connection,
        "task",
        "queued",
        Some("native-session"),
        Some(("a", "two")),
    )
    .unwrap();
    append(&mut connection, "queued", 6, "native-session");
    enroll_continuation(&connection, "task", "return", "a", "two").unwrap();
    deliver_continuation(
        &connection,
        "task",
        "return",
        Some("native-session"),
        Some(("a", "two")),
    )
    .unwrap();
    append(&mut connection, "return", 8, "native-session");

    let result = page(&connection, "a", None, 10).unwrap();
    assert_eq!(
        result
            .items
            .iter()
            .map(|item| (item.turn_id.as_str(), item.turn_sequence))
            .collect::<Vec<_>>(),
        vec![("turn", 1), ("next", 2), ("other-session", 3)]
    );
    assert_eq!(
        read(&connection, "a", &result.items[1].receipt_id)
            .unwrap()
            .unwrap()
            .user_text,
        "continued"
    );
    assert!(page(&connection, "b", None, 10).unwrap().items.is_empty());
}
