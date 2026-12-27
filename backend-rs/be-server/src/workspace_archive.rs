// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bind the active deployment's workspace-archive services for background cleanup.

pub async fn archive_task_workspace(
    task_store: &std::sync::Arc<dyn crate::task_store::TaskStore>,
    attachment_http: &brz_http::Client,
    executor_manager: &crate::executor_manager::ExecutorManager,
    task_id: i64,
    owner_id: i64,
    executor: &str,
    namespace: &str,
) -> anyhow::Result<()> {
    wegent_workspace_archive::archive(
        attachment_http,
        executor_manager,
        task_store.as_ref(),
        task_id,
        owner_id,
        executor,
        namespace,
    )
    .await
}

#[cfg(test)]
mod tests {
    #[test]
    fn registered_sandbox_handlers() {
        const ARCHIVE: &str = "/api/internal/workspace-archives/:task_id/archive-sandbox";
        const RESTORE: &str = "/api/internal/workspace-archives/:task_id/restore-sandbox";
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const POST: u16 = 1 << 5;

        for pattern in [
            ARCHIVE,
            RESTORE,
            "/api/internal/workspace-archives/:task_id/archive",
        ] {
            let registered = wegent_workspace_archive::registered_routes()
                .into_iter()
                .any(|(path, methods)| path == pattern && methods & POST != 0);
            assert!(
                registered,
                "POST {pattern} must be registered by the router"
            );
        }
    }
}
