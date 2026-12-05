// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{cell::Cell, future::Future};

use rusqlite::Connection;

struct RequestProfile {
    request_id: String,
    statements: Cell<usize>,
}

tokio::task_local! {
    static PROFILE: RequestProfile;
}

pub(super) fn sqlite_profile_request_id() -> String {
    PROFILE
        .try_with(|profile| profile.request_id.clone())
        .unwrap_or_default()
}

pub fn sqlite_request_profile_enabled() -> bool {
    std::env::var_os("WEWORK_PROFILE_TASK_STORE_SQLITE").is_some()
}

/// Count completed top-level statements on the local Issue store connections
/// used by this request. Callbacks from other requests use their own scope.
pub async fn profile_sqlite_request<T>(
    request_id: String,
    operation: impl Future<Output = T>,
) -> (T, usize) {
    PROFILE
        .scope(
            RequestProfile {
                request_id,
                statements: Cell::new(0),
            },
            async {
                let result = operation.await;
                (result, PROFILE.with(|profile| profile.statements.get()))
            },
        )
        .await
}

pub(super) fn attach_profile(connection: &mut Connection) {
    if sqlite_request_profile_enabled() {
        connection.profile(Some(|sql, _| {
            let statement = sql.split_whitespace().next().unwrap_or_default();
            if ["BEGIN", "COMMIT", "ROLLBACK"]
                .iter()
                .any(|verb| statement.eq_ignore_ascii_case(verb))
            {
                return;
            }
            let _ =
                PROFILE.try_with(|profile| profile.statements.set(profile.statements.get() + 1));
        }));
    }
}
