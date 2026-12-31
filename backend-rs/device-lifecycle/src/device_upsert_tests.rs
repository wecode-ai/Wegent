#![cfg(test)]

use super::*;
use brz_mysql::{FromMysqlRow, MysqlArgs, MysqlExecution, MysqlResult};
use std::sync::{Arc, Mutex};

/// The registration read and write must reach one transaction handle; a
/// second handle would commit the read before the write, which the source
/// never does.
#[derive(Clone, Default)]
struct RecordingTransaction {
    statements: Arc<Mutex<Vec<String>>>,
}

impl RecordingTransaction {
    fn record(&self, sql: &str) {
        self.statements
            .lock()
            .unwrap()
            .push(sql.split_whitespace().collect::<Vec<_>>().join(" "));
    }

    fn statements(&self) -> Vec<String> {
        self.statements.lock().unwrap().clone()
    }
}

impl MysqlTransaction for RecordingTransaction {
    async fn execute<S, A>(&mut self, sql: S, _: A) -> MysqlResult<MysqlExecution>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
    {
        self.record(sql.as_ref());
        let last_insert_id = if sql.as_ref().starts_with("INSERT INTO kinds") {
            // MySQL returns the auto-increment id of the new Device row.
            77
        } else {
            0
        };
        Ok(MysqlExecution {
            rows_affected: 1,
            last_insert_id,
        })
    }

    async fn fetch_optional<S, A, T>(&mut self, sql: S, _: A) -> MysqlResult<Option<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        self.record(sql.as_ref());
        Ok(None)
    }

    async fn fetch_one<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<T>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        panic!("registration never fetches exactly one row")
    }

    fn fetch<'transaction, S, A, T>(
        &'transaction mut self,
        _: S,
        _: A,
    ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'transaction
    where
        S: AsRef<str> + Send + 'transaction,
        A: MysqlArgs + Send + 'transaction,
        T: FromMysqlRow + Send + 'transaction,
    {
        futures_util::stream::empty()
    }

    async fn fetch_all<S, A, T>(&mut self, sql: S, _: A) -> MysqlResult<Vec<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        self.record(sql.as_ref());
        Ok(Vec::new())
    }
}

fn payload() -> RegisterPayload {
    RegisterPayload {
        device_id: "b549ace3".into(),
        name: "executor".into(),
        client_ip: Some("127.0.0.1".into()),
        ..RegisterPayload::default()
    }
}

#[tokio::test]
async fn registration_reads_and_writes_on_the_same_transaction() {
    let mut transaction = RecordingTransaction::default();
    let (outcome, aliases_changed) =
        upsert_registration(&mut transaction, 329, &payload(), None, Some("127.0.0.1"))
            .await
            .expect("transaction");
    // The committed row id comes from the real `last_insert_id`.
    assert!(outcome >= 0);
    assert!(aliases_changed);
    let statements = transaction.statements();
    assert_eq!(statements.len(), 4, "{statements:?}");
    // `lock_device_owner` first: the owner row lock must cover the write.
    assert!(
        statements[0].starts_with("SELECT users.id AS users_id"),
        "{statements:?}"
    );
    assert!(
        statements[0].ends_with("LIMIT 1 FOR UPDATE"),
        "{statements:?}"
    );
    // The owned-device read is ordered by primary key and takes no Kind lock.
    assert!(
        statements[1].starts_with("SELECT kinds.id AS kinds_id"),
        "{statements:?}"
    );
    assert!(
        statements[1].ends_with("ORDER BY kinds.id"),
        "{statements:?}"
    );
    assert!(!statements[1].contains("FOR UPDATE"), "{statements:?}");
    // The create branch's `isDefault` scan runs before the insert.
    assert!(
        statements[2].contains("kinds.is_active = true"),
        "{statements:?}"
    );
    assert!(
        statements[2].ends_with("AND kinds.is_active = true"),
        "{statements:?}"
    );
    assert!(
        statements[3].starts_with("INSERT INTO kinds"),
        "{statements:?}"
    );

    // A cloud registration needs the owner lock and exact lookup, never a default-device scan.
    let mut cloud = RecordingTransaction::default();
    let device = RegisterPayload {
        device_type: DeviceType::Cloud,
        runtime_instance_id: Some("cloud-runtime".into()),
        ..payload()
    };
    upsert_registration(&mut cloud, 329, &device, None, Some("127.0.0.1"))
        .await
        .expect("cloud registration");
    let queries = cloud.statements();
    assert_eq!(queries.len(), 3, "{queries:?}");
    assert_eq!(queries[..2], statements[..2]);
    assert_eq!(queries[2], statements[3]);
}

fn device_row(id: i64, json: Value, is_active: i8) -> DeviceKindRow {
    DeviceKindRow {
        id,
        name: "local-device".into(),
        json,
        is_active,
    }
}

fn device_json(device_type: Option<&str>, runtime: Option<&str>, app: Option<&str>) -> Value {
    let mut spec = serde_json::json!({});
    if let Some(device_type) = device_type {
        spec["deviceType"] = Value::String(device_type.into());
    }
    if let Some(runtime) = runtime {
        spec["runtimeInstanceId"] = Value::String(runtime.into());
    }
    if let Some(app) = app {
        spec["appDeviceId"] = Value::String(app.into());
    }
    serde_json::json!({"spec": spec})
}

#[test]
fn selection_prefers_the_exact_runtime_and_app_installation() {
    let rows = vec![
        device_row(
            2,
            device_json(Some("app"), Some("runtime-a"), Some("app-a")),
            0,
        ),
        device_row(
            3,
            device_json(Some("app"), Some("runtime-b"), Some("app-b")),
            1,
        ),
    ];
    let selected = select_existing_registration(
        &rows,
        "local-device",
        Some("runtime-a"),
        Some("app-a"),
        DeviceType::App,
    );
    assert_eq!(selected.map(|row| row.id), Some(2));
}

#[test]
fn selection_rebinds_a_changed_ipc_identity_on_the_same_runtime() {
    for is_active in [0, 1] {
        let rows = [device_row(
            2,
            device_json(Some("app"), Some("runtime-a"), Some("local-device")),
            is_active,
        )];
        let selected = select_existing_registration(
            &rows,
            "local-device",
            Some("runtime-a"),
            Some("electron-a"),
            DeviceType::App,
        );
        assert_eq!(selected.map(|row| row.id), Some(2));
    }
}

#[test]
fn selection_adopts_a_legacy_record_without_a_runtime() {
    let rows = [device_row(
        2,
        device_json(Some("app"), None, Some("local-device")),
        0,
    )];
    let selected = select_existing_registration(
        &rows,
        "local-device",
        Some("runtime-a"),
        Some("electron-a"),
        DeviceType::App,
    );
    assert_eq!(selected.map(|row| row.id), Some(2));
}

#[test]
fn selection_reuses_a_derived_name_for_the_same_runtime() {
    let rows = [device_row(
        5,
        device_json(Some("app"), Some("runtime-a"), Some("electron-a")),
        1,
    )];
    let selected = select_existing_registration(
        &rows,
        "local-device-abc123",
        Some("runtime-a"),
        Some("electron-a"),
        DeviceType::App,
    );
    assert_eq!(selected.map(|row| row.id), Some(5));
}

#[test]
fn a_different_runtime_does_not_reuse_an_occupied_name() {
    let rows = [device_row(
        2,
        device_json(Some("app"), Some("runtime-a"), Some("app-a")),
        1,
    )];
    assert!(
        select_existing_registration(
            &rows,
            "local-device",
            Some("runtime-b"),
            Some("app-b"),
            DeviceType::App,
        )
        .is_none()
    );
}

#[test]
fn cloud_reinstallation_uses_its_own_route_on_registration_and_reconnect() {
    let payload = RegisterPayload {
        device_type: DeviceType::Cloud,
        device_id: "cloud-a".into(),
        runtime_instance_id: Some("new-runtime".into()),
        ..RegisterPayload::default()
    };
    let route = unique_device_name(&payload.device_id, "new-runtime", 0);
    let mut row = device_row(
        5,
        serde_json::from_str(&create_device_json(&payload, None, None, false, &route)).unwrap(),
        1,
    );
    row.name = route.clone();
    let registered = crate::device::registered(&row, &payload, false);
    assert_eq!(registered.route_id, route);
    assert_eq!(registered.execution_target_id, route);
    assert_eq!(row.json["spec"]["deviceId"], route);
    assert!(registration::matches_report(&row, &payload));
    assert!(validate_runtime_instance(&row.json, Some("old-runtime"), &route).is_err());
    assert!(!registration::set_derived_route(
        row.json["spec"].as_object_mut().unwrap(),
        &payload,
        &route,
    ));
}

#[test]
fn derived_names_are_stable_and_bounded() {
    let first = unique_device_name("local-device", "runtime-b", 0);
    let second = unique_device_name("local-device", "runtime-b", 0);
    assert_eq!(first, second);
    assert!(first.starts_with("local-device-"), "{first}");
    let long = unique_device_name(&"a".repeat(100), "runtime-b", 0);
    assert_eq!(long.chars().count(), 100);
}

#[test]
fn a_cloud_record_is_never_restored_as_an_app() {
    let rows = [device_row(
        2,
        device_json(Some("cloud"), Some("runtime-a"), Some("app-a")),
        1,
    )];
    assert!(
        select_existing_registration(
            &rows,
            "local-device",
            Some("runtime-a"),
            Some("app-a"),
            DeviceType::App,
        )
        .is_none()
    );
}

#[test]
fn ambiguous_local_records_do_not_reuse_a_guessed_row() {
    let rows = vec![
        device_row(2, device_json(Some("local"), None, None), 1),
        device_row(3, device_json(Some("local"), None, None), 1),
    ];
    assert!(
        select_existing_registration(
            &rows,
            "local-device",
            Some("runtime-c"),
            None,
            DeviceType::Local,
        )
        .is_none()
    );
}

#[test]
fn selection_prefers_the_submitted_name_among_same_runtime_records() {
    let mut old = device_row(
        2,
        device_json(Some("app"), Some("runtime-a"), Some("local-device")),
        0,
    );
    old.name = "local-device".into();
    let mut renamed = device_row(
        3,
        device_json(Some("app"), Some("runtime-a"), Some("electron-old")),
        0,
    );
    renamed.name = "electron-new".into();
    let rows = [old, renamed];
    let selected = select_existing_registration(
        &rows,
        "electron-new",
        Some("runtime-a"),
        Some("electron-next"),
        DeviceType::App,
    );
    assert_eq!(selected.map(|row| row.id), Some(3));
}

#[test]
fn create_marks_default_only_without_an_active_local_device() {
    let payload = RegisterPayload {
        device_id: "local-device".into(),
        name: "executor".into(),
        ..RegisterPayload::default()
    };
    let json: Value = serde_json::from_str(&create_device_json(
        &payload,
        None,
        Some("127.0.0.1"),
        true,
        &payload.device_id,
    ))
    .expect("json");
    assert_eq!(json["spec"]["isDefault"], true);
    // The spec always carries the source's keys; absent values are null.
    for key in [
        "deviceId",
        "deviceType",
        "connectionMode",
        "bindShell",
        "isDefault",
        "capabilities",
        "clientIp",
        "runtimeTransferHost",
        "runtimeInstanceId",
        "appDeviceId",
        "runtimeTransferPort",
        "displayName",
    ] {
        assert!(json["spec"].get(key).is_some(), "missing spec.{key}");
    }
    assert_eq!(json["spec"]["capabilities"], Value::Null);
    assert_eq!(json["spec"]["deviceId"], "local-device");
    assert_eq!(json["metadata"]["displayName"], "executor");
}

#[test]
fn the_persisted_client_ip_is_the_observed_peer() {
    // Observed peer A (session) vs executor-reported B: `spec.clientIp` is A,
    // while `runtimeTransferHost` keeps the `reported host or client_ip` rule.
    let payload = RegisterPayload {
        device_id: "local-device".into(),
        name: "executor".into(),
        client_ip: Some("192.0.2.9".into()),
        ..RegisterPayload::default()
    };
    let json: Value = serde_json::from_str(&create_device_json(
        &payload,
        Some("192.0.2.9"),
        Some("127.0.0.1"),
        false,
        &payload.device_id,
    ))
    .expect("json");
    assert_eq!(json["spec"]["clientIp"], "127.0.0.1");
    assert_eq!(json["spec"]["runtimeTransferHost"], "192.0.2.9");
    let json: Value = serde_json::from_str(
        &updated_device_json(
            device_json(Some("local"), None, None),
            &payload,
            Some("192.0.2.9"),
            Some("127.0.0.1"),
        )
        .expect("updated json"),
    )
    .expect("json");
    assert_eq!(json["spec"]["clientIp"], "127.0.0.1");
    assert_eq!(json["spec"]["runtimeTransferHost"], "192.0.2.9");
}

#[test]
fn a_missing_observed_peer_writes_null_and_keeps_the_stored_value() {
    let payload = RegisterPayload {
        device_id: "local-device".into(),
        name: "executor".into(),
        client_ip: Some("192.0.2.9".into()),
        ..RegisterPayload::default()
    };
    // CREATE persists the source's explicit null when the peer is unknown.
    let json: Value = serde_json::from_str(&create_device_json(
        &payload,
        None,
        None,
        false,
        &payload.device_id,
    ))
    .expect("json");
    assert_eq!(json["spec"]["clientIp"], Value::Null);
    // UPDATE writes `spec.clientIp` only when the connection peer is known.
    let mut stored = device_json(Some("local"), None, None);
    stored["spec"]["clientIp"] = Value::String("127.0.0.1".into());
    let json: Value = serde_json::from_str(
        &updated_device_json(stored, &payload, None, None).expect("updated json"),
    )
    .expect("json");
    assert_eq!(json["spec"]["clientIp"], "127.0.0.1");
}

#[test]
fn create_counts_missing_device_types_as_local() {
    assert!(is_local_device(&device_json(None, None, None)));
    assert!(is_local_device(&device_json(Some("local"), None, None)));
    assert!(!is_local_device(&device_json(Some("app"), None, None)));
}

#[test]
fn update_keeps_the_persisted_display_name_alias() {
    let payload = RegisterPayload {
        device_id: "local-device".into(),
        name: "reported-name".into(),
        ..RegisterPayload::default()
    };
    let json: Value = serde_json::from_str(
        &updated_device_json(
            device_json(Some("local"), None, None),
            &payload,
            None,
            Some("127.0.0.1"),
        )
        .expect("updated json"),
    )
    .expect("json");
    // No persisted alias → the reported name is written.
    assert_eq!(json["spec"]["displayName"], "reported-name");
    let mut stored = device_json(Some("local"), None, None);
    stored["spec"]["displayName"] = Value::String("kept-alias".into());
    let json: Value = serde_json::from_str(
        &updated_device_json(stored, &payload, None, Some("127.0.0.1")).expect("updated json"),
    )
    .expect("json");
    assert_eq!(json["spec"]["displayName"], "kept-alias");
    assert_eq!(json["metadata"]["displayName"], "kept-alias");
}

#[test]
fn an_inactive_row_is_reactivated_only_by_the_reactivation_update() {
    // SQLAlchemy only adds `is_active` to the SET list when the assignment
    // changes the value, so the active profile stays untouched. Both profiles
    // bind the `upsert_device_crd` client-side `updated_at` rather than the
    // model's `onupdate` database clock.
    assert_eq!(
        device_update_query(false),
        "UPDATE kinds SET json=?, updated_at=? WHERE kinds.id = ?"
    );
    assert!(!device_update_query(false).contains("is_active"));
    assert_eq!(
        device_update_query(true),
        "UPDATE kinds SET json=?, is_active=1, updated_at=? WHERE kinds.id = ?"
    );
    assert!(device_update_query(true).ends_with("WHERE kinds.id = ?"));
    // The cloud match only marks `json` dirty, so its flush keeps the ORM
    // `onupdate` clock.
    assert_eq!(
        UPDATE_DEVICE_JSON_QUERY,
        "UPDATE kinds SET json=?, updated_at=now() WHERE kinds.id = ?"
    );
}

#[test]
fn registration_rejects_identity_inputs_before_the_owner_lock() {
    // `upsert_device` rejects these before opening the transaction, so no
    // owner lock or Device read can run first.
    let blank = RegisterPayload {
        device_id: "   ".into(),
        ..RegisterPayload::default()
    };
    assert_eq!(
        pre_transaction_rejection(&blank).as_deref(),
        Some("Device ID is required for registration")
    );
    let app_without_runtime = RegisterPayload {
        device_id: "local-device".into(),
        device_type: DeviceType::App,
        runtime_instance_id: Some("  ".into()),
        ..RegisterPayload::default()
    };
    assert_eq!(
        pre_transaction_rejection(&app_without_runtime).as_deref(),
        Some("App registration requires a persistent Runtime ID")
    );
    let reserved = RegisterPayload {
        device_id: "app-record-9".into(),
        ..RegisterPayload::default()
    };
    assert_eq!(
        pre_transaction_rejection(&reserved).as_deref(),
        Some("Device ID uses a reserved routing prefix")
    );
    assert!(pre_transaction_rejection(&payload()).is_none());
}

#[test]
fn update_overrides_bind_shell_and_keeps_persisted_capabilities() {
    let payload = RegisterPayload {
        device_id: "local-device".into(),
        name: "executor".into(),
        bind_shell: super::super::device::BindShell::Openclaw,
        capabilities: Some(serde_json::json!(["reported"])),
        ..RegisterPayload::default()
    };
    let mut stored = device_json(Some("local"), None, None);
    stored["spec"]["bindShell"] = Value::String("claudecode".into());
    stored["spec"]["capabilities"] = serde_json::json!(["persisted"]);
    let json: Value = serde_json::from_str(
        &updated_device_json(stored, &payload, None, Some("127.0.0.1")).expect("updated json"),
    )
    .expect("json");
    // A provided binding overrides; the socket path never writes the
    // reported capabilities, so the persisted caps stay.
    assert_eq!(json["spec"]["bindShell"], "openclaw");
    assert_eq!(
        json["spec"]["capabilities"],
        serde_json::json!(["persisted"])
    );
}

#[test]
fn update_writes_the_resolved_transfer_port() {
    let payload = RegisterPayload {
        device_id: "local-device".into(),
        name: "executor".into(),
        runtime_transfer_port: Some(17888),
        runtime_transfer_port_set: true,
        ..RegisterPayload::default()
    };
    let json: Value = serde_json::from_str(
        &updated_device_json(
            device_json(Some("local"), None, None),
            &payload,
            None,
            Some("127.0.0.1"),
        )
        .expect("updated json"),
    )
    .expect("json");
    assert_eq!(json["spec"]["runtimeTransferPort"], 17888);
    let default_payload = RegisterPayload {
        device_id: "local-device".into(),
        name: "executor".into(),
        ..RegisterPayload::default()
    };
    let json: Value = serde_json::from_str(
        &updated_device_json(
            device_json(Some("local"), None, None),
            &default_payload,
            None,
            Some("127.0.0.1"),
        )
        .expect("updated json"),
    )
    .expect("json");
    // `effective_transfer_port` fills the deployment default when unset.
    assert_eq!(
        json["spec"]["runtimeTransferPort"],
        serde_json::json!(17888)
    );
}

#[tokio::test]
async fn cloud_match_locks_and_updates_on_the_same_transaction() {
    // `_match_cloud_device_sync` opens one session for the `FOR UPDATE`
    // read and the Runtime pin; a second handle would commit the lock
    // before the write it guards.
    let mut transaction = RecordingTransaction::default();
    let outcome = match_cloud_registration(&mut transaction, 329, &payload(), None, true)
        .await
        .expect("transaction");
    assert!(matches!(outcome, CloudMatch::None));
    let statements = transaction.statements();
    assert_eq!(statements.len(), 3, "{statements:?}");
    assert!(
        statements[0].starts_with("SELECT users.id AS users_id")
            && statements[0].ends_with("LIMIT 1 FOR UPDATE"),
        "{statements:?}"
    );
    assert!(
        statements[1].starts_with("SELECT kinds.id, kinds.user_id FROM kinds")
            && statements[1].contains("kinds.user_id <> ?")
            && statements[1].contains("kinds.namespace = 'default'")
            && statements[1].contains("kinds.is_active IS true")
            && statements[1].contains("JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.cloudConfig.deviceId')) = 'STRING'")
            && statements[1].contains("BINARY JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.cloudConfig.deviceId')) = CAST(? AS BINARY)"),
        "{statements:?}"
    );
    assert!(
        statements[2].contains("END = 'cloud'")
            && statements[2].contains("kinds.user_id = ?")
            && statements[2].contains("kinds.namespace = 'default'")
            && statements[2].contains("kinds.name = ? OR")
            && statements[2].ends_with("ORDER BY kinds.id FOR UPDATE"),
        "{statements:?}"
    );
}

fn managed_cloud_row(runtime: Option<&str>) -> DeviceKindRow {
    let mut row = device_row(42, device_json(Some("cloud"), runtime, None), 1);
    row.name = payload().device_id;
    row.json["spec"]["cloudConfig"] = serde_json::json!({
        "deviceId": row.name,
        "sandboxId": "sandbox-1",
    });
    row
}

#[test]
fn managed_cloud_correction_keeps_the_original_record_and_runtime() {
    let row = managed_cloud_row(Some("runtime-1"));
    for device_type in [DeviceType::Local, DeviceType::Remote, DeviceType::App] {
        let payload = RegisterPayload {
            device_type,
            runtime_instance_id: Some("runtime-1".into()),
            ..payload()
        };
        let matched = select_managed_cloud(vec![row.clone()], &payload, true)
            .unwrap()
            .expect("the pinned Runtime may correct its report");
        assert_eq!(matched.id, 42);
        assert_eq!(matched.name, payload.device_id);
        let updated: Value =
            serde_json::from_str(&cloud_runtime_spec(&matched.json, &payload, None).unwrap())
                .unwrap();
        assert_eq!(updated["spec"]["deviceType"], "cloud");
        assert_eq!(updated["spec"]["runtimeInstanceId"], "runtime-1");
        assert_eq!(
            updated["spec"]["cloudConfig"],
            row.json["spec"]["cloudConfig"]
        );
    }
}

#[test]
fn managed_cloud_correction_requires_an_existing_exact_runtime_pin() {
    for (persisted, reported) in [
        (None, Some("runtime-1")),
        (Some(""), Some("runtime-1")),
        (Some("runtime-1"), None),
        (Some("runtime-1"), Some("")),
        (Some("runtime-1"), Some("runtime-2")),
    ] {
        let payload = RegisterPayload {
            runtime_instance_id: reported.map(str::to_owned),
            ..payload()
        };
        assert!(managed_cloud_registration(&managed_cloud_row(persisted), &payload).is_err());
    }
}

#[test]
fn managed_cloud_rejects_incomplete_or_mismatched_server_pointers() {
    let payload = RegisterPayload {
        runtime_instance_id: Some("runtime-1".into()),
        ..payload()
    };
    for cloud in [
        serde_json::json!({"deviceId": payload.device_id, "sandboxId": "  "}),
        serde_json::json!({"deviceId": "other-device", "sandboxId": "sandbox-1"}),
        serde_json::json!({"sandboxId": "sandbox-1"}),
    ] {
        let mut row = managed_cloud_row(Some("runtime-1"));
        row.json["spec"]["cloudConfig"] = cloud;
        assert!(managed_cloud_registration(&row, &payload).is_err());
    }
}

#[test]
fn formal_cloud_registration_uses_the_record_name_when_sandbox_is_absent() {
    let payload = RegisterPayload {
        device_type: DeviceType::Cloud,
        runtime_instance_id: Some("runtime-1".into()),
        ..payload()
    };
    let mut row = managed_cloud_row(Some("runtime-1"));
    row.json["spec"]["cloudConfig"] = serde_json::json!({"deviceId": payload.device_id});

    let matched = select_managed_cloud(vec![row], &payload, true)
        .unwrap()
        .expect("formal cloud registration remains compatible");
    assert_eq!(matched.id, 42);
}

#[test]
fn inactive_managed_cloud_reactivates_a_single_legacy_name() {
    let payload = RegisterPayload {
        device_type: DeviceType::Cloud,
        runtime_instance_id: Some("runtime-1".into()),
        ..payload()
    };
    let mut managed = managed_cloud_row(None);
    managed.is_active = 0;
    assert!(can_reactivate_managed_cloud(
        std::slice::from_ref(&managed),
        &managed,
        &payload,
    ));
    let mut competing = device_row(43, device_json(Some("local"), Some("runtime-1"), None), 1);
    competing.name = managed.name.clone();
    assert!(!can_reactivate_managed_cloud(
        &[managed.clone(), competing],
        &managed,
        &payload,
    ));
}

#[test]
fn inactive_formal_cloud_registration_can_match_by_provisioned_id() {
    let payload = RegisterPayload {
        device_type: DeviceType::Cloud,
        runtime_instance_id: Some("runtime-1".into()),
        ..payload()
    };
    let mut row = managed_cloud_row(Some("runtime-1"));
    row.is_active = 0;
    row.name = "sandbox-kind-name".into();
    row.json["spec"]["cloudConfig"] = serde_json::json!({"deviceId": payload.device_id});

    let managed = select_managed_cloud(vec![row], &payload, true)
        .unwrap()
        .expect("the provisioned ID identifies the inactive cloud Kind");
    assert_eq!(managed.id, 42);
    assert_eq!(managed.is_active, 0);
    assert!(can_reactivate_managed_cloud(&[], &managed, &payload));
}

#[test]
fn inactive_managed_cloud_cannot_reactivate_over_a_competing_registration() {
    let payload = RegisterPayload {
        device_type: DeviceType::Local,
        runtime_instance_id: Some("runtime-1".into()),
        ..payload()
    };
    let mut managed = managed_cloud_row(Some("runtime-1"));
    managed.is_active = 0;
    let mut competing = device_row(43, device_json(Some("local"), Some("runtime-1"), None), 1);
    competing.name = managed.name.clone();

    assert!(can_reactivate_managed_cloud(
        std::slice::from_ref(&managed),
        &managed,
        &payload,
    ));
    assert!(!can_reactivate_managed_cloud(
        &[managed.clone(), competing],
        &managed,
        &payload,
    ));
}

#[test]
fn formal_cloud_without_sandbox_cannot_override_a_local_report() {
    let payload = RegisterPayload {
        device_type: DeviceType::Local,
        runtime_instance_id: Some("runtime-1".into()),
        ..payload()
    };
    let mut row = managed_cloud_row(Some("runtime-1"));
    row.is_active = 0;
    row.json["spec"]["cloudConfig"] = serde_json::json!({"deviceId": payload.device_id});

    assert!(managed_cloud_registration(&row, &payload).is_err());
}

#[test]
fn formal_cloud_registration_preserves_bootstrap_and_exact_legacy_identity() {
    let payload = RegisterPayload {
        device_type: DeviceType::Cloud,
        runtime_instance_id: Some("runtime-1".into()),
        ..payload()
    };
    let mut row = managed_cloud_row(None);
    assert!(managed_cloud_registration(&row, &payload).unwrap());
    row.json["spec"]["cloudConfig"] = serde_json::json!({"sandboxId": "sandbox-1"});
    assert!(managed_cloud_registration(&row, &payload).unwrap());
    // An unrelated legacy row must not match merely because its name is its sandbox ID.
    row.name = "sandbox-1".into();
    assert!(!managed_cloud_registration(&row, &payload).unwrap());
    row.json["spec"]["cloudConfig"]["deviceId"] = Value::String(payload.device_id.clone());
    assert!(managed_cloud_registration(&row, &payload).unwrap());
    row.json["spec"]["runtimeInstanceId"] = Value::String("runtime-2".into());
    assert!(managed_cloud_registration(&row, &payload).is_err());
}

#[test]
fn ordinary_device_types_and_residual_cloud_config_keep_generic_registration() {
    let payload = RegisterPayload {
        runtime_instance_id: Some("runtime-1".into()),
        ..payload()
    };
    for device_type in ["cloud", "local", "remote", "app"] {
        let mut row = managed_cloud_row(Some("runtime-1"));
        row.json["spec"]["deviceType"] = Value::String(device_type.into());
        if device_type == "cloud" {
            row.json["spec"]["cloudConfig"] = serde_json::json!({});
        }
        assert!(!managed_cloud_registration(&row, &payload).unwrap());
        let updated: Value = serde_json::from_str(
            &updated_device_json(row.json.clone(), &payload, None, None).unwrap(),
        )
        .unwrap();
        assert_eq!(updated["spec"]["deviceType"], "local");
    }
}

#[test]
fn managed_cloud_rejects_app_targets_ambiguity_and_runner_credentials() {
    let row = managed_cloud_row(Some("runtime-1"));
    let mut payload = RegisterPayload {
        runtime_instance_id: Some("runtime-1".into()),
        ..payload()
    };
    assert!(select_managed_cloud(vec![row.clone()], &payload, false).is_err());
    assert!(select_managed_cloud(vec![row.clone(), row.clone()], &payload, true).is_err());
    for device_type in [DeviceType::Local, DeviceType::Cloud, DeviceType::App] {
        payload.device_type = device_type;
        payload.app_device_id = Some("another-app".into());
        assert!(managed_cloud_registration(&row, &payload).is_err());
    }
}

#[test]
fn formal_cloud_registration_reuses_a_previously_misclassified_record() {
    let mut row = managed_cloud_row(Some("runtime-1"));
    row.json["spec"]["deviceType"] = Value::String("local".into());
    let payload = RegisterPayload {
        device_type: DeviceType::Cloud,
        runtime_instance_id: Some("runtime-1".into()),
        ..payload()
    };
    assert!(!managed_cloud_registration(&row, &payload).unwrap());
    let rows = [row];
    let selected = select_existing_registration(
        &rows,
        &payload.device_id,
        payload.runtime_instance_id.as_deref(),
        None,
        DeviceType::Cloud,
    )
    .expect("formal cloud registration reuses the original installation");
    assert_eq!(selected.id, 42);
    let updated: Value = serde_json::from_str(
        &updated_device_json(selected.json.clone(), &payload, None, None).unwrap(),
    )
    .unwrap();
    assert_eq!(updated["spec"]["deviceType"], "cloud");
    assert_eq!(updated["spec"]["runtimeInstanceId"], "runtime-1");
    assert_eq!(
        updated["spec"]["cloudConfig"],
        selected.json["spec"]["cloudConfig"]
    );
}

#[test]
fn cloud_runtime_spec_pins_the_runtime_on_the_stored_document() {
    let json = serde_json::json!({
        "spec": {
            "deviceType": "cloud",
            "cloudConfig": {"deviceId": "b549ace3", "sandboxId": "sandbox-1"},
        },
        "status": {"state": "Available"},
    });
    let payload = RegisterPayload {
        runtime_instance_id: Some("runtime-1".into()),
        ..payload()
    };
    let updated: Value =
        serde_json::from_str(&cloud_runtime_spec(&json, &payload, Some("192.0.2.1")).unwrap())
            .unwrap();
    assert_eq!(updated["spec"]["runtimeInstanceId"], "runtime-1");
    assert_eq!(updated["spec"]["runtimeTransferHost"], "192.0.2.1");
    assert_eq!(updated["spec"]["runtimeTransferPort"], 17888);
    assert_eq!(updated["spec"]["cloudConfig"]["sandboxId"], "sandbox-1");
    assert_eq!(updated["status"]["state"], "Available");
    assert!(
        chrono::DateTime::parse_from_rfc3339(updated["status"]["lastSeenAt"].as_str().unwrap())
            .is_ok()
    );
}

#[test]
fn update_carries_the_merged_spec() {
    let json: Value = serde_json::from_str(
        &updated_device_json(
            device_json(Some("local"), None, None),
            &payload(),
            Some("192.0.2.1"),
            Some("127.0.0.1"),
        )
        .expect("merged device json"),
    )
    .expect("json");
    assert_eq!(json["spec"]["displayName"], "executor");
    assert_eq!(json["spec"]["clientIp"], "127.0.0.1");
    assert_eq!(json["spec"]["runtimeTransferHost"], "192.0.2.1");
}

#[test]
fn update_rebinds_a_changed_ipc_identity_on_the_same_runtime() {
    let payload = RegisterPayload {
        device_id: "local-device".into(),
        device_type: DeviceType::App,
        runtime_instance_id: Some("runtime-a".into()),
        app_device_id: Some("electron-new".into()),
        ..RegisterPayload::default()
    };
    let json: Value = serde_json::from_str(
        &updated_device_json(
            device_json(Some("app"), Some("runtime-a"), Some("local-device")),
            &payload,
            None,
            None,
        )
        .expect("the same Runtime must accept the new IPC identity"),
    )
    .expect("json");
    assert_eq!(json["spec"]["appDeviceId"], "electron-new");
    assert_eq!(json["spec"]["runtimeInstanceId"], "runtime-a");
}
