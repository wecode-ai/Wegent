// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Submitter publication routes owned by the plugin catalog.

const PATH: &str = "/api/plugins/publication-requests";
const ARTIFACT: &str = "/api/plugins/publication-requests/:request_id/revisions/:revision/artifact";
const COMPLETE: &str = "/api/plugins/publication-requests/:request_id/revisions/:revision/complete";

#[test]
fn publication_routes_select_one_rust_handler_per_method() {
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    let routes = wegent_plugin_catalog::registered_routes();
    for (path, method) in [
        (PATH, 1 << 1),
        (PATH, 1 << 5),
        (ARTIFACT, 1 << 6),
        (COMPLETE, 1 << 5),
    ] {
        assert_eq!(
            routes
                .iter()
                .filter(|(p, m)| *p == path && m & method != 0)
                .count(),
            1,
            "{path}"
        );
    }
}

#[test]
fn submitter_cutover_matches_only_selected_operations() {
    use http::Method;
    let table = crate::app_test_support::cutover_route_table(&[
        (PATH, &["GET", "POST"]),
        (ARTIFACT, &["PUT"]),
        (COMPLETE, &["POST"]),
    ]);
    let revision = format!("{PATH}/41/revisions/1");
    assert!(table.matches(&Method::GET, PATH));
    assert!(table.matches(&Method::POST, PATH));
    assert!(table.matches(&Method::PUT, &format!("{revision}/artifact")));
    assert!(table.matches(&Method::POST, &format!("{revision}/complete")));
    assert!(!table.matches(&Method::POST, &format!("{PATH}/41/revisions")));
    assert!(!table.matches(&Method::GET, &format!("{PATH}/41")));
    assert!(!table.matches(&Method::GET, "/api/admin/plugins/publication-requests"));
}
