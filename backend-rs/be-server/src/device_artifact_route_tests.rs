// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

#[test]
fn api_routes_are_registered() {
    let routes = wegent_device_artifacts::registered_routes();
    for (path, bit) in [
        ("/api/tasks/:task_id/remote-workspace/artifacts", 1 << 5),
        (
            "/api/tasks/:task_id/remote-workspace/artifacts/:context_id/file",
            1 << 1,
        ),
    ] {
        assert!(
            routes
                .iter()
                .any(|(registered_path, methods)| *registered_path == path && methods & bit != 0)
        );
    }
    assert!(
        !std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../backend/app/api/endpoints/adapter/tasks.py")
            .exists()
    );
}
