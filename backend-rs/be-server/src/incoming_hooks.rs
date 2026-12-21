// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

#[cfg(test)]
mod tests {
    #[test]
    fn route_is_registered() {
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const POST: u16 = 1 << 5;
        let registered = wegent_project_scheduler::registered_routes()
            .into_iter()
            .any(|(path, methods)| path == "/api/v1/incoming-hooks/:token" && methods & POST != 0);
        assert!(
            registered,
            "POST /api/v1/incoming-hooks/:token must be registered"
        );
    }
}
