// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Gateway cutover contract for the registered cancellation route.

#[test]
fn handler_is_registered() {
    const PATH: &str = "/api/tasks/:task_id/cancel";

    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const POST: u16 = 1 << 5;
    let registered = wegent_task_mutations::registered_routes()
        .into_iter()
        .any(|(path, methods)| path == PATH && methods & POST != 0);
    assert!(registered, "POST {PATH} must be registered by the router");
}
