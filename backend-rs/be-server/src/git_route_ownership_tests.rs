// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

#[test]
fn git_repositories_have_registered_handler() {
    const PATH: &str = "/api/git/repositories";
    assert_registered_once(PATH);
}

#[test]
fn git_branches_have_registered_handler() {
    const PATH: &str = "/api/git/repositories/branches";
    assert_registered_once(PATH);
}

fn assert_registered_once(path: &str) {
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
