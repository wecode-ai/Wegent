// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

#[test]
fn git_repositories_stay_on_python_with_registered_handler() {
    const PATH: &str = "/api/git/repositories";
    assert_deferred_and_registered_once(PATH);
}

#[test]
fn git_branches_stay_on_python_with_registered_handler() {
    const PATH: &str = "/api/git/repositories/branches";
    assert_deferred_and_registered_once(PATH);
}

fn assert_deferred_and_registered_once(path: &str) {
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::hybrid::load_routes_config(&file).unwrap();
    assert!(
        !config
            .routes
            .iter()
            .any(|rule| rule.path == path && rule.methods.iter().any(|method| method == "GET")),
        "GET {path} must stay on Python"
    );
    let table = crate::RouteTable::compile(config).unwrap();
    assert!(
        !table.matches(&http::Method::GET, path),
        "GET {path} must stay on Python"
    );
    assert!(!table.matches(&http::Method::POST, path));

    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    let registered: Vec<&str> = wegent_git_repositories::registered_routes()
        .into_iter()
        .filter(|(registered, methods)| *registered == path && methods & GET != 0)
        .map(|(registered, _)| registered)
        .collect();
    assert_eq!(
        registered,
        [path],
        "the deferred route needs exactly one registered handler"
    );
}
