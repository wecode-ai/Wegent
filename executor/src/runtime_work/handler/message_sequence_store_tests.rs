// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn group(id: &str, messages: &[&str]) -> Batch {
    Batch {
        id: id.into(),
        steps: messages
            .iter()
            .map(|message| Step {
                id: (*message).into(),
                content: format!("Message {message}"),
                mode: Mode::Normal,
                attachments: Vec::new(),
                attachment_ids: Vec::new(),
                additional_context: None,
                model_selection: None,
            })
            .collect(),
    }
}

#[test]
fn group_writes_are_atomic_and_retryable_after_reopening() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join(FILE_NAME);
    assert_eq!(read_sequence(&path, "task").unwrap(), Snapshot::default());
    let original = group("group", &["a", "b"]);
    original.validate().unwrap();
    assert!(matches!(
        append_sequence(&path, "task", &original, Some("session"), Admission::Group).unwrap(),
        AppendResult::Stored { revision: 1 }
    ));
    assert!(matches!(
        append_sequence(&path, "task", &original, Some("session"), Admission::Group).unwrap(),
        AppendResult::Duplicate { revision: 1 }
    ));
    assert!(matches!(
        append_sequence(
            &path,
            "task",
            &group("group", &["b", "a"]),
            Some("session"),
            Admission::Group
        )
        .unwrap(),
        AppendResult::ConflictingBatch
    ));
    assert!(matches!(
        append_sequence(
            &path,
            "task",
            &group("other", &["c", "a"]),
            Some("session"),
            Admission::Group
        )
        .unwrap(),
        AppendResult::ConflictingStep
    ));
    assert_eq!(
        read_sequence(&path, "task").unwrap(),
        Snapshot {
            revision: 1,
            steps: original.steps,
            ..Default::default()
        }
    );
    assert_eq!(read_sequence(&path, "other").unwrap(), Snapshot::default());
    assert!(read(&path).unwrap().queued_turns.is_empty());
    assert_eq!(
        recoverable_tasks(&path).unwrap().tasks,
        [("task".to_owned(), true, false)]
    );
}

#[test]
fn a_followup_command_replay_does_not_send_after_the_queue_drains() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join(FILE_NAME);
    let session = Some("session");
    append_sequence(
        &path,
        "task",
        &group("group", &["a"]),
        session,
        Admission::Group,
    )
    .unwrap();
    assert!(matches!(
        append_sequence(
            &path,
            "task",
            &group("command", &["b"]),
            session,
            Admission::FollowUp
        )
        .unwrap(),
        AppendResult::Stored { .. }
    ));
    assert!(matches!(
        read_followup(&path, "task", &group("command", &["b"]), false, false).unwrap(),
        Some(AppendResult::Duplicate { .. })
    ));
    assert!(matches!(
        read_followup(&path, "task", &group("new", &["c"]), false, false).unwrap(),
        Some(AppendResult::NoPending)
    ));
    for step in ["a", "b"] {
        let attempt = claim_head(&path, "task", step, "session")
            .unwrap()
            .unwrap()
            .attempt
            .unwrap();
        assert!(finish_head(&path, "task", &attempt, None, None).unwrap());
    }
    assert_eq!(
        recoverable_tasks(&path).unwrap().tasks,
        [("task".into(), false, true)]
    );
    assert!(matches!(
        append_sequence(
            &path,
            "task",
            &group("command", &["b"]),
            session,
            Admission::FollowUp
        )
        .unwrap(),
        AppendResult::Duplicate { .. }
    ));
    assert!(matches!(
        append_sequence(
            &path,
            "task",
            &group("command", &["changed"]),
            session,
            Admission::FollowUp
        )
        .unwrap(),
        AppendResult::ConflictingBatch
    ));
    assert!(matches!(
        append_sequence(
            &path,
            "task",
            &group("ordinary", &["c"]),
            session,
            Admission::FollowUp
        )
        .unwrap(),
        AppendResult::NoPending
    ));
    assert!(read_head(&path, "task").unwrap().is_none());
}

#[test]
fn a_retry_or_stale_completion_cannot_advance_the_wrong_head() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join(FILE_NAME);
    append_sequence(
        &path,
        "task",
        &group("group", &["a", "b"]),
        Some("session"),
        Admission::Group,
    )
    .unwrap();
    assert!(claim_head(&path, "task", "a", "other-session")
        .unwrap()
        .is_none());
    assert!(matches!(
        append_sequence(
            &path,
            "task",
            &group("new", &["c"]),
            Some("other-session"),
            Admission::Group
        )
        .unwrap(),
        AppendResult::SessionChanged
    ));
    assert!(claim_head(&path, "task", "b", "session").unwrap().is_none());
    let first = claim_head(&path, "task", "a", "session")
        .unwrap()
        .unwrap()
        .attempt
        .unwrap();
    assert!(claim_head(&path, "task", "a", "session").unwrap().is_none());
    assert!(finish_head(&path, "task", &first, None, None).unwrap());
    let second = claim_head(&path, "task", "b", "session")
        .unwrap()
        .unwrap()
        .attempt
        .unwrap();
    assert!(!finish_head(&path, "task", &first, None, None).unwrap());
    assert!(finish_head(&path, "task", &second, Some("execution_failed"), None).unwrap());
    assert!(!finish_head(&path, "task", &second, None, None).unwrap());
    assert_eq!(
        read_head(&path, "task")
            .unwrap()
            .unwrap()
            .stop_reason
            .as_deref(),
        Some("execution_failed"),
    );
}

#[test]
fn edits_are_versioned_and_failed_heads_require_an_explicit_resume() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join(FILE_NAME);
    append_sequence(
        &path,
        "task",
        &group("group", &["a", "b", "c"]),
        Some("session"),
        Admission::Group,
    )
    .unwrap();
    let move_last_up = || Mutation::Move {
        id: "c".into(),
        direction: Direction::Up,
    };
    assert_eq!(
        change_sequence(&path, "task", 1, move_last_up()).unwrap(),
        MutationResult::Updated(2)
    );
    assert_eq!(
        change_sequence(&path, "task", 1, move_last_up()).unwrap(),
        MutationResult::Stale(2)
    );
    let first = claim_head(&path, "task", "a", "session")
        .unwrap()
        .unwrap()
        .attempt
        .unwrap();
    assert_eq!(
        change_sequence(&path, "task", 3, move_last_up()).unwrap(),
        MutationResult::NotEditable
    );
    assert!(finish_head(&path, "task", &first, Some("execution_failed"), None).unwrap());
    assert_eq!(
        change_sequence(&path, "task", 4, Mutation::Remove { id: "a".into() }).unwrap(),
        MutationResult::Updated(5),
    );
    assert!(claim_head(&path, "task", "c", "session").unwrap().is_none());
    assert_eq!(
        change_sequence(&path, "task", 5, Mutation::Resume).unwrap(),
        MutationResult::Updated(6)
    );
    assert!(claim_head(&path, "task", "c", "session").unwrap().is_some());
}

#[test]
fn the_creation_command_reserves_the_first_message_in_the_batch_transaction() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join(FILE_NAME);
    let batch = group("create-command", &["a", "b"]);
    append_sequence(
        &path,
        "new-task",
        &batch,
        None,
        Admission::Creation {
            command: "create-command",
            task_exists: false,
        },
    )
    .unwrap();
    let head = read_head(&path, "new-task").unwrap().unwrap();
    assert_eq!(head.step.id, "a");
    assert_eq!(head.attempt.as_deref(), Some("create-command"));
    assert!(claim_head(&path, "new-task", "a", "first-session")
        .unwrap()
        .is_none());
    assert!(finish_head(
        &path,
        "new-task",
        "create-command",
        Some("recovery_required"),
        None
    )
    .unwrap());
    assert!(finish_head(
        &path,
        "new-task",
        "create-command",
        None,
        Some("first-session")
    )
    .unwrap());
    let next = read_head(&path, "new-task").unwrap().unwrap();
    assert_eq!(next.step.id, "b");
    assert_eq!(next.stop_reason, None);
    assert!(claim_head(&path, "new-task", "b", "different-session")
        .unwrap()
        .is_none());
    assert!(claim_head(&path, "new-task", "b", "first-session")
        .unwrap()
        .is_some());
}
