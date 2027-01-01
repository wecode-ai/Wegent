// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

pub(crate) use wegent_executor_test_support::*;

pub(crate) fn isolated_executor_home(root: &std::path::Path) -> [ScalarEnv; 2] {
    let codex = root.join("codex");
    std::fs::create_dir_all(&codex).unwrap();
    [
        ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.to_str().unwrap()),
        ScalarEnv::set("WEGENT_CODEX_HOME", codex.to_str().unwrap()),
    ]
}

pub(crate) fn run_with_executor_home(test: impl std::future::Future<Output = ()>) {
    let _lock = lock();
    let home = tempfile::tempdir().unwrap();
    let _home = isolated_executor_home(home.path());
    runtime().block_on(test);
}

/// Build an isolated runtime for synchronous tests that manage process state.
pub(crate) fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}
