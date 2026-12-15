// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Tests for device identity resolution.

use super::*;

#[test]
fn record_id_from_route_matches_source() {
    assert_eq!(record_id_from_route("app-record-268663"), Some(268663));
    assert_eq!(record_id_from_route("app-record-0"), None);
    assert_eq!(record_id_from_route("app-record-abc"), None);
    assert_eq!(record_id_from_route("electron-abc"), None);
    assert_eq!(record_id_from_route(""), None);
}

#[tokio::test]
async fn record_route_aliases_load_the_device_by_inlined_primary_key() {
    // Recorded `resolve_owned_device_alias` for `app-record-272081`: the
    // source's pymysql driver inlines both the owner id and the record id in
    // one text `COM_QUERY`.
    let mysql = wegent_backend_test_support::KindQueryCapture::default();
    let device = resolve_owned_device_alias(&mysql, 1387, "app-record-272081")
        .await
        .unwrap();
    assert!(device.is_none());
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].args, 0);
    assert_eq!(queries[0].first_integer, None);
    for filter in [
        "kinds.user_id = 1387",
        "kinds.kind = 'Device'",
        "kinds.namespace = 'default'",
        "kinds.is_active = true",
        "kinds.id = 272081",
    ] {
        assert!(queries[0].sql.contains(filter));
    }
}

#[test]
fn binding_accepts_cloud_config_route_without_changing_logical_aliases() {
    let rows = [DeviceKindRow {
        id: 1,
        name: "cloud-name".into(),
        json: serde_json::json!({
            "spec": {"deviceType": "cloud", "cloudConfig": {"deviceId": "cloud-route"}}
        }),
    }];
    assert!(resolve_device_alias(&rows, "cloud-route").is_none());
    assert_eq!(
        resolve_device_for_binding(&rows, "cloud-route").map(|row| row.id),
        Some(1)
    );
    assert_eq!(
        resolve_device_for_binding(&rows, "cloud-name").map(|row| row.id),
        Some(1)
    );
    assert_eq!(
        resolve_device_target(&rows, " cloud-route ", DeviceAliasMode::PluginRoute)
            .map(|row| row.id),
        Some(1)
    );
    let mut duplicate = rows[0].clone();
    duplicate.id = 2;
    duplicate.name = "second-cloud-name".into();
    assert!(
        resolve_device_target(
            &[rows[0].clone(), duplicate],
            "cloud-route",
            DeviceAliasMode::PluginRoute
        )
        .is_none()
    );
}

#[test]
fn active_device_connection_matches_local_route_even_with_same_name_app() {
    let app = app_device(1, "electron-1");
    let local = DeviceKindRow {
        id: 2,
        name: app.name.clone(),
        json: serde_json::json!({"spec": {"deviceType": "local", "runtimeInstanceId": ""}}),
    };
    let route = local.name.clone();
    assert!(matches_device_connection(&local, &route, None));
    assert!(!matches_device_connection(&app, &route, None));
    assert!(!matches_device_connection(
        &local,
        &route,
        Some("old-runtime")
    ));
}

#[test]
fn app_device_canonical_id_is_record_route() {
    let row = DeviceKindRow {
        id: 268663,
        name: "local-device".to_string(),
        json: serde_json::json!({
            "spec": {"deviceType": "app", "appDeviceId": "electron-xyz"}
        }),
    };
    assert_eq!(canonical_device_id(&row), "app-record-268663");
}

#[test]
fn local_device_canonical_id_is_name() {
    let row = DeviceKindRow {
        id: 239058,
        name: "3d66bfaa".to_string(),
        json: serde_json::json!({
            "spec": {"deviceType": "local", "deviceId": "3d66bfaa"}
        }),
    };
    assert_eq!(canonical_device_id(&row), "3d66bfaa");
}

#[test]
fn cloud_device_canonical_id_is_name() {
    let row = DeviceKindRow {
        id: 241960,
        name: "8afb8635".to_string(),
        json: serde_json::json!({
            "spec": {"deviceType": "cloud", "deviceId": "8afb8635", "cloudConfig": {}}
        }),
    };
    assert_eq!(canonical_device_id(&row), "8afb8635");
}

fn app_device(id: i64, app_id: &str) -> DeviceKindRow {
    DeviceKindRow {
        id,
        name: "logical-device".to_owned(),
        json: serde_json::json!({
            "spec": {
                "deviceType": "app",
                "deviceId": "runtime-device",
                "appDeviceId": app_id,
            }
        }),
    }
}

#[test]
fn session_aliases_resolve_both_app_and_record_addresses() {
    let devices = [app_device(7, "electron-app")];
    for submitted in ["electron-app", "app-record-7", "logical-device"] {
        let aliases = unambiguous_device_identity_ids(&devices, submitted);
        assert_eq!(aliases.first().map(String::as_str), Some(submitted));
        for expected in [
            "electron-app",
            "app-record-7",
            "logical-device",
            "runtime-device",
        ] {
            assert!(aliases.iter().any(|alias| alias == expected));
        }
        assert_eq!(aliases.len(), 4);
    }
}

#[test]
fn session_aliases_exclude_shared_names_of_distinct_app_installations() {
    let devices = [
        app_device(7, "electron-first"),
        app_device(8, "electron-second"),
        cloud_config_device(9, "cloud-config-only", "logical-device"),
    ];
    assert_eq!(
        unambiguous_device_identity_ids(&devices, "app-record-7"),
        ["app-record-7", "electron-first"]
    );
    assert_eq!(
        unambiguous_device_identity_ids(&devices, "electron-second"),
        ["electron-second", "app-record-8"]
    );
    for ambiguous in ["logical-device", "runtime-device"] {
        assert!(resolved_identity_ids(&devices, ambiguous).is_none());
        assert_eq!(
            unambiguous_device_identity_ids(&devices, ambiguous),
            [ambiguous]
        );
        assert!(
            resolve_device_target(&devices, ambiguous, DeviceAliasMode::PluginRoute).is_none(),
            "an ambiguous logical alias cannot become a cloud connection route"
        );
    }
}

#[test]
fn session_aliases_preserve_the_existing_unique_app_preference() {
    let devices = [
        app_device(7, "electron-app"),
        DeviceKindRow {
            id: 8,
            name: "logical-device".to_owned(),
            json: serde_json::json!({"spec": {"deviceType": "local"}}),
        },
        cloud_config_device(9, "cloud-config-only", "logical-device"),
    ];
    assert_eq!(
        resolve_device_alias(&devices, "logical-device").unwrap().id,
        7
    );
    assert_eq!(
        resolve_device_target(&devices, "logical-device", DeviceAliasMode::PluginRoute)
            .unwrap()
            .id,
        7,
        "the existing unique App wins even over an exact cloud connection route"
    );
    assert!(
        unambiguous_device_identity_ids(&devices, "app-record-7")
            .iter()
            .any(|alias| alias == "logical-device")
    );
}

fn cloud_config_device(id: i64, name: &str, route: &str) -> DeviceKindRow {
    DeviceKindRow {
        id,
        name: name.into(),
        json: serde_json::json!({
            "spec": {"deviceType": "cloud", "cloudConfig": {"deviceId": route}}
        }),
    }
}

#[test]
fn session_aliases_keep_unknown_and_foreign_record_addresses_exact() {
    let devices = [app_device(7, "electron-app")];
    for submitted in ["app-record-8", " unknown-device ", ""] {
        assert_eq!(
            unambiguous_device_identity_ids(&devices, submitted),
            [submitted]
        );
    }
}

#[tokio::test]
async fn session_aliases_load_only_the_owners_active_default_devices() {
    let mysql = wegent_backend_test_support::KindQueryCapture::default();
    assert_eq!(
        owned_device_identity_ids(&mysql, 19, "electron-app")
            .await
            .unwrap(),
        ["electron-app"]
    );
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].first_integer, None);
    assert_eq!(queries[0].args, 0);
    assert_eq!(
        queries[0].sql.split_once(" FROM ").unwrap().0,
        "SELECT kinds.id AS kinds_id, kinds.name AS kinds_name, kinds.json AS kinds_json"
    );
    for filter in [
        "kinds.user_id = 19",
        "kinds.kind = 'Device'",
        "kinds.namespace = 'default'",
        "kinds.is_active = true",
    ] {
        assert!(queries[0].sql.contains(filter));
    }
    assert!(
        resolve_owned_plugin_route_on(&mut &mysql, 19, "cloud-route")
            .await
            .unwrap()
            .is_none()
    );
    let dispatch_queries = mysql.queries();
    assert_eq!(dispatch_queries.len(), 2);
    assert_eq!(
        dispatch_queries[1]
            .sql
            .replace("user_id = ?", "user_id = 19"),
        queries[0].sql
    );
    assert_eq!(dispatch_queries[1].args, 1);
    assert!(
        verified_device_identity_ids(&mysql, 19, "unknown")
            .await
            .unwrap()
            .is_none()
    );
    let reads = mysql.queries();
    assert_eq!(reads.len(), dispatch_queries.len() + 1);
    assert_eq!(reads.last().unwrap().sql, queries[0].sql);
    assert_eq!(dispatch_queries[1].first_integer, Some(19));
}

#[test]
fn runtime_route_identity_reduces_the_source_members() {
    let row = DeviceKindRow {
        id: 241960,
        name: "8afb8635".to_string(),
        json: serde_json::json!({
            "spec": {
                "deviceType": "cloud",
                "deviceId": "8afb8635",
                "cloudConfig": {"deviceId": "sb-1"}
            }
        }),
    };
    let identity = identity_from_device(&row).expect("cloud identity");
    assert_eq!(identity.logical_device_id, "8afb8635");
    assert_eq!(identity.runtime_device_id, "8afb8635");
    assert_eq!(identity.runtime_instance_id, None);
    assert_eq!(identity.device_type, DeviceType::Cloud);
    assert_eq!(identity.device_type.value(), "cloud");

    // App devices keep the record route as their logical identity.
    let app = DeviceKindRow {
        id: 268663,
        name: "local-device".to_string(),
        json: serde_json::json!({"spec": {"deviceType": "app", "appDeviceId": "electron-host"}}),
    };
    let identity = identity_from_device(&app).expect("app identity");
    assert_eq!(identity.logical_device_id, "app-record-268663");
    assert_eq!(identity.runtime_device_id, "app-record-268663");
    assert_eq!(identity.app_device_id.as_deref(), Some("electron-host"));
    assert_eq!(identity.device_type, DeviceType::App);

    for device_type in ["remote", "local"] {
        let device = DeviceKindRow {
            id: 227,
            name: "registered-device".to_string(),
            json: serde_json::json!({"spec": {
                "deviceType": device_type,
                "deviceId": "original-device"
            }}),
        };
        let identity = identity_from_device(&device).expect("registered identity");
        assert_eq!(identity.runtime_device_id, "registered-device");
    }

    // No runtime route id means no identity, like `_identity_from_device`.
    let unroutable = DeviceKindRow {
        id: 9,
        name: String::new(),
        json: serde_json::json!({"spec": {"deviceType": "local"}}),
    };
    assert!(identity_from_device(&unroutable).is_none());
}

#[tokio::test]
async fn verified_receipt_aliases_use_one_read_and_reject_shared_addresses() {
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Column};
    for count in [1, 12] {
        let mysql = MysqlRows::start_results(move |_| {
            let row = |id| {
                vec![
                    ("kinds_id", Column::I64(id)),
                    ("kinds_name", Column::Text(format!("device-{id}"))),
                    (
                        "kinds_json",
                        Column::Text(
                            serde_json::json!({"spec":{"deviceType":"app","appDeviceId":"shared"}})
                                .to_string(),
                        ),
                    ),
                ]
            };
            (row(1), (1..=count).map(row).collect())
        })
        .await;
        let aliases = verified_device_identity_ids(&mysql.mysql, 7, "app-record-1")
            .await
            .unwrap()
            .unwrap();
        assert!(aliases.iter().any(|id| id == "device-1"));
        assert_eq!(aliases.iter().any(|id| id == "shared"), count == 1);
        assert_eq!(mysql.queries().len(), 1);
        for (left, right, expected) in [
            ("app-record-1", "shared", count == 1),
            ("device-1", "app-record-1", true),
            ("shared", "shared", count == 1),
            ("missing", "missing", false),
        ] {
            let before = mysql.queries().len();
            assert_eq!(
                same_owned_device_on(&mut &mysql.mysql, 7, left, right)
                    .await
                    .unwrap(),
                expected
            );
            assert_eq!(mysql.queries().len() - before, 1);
        }
    }
}
