use super::*;
#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, LocalTaskStore) {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        (root, store)
    }
    fn properties() -> Value {
        origin_properties(
            &json!({"type":"issue_dispatch","projectStore":"local","standInId":"role"}),
        )
    }
    fn facts(store: &LocalTaskStore, user: i64) -> Vec<Value> {
        store.list_stand_in_telemetry(user).unwrap()["items"]
            .as_array()
            .unwrap()
            .clone()
    }

    #[test]
    fn stand_in_telemetry_is_opt_in_and_account_scoped() {
        let (_root, store) = fixture();
        store
            .record_stand_in_fact(7, "stand_in_execution_started", &properties())
            .unwrap();
        assert!(facts(&store, 7).is_empty());
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        store
            .record_stand_in_fact(7, "stand_in_execution_started", &properties())
            .unwrap();
        assert_eq!(facts(&store, 7).len(), 1);
        assert!(facts(&store, 8).is_empty());
        let id = facts(&store, 7)[0]["id"].as_str().unwrap().to_owned();
        store
            .ack_stand_in_telemetry(8, std::slice::from_ref(&id))
            .unwrap();
        assert_eq!(facts(&store, 7).len(), 1);
        store.configure_stand_in_telemetry(7, false, None).unwrap();
        assert!(facts(&store, 7).is_empty());
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        assert!(facts(&store, 7).is_empty());
    }

    #[test]
    fn stand_in_telemetry_persists_and_ack_is_idempotent() {
        let (root, store) = fixture();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        store
            .observe_stand_in_run(StandInRunObservation {
                occurred_at: Utc::now().timestamp_millis(),
                user: 7,
                task: "private-task",
                turn: "turn",
                running: true,
                waiting: false,
                result: None,
                origin: &json!({"type":"issue_dispatch","projectStore":"local","standInId":"role"}),
            })
            .unwrap();
        drop(store);
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        store
            .observe_stand_in_run(StandInRunObservation {
                occurred_at: Utc::now().timestamp_millis(),
                user: 7,
                task: "private-task",
                turn: "turn",
                running: false,
                waiting: false,
                result: Some("success"),
                origin: &json!({"type":"issue_dispatch","projectStore":"local","standInId":"role"}),
            })
            .unwrap();
        let initial = facts(&store, 7);
        assert_eq!(initial.len(), 2);
        assert!(initial[1]["properties"]["duration_ms"].as_i64().unwrap() >= 0);
        assert!(!serde_json::to_string(&initial)
            .unwrap()
            .contains("private-task"));
        assert_eq!(facts(&store, 7), initial);
        let ids = initial
            .iter()
            .map(|row| row["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        store.ack_stand_in_telemetry(7, &ids).unwrap();
        store.ack_stand_in_telemetry(7, &ids).unwrap();
        assert!(facts(&store, 7).is_empty());
    }

    #[test]
    fn stand_in_telemetry_deduplicates_native_turns_and_tracks_waiting_and_retry() {
        let (_root, store) = fixture();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        let observe = |turn, running, waiting, result| {
            store
                .observe_stand_in_run(StandInRunObservation {
                    occurred_at: Utc::now().timestamp_millis(),
                    user: 7,
                    task: "task",
                    turn,
                    running,
                    waiting,
                    result,
                    origin: &json!({"type":"issue_dispatch","projectStore":"local","standInId":"role"}),
                })
                .unwrap()
        };
        observe("", true, false, None);
        observe("one", true, false, None);
        observe("one", true, false, None);
        observe("one", true, true, None);
        observe("one", true, true, None);
        observe("one", true, false, None);
        observe("one", false, false, Some("failure"));
        observe("one", false, false, Some("failure"));
        observe("one", true, false, None);
        observe("two", true, false, None);
        observe("two", false, false, Some("cancelled"));
        let rows = facts(&store, 7);
        assert_eq!(
            rows.iter()
                .map(|row| row["name"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "stand_in_execution_started",
                "stand_in_execution_waiting",
                "stand_in_execution_completed",
                "stand_in_execution_started",
                "stand_in_execution_completed",
            ]
        );
        assert_eq!(rows[2]["properties"]["result"], "failure");
        assert_eq!(rows[4]["properties"]["result"], "cancelled");
    }

    #[test]
    fn stand_in_telemetry_completion_before_waiting_is_not_lost_or_duplicated() {
        let (_root, store) = fixture();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        for (running, waiting, result) in [
            (true, false, None),
            (false, false, Some("success")),
            (false, true, Some("success")),
            (false, true, Some("success")),
        ] {
            store
                .observe_stand_in_run(StandInRunObservation {
                    occurred_at: Utc::now().timestamp_millis(),
                    user: 7,
                    task: "task",
                    turn: "turn",
                    running,
                    waiting,
                    result,
                    origin: &json!({"type":"issue_dispatch","projectStore":"local","standInId":"role"}),
                })
                .unwrap();
        }
        assert_eq!(facts(&store, 7).len(), 3);
    }

    #[test]
    fn stand_in_telemetry_configuration_diff_ignores_versions_and_rolls_back_proposals() {
        let (_root, store) = fixture();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
            "default", "mac"
        )]);
        let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        settings["roles"][0]["enabled"] = json!(true);
        let saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
        assert_eq!(facts(&store, 7).len(), 1);
        assert_eq!(facts(&store, 7)[0]["properties"]["action"], "enable");
        store
            .save_personal_stand_in(7, "mac", saved.clone())
            .unwrap();
        assert_eq!(facts(&store, 7).len(), 1);
        let connection = store.connection().unwrap();
        let changed = json!({"roles":[]});
        connection.execute_batch("SAVEPOINT proposal").unwrap();
        configuration_changes(&connection, 7, &saved, &changed);
        connection
            .execute_batch("ROLLBACK TO proposal; RELEASE proposal")
            .unwrap();
        drop(connection);
        assert_eq!(facts(&store, 7).len(), 1);
    }

    #[test]
    fn stand_in_telemetry_pages_and_bounds_retention() {
        let (_root, store) = fixture();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        let connection = store.connection().unwrap();
        let at = Utc::now().timestamp_millis();
        connection.execute("INSERT INTO stand_in_telemetry_events(user_id,event_id,occurred_at,event_name,properties) VALUES(7,'expired',?1,'stand_in_execution_started','{}')",[at-RETENTION_MS-1]).unwrap();
        for _ in 0..105 {
            append(
                &connection,
                7,
                "stand_in_execution_started",
                &properties(),
                at,
            )
            .unwrap();
        }
        drop(connection);
        let first = facts(&store, 7);
        assert_eq!(first.len(), 100);
        assert!(first.iter().all(|row| row["id"] != "expired"));
        let ids = first
            .iter()
            .map(|row| row["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        store.ack_stand_in_telemetry(7, &ids).unwrap();
        assert_eq!(facts(&store, 7).len(), 5);
    }
}

#[cfg(test)]
mod consent_tests {
    use super::*;
    #[test]
    fn stand_in_telemetry_drops_offline_facts_from_before_consent_was_renewed() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        let connection = store.connection().unwrap();
        let at = Utc::now().timestamp_millis();
        append(
            &connection,
            7,
            "stand_in_execution_started",
            &json!({}),
            at - 1000,
        )
        .unwrap();
        append(
            &connection,
            7,
            "stand_in_execution_completed",
            &json!({}),
            at,
        )
        .unwrap();
        drop(connection);
        store
            .configure_stand_in_telemetry(7, true, Some(at))
            .unwrap();
        let rows = store.list_stand_in_telemetry(7).unwrap();
        assert_eq!(rows["items"].as_array().unwrap().len(), 1);
        assert_eq!(rows["items"][0]["name"], "stand_in_execution_completed");
    }
}

#[cfg(test)]
mod retention_tests {
    use super::*;

    #[test]
    fn stand_in_telemetry_history_refresh_does_not_extend_completed_run_retention() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        let origin = json!({"type":"stand_in_identity"});
        store
            .observe_stand_in_run(StandInRunObservation {
                occurred_at: Utc::now().timestamp_millis(),
                user: 7,
                task: "task",
                turn: "turn",
                running: true,
                waiting: false,
                result: None,
                origin: &origin,
            })
            .unwrap();
        store
            .observe_stand_in_run(StandInRunObservation {
                occurred_at: Utc::now().timestamp_millis(),
                user: 7,
                task: "task",
                turn: "turn",
                running: false,
                waiting: false,
                result: Some("success"),
                origin: &origin,
            })
            .unwrap();
        {
            let connection = store.connection().unwrap();
            connection
                .execute(
                    "UPDATE stand_in_telemetry_runs SET updated_at=?1",
                    [Utc::now().timestamp_millis() - RETENTION_MS - 1],
                )
                .unwrap();
        }
        store
            .observe_stand_in_run(StandInRunObservation {
                occurred_at: Utc::now().timestamp_millis(),
                user: 7,
                task: "task",
                turn: "turn",
                running: false,
                waiting: false,
                result: Some("success"),
                origin: &origin,
            })
            .unwrap();
        store.list_stand_in_telemetry(7).unwrap();
        // Cleanup is a write operation, not a side effect of reading the queue.
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        let count: i64 = store
            .connection()
            .unwrap()
            .query_row("SELECT count(*) FROM stand_in_telemetry_runs", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 0);
    }
}

#[cfg(test)]
mod read_isolation_tests {
    use super::*;

    #[test]
    fn telemetry_reads_filter_expired_events_without_cleaning_the_database() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        let connection = store.connection().unwrap();
        connection.execute("INSERT INTO stand_in_telemetry_events(user_id,event_id,occurred_at,event_name,properties) VALUES(7,'expired',?1,'test','{}')", [Utc::now().timestamp_millis() - RETENTION_MS - 1]).unwrap();
        drop(connection);
        let mut writer = Connection::open(path).unwrap();
        let transaction = writer
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        assert!(store.list_stand_in_telemetry(7).unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty());
        let count: i64 = transaction
            .query_row(
                "SELECT count(*) FROM stand_in_telemetry_events",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            count, 1,
            "reading the queue must not delete expired records"
        );
        transaction.rollback().unwrap();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        let count: i64 = store
            .connection()
            .unwrap()
            .query_row(
                "SELECT count(*) FROM stand_in_telemetry_events",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
    }
}

#[cfg(test)]
mod deferred_consent_tests {
    use super::*;

    #[test]
    fn deferred_observations_respect_the_persisted_consent_cutoff() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let before = Utc::now().timestamp_millis() - 10_000;
        let cutoff = before + 5_000;
        store
            .configure_stand_in_telemetry(7, true, Some(before))
            .unwrap();
        store
            .configure_stand_in_telemetry(7, true, Some(cutoff))
            .unwrap();
        drop(store);
        let store = LocalTaskStore::open(&path).unwrap();
        let origin = json!({});
        for (at, task, running, result) in [
            (before + 1_000, "old", true, None),
            (before + 2_000, "old", false, Some("success")),
        ] {
            store
                .observe_stand_in_run(StandInRunObservation {
                    occurred_at: at,
                    user: 7,
                    task,
                    turn: "turn",
                    running,
                    waiting: false,
                    result,
                    origin: &origin,
                })
                .unwrap();
        }
        assert!(store.list_stand_in_telemetry(7).unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty());
        for (at, running, result) in [
            (cutoff, true, None),
            (cutoff + 4_000, false, Some("success")),
        ] {
            store
                .observe_stand_in_run(StandInRunObservation {
                    occurred_at: at,
                    user: 7,
                    task: "new",
                    turn: "turn",
                    running,
                    waiting: false,
                    result,
                    origin: &origin,
                })
                .unwrap();
        }
        let events = store.list_stand_in_telemetry(7).unwrap();
        assert_eq!(events["items"].as_array().unwrap().len(), 2);
        assert_eq!(events["items"][0]["occurredAt"], cutoff);
        assert_eq!(events["items"][1]["properties"]["duration_ms"], 4_000);
    }
    #[test]
    fn consent_cutoff_initialization_never_gates_queue_reads() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let writer = Connection::open(&path).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert!(store.list_stand_in_telemetry(7).unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty());
        let exists: bool = writer.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='stand_in_telemetry_cutoffs')",
            [], |row| row.get(0),
        ).unwrap();
        assert!(
            !exists,
            "reading an existing store must not initialize consent policy writes"
        );
        writer.execute_batch("ROLLBACK").unwrap();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        // The additional cutoff state does not change an older executor's policy writes.
        writer
            .execute(
                "INSERT OR REPLACE INTO stand_in_telemetry_policy VALUES(7,1)",
                [],
            )
            .unwrap();
        store.configure_stand_in_telemetry(7, false, None).unwrap();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        store
            .observe_stand_in_run(StandInRunObservation {
                occurred_at: Utc::now().timestamp_millis() - 1_000,
                user: 7,
                task: "old",
                turn: "turn",
                running: true,
                waiting: false,
                result: None,
                origin: &json!({}),
            })
            .unwrap();
        assert!(store.list_stand_in_telemetry(7).unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty());
    }
    #[test]
    fn reenabled_consent_rejects_facts_captured_while_disabled() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let old_boundary = Utc::now().timestamp_millis() - 10_000;
        store
            .configure_stand_in_telemetry(7, true, Some(old_boundary))
            .unwrap();
        store.configure_stand_in_telemetry(7, false, None).unwrap();
        let connection = Connection::open(&path).unwrap();
        // Model a policy disabled before this delayed observation was captured.
        connection
            .execute(
                "UPDATE stand_in_telemetry_cutoffs SET enabled_since=?1 WHERE user_id=7",
                [old_boundary + 1_000],
            )
            .unwrap();
        store
            .configure_stand_in_telemetry(7, true, Some(old_boundary))
            .unwrap();
        store
            .observe_stand_in_run(StandInRunObservation {
                occurred_at: old_boundary + 2_000,
                user: 7,
                task: "disabled-interval",
                turn: "turn",
                running: true,
                waiting: false,
                result: None,
                origin: &json!({}),
            })
            .unwrap();
        assert!(store.list_stand_in_telemetry(7).unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty());
        let cutoff: i64 = connection
            .query_row(
                "SELECT enabled_since FROM stand_in_telemetry_cutoffs WHERE user_id=7",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(cutoff > old_boundary + 2_000);
        store
            .observe_stand_in_run(StandInRunObservation {
                occurred_at: cutoff,
                user: 7,
                task: "reenabled",
                turn: "turn",
                running: true,
                waiting: false,
                result: None,
                origin: &json!({}),
            })
            .unwrap();
        assert_eq!(
            store.list_stand_in_telemetry(7).unwrap()["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
}
