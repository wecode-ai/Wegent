// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

#![cfg(test)]

use super::*;
use crate::plugins_installed::plugin_sync_protocol;
use brz_mysql::MysqlError;
use serde_json::json;

#[test]
fn receipt_comparison_preserves_package_changes_across_transports() {
    let local = json!({"installed_plugin_id":7,"version":"1.0"});
    let mut remote = local.clone();
    remote["checksum"] = Value::Null;
    assert_eq!(stable_plugin(&local), stable_plugin(&remote));

    remote["download_path"] = json!("/package");
    assert_ne!(stable_plugin(&local), stable_plugin(&remote));
    remote["checksum"] = json!("sha256:changed");
    assert_ne!(stable_plugin(&local), stable_plugin(&remote));
}

#[test]
fn false_acks_copy_the_item_arrays_and_failure_message() {
    let ack = json!({
        "success": false,
        "scope": "all",
        "skills": [],
        "mcps": [],
        "errors": [],
        "plugins": [{
            "id": 267897,
            "name": "dingtalk",
            "status": "failed",
            "stage": "runtime_metadata",
            "error_code": "PLUGIN_RUNTIME_METADATA_FAILED",
            "retryable": false,
            "error": "path is outside the plugin directory"
        }]
    });
    let result = SyncResult::from_ack("electron-1", &ack);
    assert!(!result.success);
    assert_eq!(
        result.error.as_deref(),
        Some(
            "Plugin dingtalk failed during runtime_metadata: path is outside the plugin directory"
        )
    );
    // Source's rejection branch copies `scope=response.get("scope")`
    // (`capability_sync_service.py:642`), so a rejected ack keeps it.
    assert_eq!(result.scope, json!("all"));
    assert_eq!(
        result.response("replace")["results"][0]["scope"],
        json!("all")
    );
    let item = result.plugins[0].to_value();
    assert_eq!(item["server_name"], Value::Null);
    assert_eq!(item["id"], json!(267897));
}

#[test]
fn missing_success_is_not_a_rejection() {
    let result = SyncResult::from_ack("d", &json!({"scope": "plugins"}));
    assert!(result.success);
    assert!(result.error.is_none());
    assert_eq!(result.scope, json!("plugins"));
}

#[test]
fn non_object_acks_report_invalid_data() {
    let result = SyncResult::from_ack("d", &json!("nope"));
    assert!(!result.success);
    assert_eq!(
        result.error.as_deref(),
        Some("Capability sync RPC returned invalid data")
    );
}

#[test]
fn response_errors_append_the_device_error_entry() {
    let mut result = SyncResult::from_ack("d", &json!({"success": false, "error": "boom"}));
    result
        .errors
        .push(json!({"device_id": "other", "error": "x"}));
    let response = result.response("replace");
    assert_eq!(response["synced"], json!(0));
    assert_eq!(response["failed"], json!(1));
    assert_eq!(response["errors"].as_array().unwrap().len(), 2);
    assert_eq!(response["results"].as_array().unwrap().len(), 1);
    assert_eq!(response["results"][0]["error"], json!("boom"));
}

#[test]
fn deferred_writes_follow_the_unit_of_work_order() {
    let mut flush = PendingFlush::default();
    flush.push_update(20, vec!["state='failed'".to_string()]);
    flush.push_delete(5);
    flush.push_insert(DesiredInsert {
        actual_release_id: 0,
        installed_kind_id: 1,
        user_id: 7,
        device_id: "d".into(),
        release_id: 2,
        state: "pending".into(),
        error_code: String::new(),
        error_message: String::new(),
        attempt_count: 0,
        now: Local::now().naive_local(),
    });
    flush.push_update(10, vec!["state='installed'".to_string()]);
    flush.writes.sort_by_key(|write| match write {
        PendingWrite::Update { id, .. } => (0_u8, *id),
        PendingWrite::Insert(_) => (1, 0),
        PendingWrite::Delete(id) => (2, *id),
    });
    let order: Vec<&str> = flush
        .writes
        .iter()
        .map(|write| match write {
            PendingWrite::Insert(_) => "insert",
            PendingWrite::Update { .. } => "update",
            PendingWrite::Delete(_) => "delete",
        })
        .collect();
    assert_eq!(order, vec!["update", "update", "insert", "delete"]);
}

#[tokio::test]
async fn updates_keep_the_source_primary_key_order() {
    // The installed list order is not the installation primary-key order;
    // the flush must still emit the smaller id first.
    let capture = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &capture;
    let guard = FailingGuard::new(usize::MAX);
    let mut flush = PendingFlush::default();
    flush.push_update(9, vec!["state='failed'".to_string()]);
    flush.push_update(2, vec!["state='installed'".to_string()]);
    flush
        .flush_with_guard(&mut session, Some(&guard))
        .await
        .unwrap();
    let writes = capture.writes();
    assert_eq!(writes.len(), 2);
    assert!(
        writes[0].sql.contains("id = 2"),
        "smaller id first: {}",
        writes[0].sql
    );
    assert!(writes[1].sql.contains("id = 9"), "{}", writes[1].sql);
}

#[tokio::test]
async fn flush_stamps_last_sync_at_and_updated_at_in_the_flush_loop() {
    // The Source stamps `last_sync_at` while processing each item and
    // `updated_at` at flush; under the batched flush both are stamped in the
    // flush loop, in the Source column order and without a leading comma.
    let capture = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &capture;
    let guard = FailingGuard::new(usize::MAX);
    let mut flush = PendingFlush::default();
    flush.push_update(9, Vec::new());
    flush.push_update(7, vec!["state='installed'".to_string()]);
    flush
        .flush_with_guard(&mut session, Some(&guard))
        .await
        .unwrap();
    let writes = capture.writes();
    assert_eq!(writes.len(), 2);

    // Ascending id order: id 7 carries its business assignment before the
    // two flush stamps; id 9 has no business assignment and must not render a
    // leading comma.
    let business = &writes[0].sql;
    assert!(
        business.contains("state='installed', last_sync_at='"),
        "{business}"
    );
    let only_stamps = &writes[1].sql;
    assert!(only_stamps.contains("SET last_sync_at='"), "{only_stamps}");
    assert!(!only_stamps.contains("SET ,"), "{only_stamps}");

    fn stamp(sql: &str, field: &str) -> NaiveDateTime {
        let marker = format!("{field}='");
        let start = sql.find(&marker).expect(field) + marker.len();
        NaiveDateTime::parse_from_str(&sql[start..start + 26], "%Y-%m-%d %H:%M:%S%.6f")
            .expect("MySQL datetime")
    }
    for sql in [business, only_stamps] {
        assert!(
            stamp(sql, "last_sync_at") <= stamp(sql, "updated_at"),
            "flush stamps last_sync_at before updated_at: {sql}"
        );
        assert!(
            sql.find("last_sync_at='").unwrap() < sql.find("updated_at='").unwrap(),
            "Source column order: {sql}"
        );
    }
}

/// A guard that fails on the requested call.
struct FailingGuard {
    calls: std::sync::atomic::AtomicUsize,
    fail_on: usize,
}

impl FailingGuard {
    fn new(fail_on: usize) -> Self {
        Self {
            calls: std::sync::atomic::AtomicUsize::new(0),
            fail_on,
        }
    }

    fn calls(&self) -> usize {
        self.calls.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl wegent_plugin_store::LeaseCheck for FailingGuard {
    fn check<'a>(
        &'a self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = MysqlResult<()>> + Send + 'a>> {
        let call = self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        Box::pin(async move {
            if call == self.fail_on {
                Err(MysqlError::InvalidQuery {
                    reason: "plugin_write_lease_lost".into(),
                })
            } else {
                Ok(())
            }
        })
    }
}

#[tokio::test]
async fn a_failed_record_flush_guard_emits_no_insert_delete_or_update() {
    let capture = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &capture;
    let guard = FailingGuard::new(1);
    let mut flush = PendingFlush::default();
    flush.push_delete(5);
    flush.push_update(10, vec!["state='failed'".to_string()]);
    flush.push_insert(DesiredInsert {
        actual_release_id: 0,
        installed_kind_id: 1,
        user_id: 7,
        device_id: "d".into(),
        release_id: 2,
        state: "pending".into(),
        error_code: String::new(),
        error_message: String::new(),
        attempt_count: 0,
        now: Local::now().naive_local(),
    });
    let error = flush
        .flush_with_guard(&mut session, Some(&guard))
        .await
        .unwrap_err();
    assert!(matches!(error, MysqlError::InvalidQuery { .. }));
    assert_eq!(guard.calls(), 1, "one ownership check gates the flush");
    assert!(capture.writes().is_empty(), "a failed guard emits no write");
}

#[tokio::test]
async fn an_assigned_record_flush_checks_once_and_emits() {
    let capture = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &capture;
    let guard = FailingGuard::new(usize::MAX);
    let mut flush = PendingFlush::default();
    // An equal-value assignment still marks the session dirty.
    flush.push_update(10, vec!["state='failed'".to_string()]);
    flush
        .flush_with_guard(&mut session, Some(&guard))
        .await
        .unwrap();
    assert_eq!(guard.calls(), 1);
    assert_eq!(capture.writes().len(), 1);
}

#[tokio::test]
async fn an_empty_record_flush_checks_and_emits_nothing() {
    let capture = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &capture;
    let guard = FailingGuard::new(1);
    let mut flush = PendingFlush::default();
    flush
        .flush_with_guard(&mut session, Some(&guard))
        .await
        .unwrap();
    assert_eq!(guard.calls(), 0);
    assert!(capture.writes().is_empty());
}

#[tokio::test]
async fn an_unchanged_ack_without_device_writes_does_not_update_sync_state() {
    let capture = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &capture;
    let guard = FailingGuard::new(usize::MAX);
    let mut flush = PendingFlush::default();
    flush.assign_state(Some(1), 7, &json!({"spec":{"revision":4}}), false);
    flush
        .flush_with_guard(&mut session, Some(&guard))
        .await
        .unwrap();
    assert_eq!(guard.calls(), 1);
    assert!(capture.writes().is_empty());
}

/// Source `require_snapshot_revision` pins the revision read before the
/// desired-state build; the later merge read uses `setdefault` and never resets
/// it, so the strict flush's CAS keeps the initial revision. A replaced row
/// identity aborts with the same conflict class.
#[test]
fn a_complete_snapshot_fence_pins_its_initial_revision() {
    use crate::plugins_installed::plugin_sync_protocol::PluginSyncState;
    let fence = PluginSyncState {
        id: Some(2580984),
        json: json!({"spec": {"revision": 3881}}),
    };
    let reread = PluginSyncState {
        id: Some(2580984),
        json: json!({"spec": {"revision": 3882}}),
    };
    assert_eq!(
        versioned::fenced_state_revision(&reread, &fence).unwrap(),
        3881,
        "a concurrent revision advance must still fail the initial CAS",
    );
    let replaced = PluginSyncState {
        id: Some(2580990),
        json: json!({"spec": {"revision": 3881}}),
    };
    let error = versioned::fenced_state_revision(&replaced, &fence).unwrap_err();
    assert_eq!(
        crate::plugins_installed::write_coordination::plugin_write_error_code(&error),
        Some("plugin_write_conflict"),
    );
}

/// A complete reconcile commits its snapshot revision fence even when the
/// acknowledged document and device rows are unchanged: source `record`
/// assigns the equal document back (`state.json = deepcopy(state.json)`) and
/// its single flush emits the strict CAS (recorded sync-device seq 6272).
#[tokio::test]
async fn an_unchanged_complete_ack_still_emits_the_snapshot_revision_cas() {
    let capture = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &capture;
    let guard = FailingGuard::new(usize::MAX);
    let mut flush = PendingFlush::default();
    flush.assign_state(Some(1), 7, &json!({"spec":{"revision":4}}), false);
    flush.require_revision_fence();
    // The capture reports zero affected rows, so the fence CAS surfaces the
    // conflict after emitting its single statement.
    let error = flush
        .flush_with_guard(&mut session, Some(&guard))
        .await
        .unwrap_err();
    assert_eq!(
        crate::plugins_installed::write_coordination::plugin_write_error_code(&error),
        Some("plugin_write_conflict"),
    );
    let writes = capture.writes();
    assert_eq!(writes.len(), 1, "exactly one state CAS: {writes:#?}");
    assert!(writes[0].sql.starts_with("UPDATE kinds SET json="));
    assert!(writes[0].sql.ends_with(") = 4"));
}

#[tokio::test]
async fn a_sync_cas_conflict_prevents_every_kind_of_ack_device_write() {
    let writes = [
        PendingWrite::Update {
            id: 10,
            assigns: vec!["state='failed'".into()],
        },
        PendingWrite::Insert(DesiredInsert {
            actual_release_id: 0,
            installed_kind_id: 1,
            user_id: 7,
            device_id: "d".into(),
            release_id: 2,
            state: "failed".into(),
            error_code: String::new(),
            error_message: String::new(),
            attempt_count: 1,
            now: Local::now().naive_local(),
        }),
        PendingWrite::Delete(10),
    ];
    for write in writes {
        // This capture returns zero affected rows, simulating a newer sync revision.
        let capture = crate::sql_test_support::KindQueryCapture::writing();
        let mut session = &capture;
        let mut flush = PendingFlush::default();
        flush.assign_state(Some(1), 7, &json!({"spec":{"revision":4}}), false);
        flush.writes.push(write);
        let error = flush
            .flush_with_guard(&mut session, None)
            .await
            .unwrap_err();
        assert_eq!(
            crate::plugins_installed::write_coordination::plugin_write_error_code(&error),
            Some("plugin_write_conflict"),
        );
        let emitted = capture.writes();
        assert_eq!(emitted.len(), 1);
        assert!(emitted[0].sql.starts_with("UPDATE kinds SET json="));
    }
}

#[test]
fn failure_state_uses_the_item_error_code() {
    let result = SyncResult::from_ack(
        "d",
        &json!({"success": false, "plugins": [{"id": 1, "status": "failed", "error": "x"}]}),
    );
    let item = result.plugins[0].clone();
    assert_eq!(
        device_install_state(&result, Some(&item)),
        ("failed", Some("x".to_string()))
    );
}

#[tokio::test]
async fn first_install_receipts_record_only_successfully_acknowledged_releases() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};

    let fixture = MysqlRows::start_results(|sql| {
        let column = vec![("id", Cell::I64(9))];
        if sql.contains("FROM plugins WHERE") {
            return (column.clone(), vec![column]);
        }
        assert!(sql.contains("FROM plugin_device_installations"));
        (column, vec![])
    })
    .await;
    let installed = InstalledKindRow {
        id: 2,
        user_id: 7,
        kind: "InstalledPlugin".into(),
        name: "first-install".into(),
        namespace: "default".into(),
        json: brz_mysql::Json(brz_json::OpaqueJson::from_serializable(json!({
            "spec":{"pluginId":9,"releaseId":42}
        }))),
        is_active: true,
        created_at: NaiveDateTime::default(),
        updated_at: NaiveDateTime::default(),
    };
    let snapshot = json!({
        "scope":"plugins",
        "plugin_sync":{"version":2,"generation":5,"complete":true},
        "plugins":[{
            "installed_plugin_id":2,"version":"0.1.0","checksum":"sha256:package",
            "release_id":42,"personal_source_owner":true
        }]
    });
    for (status, expected_state, actual_release_id) in [
        (Some("synced"), "installed", 42),
        (Some("failed"), "failed", 0),
        (Some("source_preserved"), "source", 0),
        (None, "pending", 0),
    ] {
        let plugins = status
            .map(|status| {
                vec![json!({
                    "id":2,"status":status,"generation":5,"operation":"upsert",
                    "version":"0.1.0","checksum":"sha256:package",
                    "source":{"installed":true,"enabled":false,"version":"draft"}
                })]
            })
            .unwrap_or_default();
        let ack = json!({
            "success":status != Some("failed"),"scope":"plugins",
            "plugin_sync":snapshot["plugin_sync"],"plugins":plugins
        });
        if status.is_some() {
            assert_eq!(
                plugin_sync_protocol::validate_plugin_ack(&snapshot, &ack),
                None
            );
        }
        let mut result = SyncResult::from_ack("device", &ack);
        result.desired_plugin_snapshot = Some(snapshot.clone());
        let mut flush = PendingFlush::default();
        record_desired_install(
            &mut &fixture.mysql,
            7,
            "device",
            &installed,
            &result,
            result.plugins.first().cloned(),
            &mut flush,
        )
        .await
        .unwrap();
        let [PendingWrite::Insert(insert)] = flush.writes.as_slice() else {
            panic!("Expected one first-install receipt for {status:?}");
        };
        assert_eq!(insert.state, expected_state, "{status:?}");
        assert_eq!(insert.release_id, 42, "{status:?}");
        assert_eq!(insert.actual_release_id, actual_release_id, "{status:?}");
    }

    let legacy = SyncResult::from_ack(
        "device",
        &json!({"success":true,"plugins":[{"id":2,"status":"synced","version":"0.0.17","checksum":"sha256:older"}]}),
    );
    let mut flush = PendingFlush::default();
    record_desired_install(
        &mut &fixture.mysql,
        7,
        "device",
        &installed,
        &legacy,
        legacy.plugins.first().cloned(),
        &mut flush,
    )
    .await
    .unwrap();
    let [PendingWrite::Insert(insert)] = flush.writes.as_slice() else {
        panic!("Expected one snapshot-free legacy receipt");
    };
    assert_eq!(insert.release_id, 42);
    assert_eq!(
        insert.actual_release_id, 0,
        "a generic ACK cannot claim the current release"
    );
}

/// Source `current_legacy_plugin_ids` fences a legacy acknowledgement with the
/// exact payload dispatched before the RPC: it re-loads that payload by the
/// dispatched installed ids. A legacy record therefore emits one
/// `_load_installed_plugins(only_ids=...)` read, which the recorded legacy
/// session requires (recording 20261111062003, case 4f66d7e4, seq 2559 with 19
/// sorted ids); without it the Acknowledgement rewrites installs whose desired
/// payload changed after dispatch.
#[tokio::test]
async fn a_legacy_record_fences_on_the_dispatched_payload() {
    let capture = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &capture;
    let guard = FailingGuard::new(usize::MAX);
    let snapshot = json!({
        "mode": "replace",
        "skills": [],
        "mcps": [],
        "plugins": [
            {"installed_plugin_id": 280997, "name": "example-mail"},
            {"installed_plugin_id": 280975, "name": "abtest-assistant"},
        ],
    });
    let mut result = SyncResult::failure("app-record-273921", None, "device rejected sync");
    result.desired_plugin_snapshot = Some(snapshot);
    record_device_sync_result(&mut session, 608, &result, Some(&guard))
        .await
        .expect("the recording completes");
    let queries = capture.queries();
    let fence = queries
        .iter()
        .find(|query| query.sql.contains("kinds.id IN ("))
        .unwrap_or_else(|| panic!("the legacy fence read is issued: {queries:#?}"));
    assert!(
        fence.sql.contains("kinds.kind = 'InstalledPlugin'"),
        "the fence reloads the dispatched installs: {fence:#?}"
    );
    // `sorted(expected)`: user id plus the two dispatched install ids, in
    // ascending order rather than payload order.
    assert_eq!(
        fence.args, 3,
        "user id and both dispatched install ids are bound: {fence:#?}"
    );
    assert_eq!(
        fence.first_integer,
        Some(608),
        "the user id leads: {fence:#?}"
    );
}

fn installation_row(
    state: &str,
    error_code: &str,
    error_message: &str,
    attempt_count: i64,
    now: NaiveDateTime,
) -> PluginDeviceInstallationRow {
    PluginDeviceInstallationRow {
        id: 14187,
        installed_kind_id: 2493402,
        user_id: 23,
        device_id: "90d4cd4b".into(),
        desired_release_id: 1,
        actual_release_id: 0,
        state: state.into(),
        error_code: error_code.into(),
        error_message: error_message.into(),
        attempt_count,
        last_sync_at: now,
        updated_at: now,
    }
}

#[tokio::test]
async fn source_confirmations_recover_blocked_updates_and_survive_only_unchanged_owned_omissions() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};

    for (state, status, owned, desired, actual, expected) in [
        ("failed", Some("source_preserved"), true, 42, 17, "source"),
        (
            "failed",
            Some("source_preserved"),
            false,
            42,
            17,
            "rejected",
        ),
        ("failed", Some("synced"), true, 42, 17, "unchanged"),
        ("source", None, true, 42, 0, "unchanged"),
        ("source", None, false, 42, 0, "pending"),
        ("source", None, true, 41, 0, "pending"),
        ("pending", None, true, 42, 0, "pending"),
    ] {
        let fixture = MysqlRows::start_results(move |sql| {
            if sql.contains("FROM plugins WHERE") {
                let row = vec![("id", Cell::I64(9))];
                return (row.clone(), if owned { vec![row] } else { vec![] });
            }
            assert!(sql.contains("FROM plugin_device_installations"));
            let row = vec![
                ("plugin_device_installations_id", Cell::I64(1)),
                (
                    "plugin_device_installations_installed_kind_id",
                    Cell::I64(2),
                ),
                ("plugin_device_installations_user_id", Cell::I64(7)),
                (
                    "plugin_device_installations_device_id",
                    Cell::Text("device".into()),
                ),
                (
                    "plugin_device_installations_desired_release_id",
                    Cell::I64(desired),
                ),
                (
                    "plugin_device_installations_actual_release_id",
                    Cell::I64(actual),
                ),
                (
                    "plugin_device_installations_state",
                    Cell::Text(state.into()),
                ),
                (
                    "plugin_device_installations_error_code",
                    Cell::Text(String::new()),
                ),
                (
                    "plugin_device_installations_error_message",
                    Cell::Text(String::new()),
                ),
                (
                    "plugin_device_installations_attempt_count",
                    Cell::I64(if state == "failed" { 3 } else { 0 }),
                ),
                ("plugin_device_installations_last_sync_at", Cell::DateTime),
                ("plugin_device_installations_updated_at", Cell::DateTime),
            ];
            (row.clone(), vec![row])
        })
        .await;
        let installed = InstalledKindRow {
            id: 2,
            user_id: 7,
            kind: "InstalledPlugin".into(),
            name: "source".into(),
            namespace: "default".into(),
            json: brz_mysql::Json(brz_json::OpaqueJson::from_serializable(json!({
                "spec":{"pluginId":9,"releaseId":42}
            }))),
            is_active: true,
            created_at: NaiveDateTime::default(),
            updated_at: NaiveDateTime::default(),
        };
        let result = SyncResult::from_ack("device", &json!({"success":true}));
        let item = status.map(|status| {
            SyncItem::from_value(&json!({
                "id":2,"status":status,
                "source":{"installed":true,"enabled":false,"version":"draft"}
            }))
        });
        let mut flush = PendingFlush::default();
        let outcome = record_installation_result(
            &mut &fixture.mysql,
            7,
            "device",
            &installed,
            42,
            &result,
            item,
            &mut flush,
            false,
        )
        .await;
        if expected == "rejected" {
            assert!(outcome.is_err());
            assert!(flush.writes.is_empty());
            continue;
        }
        outcome.unwrap();
        if expected == "unchanged" {
            assert!(flush.writes.is_empty());
            continue;
        }
        let [PendingWrite::Update { assigns, .. }] = flush.writes.as_slice() else {
            panic!("Expected one device state update");
        };
        if state != expected {
            assert!(assigns.contains(&format!("state='{expected}'")));
        }
        if expected == "source" {
            assert!(assigns.contains(&"actual_release_id=0".into()));
            assert!(assigns.contains(&"attempt_count=0".into()));
        }
    }
}

#[test]
fn an_already_failed_removed_row_only_advances_its_retry_clock() {
    let now = NaiveDateTime::parse_from_str("2026-11-05 11:37:52.244784", "%Y-%m-%d %H:%M:%S%.6f")
        .unwrap();
    let message = "Plugin code-review failed: Capability package URL must match backend origin";
    let row = installation_row("failed", "PLUGIN_SYNC_FAILED", message, 42, now);
    let assigns = removed_failed_assignments(&row, message);
    assert_eq!(assigns, vec!["attempt_count=43".to_string()]);
}

#[test]
fn a_pending_removed_row_writes_the_changed_failure_columns() {
    let now = NaiveDateTime::parse_from_str("2026-11-05 11:37:52.244784", "%Y-%m-%d %H:%M:%S%.6f")
        .unwrap();
    let row = installation_row("pending", "", "", 0, now);
    let assigns = removed_failed_assignments(&row, "boom");
    assert!(assigns.contains(&"state='failed'".to_string()));
    assert!(assigns.contains(&"error_code='PLUGIN_SYNC_FAILED'".to_string()));
    assert!(assigns.contains(&"error_message='boom'".to_string()));
    assert!(assigns.contains(&"attempt_count=1".to_string()));
}

/// A closed-socket capability failure assigns the same empty text the loaded
/// row already carries, so the desired-install UPDATE stays clean.
#[test]
fn a_closed_socket_failure_leaves_the_desired_install_message_clean() {
    let result = SyncResult::failure("d", None, "");
    let (state, message) = device_install_state(&result, None);
    assert_eq!(state, "failed");
    assert_eq!(message.as_deref(), Some(""));
    assert_eq!(
        desired_install_error_message_assignment("", &message.unwrap_or_default()),
        None
    );
}

/// A genuine message change still flushes the column.
#[test]
fn a_changed_desired_install_message_is_flushed() {
    assert_eq!(
        desired_install_error_message_assignment("", "Device rejected plugin removal"),
        Some("error_message='Device rejected plugin removal'".to_string())
    );
}

/// The removed branch keeps flushing its rejection message.
#[test]
fn a_removed_rejection_message_is_still_flushed() {
    let now = NaiveDateTime::parse_from_str("2026-11-05 11:37:52.244784", "%Y-%m-%d %H:%M:%S%.6f")
        .unwrap();
    let row = installation_row("pending", "", "", 0, now);
    let assigns = removed_failed_assignments(&row, "Device rejected plugin removal");
    assert!(assigns.contains(&"error_message='Device rejected plugin removal'".to_string()));
}

/// Validate ownership before alias reconciliation and at the watermark flush.
/// The outer policy read and commit check belong to the caller; the source's
/// `record_versioned_result` opens with the state read, not an ownership probe.
#[tokio::test]
async fn a_versioned_record_checks_the_lease_at_each_source_boundary() {
    let capture = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &capture;
    let guard = FailingGuard::new(usize::MAX);
    let snapshot = json!({
        "mode": "replace",
        "skills": [],
        "mcps": [],
        "plugins": [],
        "plugin_sync": {"version": 2, "generation": 163, "complete": true},
    });
    let result = SyncResult {
        device_binding: None,
        executor_version: None,
        plugin_failure: None,
        versioned_rejection: false,
        scope: Value::Null,
        plugin_sync: Some(json!({"version": 2, "generation": 163, "complete": true})),
        desired_plugin_snapshot: Some(snapshot),
        device_id: "app-record-273921".into(),
        success: true,
        acknowledged: true,
        error: None,
        skills: Vec::new(),
        plugins: Vec::new(),
        mcps: Vec::new(),
        errors: Vec::new(),
    };
    record_device_sync_result(&mut session, 203, &result, Some(&guard))
        .await
        .expect("the recording completes");
    assert_eq!(guard.calls(), 2, "entry and before-flush");
    let queries = capture.queries();
    // Source `_record_device_sync_result` locks the sync state before the device
    // rows (recorded seq 6160), and `record_versioned_result` reads it again to
    // validate and commit the ACK (recorded seq 6220).
    assert_eq!(
        queries
            .iter()
            .filter(|query| query.sql.contains("PluginSyncState"))
            .count(),
        2,
        "the state is read before the device rows and again for the ACK: {queries:#?}"
    );
    assert!(
        queries
            .iter()
            .any(|query| query.sql.contains("plugin_device_installations")),
        "the reconciliation rows are read: {queries:#?}"
    );
}

/// A legacy record has exactly one acquire check: the reconciliation's, which
/// the caller already ran. Adding an entry check here would consume the
/// recorded `before_commit` reply and strand the commit check.
#[tokio::test]
async fn a_legacy_record_adds_no_entry_check_before_reconciliation() {
    let capture = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &capture;
    let guard = FailingGuard::new(usize::MAX);
    let result = SyncResult::failure(
        "app-record-273921",
        None,
        "Capability package URL must match backend origin",
    );
    record_device_sync_result(&mut session, 203, &result, Some(&guard))
        .await
        .expect("the recording completes");
    assert_eq!(
        guard.calls(),
        0,
        "the caller's acquire check covers the legacy record"
    );
    assert!(
        !capture
            .queries()
            .iter()
            .any(|query| query.sql.contains("PluginSyncState")),
        "a legacy record never reads the versioned state"
    );
}

/// `DeviceCapabilityItemResult` declares `generation`, `version`, `checksum`
/// and `operation`; `serialize_item` drops them only when they are `None`, so a
/// synced ack that carries them must surface them in the response.
#[test]
fn synced_ack_keeps_the_optional_plugin_fields() {
    let ack = json!({
        "success": true,
        "scope": "plugins",
        "skills": [],
        "mcps": [],
        "errors": [],
        "plugins": [{
            "id": 2327141,
            "name": "code-review",
            "status": "synced",
            "generation": 799,
            "operation": "upsert",
            "version": "0.1.3",
            "checksum": "sha256:aa21f60a4a02b3d377aa7ad8a180632c2bf22d009d6f9d1d28489947f467546a"
        }]
    });
    let response = SyncResult::from_ack("device-1", &ack).response("merge");
    let item = &response["plugins"][0];
    assert_eq!(item["generation"], json!(799));
    assert_eq!(item["operation"], json!("upsert"));
    assert_eq!(item["version"], json!("0.1.3"));
    assert_eq!(
        item["checksum"],
        json!("sha256:aa21f60a4a02b3d377aa7ad8a180632c2bf22d009d6f9d1d28489947f467546a")
    );
}

/// An ack without those fields keeps the shorter object, exactly like
/// `serialize_item` removing `None` values.
#[test]
fn ack_without_optional_fields_omits_them() {
    let ack = json!({
        "success": true,
        "scope": "plugins",
        "skills": [],
        "mcps": [],
        "errors": [],
        "plugins": [{"id": 1, "name": "plain", "status": "synced"}]
    });
    let response = SyncResult::from_ack("device-1", &ack).response("merge");
    let item = &response["plugins"][0];
    for field in ["generation", "version", "checksum", "operation"] {
        assert!(
            item.get(field).is_none(),
            "{field} must stay absent when the ack omits it"
        );
    }
}
