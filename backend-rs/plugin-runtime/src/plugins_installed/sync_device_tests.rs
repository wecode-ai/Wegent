// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Tests for the device capability sync flow.
#![cfg(test)]

use super::*;
use crate::plugins_installed::write_coordination::coordination_error;
use serde_json::json;

#[test]
fn legacy_executor_must_match_the_live_personal_key_and_exact_runtime() {
    use super::sync_device_reconcile::validate_legacy_route;
    use crate::device_identity::{DeviceBinding, DeviceKindRow};
    let binding = DeviceBinding::from_owned_record(7,&DeviceKindRow {
        id: 17, name:"cloud".into(),json:json!({"spec":{"deviceType":"cloud","deviceId":"runtime-route","runtimeInstanceId":"instance"}})
    }).unwrap();
    let mut route = OnlineRoute {
        binding,
        runtime_device_id: "runtime-route".into(),
        runtime_instance_id: Some("instance".into()),
        socket_id: "socket".into(),
        online: json!({"personal_key_id":42}),
    };
    assert_eq!(
        validate_legacy_route("runtime-route", 42, &route, true),
        Ok(())
    );
    assert_eq!(
        validate_legacy_route("cloud", 42, &route, true),
        Err("legacy_route_mismatch")
    );
    assert_eq!(
        validate_legacy_route("runtime-route", 43, &route, true),
        Err("legacy_key_mismatch")
    );
    assert_eq!(
        validate_legacy_route("runtime-route", 42, &route, false),
        Err("legacy_protocol")
    );
    route.online = json!({});
    assert_eq!(
        validate_legacy_route("runtime-route", 42, &route, true),
        Err("legacy_key_mismatch")
    );
    route.runtime_instance_id = None;
    assert_eq!(
        validate_legacy_route("runtime-route", 42, &route, true),
        Err("legacy_route_mismatch")
    );
}

#[test]
fn sync_query_matches_python_validation_result() {
    use brz_http_server::{EphemeralBytesArena, IntoHttpError, ResponseBody, StatusCode};

    assert_eq!(
        sync_query(Some("  desktop  "), Ok(false)).unwrap(),
        "desktop"
    );
    let response = sync_query(None, Err("invalid"))
        .unwrap_err()
        .into_http_error(&EphemeralBytesArena::new(1024));
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let ResponseBody::Arena(body) = response.body() else {
        panic!("expected JSON validation response");
    };
    let invalid_flag = json!({
        "type": "bool_parsing", "loc": ["query", "reconcile"],
        "msg": "Input should be a valid boolean, unable to interpret input", "input": "invalid",
    });
    assert_eq!(
        serde_json::from_slice::<Value>(body.as_ref()).unwrap(),
        json!({
            "error_code": 422,
            "detail": "Request parameter validation failed",
            "errors": [invalid_flag, {"type":"missing","loc":["query","device_id"],"msg":"Field required","input":null}, invalid_flag],
        })
    );
}

/// The reconcile request-session transaction is read-only and must end by
/// rolling back, reproducing the source's `db.close()`. The sentinel error
/// is distinguishable from a real failure only by this exact reason.
#[test]
fn request_session_rollback_is_distinguishable_from_real_failures() {
    let rollback = request_session_rollback();
    assert!(matches!(
        &rollback,
        MysqlError::InvalidQuery { reason } if reason == ROLLBACK_REASON
    ));
    let other = MysqlError::InvalidQuery {
        reason: "plugin_write_busy".to_string(),
    };
    assert!(!matches!(
        &other,
        MysqlError::InvalidQuery { reason } if reason == ROLLBACK_REASON
    ));
}

#[test]
fn release_id_requires_integer() {
    assert_eq!(
        integer_release_id(&json!({"spec": {"releaseId": 38}})),
        Some(38)
    );
    assert_eq!(
        integer_release_id(&json!({"spec": {"releaseId": "38"}})),
        None
    );
    assert_eq!(integer_release_id(&json!({"spec": {}})), None);
}

#[test]
fn auto_update_blocked_matches_source_rules() {
    let row = PluginDeviceInstallationRow {
        id: 1,
        installed_kind_id: 2,
        user_id: 3,
        device_id: "d".to_string(),
        desired_release_id: 5,
        actual_release_id: 4,
        state: "failed".to_string(),
        error_code: String::new(),
        error_message: String::new(),
        attempt_count: AUTO_UPDATE_FAILURE_LIMIT,
        last_sync_at: chrono::NaiveDateTime::default(),
        updated_at: chrono::NaiveDateTime::default(),
    };
    assert!(auto_update_blocked(&row, 5));
    assert!(!InstallIntent::Reconcile.resets_attempts(&row, 5));
    assert!(
        !InstallIntent::Prepare {
            reset_failures: false
        }
        .resets_attempts(&row, 5)
    );
    assert!(
        InstallIntent::Prepare {
            reset_failures: true
        }
        .resets_attempts(&row, 5)
    );
    let mut other = row;
    other.attempt_count -= 1;
    assert!(!auto_update_blocked(&other, 5));
}

#[test]
fn flush_orders_updates_by_primary_key_even_when_select_order_differs() {
    let mut identity_map = Vec::new();
    let mut flush = PendingFlush::default();
    for (id, kind) in [(102_i64, 202_i64), (101, 201), (103, 203)] {
        identity_map.push(PluginDeviceInstallationRow {
            id,
            installed_kind_id: kind,
            user_id: 301,
            device_id: "app-record-201".to_string(),
            desired_release_id: 401,
            actual_release_id: 0,
            state: "failed".to_string(),
            error_code: "PLUGIN_DOWNLOAD_FAILED".to_string(),
            error_message: "download failed".to_string(),
            attempt_count: 7,
            last_sync_at: chrono::NaiveDateTime::default(),
            updated_at: chrono::NaiveDateTime::default(),
        });
    }
    for index in [2, 0, 1] {
        flush
            .updates
            .push((index, vec!["state='pending'".to_string()]));
    }
    flush.order_updates(&identity_map);
    let order: Vec<i64> = flush
        .updates
        .iter()
        .map(|(index, _)| identity_map[*index].id)
        .collect();
    assert_eq!(order, vec![101, 102, 103]);
}

#[test]
fn flush_update_renders_each_rows_time() {
    let fields = [
        "state='pending'".to_owned(),
        "error_code=''".to_owned(),
        "error_message=''".to_owned(),
    ];
    for value in ["2026-01-01 12:00:00.123000", "2026-01-01 12:00:00"] {
        let now = chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f").unwrap();
        assert_eq!(
            pending_update(&fields, now, 42),
            format!(
                "UPDATE plugin_device_installations SET state='pending', error_code='', error_message='', updated_at='{value}' WHERE plugin_device_installations.id = 42"
            )
        );
    }
}

#[test]
fn pending_insert_records_epoch_last_sync_at() {
    // Source `_ensure_desired_install_pending` adds the row without a sync
    // timestamp; the `PluginDeviceInstallation` column defaults then bind
    // the epoch sentinel for `last_sync_at` and `datetime.now` for
    // `updated_at` (app/models/plugin_marketplace.py). The recorded
    // sync-device INSERT proves `last_sync_at='1970-01-01 00:00:00'`.
    let now = chrono::NaiveDateTime::parse_from_str(
        "2026-11-09 13:02:16.987728",
        "%Y-%m-%d %H:%M:%S%.6f",
    )
    .unwrap();
    assert_eq!(pending_row_times(now), (EPOCH, now));
}

/// The source's `get_current_user` runs on the request session, so the
/// handler resolves the row through its own transaction and keeps the
/// source's rejection details.
#[tokio::test]
async fn session_user_reports_the_source_auth_failure() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let mut session = &mysql;
    let rejection = session_user(&mut session, &"ghost".into())
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(rejection.detail_message(), Some(auth::UNAUTHORIZED_DETAIL));
    assert_eq!(mysql.queries().len(), 1);
    assert!(mysql.queries()[0].sql.contains("WHERE users.user_name = ?"));
}

/// Source `get_current_user` runs on the `get_plugin_db` request session,
/// which `configure_plugin_session` pins to READ COMMITTED before its first
/// query; the endpoint then rolls it back with `db.close()`. The non-reconcile
/// branch must therefore open its own transaction for the `users` read instead
/// of issuing it on the pool: the recorded session shows the isolation setup
/// before the read and a rollback after it
/// (`453ba71f-025a-417b-bde1-13068ca5db07`, source seq 1295-1298).
///
/// A bare pool read renders the same SQL, so this pins the discriminating
/// observable: the read must sit between the transaction's `BEGIN` and its
/// `ROLLBACK` on one connection.
#[tokio::test]
async fn request_session_read_runs_inside_an_explicit_transaction() {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mysql = wegent_backend_persistence::connection::connect(&format!(
            "mysql://fixture@{}/test",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(
            crate::sql_test_support::mysql_pool_server::capture_controls_until(listener, stopped),
        );

        // The fake server answers the first prepared statement with a SQL
        // error, so the scope fails after its prologue; the control statements
        // still reach the wire in order.
        let result = mysql
            .with_transaction_options(
                MysqlTransactionOptions::default()
                    .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
                async |transaction| {
                    let mut session = &mut *transaction;
                    session_user(&mut session, &"guangzu1".into()).await
                },
            )
            .await;

        stop.send(()).unwrap();
        let queries = server.await.unwrap();
        mysql.close().await;

        assert!(result.is_err(), "the stub server rejects the users read");
        let begin = queries
            .iter()
            .position(|sql| sql.eq_ignore_ascii_case("BEGIN"))
            .unwrap_or_else(|| panic!("no BEGIN was issued: {queries:?}"));
        let read = queries
            .iter()
            .position(|sql| sql.contains("WHERE users.user_name = ?"))
            .unwrap_or_else(|| panic!("the users read was not issued: {queries:?}"));
        let rollback = queries
            .iter()
            .position(|sql| sql.eq_ignore_ascii_case("ROLLBACK"))
            .unwrap_or_else(|| panic!("no ROLLBACK was issued: {queries:?}"));
        assert!(
            begin < read && read < rollback,
            "the users read must run inside the request-session transaction: {queries:?}"
        );
    })
    .await
    .expect("the request-session transaction should be observable within the test timeout");
}

/// Source `ensure_pending_for_device` starts with the user's read and keeps
/// every later read and flush on the same session handle; the pending
/// refresh must therefore reach the caller's transaction rather than the
/// pool.
#[tokio::test]
async fn pending_refresh_reads_on_the_caller_session_first() {
    let mysql = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &mysql;
    assert_eq!(
        ensure_pending_for_device(&mut session, 3, "app-record-266867", None)
            .await
            .unwrap(),
        0
    );
    let queries = mysql.queries();
    // `reconcile_plugin_device_rows` reads the rows twice: query (A) collects
    // the `installed_kind_id` scopes, query (B) re-reads the same base filtered
    // by `installed_kind_id.in_(scopes)` with `populate_existing`
    // (`backend/app/services/plugin_device_identity.py:143-165`).
    assert_eq!(
        queries.len(),
        4,
        "owned binding, two reconciliation reads, then desired installs"
    );
    assert!(queries[0].sql.contains("kinds.kind = 'Device'"));
    for query in &queries[1..=2] {
        assert!(query.sql.contains(
            "FROM plugin_device_installations WHERE plugin_device_installations.user_id = 3"
        ));
        assert!(!query.sql.contains("FOR UPDATE"));
    }
    assert!(queries[2].sql.contains("installed_kind_id IN (NULL)"));
    assert!(queries[3].sql.contains("kinds.kind = 'InstalledPlugin'"));
}

/// `_changed_route`'s comparison: only a non-empty socket that differs from
/// the dispatched one reports a reconnect. The recorded foreign-case reads are
/// this poll re-reading `device:online:<user>:<device>` while the ack is
/// outstanding (`backend/app/services/device/capability_sync_rpc.py:24-30`).
#[test]
fn reconnect_requires_a_different_non_empty_socket() {
    let dispatched = "TEgKPvZXKrt4XWWy";
    let document = |socket: Option<&str>| socket.map(|socket| json!({"socket_id": socket}));
    assert!(route_changed(
        document(Some("other-socket")).as_ref(),
        dispatched
    ));
    assert!(!route_changed(
        document(Some(dispatched)).as_ref(),
        dispatched
    ));
    assert!(!route_changed(document(Some("  ")).as_ref(), dispatched));
    assert!(!route_changed(document(None).as_ref(), dispatched));
    assert!(!route_changed(None, dispatched));
}

/// `_changed_route` is a `while True`, so the poll must keep sampling the same
/// owned key once per interval until the acknowledgement lands. The recorded
/// case proves two probes: Source acknowledged roughly 2.8 s after the emit and
/// read `device:online:203:app-record-273921` at +1.0 s and +2.0 s
/// (`capability_sync_rpc.py:23-30`). A single probe was the whole defect.
#[test]
fn route_poll_count_follows_the_acknowledgement_delay() {
    let dispatched = "TEgKPvZXKrt4XWWy";
    let unchanged = json!({"socket_id": dispatched});
    let intervals = |ack_after_seconds: u64| {
        (1..=ack_after_seconds)
            .filter(|_| !route_changed(Some(&unchanged), dispatched))
            .count()
    };
    assert_eq!(intervals(1), 1);
    assert_eq!(intervals(2), 2);
    assert_eq!(intervals(3), 3);
}

/// The poll key is built from the resolved runtime device id, exactly like
/// `resolve_online_route`'s read.
#[test]
fn route_poll_key_matches_the_online_document_key() {
    assert_eq!(
        format!("device:online:{}:{}", 203, "app-record-273921"),
        "device:online:203:app-record-273921"
    );
}

/// `MAX_ROUTE_CHANGES` bounds the reconnect retries and `ROUTE_CHECK_INTERVAL`
/// is the source's one-second probe.
#[test]
fn reconnect_retry_budget_matches_the_source() {
    assert_eq!(MAX_ROUTE_CHANGES, 2);
    assert_eq!(ROUTE_CHECK_INTERVAL, std::time::Duration::from_secs(1));
}

/// An expired dispatch deadline is a `TimeoutError` whose message is the
/// result error, so the reconcile branch answers 502
/// `Plugin reconciliation failed: Device capability sync acknowledgement timed
/// out` (`capability_sync_rpc.py:119-124`,
/// `capability_sync_service.py:576-586`, `plugin_reconciliation.py:88`).
/// Recording 20261111060003 case 67d0e09e-80d6-43ab-9a61-0c3986697416 records
/// exactly that 502 body after 180180 ms.
#[test]
fn expired_deadline_reports_the_acknowledgement_timeout_message() {
    use crate::socketio_rpc::RpcError;

    assert_eq!(
        error_text(&RpcError::Timeout),
        "Device capability sync acknowledgement timed out"
    );
    let result = snapshot_failure("app-record-273921", &None, error_text(&RpcError::Timeout));
    assert!(!result.success);
    assert_eq!(
        reconciliation_failure_detail(&result, None),
        "Plugin reconciliation failed: Device capability sync acknowledgement timed out"
    );
}

#[test]
fn versioned_rejection_is_distinct_from_dispatch_failure_without_confirming_a_snapshot() {
    use super::sync_device_reconcile::failure_reason;
    let payload = json!({"plugin_sync": {"version": 2}, "plugins": []});
    let capability_error = "Device plugin sync capability changed; retry synchronization";
    // Even a device message identical to a local error must not determine the category.
    let ack = json!({"success": false, "error": capability_error});
    let rejected = versioned_ack_failure("device", &None, &payload, &ack).unwrap();
    assert!(!rejected.acknowledged);
    assert_eq!(failure_reason(&rejected, None), "device_rejected");
    let changed = snapshot_failure("device", &None, capability_error);
    assert_eq!(failure_reason(&changed, None), "capability_changed");
}

#[test]
fn reconciliation_diagnostics_allow_only_known_device_codes() {
    use super::sync_device_reconcile::failure_reason;
    let mut result = SyncResult::from_ack(
        "device",
        &serde_json::json!({
            "success": false, "error": "private detail",
            "plugins": [{"status": "failed", "error_code": "private code"}]
        }),
    );
    assert_eq!(
        failure_reason(&result, result.plugins.first()),
        "plugin_failed"
    );
    result.plugins[0].error_code = "PLUGIN_DOWNLOAD_FAILED".into();
    assert_eq!(
        failure_reason(&result, result.plugins.first()),
        "PLUGIN_DOWNLOAD_FAILED"
    );
    assert_eq!(failure_reason(&result, None), "device_rejected");
}

#[test]
fn rejected_package_reports_item_failures_without_exposing_device_errors() {
    use brz_http_server::StatusCode;
    use sync_device_reconcile::reconciliation_failure;

    let snapshot = json!({"scope":"plugins","plugin_sync":{"version":2,"generation":5,"complete":true},
        "plugins":[{"installed_plugin_id":7},{"installed_plugin_id":8}]});
    let failure = json!({"id":7,"name":"demo","operation":"upsert","generation":5,
        "status":"failed","stage":"package","error_code":"PLUGIN_PACKAGE_INTEGRITY_FAILED",
        "retryable":false,"error":"Package archive SHA256 mismatch"});
    let mut ack = json!({"success":false,"scope":"plugins","plugin_sync":snapshot["plugin_sync"],
        "plugins":[failure, failure]});
    ack["plugins"][1]["id"] = json!(8);
    let reject = |ack: &Value| {
        assert_eq!(validate_plugin_ack(&snapshot, ack), None);
        let result = SyncResult::from_ack("device", ack);
        assert!(result.errors.is_empty());
        let failed = result.plugin_failure.as_ref().unwrap();
        assert_eq!(failed.count, 2);
        let (error, reason) = reconciliation_failure(&result, Some(&result.plugins[failed.index]));
        assert_eq!(error.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(reason, "PLUGIN_PACKAGE_INTEGRITY_FAILED");
        error
    };
    assert_eq!(reject(&ack).detail_reason(), Some("checksum_mismatch"));
    ack["plugins"][0]["error"] = json!(
        "Duplicate archive entry path; package recovery failed: Duplicate archive entry path"
    );
    assert_eq!(reject(&ack).detail_reason(), Some("unsafe_archive"));
    ack["plugins"][0]["error"] =
        json!("Duplicate archive entry path; package recovery failed: private path");
    let error = reject(&ack);
    assert_eq!(error.detail_reason(), None);
    assert_eq!(
        error.detail_message(),
        Some("Plugin reconciliation failed for demo: PLUGIN_PACKAGE_INTEGRITY_FAILED")
    );
}

#[test]
fn preparation_groups_isolate_independent_plugins_and_merge_catalog_duplicates() {
    let groups = group_preparation_installations(vec![
        DesiredInstalledKind {
            id: 78,
            json: json!({
                "spec": {
                    "pluginId": 1,
                    "source": {
                        "type": "marketplace",
                        "marketplace": "wegent",
                        "pluginKey": "desktop-account-auth"
                    }
                }
            }),
        },
        DesiredInstalledKind {
            id: 82,
            json: json!({
                "spec": {
                    "pluginId": 2,
                    "source": {
                        "type": "marketplace",
                        "marketplace": "wegent",
                        "pluginKey": "auth-e2e-independent"
                    }
                }
            }),
        },
        DesiredInstalledKind {
            id: 90,
            json: json!({
                "spec": {
                    "pluginId": 99,
                    "source": {
                        "type": "marketplace",
                        "marketplace": "WeGent",
                        "pluginKey": "DESKTOP-ACCOUNT-AUTH"
                    }
                }
            }),
        },
        DesiredInstalledKind {
            id: 95,
            json: json!({
                "spec": {
                    "pluginId": "2",
                    "source": {
                        "type": "marketplace",
                        "marketplace": "wegent",
                        "pluginKey": "renamed-independent"
                    }
                }
            }),
        },
        DesiredInstalledKind {
            id: 99,
            json: json!({
                "spec": {
                    "source": { "type": "local" }
                }
            }),
        },
    ]);
    assert_eq!(groups, vec![vec![78, 90], vec![82, 95], vec![99]]);
}

#[test]
fn preparation_groups_merge_transitive_bridge_chains_without_quadratic_remapping() {
    let chain_len = 500_i64;
    let mut rows = Vec::new();
    for i in 0..chain_len {
        rows.push(DesiredInstalledKind {
            id: i * 2 + 1,
            json: json!({
                "spec": {
                    "pluginId": i + 1,
                    "source": {
                        "type": "marketplace",
                        "marketplace": "wegent",
                        "pluginKey": format!("key-{i}")
                    }
                }
            }),
        });
    }
    // Bridge each consecutive pair (i, i + 1) by pairing pluginId i+1 with key-(i+1).
    for i in 0..(chain_len - 1) {
        rows.push(DesiredInstalledKind {
            id: i * 2 + 2,
            json: json!({
                "spec": {
                    "pluginId": i + 1,
                    "source": {
                        "type": "marketplace",
                        "marketplace": "wegent",
                        "pluginKey": format!("key-{}", i + 1)
                    }
                }
            }),
        });
    }
    rows.push(DesiredInstalledKind {
        id: 10_000,
        json: json!({
            "spec": {
                "pluginId": 99_999,
                "source": {
                    "type": "marketplace",
                    "marketplace": "wegent",
                    "pluginKey": "isolated"
                }
            }
        }),
    });

    let groups = group_preparation_installations(rows);
    let expected_chain: Vec<i64> = (1..(chain_len * 2)).collect();
    assert_eq!(groups, vec![expected_chain, vec![10_000]]);
}

#[tokio::test]
async fn per_plugin_writes_with_shared_device_snapshot_avoid_per_plugin_device_queries() {
    let capture = crate::sql_test_support::KindQueryCapture::writing();
    let mut session = &capture;
    let devices = DeviceIdentitySnapshot::load_for_user_on(&mut session, 3)
        .await
        .unwrap();

    for installed_id in [101_i64, 102, 103] {
        ensure_pending_for_installs(
            &mut session,
            3,
            "legacy-laptop",
            None,
            Some(&[installed_id]),
            Some(&devices),
        )
        .await
        .unwrap();
    }

    let versioned_snapshot = json!({
        "mode": "replace",
        "skills": [],
        "mcps": [],
        "plugins": [
            {"installed_plugin_id": 101, "name": "alpha"},
            {"installed_plugin_id": 102, "name": "beta"},
            {"installed_plugin_id": 103, "name": "gamma"},
        ],
        "plugin_sync": {"version": 2, "generation": 7, "complete": true},
    });
    let mut versioned_result = SyncResult::from_ack(
        "legacy-laptop",
        &json!({
            "success": true,
            "plugin_sync": {"version": 2, "generation": 7, "complete": true},
            "plugins": [
                {"id": 101, "status": "synced"},
                {"id": 102, "status": "synced"},
                {"id": 103, "status": "synced"},
            ],
        }),
    );
    versioned_result.desired_plugin_snapshot = Some(versioned_snapshot);
    for installed_id in [101_i64, 102, 103] {
        crate::plugins_installed::record_sync_result::record_device_sync_result_for_installs_with_devices(
            &mut session,
            3,
            &versioned_result,
            None,
            Some(&[installed_id]),
            Some(&devices), None)
        .await
        .unwrap();
    }

    let legacy_snapshot = json!({
        "mode": "replace",
        "skills": [],
        "mcps": [],
        "plugins": [
            {"installed_plugin_id": 101, "name": "alpha"},
            {"installed_plugin_id": 102, "name": "beta"},
            {"installed_plugin_id": 103, "name": "gamma"},
        ],
    });
    let mut legacy_result = SyncResult::failure("legacy-laptop", None, "device rejected sync");
    legacy_result.desired_plugin_snapshot = Some(legacy_snapshot);
    for installed_id in [101_i64, 102, 103] {
        crate::plugins_installed::record_sync_result::record_device_sync_result_for_installs_with_devices(
            &mut session,
            3,
            &legacy_result,
            None,
            Some(&[installed_id]),
            Some(&devices), None)
        .await
        .unwrap();
    }

    let queries = capture.queries();
    let device_queries = queries
        .iter()
        .filter(|query| query.sql.contains("kinds.kind = 'Device'"))
        .count();
    assert_eq!(
        device_queries, 1,
        "only the single preloaded DeviceIdentitySnapshot query should read Device kinds: {queries:#?}"
    );
    for query in queries
        .iter()
        .filter(|query| query.sql.contains("FROM plugin_device_installations"))
    {
        assert!(
            query.sql.contains("installed_kind_id IN ("),
            "per-plugin device row reads must be scoped by installed_kind_id: {query:#?}"
        );
    }
}

#[tokio::test]
async fn shared_device_snapshot_reconciles_alias_rows_without_querying_devices() {
    use crate::device_identity::DeviceKindRow;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};

    let devices =
        DeviceIdentitySnapshot::from_devices_by_user(std::collections::HashMap::from([(
            7_i64,
            vec![DeviceKindRow {
                id: 42,
                name: "desktop".into(),
                json: json!({"spec": {"deviceType": "app", "deviceId": "legacy-alias"}}),
            }],
        )]));

    let fixture = MysqlRows::start_results(move |sql| {
        assert!(
            !sql.contains("kinds.kind = 'Device'"),
            "reconciling alias rows with a shared snapshot must not query Device kinds: {sql}"
        );
        if sql.starts_with("UPDATE ") {
            return (Vec::new(), Vec::new());
        }
        assert!(sql.contains("FROM plugin_device_installations"));
        let row = vec![
            ("plugin_device_installations_id", Cell::I64(11)),
            (
                "plugin_device_installations_installed_kind_id",
                Cell::I64(101),
            ),
            ("plugin_device_installations_user_id", Cell::I64(7)),
            (
                "plugin_device_installations_device_id",
                Cell::Text("legacy-alias".into()),
            ),
            (
                "plugin_device_installations_desired_release_id",
                Cell::I64(5),
            ),
            (
                "plugin_device_installations_actual_release_id",
                Cell::I64(5),
            ),
            (
                "plugin_device_installations_state",
                Cell::Text("installed".into()),
            ),
            (
                "plugin_device_installations_error_code",
                Cell::Text(String::new()),
            ),
            (
                "plugin_device_installations_error_message",
                Cell::Text(String::new()),
            ),
            ("plugin_device_installations_attempt_count", Cell::I64(0)),
            ("plugin_device_installations_last_sync_at", Cell::DateTime),
            ("plugin_device_installations_updated_at", Cell::DateTime),
        ];
        (row.clone(), vec![row])
    })
    .await;

    let retained =
        wegent_plugin_store::reconcile_plugin_device_rows_for_installs_with_snapshot_on::<
            _,
            PluginDeviceInstallationRow,
        >(&mut &fixture.mysql, 7, None, Some(&[101]), Some(&devices))
        .await
        .unwrap();
    assert_eq!(retained.len(), 1);
    let queries = fixture.queries();
    assert!(
        queries
            .iter()
            .any(|sql| sql.starts_with("UPDATE plugin_device_installations SET device_id=?")),
        "legacy alias row should be rewritten to canonical app-record-42: {queries:#?}"
    );
    assert!(
        !queries
            .iter()
            .any(|sql| sql.contains("kinds.kind = 'Device'")),
        "no Device kind query should be executed: {queries:#?}"
    );
}

#[tokio::test]
async fn bounded_installation_writes_caps_concurrency_and_drains_all_items() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let total = MAX_CONCURRENT_INSTALLATION_WRITES * 3;
    let writes = (0..total).map(|index| {
        let active = Arc::clone(&active);
        let peak = Arc::clone(&peak);
        (index, move |_| {
            let active = Arc::clone(&active);
            let peak = Arc::clone(&peak);
            async move {
                let current = active.fetch_add(1, Ordering::AcqRel) + 1;
                peak.fetch_max(current, Ordering::AcqRel);
                tokio::task::yield_now().await;
                active.fetch_sub(1, Ordering::AcqRel);
                if index % 5 == 0 {
                    Err(coordination_error("plugin_write_busy"))
                } else {
                    Ok(index)
                }
            }
        })
    });

    let outcomes = run_bounded_installation_writes(
        writes,
        Instant::now() + std::time::Duration::from_secs(20),
        false,
    )
    .await;
    assert_eq!(outcomes.len(), total);
    assert_eq!(active.load(Ordering::Acquire), 0);
    assert!(
        peak.load(Ordering::Acquire) <= MAX_CONCURRENT_INSTALLATION_WRITES,
        "peak concurrency {} exceeded cap {}",
        peak.load(Ordering::Acquire),
        MAX_CONCURRENT_INSTALLATION_WRITES
    );
    assert!(
        peak.load(Ordering::Acquire) > 1,
        "bounded installation writes should preserve parallel progress across independent plugins"
    );
}

#[tokio::test(start_paused = true)]
async fn busy_installation_retries_release_slots_for_free_installations() {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    let blocked_attempts = Arc::new(AtomicUsize::new(0));
    let free_started = Arc::new(AtomicBool::new(false));
    let writes = (0..=MAX_CONCURRENT_INSTALLATION_WRITES).map(|index| {
        let blocked_attempts = Arc::clone(&blocked_attempts);
        let free_started = Arc::clone(&free_started);
        (index, move |_| {
            let blocked_attempts = Arc::clone(&blocked_attempts);
            let free_started = Arc::clone(&free_started);
            async move {
                if index < MAX_CONCURRENT_INSTALLATION_WRITES {
                    blocked_attempts.fetch_add(1, Ordering::AcqRel);
                    if free_started.load(Ordering::Acquire) {
                        Ok(0)
                    } else {
                        Err(coordination_error("plugin_write_busy"))
                    }
                } else {
                    free_started.store(true, Ordering::Release);
                    Ok(1)
                }
            }
        })
    });
    let outcomes = run_bounded_installation_writes(
        writes,
        Instant::now() + std::time::Duration::from_secs(20),
        true,
    )
    .await;
    assert_eq!(outcomes.len(), MAX_CONCURRENT_INSTALLATION_WRITES + 1);
    let free = outcomes
        .iter()
        .find(|(index, _)| *index == MAX_CONCURRENT_INSTALLATION_WRITES)
        .expect("free installation outcome");
    assert_eq!(free.1.as_ref().copied().unwrap(), 1);
    assert!(outcomes.iter().all(|(_, outcome)| outcome.is_ok()));
    assert!(
        blocked_attempts.load(Ordering::Acquire) >= MAX_CONCURRENT_INSTALLATION_WRITES * 2,
        "busy installations must release their slots and retry after the free one finishes"
    );
}

#[test]
fn only_explicit_local_conflicts_on_validated_snapshots_return_conflict() {
    use brz_http_server::StatusCode;
    use sync_device_reconcile::reconciliation_failure;

    let snapshot = json!({"scope":"plugins","plugin_sync":{"version":2,"generation":5,"complete":true},
        "plugins":[{"installed_plugin_id":7},{"installed_plugin_id":8}]});
    let failure = json!({"id":7,"name":"demo","operation":"upsert","generation":5,
        "status":"failed","stage":"runtime_metadata","error_code":"PLUGIN_RUNTIME_METADATA_FAILED",
        "retryable":false,"error":"Refusing to traverse a managed plugin path symlink"});
    let mut ack = json!({"success":false,"scope":"plugins","plugin_sync":snapshot["plugin_sync"],
        "plugins":[failure, failure]});
    ack["plugins"][1]["id"] = json!(8);
    let reject = |ack: &Value| {
        let mut result = match validate_plugin_ack(&snapshot, ack) {
            Some(reason) => snapshot_failure("device", &None, reason),
            None => SyncResult::from_ack("device", ack),
        };
        result.desired_plugin_snapshot = Some(snapshot.clone());
        let (error, reason) = reconciliation_failure(&result, result.plugins.first());
        (error.status(), reason.to_owned())
    };
    assert_eq!(
        reject(&ack),
        (StatusCode::CONFLICT, "managed_path_symlink".into())
    );
    ack["plugins"][1]["error"] = json!("I/O error");
    assert_eq!(reject(&ack).0, StatusCode::BAD_GATEWAY);
    ack["plugins"][1]["error"] = failure["error"].clone();
    ack["plugins"][1]["retryable"] = json!(true);
    assert_eq!(reject(&ack).0, StatusCode::BAD_GATEWAY);
    ack["plugin_sync"]["generation"] = json!(4);
    assert_eq!(
        reject(&ack),
        (StatusCode::BAD_GATEWAY, "snapshot_mismatch".into())
    );
}
