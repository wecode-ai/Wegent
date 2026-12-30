// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use serde_json::json;

fn device(id: i64, name: &str, kind: &str, alias: &str) -> DeviceKindRow {
    DeviceKindRow {
        id,
        name: name.into(),
        json: json!({"spec": {"deviceType": kind, "deviceId": alias}}),
    }
}

#[test]
fn snapshot_preserves_alias_precedence_ambiguity_and_owner_boundaries() {
    let mut snapshot = DeviceIdentitySnapshot {
        devices_by_user: HashMap::from([
            (
                7,
                vec![
                    device(1, "app", "app", "shared"),
                    device(2, "local", "local", "shared"),
                    device(3, "app-a", "app", "ambiguous"),
                    device(4, "app-b", "app", "ambiguous"),
                    device(5, "local-name", "local", "local-alias"),
                    device(6, "cloud-name", "cloud", "cloud-alias"),
                    device(7, "remote-name", "remote", "remote-alias"),
                    device(8, "collision-cloud", "cloud", "cloud-runtime"),
                    device(9, "collision-app", "app", "collision-cloud"),
                    DeviceKindRow {
                        id: 10,
                        name: "desktop-a".into(),
                        json: json!({"spec":{"deviceType":"app","deviceId":"app-record-10","appDeviceId":"desktop-a"}}),
                    },
                ],
            ),
            (8, vec![device(11, "app", "app", "shared")]),
        ]),
        ..Default::default()
    };
    snapshot.rebuild_indices();
    for (owner, submitted, canonical) in [
        (7, "shared", "app-record-1"),
        (8, "shared", "app-record-11"),
        (9, "shared", "shared"),
        (7, " ambiguous ", "ambiguous"),
        (7, "local-alias", "local-name"),
        (7, "cloud-alias", "cloud-name"),
        (7, "remote-alias", "remote-name"),
        (7, "collision-cloud", "app-record-9"),
        (7, "desktop-a", "app-record-10"),
        (7, "app-record-1", "app-record-1"),
        (7, "app-record-11", "app-record-11"),
        (7, "app-record-5", "app-record-5"),
        (7, " unknown ", "unknown"),
        (7, "", ""),
        (7, "   ", ""),
    ] {
        assert_eq!(snapshot.resolve(owner, submitted), canonical);
    }
    assert_eq!(
        snapshot.resolve_persisted(7, "collision-cloud"),
        "collision-cloud",
        "an existing canonical receipt is not an external alias"
    );
    assert_eq!(
        snapshot.read_target(7, "collision-cloud"),
        Some(("collision-cloud".into(), true))
    );
    assert_eq!(
        snapshot.read_target(7, "app-record-9"),
        Some(("app-record-9".into(), false))
    );
    assert_eq!(
        snapshot.resolve_persisted(7, "cloud-runtime"),
        "collision-cloud",
        "legacy Runtime aliases still converge"
    );
    assert_eq!(
        snapshot.resolve_persisted(8, "collision-cloud"),
        "collision-cloud",
        "persisted identities stay owner scoped"
    );
    let cached = snapshot.identities.len();
    assert_eq!(snapshot.resolve(7, " unknown "), "unknown");
    assert_eq!(snapshot.resolve(7, "shared"), "app-record-1");
    assert_eq!(
        snapshot.identities.len(),
        cached,
        "unknown aliases are cached too"
    );
}

#[test]
fn account_binding_checks_use_the_same_owned_route_precedence_as_dispatch() {
    let devices = vec![
        device(1, "app", "app", "shared"),
        device(2, "local", "local", "shared"),
        device(3, "app-a", "app", "ambiguous"),
        device(4, "app-b", "app", "ambiguous"),
        device(5, "cloud", "cloud", "shared"),
    ];
    for binding in [
        " app-record-1 ",
        "app-record-2",
        "app-record-999",
        "local",
        "shared",
        "ambiguous",
        " unknown ",
        "",
    ] {
        assert_eq!(
            binding_routes(&devices, &BTreeSet::from([binding]))
                .and_then(|mut routes| routes.remove(binding)),
            crate::resolve_device_for_binding(&devices, binding.trim())
                .map(device_connection_route_id),
            "binding {binding}"
        );
    }
}

#[tokio::test]
async fn loaded_canonical_cloud_status_is_not_reclassified_by_another_runtime_alias() {
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};
    let fixture = MysqlRows::start_results(|_| {
        let row = |id, name: &str, kind: &str, runtime: &str| {
            vec![
                ("kinds_user_id", Cell::I64(7)),
                ("kinds_id", Cell::I64(id)),
                ("kinds_name", Cell::Text(name.to_owned())),
                (
                    "kinds_json",
                    Cell::Text(json!({"spec":{"deviceType":kind,"deviceId":runtime}}).to_string()),
                ),
            ]
        };
        let cloud = row(1, "cloud-name", "cloud", "cloud-runtime");
        (
            cloud.clone(),
            vec![cloud, row(2, "local-name", "local", "cloud-name")],
        )
    })
    .await;
    let mut snapshot = DeviceIdentitySnapshot::load(&fixture.mysql, vec![(7, "cloud-name".into())])
        .await
        .unwrap();
    assert_eq!(
        snapshot.read_target(7, "cloud-name"),
        Some(("cloud-name".into(), true))
    );
    assert_eq!(
        snapshot.read_target(7, "cloud-runtime"),
        Some(("cloud-name".into(), true))
    );
    assert_eq!(
        snapshot.read_target(7, "local-name"),
        Some(("local-name".into(), false))
    );
    assert_eq!(fixture.queries().len(), 1);
}

#[tokio::test]
async fn indexed_shared_snapshot_matches_alias_rules_with_one_device_query() {
    let devices_by_user = HashMap::from([
        (
            7,
            vec![
                device(1, "app", "app", "shared"),
                device(2, "local", "local", "shared"),
                device(3, "app-a", "app", "ambiguous"),
                device(4, "app-b", "app", "ambiguous"),
                device(5, "local-name", "local", "local-alias"),
                device(6, "cloud-name", "cloud", "cloud-alias"),
                device(7, "remote-name", "remote", "remote-alias"),
            ],
        ),
        (8, vec![device(11, "app", "app", "shared")]),
    ]);
    let indexed = DeviceIdentitySnapshot::from_devices_by_user(devices_by_user);
    for (owner, submitted, canonical) in [
        (7, "shared", "app-record-1"),
        (8, "shared", "app-record-11"),
        (9, "shared", "shared"),
        (7, " ambiguous ", "ambiguous"),
        (7, "local-alias", "local-name"),
        (7, "cloud-alias", "cloud-name"),
        (7, "remote-alias", "remote-name"),
        (7, "app-record-1", "app-record-1"),
        (7, "app-record-001", "app-record-1"),
        (7, "app-record-5", "app-record-5"),
        (7, " unknown ", "unknown"),
        (7, "", ""),
        (7, "   ", ""),
    ] {
        assert_eq!(indexed.resolve_shared(owner, submitted), canonical);
    }

    let capture = wegent_backend_test_support::KindQueryCapture::default();
    let mut session = &capture;
    let loaded = DeviceIdentitySnapshot::load_for_user_on(&mut session, 7)
        .await
        .unwrap();
    assert_eq!(loaded.device_count(), 0);
    let queries = capture.queries();
    assert_eq!(queries.len(), 1);
    assert!(queries[0].sql.contains("kinds.kind = 'Device'"));
    assert_eq!(queries[0].first_integer, Some(7));
}

#[test]
fn runtime_routes_only_return_unambiguous_owned_identities() {
    let devices = [
        device(1, "app", "app", "shared"),
        device(2, "local", "local", "shared"),
        device(3, "app-a", "app", "ambiguous"),
        device(4, "app-b", "app", "ambiguous"),
        device(5, "cloud", "cloud", "cloud-route"),
        device(6, "app-record-2", "local", "other"),
    ];
    let ids = [
        "shared",
        " app-record-001 ",
        "ambiguous",
        "app-record-2",
        "missing",
        "cloud",
    ];
    let routes = runtime_routes(&devices, ids.map(String::from).into());
    assert_eq!(routes.len(), 3);
    assert_eq!(routes["shared"].logical_device_id, "app-record-1");
    assert_eq!(routes[" app-record-001 "], routes["shared"]);
    assert_eq!(routes["cloud"].runtime_device_id, "cloud-route");
}

#[tokio::test]
async fn runtime_routes_read_once_for_an_entire_record_batch() {
    for count in [1, 100] {
        let capture = wegent_backend_test_support::KindQueryCapture::default();
        let ids = (1..=count).map(|id| format!("app-record-{id}")).collect();
        assert!(
            owned_runtime_routes(&capture, 7, ids)
                .await
                .unwrap()
                .is_empty()
        );
        let queries = capture.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].first_integer, Some(7));
        assert!(queries[0].sql.contains("kinds.id IN"));
    }
}
