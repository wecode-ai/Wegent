// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Unit tests for the `GET /api/devices` projection in [`super`].

use super::*;

fn device_type(value: Value) -> DeviceType {
    let spec = JsonProjection::<DeviceSpecInput>::from(value)
        .value
        .unwrap_or_default();
    DeviceType::from_spec(&spec)
}

fn runtime_features(value: &Value) -> Option<RuntimeFeatures> {
    let online = JsonProjection::<OnlineStateInput>::from_json(value)
        .value
        .unwrap_or_default();
    project_runtime_features(&online)
}

fn online_info(capacity: Option<Value>) -> Value {
    let mut info = json!({
        "socket_id": "s",
        "name": "n",
        "status": "online",
        "executor_version": "2.0.9",
    });
    if let Some(capacity) = capacity {
        info["runtime_capacity"] = capacity;
    }
    info
}

fn capacity_slots(value: Option<&Value>) -> (i64, i64) {
    let projected = value.cloned().map(JsonProjection::<OnlineStateInput>::from);
    runtime_capacity_slot_values(projected.as_ref())
}

#[test]
fn slot_values_require_consistent_capacity() {
    let valid = online_info(Some(json!({
        "limit": 10, "active": 2, "active_task_ids": ["a", "b"],
    })));
    assert_eq!(capacity_slots(Some(&valid)), (2, 10));

    let missing_ids = online_info(Some(json!({"limit": 10, "active": 2})));
    assert_eq!(capacity_slots(Some(&missing_ids)), (0, 0));

    let count_mismatch = online_info(Some(json!({
        "limit": 10, "active": 3, "active_task_ids": ["a", "b"],
    })));
    assert_eq!(capacity_slots(Some(&count_mismatch)), (0, 0));

    let upper_bound = online_info(Some(json!({
        "limit": 60, "active": 0, "active_task_ids": [],
    })));
    assert_eq!(capacity_slots(Some(&upper_bound)), (0, 60));

    let limit_out_of_range = online_info(Some(json!({
        "limit": 61, "active": 0, "active_task_ids": [],
    })));
    assert_eq!(capacity_slots(Some(&limit_out_of_range)), (0, 0));

    assert_eq!(runtime_capacity_slot_values(None), (0, 0));
}

#[test]
fn update_available_matches_source_semantics() {
    assert!(is_update_available(None, Some("2.0.16")));
    assert!(is_update_available(Some("2.0.9"), Some("2.0.16")));
    assert!(!is_update_available(Some("2.0.16"), Some("2.0.16")));
    assert!(!is_update_available(Some("2.0.17"), Some("2.0.16")));
    assert!(!is_update_available(Some("x"), Some("2.0.16")));
    assert!(!is_update_available(Some("2.0.9"), Some("x")));
}

fn app_item() -> DeviceItem {
    DeviceItem {
        reported_ids: [None, None],
        id: 268602,
        execution_target_id: None,
        device_id: "local-device".to_string(),
        name: "local-device app".to_string(),
        status: "online".to_string(),
        is_default: false,
        last_seen_at: None,
        last_heartbeat: Some(raw_json(&json!("2026-09-04T15:52:17.193124"))),
        device_type: DeviceType::App,
        connection_mode: "websocket".to_string(),
        capabilities: None,
        slot_used: 0,
        slot_max: 0,
        running_tasks: Vec::new(),
        executor_version: Some("1.8.5".to_string()),
        latest_version: Some("2.0.16".to_string()),
        update_available: true,
        cloud_upgrade_reminder: None,
        client_ip: Some(raw_json(&json!("127.0.0.1"))),
        runtime_transfer_host: None,
        runtime_instance_id: None,
        app_device_id: None,
        socket_device_id: None,
        runtime_features: None,
        cloud_config: None,
        remote_config: None,
        bind_shell: "claudecode".to_string(),
    }
}

#[test]
fn runtime_alias_collisions_preserve_record_routes() {
    let mut a = app_item();
    a.execution_target_id = Some("app-record-268602".into());
    a.reported_ids = [Some(a.device_id.clone()), Some("shared".into())];
    let mut b = app_item();
    b.id += 1;
    b.execution_target_id = Some("app-record-268603".into());
    b.device_id = "second".into();
    b.reported_ids = [Some(a.device_id.clone()), Some("shared".into())];
    let inventory = [a, b];
    let targets = crate::runtime_profiles::runtime_targets(&inventory);
    assert!(targets["local-device"].preferred().is_none());
    assert!(targets["shared"].preferred().is_none());
    assert_eq!(targets["app-record-268602"].preferred().unwrap().id, 268602);
    assert_eq!(targets["app-record-268603"].preferred().unwrap().id, 268603);
    assert_eq!(targets["second"].preferred().unwrap().id, 268603);
    assert_eq!(
        crate::runtime_profiles::default_target(&inventory[0], &targets),
        Some("app-record-268602")
    );
    let [mut local, app] = inventory;
    local.device_type = DeviceType::Local;
    local.execution_target_id = None;
    let mixed = [local, app];
    let targets = crate::runtime_profiles::runtime_targets(&mixed);
    assert_eq!(targets["local-device"].preferred().unwrap().id, 268603);
    assert_eq!(
        crate::runtime_profiles::default_target(&mixed[0], &targets),
        None
    );
}

#[test]
fn personal_app_requires_consent_and_record_route() {
    for (enabled, route, expected) in [
        (true, None, None),
        (false, Some("app-record-42"), None),
        (true, Some("app-record-42"), Some("app-record-42")),
    ] {
        let mut item = app_item();
        item.execution_target_id = route.map(str::to_owned);
        item.runtime_features = runtime_features(
            &json!({"runtime_features":{"schemaVersion":1,"remoteTaskAccess":{"version":1,"enabled":enabled}}}),
        );
        assert_eq!(
            item.into_personal_task_device()
                .as_ref()
                .map(DeviceItem::device_id),
            expected
        );
    }
    let mut item = app_item();
    item.device_type = DeviceType::Local;
    assert_eq!(
        item.into_personal_task_device().unwrap().device_id(),
        "local-device"
    );
}

#[test]
fn item_json_matches_device_info_shape() {
    let mut item = app_item();
    let value = wegent_backend_test_support::serialized(&item).unwrap();
    wegent_backend_test_support::assert_fixture("device", &value);
    assert_eq!(value["device_type"], "app");
    assert_eq!(value["running_tasks"], json!([]));
    assert_eq!(value["socket_device_id"], Value::Null);
    assert_eq!(value["cloud_config"], Value::Null);
    assert_eq!(value["remote_config"], Value::Null);
    assert_eq!(value["bind_shell"], "claudecode");
    assert!(value.get("cloud_upgrade_reminder").is_none());

    item.device_type = DeviceType::Cloud;
    item.cloud_upgrade_reminder = Some(CloudUpgradeReminder {
        target_version: "2.0.4".to_string(),
    });
    let cloud = wegent_backend_test_support::serialized(item).unwrap();
    assert_eq!(
        cloud["cloud_upgrade_reminder"],
        json!({"target_version": "2.0.4"})
    );
}

#[test]
fn device_type_defaults_to_local() {
    assert_eq!(
        device_type(json!({"deviceType": "cloud"})),
        DeviceType::Cloud
    );
    assert_eq!(
        device_type(json!({"deviceType": "remote"})),
        DeviceType::Remote
    );
    assert_eq!(device_type(json!({"deviceType": "app"})), DeviceType::App);
    assert_eq!(device_type(json!({})), DeviceType::Local);
    assert_eq!(
        device_type(json!({"deviceType": "unknown"})),
        DeviceType::Local
    );
}

#[test]
fn invalid_feature_envelopes_preserve_project_denials_without_granting_writes() {
    for schema in [Value::Null, json!("invalid"), json!(0)] {
        let features = runtime_features(&json!({
            "runtime_features": {
            "schemaVersion": schema,
            "projectEditing": {"multiRoots": false, "aiSettings": true, "plugins": false},
            "worktrees": {"version": "invalid"},
            }
        }))
        .expect("explicit project advertisement must survive malformed headers");
        let projected = wegent_backend_test_support::serialized(features).unwrap();
        assert_eq!(projected["schemaVersion"], 1);
        assert_eq!(projected["projectEditing"]["multiRoots"], false);
        assert_eq!(projected["projectEditing"]["aiSettings"], Value::Null);
        assert_eq!(projected["projectEditing"]["plugins"], false);
        assert_eq!(projected["worktrees"], Value::Null);
    }
    assert!(runtime_features(&json!({"runtime_features": {"schemaVersion": "invalid"}})).is_none());
}

#[test]
fn runtime_features_preserves_independent_project_editing_flags() {
    let info = json!({
        "runtime_features": {
            "schemaVersion": 4,
            "projectEditing": {"multiRoots": true, "aiSettings": false, "defaultProjectSpace": true, "plugins": false},
        },
    });
    let projected =
        wegent_backend_test_support::serialized(runtime_features(&info).unwrap()).unwrap();
    assert_eq!(
        projected["projectEditing"],
        info["runtime_features"]["projectEditing"]
    );
}

#[test]
fn absent_project_editing_does_not_mask_legacy_runtime_contracts() {
    let info = json!({"runtime_features": {"schemaVersion": 4}});
    let projected =
        wegent_backend_test_support::serialized(runtime_features(&info).unwrap()).unwrap();
    assert!(projected.get("projectEditing").is_none());
}

#[test]
fn remote_task_access_requires_explicit_typed_consent() {
    for enabled in [false, true] {
        let info = json!({"runtime_features": {"schemaVersion": 4,
            "remoteTaskAccess": {"version": 1, "enabled": enabled}}});
        let projected =
            wegent_backend_test_support::serialized(runtime_features(&info).unwrap()).unwrap();
        assert_eq!(
            projected["remoteTaskAccess"],
            json!({"version": 1, "enabled": enabled, "taskCreation": false})
        );
    }
    for access in [
        Value::Null,
        json!({}),
        json!({"version": true, "enabled": true}),
        json!({"version": 1, "enabled": "true"}),
        json!({"version": 2, "enabled": true}),
        json!({"version": 1, "enabled": true, "taskCreation": "true"}),
    ] {
        let info = json!({"runtime_features": {"schemaVersion": 4, "remoteTaskAccess": access}});
        let projected =
            wegent_backend_test_support::serialized(runtime_features(&info).unwrap()).unwrap();
        assert!(projected.get("remoteTaskAccess").is_none());
    }
}

#[test]
fn remote_task_creation_capability_survives_device_projection() {
    let access = json!({"version": 1, "enabled": true, "taskCreation": true});
    let info = json!({"runtime_features": {"schemaVersion": 4, "remoteTaskAccess": access}});
    let projected =
        wegent_backend_test_support::serialized(runtime_features(&info).unwrap()).unwrap();
    assert_eq!(projected["remoteTaskAccess"], access);
}

#[test]
fn project_task_close_capability_matches_the_wire_contract() {
    for (reported, expected) in [
        (json!(true), Some(json!(true))),
        (json!(false), Some(json!(false))),
        (json!("true"), None),
        (Value::Null, None),
    ] {
        let features = super::super::runtime_features::normalize(&json!({
            "schemaVersion": 4,
            "project_task_close": reported,
        }))
        .unwrap();
        assert_eq!(features.get("projectTaskClose"), expected.as_ref());
        let projected = wegent_backend_test_support::serialized(
            runtime_features(&json!({"runtime_features": features})).unwrap(),
        )
        .unwrap();
        assert_eq!(projected.get("projectTaskClose"), expected.as_ref());
    }
}

#[test]
fn malformed_explicit_project_editing_is_preserved_conservatively() {
    for editing in [
        Value::Null,
        json!("invalid"),
        json!({"multiRoots": "true", "plugins": false}),
    ] {
        let info = json!({"runtime_features": {"schemaVersion": 4, "projectEditing": editing}});
        let projected =
            wegent_backend_test_support::serialized(runtime_features(&info).unwrap()).unwrap();
        assert!(projected["projectEditing"].is_object());
        assert_eq!(projected["projectEditing"]["multiRoots"], Value::Null);
        assert_eq!(projected["projectEditing"]["aiSettings"], Value::Null);
    }
}

#[test]
fn runtime_features_includes_interactive_sessions() {
    let info = json!({
        "runtime_features": {
            "schemaVersion": 3,
            "runtimeTaskCreate": {"schemaVersions": [1, 2]},
            "interactiveSessions": {"codeServer": true, "terminal": true},
            "worktrees": {"version": 1, "managed": true},
        },
    });
    let projected =
        wegent_backend_test_support::serialized(runtime_features(&info).unwrap()).unwrap();
    assert_eq!(projected["schemaVersion"], 3);
    assert!(projected["runtimeTaskCreate"].is_object());
    assert!(projected["interactiveSessions"].is_object());
    assert!(projected["worktrees"].is_object());
}

#[test]
fn runtime_features_null_interactive_sessions_when_absent() {
    let info = json!({
        "runtime_features": {
            "schemaVersion": 2,
            "runtimeTaskCreate": {"schemaVersions": [1, 2]},
        },
    });
    let projected =
        wegent_backend_test_support::serialized(runtime_features(&info).unwrap()).unwrap();
    assert_eq!(projected["schemaVersion"], 2);
    assert_eq!(projected["interactiveSessions"], Value::Null);
    assert_eq!(
        projected["runtimeTaskCreate"]["schemaVersions"],
        json!([1, 2])
    );
    // worktrees is emitted as null when not stored
    assert_eq!(projected["worktrees"], Value::Null);
}

#[test]
fn runtime_features_preserves_explicit_plugin_sync_protocol() {
    let info = json!({
        "runtime_features": {
            "schemaVersion": 4,
            "pluginSync": {"protocolVersion": 2, "unknown": true},
        },
    });
    let projected =
        wegent_backend_test_support::serialized(runtime_features(&info).unwrap()).unwrap();
    assert_eq!(projected["pluginSync"], json!({"protocolVersion": 2}));
}

#[test]
fn runtime_features_omits_absent_and_malformed_plugin_sync_protocols() {
    for advertisement in [
        Value::Null,
        json!("2"),
        json!([]),
        json!({}),
        json!({"protocolVersion": "2"}),
        json!({"protocolVersion": true}),
        json!({"protocolVersion": 0}),
    ] {
        let info = json!({
            "runtime_features": {
                "schemaVersion": 4,
                "pluginSync": advertisement,
                "projectEditing": {"plugins": false},
            },
        });
        let projected =
            wegent_backend_test_support::serialized(runtime_features(&info).unwrap()).unwrap();
        assert!(projected.get("pluginSync").is_none());
        assert_eq!(projected["projectEditing"]["plugins"], false);
    }
    let projected = wegent_backend_test_support::serialized(
        runtime_features(&json!({"runtime_features": {"schemaVersion": 4}})).unwrap(),
    )
    .unwrap();
    assert!(projected.get("pluginSync").is_none());
}

#[test]
fn runtime_features_extensions_follow_the_known_members() {
    let features = RuntimeFeatures {
        schema_version: 4,
        runtime_task_create: None,
        interactive_sessions: None,
        worktrees: None,
        project_editing: None,
        plugin_sync: None,
        connection_events: None,
        project_task_close: None,
        remote_task_access: None,
        extensions: std::iter::once((
            "desktop".to_string(),
            json!({
                "version": 1,
                "available": true,
                "protocol": "rfb",
                "transport": "websocket",
                "clipboard": "text",
            }),
        ))
        .collect(),
    };
    let projected = wegent_backend_test_support::serialized(features).unwrap();
    assert_eq!(
        projected,
        json!({
            "schemaVersion": 4,
            "runtimeTaskCreate": null,
            "interactiveSessions": null,
            "worktrees": null,
            "desktop": {
                "version": 1,
                "available": true,
                "protocol": "rfb",
                "transport": "websocket",
                "clipboard": "text",
            },
        })
    );
}

#[test]
fn connection_event_protocol_projection_is_explicit_and_preserves_denials() {
    for advertisement in [
        json!(null),
        json!({}),
        json!({"protocolVersion": "1"}),
        json!({"protocolVersion": true}),
        json!({"protocolVersion": 0}),
    ] {
        let projected = wegent_backend_test_support::serialized(runtime_features(&json!({"runtime_features": {"schemaVersion": 4, "connectionEvents": advertisement, "projectEditing": {"plugins": false}}})).unwrap()).unwrap();
        assert!(projected.get("connectionEvents").is_none());
        assert_eq!(projected["projectEditing"]["plugins"], false);
    }
    let projected = wegent_backend_test_support::serialized(runtime_features(&json!({"runtime_features": {"schemaVersion": 4, "connectionEvents": {"protocolVersion": 1, "unknown": true}}})).unwrap()).unwrap();
    assert_eq!(projected["connectionEvents"], json!({"protocolVersion": 1}));
    let old = wegent_backend_test_support::serialized(
        runtime_features(&json!({"runtime_features": {"schemaVersion": 4}})).unwrap(),
    )
    .unwrap();
    assert!(old.get("connectionEvents").is_none());
}

#[test]
fn deleted_remote_device_ids_collect_inactive_remote_aliases_and_exclude_active_or_local() {
    let active_item = DeviceItem {
        reported_ids: [None, None],
        id: 10,
        execution_target_id: Some("app-record-10".to_string()),
        device_id: "active-cloud".to_string(),
        name: "Active Cloud".to_string(),
        status: "online".to_string(),
        is_default: false,
        last_heartbeat: None,
        last_seen_at: None,
        device_type: DeviceType::Cloud,
        connection_mode: "websocket".to_string(),
        capabilities: None,
        slot_used: 0,
        slot_max: 0,
        running_tasks: Vec::new(),
        executor_version: None,
        latest_version: None,
        update_available: false,
        cloud_upgrade_reminder: None,
        client_ip: None,
        runtime_transfer_host: None,
        runtime_instance_id: Some(raw_json(&json!("shared-runtime-id"))),
        app_device_id: Some(raw_json(&json!("active-app-id"))),
        socket_device_id: Some("active-socket-id".to_string()),
        runtime_features: None,
        cloud_config: None,
        remote_config: None,
        bind_shell: "claudecode".to_string(),
    };
    let deleted_rows = vec![
        DeletedDeviceKindRow {
            id: 21,
            name: "deleted-cloud-1".to_string(),
            json: brz_mysql::Json(JsonProjection::from(json!({
                "spec": {
                    "deviceType": "cloud",
                    "deviceId": "deleted-cloud-alias",
                    "runtimeInstanceId": "deleted-cloud-runtime",
                }
            }))),
        },
        DeletedDeviceKindRow {
            id: 22,
            name: "deleted-app-logical".to_string(),
            json: brz_mysql::Json(JsonProjection::from(json!({
                "spec": {
                    "deviceType": "app",
                    "appDeviceId": "deleted-app-device-id",
                    "runtimeInstanceId": "shared-runtime-id",
                }
            }))),
        },
        DeletedDeviceKindRow {
            id: 23,
            name: "active-cloud".to_string(),
            json: brz_mysql::Json(JsonProjection::from(json!({
                "spec": {
                    "deviceType": "remote",
                    "deviceId": "active-socket-id",
                }
            }))),
        },
        DeletedDeviceKindRow {
            id: 24,
            name: "deleted-local-cli".to_string(),
            json: brz_mysql::Json(JsonProjection::from(json!({
                "spec": {
                    "deviceType": "local",
                }
            }))),
        },
    ];

    let deleted_ids = collect_deleted_remote_device_ids(&deleted_rows, &[active_item]);
    assert_eq!(
        deleted_ids,
        vec![
            "app-record-22".to_string(),
            "deleted-app-device-id".to_string(),
            "deleted-app-logical".to_string(),
            "deleted-cloud-1".to_string(),
            "deleted-cloud-alias".to_string(),
            "deleted-cloud-runtime".to_string(),
        ]
    );

    let default_response = wegent_backend_test_support::serialized(DeviceListResponse {
        items: Vec::new(),
        total: 0,
        deleted_device_ids: None,
    })
    .unwrap();
    assert!(default_response.get("deleted_device_ids").is_none());

    let extended_response = wegent_backend_test_support::serialized(DeviceListResponse {
        items: Vec::new(),
        total: 0,
        deleted_device_ids: Some(vec!["deleted-cloud-1".to_string()]),
    })
    .unwrap();
    assert_eq!(
        extended_response["deleted_device_ids"],
        json!(["deleted-cloud-1"])
    );
}

#[tokio::test]
async fn deleted_device_lookup_uses_indexed_targeted_batches_without_history_limit() {
    assert_eq!(
        parse_candidate_deleted_device_ids(Some(" cloud-b, ,cloud-a, cloud-b , app-record-42 "))
            .unwrap(),
        vec![
            "app-record-42".to_string(),
            "cloud-a".to_string(),
            "cloud-b".to_string(),
        ]
    );
    assert_eq!(
        parse_candidate_deleted_device_ids(None).unwrap(),
        Vec::<String>::new()
    );
    let oversized_query = (0..=MAX_DELETED_DEVICE_IDS_PER_REQUEST)
        .map(|idx| format!("id-{idx}"))
        .collect::<Vec<_>>()
        .join(",");
    assert!(parse_candidate_deleted_device_ids(Some(&oversized_query)).is_err());

    let default_query: DevicesQuery = serde_json::from_value(json!({})).unwrap();
    assert!(!default_query.deleted_only);
    assert!(default_query.deleted_device_ids.is_none());

    let deleted_only_query: DevicesQuery = serde_json::from_value(json!({
        "deleted_device_ids": "cloud-a,app-record-42",
        "deleted_only": true,
    }))
    .unwrap();
    assert!(deleted_only_query.deleted_only);
    assert_eq!(
        deleted_only_query.deleted_device_ids.as_deref(),
        Some("cloud-a,app-record-42")
    );
    assert_eq!(parse_app_record_id("app-record-42"), Some(42));
    assert_eq!(parse_app_record_id("app-record-0"), None);
    assert_eq!(parse_app_record_id("app-record--5"), None);
    assert_eq!(parse_app_record_id("app-record-abc"), None);
    assert_eq!(parse_app_record_id("cloud-42"), None);

    // Empty candidate list issues zero MySQL queries.
    let empty_capture = wegent_backend_test_support::KindQueryCapture::default();
    let empty_rows = fetch_deleted_device_kind_rows(&empty_capture, 7, &[])
        .await
        .unwrap();
    assert!(empty_rows.is_empty());
    assert!(empty_capture.queries().is_empty());

    // Mixed candidate set exceeding the legacy 512 cap chunks into bounded
    // indexed lookups on kinds.name and kinds.id with no LIMIT/ORDER BY/JSON_EXTRACT.
    let mut candidates: Vec<String> = (0..550).map(|idx| format!("legacy-cloud-{idx}")).collect();
    candidates.push("app-record-901".to_string());
    candidates.push("app-record-902".to_string());

    let capture = wegent_backend_test_support::KindQueryCapture::default();
    let _ = fetch_deleted_device_kind_rows(&capture, 42, &candidates)
        .await
        .unwrap();
    let queries = capture.queries();
    assert_eq!(queries.len(), 7);
    for (idx, query) in queries.iter().enumerate() {
        assert!(
            !query.sql.contains("LIMIT"),
            "unexpected LIMIT: {}",
            query.sql
        );
        assert!(
            !query.sql.contains("ORDER BY"),
            "unexpected ORDER BY: {}",
            query.sql
        );
        assert!(
            !query.sql.contains("JSON_EXTRACT"),
            "unexpected JSON_EXTRACT: {}",
            query.sql
        );
        if idx < 6 {
            assert!(
                query.sql.contains("WHERE kinds.name IN (")
                    && query
                        .sql
                        .contains("AND kinds.kind = 'Device' AND kinds.namespace = 'default' AND kinds.is_active = false AND kinds.user_id = ?"),
                "expected idx_kinds_name_kind_ns_active lookup: {}",
                query.sql
            );
            let expected_batch = if idx < 5 { 100 } else { 50 };
            assert_eq!(query.args, expected_batch + 1);
        } else {
            assert!(
                query.sql.contains("WHERE kinds.id IN (?, ?) AND kinds.user_id = ? AND kinds.kind = 'Device' AND kinds.namespace = 'default' AND kinds.is_active = false"),
                "expected PRIMARY KEY lookup for app-record IDs: {}",
                query.sql
            );
            assert_eq!(query.args, 3);
        }
    }
}
