// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

pub const BASE_PATH: &str = "/v1/harness-router/";
pub const TURN_TOKEN_PREFIX: &str = "task-";

/// Scoped harness turns use a UUID. Codex route tokens use 24 random bytes.
pub fn is_turn_token(token: &str) -> bool {
    token.strip_prefix(TURN_TOKEN_PREFIX).is_some_and(|suffix| {
        suffix.len() == 32 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
    })
}
