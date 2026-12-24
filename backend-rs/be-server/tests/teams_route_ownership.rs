// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Application route ownership for Teams.

#[test]
fn route_is_registered() {
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const GET: u16 = 1 << 1;
    let registered = wegent_teams::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == "/api/teams/share/info" && methods & GET != 0);
    assert!(
        registered,
        "GET /api/teams/share/info must be registered by the router"
    );
}
