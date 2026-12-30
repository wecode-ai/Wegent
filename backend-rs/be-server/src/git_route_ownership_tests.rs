// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

#[test]
fn git_repositories_have_registered_handler() {
    const PATH: &str = "/api/git/repositories";
    assert_registered_once(PATH, GET);
}

#[test]
fn git_branches_have_registered_handler() {
    const PATH: &str = "/api/git/repositories/branches";
    assert_registered_once(PATH, GET);
}

// Method bits: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
const GET: u16 = 1 << 1;
const POST: u16 = 1 << 5;

#[test]
fn git_repository_refresh_has_registered_handler() {
    assert_registered_once("/api/git/repositories/refresh", POST);
}

fn assert_registered_once(path: &str, method: u16) {
    let registered: Vec<&str> = wegent_git_repositories::registered_routes()
        .into_iter()
        .filter(|(registered, methods)| *registered == path && methods & method != 0)
        .map(|(registered, _)| registered)
        .collect();
    assert_eq!(
        registered,
        [path],
        "the deferred route needs exactly one registered handler"
    );
}
