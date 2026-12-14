// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bind the active deployment's workspace-archive services for background cleanup.
use crate::AppState;

pub async fn archive_task_workspace(
    state: &AppState,
    task_id: i64,
    owner_id: i64,
    executor: &str,
    namespace: &str,
) -> anyhow::Result<()> {
    wegent_workspace_archive::archive(
        &state.attachment_http,
        &state.executor_manager,
        state.task_store.as_ref(),
        task_id,
        owner_id,
        executor,
        namespace,
    )
    .await
}

#[cfg(test)]
mod tests {
    /// The cutover is real only when the route table selects the pattern the
    /// handler registers. `config/routes.toml` lists
    /// `/api/internal/workspace-archives/:task_id/archive-sandbox` and
    /// `/api/internal/workspace-archives/:task_id/restore-sandbox`, and the
    /// template must not answer the sibling `/archive` method.
    #[test]
    fn route_table_selects_the_registered_sandbox_handlers() {
        const ARCHIVE: &str = "/api/internal/workspace-archives/:task_id/archive-sandbox";
        const RESTORE: &str = "/api/internal/workspace-archives/:task_id/restore-sandbox";
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const POST: u16 = 1 << 5;

        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let config = crate::hybrid::load_routes_config(&path).expect("routes file loads");
        let table = crate::RouteTable::compile(config).expect("routes compile");

        for (pattern, uri) in [
            (
                ARCHIVE,
                "/api/internal/workspace-archives/913144407018301/archive-sandbox",
            ),
            (
                RESTORE,
                "/api/internal/workspace-archives/913144407018301/restore-sandbox",
            ),
        ] {
            assert!(table.matches(&http::Method::POST, uri), "POST {uri}");
            let registered = wegent_workspace_archive::registered_routes()
                .into_iter()
                .any(|(path, methods)| path == pattern && methods & POST != 0);
            assert!(
                registered,
                "POST {pattern} must be registered by the router"
            );
        }
        assert!(!table.matches(
            &http::Method::POST,
            "/api/internal/workspace-archives/913144407018301/archive"
        ));
    }
}
