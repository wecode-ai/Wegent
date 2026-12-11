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
                ],
            ),
            (8, vec![device(11, "app", "app", "shared")]),
        ]),
        ..Default::default()
    };
    for (owner, submitted, canonical) in [
        (7, "shared", "app-record-1"),
        (8, "shared", "app-record-11"),
        (9, "shared", "shared"),
        (7, " ambiguous ", "ambiguous"),
        (7, "local-alias", "local-name"),
        (7, "cloud-alias", "cloud-name"),
        (7, "remote-alias", "remote-name"),
        (7, "app-record-1", "app-record-1"),
        (7, "app-record-11", "app-record-11"),
        (7, "app-record-5", "app-record-5"),
        (7, " unknown ", "unknown"),
        (7, "", ""),
        (7, "   ", ""),
    ] {
        assert_eq!(snapshot.resolve(owner, submitted), canonical);
    }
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
