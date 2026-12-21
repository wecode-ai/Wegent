// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

#[test]
fn decision_routes_are_registered_in_the_application() {
    // Inspect emitted registrations from the collection used by Application.
    let methods: Vec<_> = wegent_model_decisions::registered_routes()
        .into_iter()
        .filter_map(|(path, methods)| (path == "/api/models/decisions").then_some(methods))
        .collect();
    assert_eq!(methods.len(), 2);
    assert_eq!(
        methods.into_iter().fold(0, |all, method| all | method),
        2 | 32
    );
}
