// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
#[test]
fn commands_and_upgrade_have_registered_handlers() {
    let registered = wegent_devices::registered_routes();
    // Method bits: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const POST: u16 = 1 << 5;
    for endpoint in ["commands", "upgrade"] {
        let path = format!("/api/devices/:device_id/{endpoint}");
        assert!(
            registered
                .iter()
                .any(|(route, methods)| *route == path && methods & POST != 0),
            "POST {path} must be registered by the device router"
        );
    }
}
