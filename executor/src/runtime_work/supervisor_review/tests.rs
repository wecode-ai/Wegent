// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use serde_json::json;

use super::{
    diff_collector::{collect_bounded_diff, resolve_head_commit_oid, validate_git_ref_or_range},
    mcp_tools::execute_tool,
    sandbox::{is_sensitive_path, resolve_workspace_path},
    ReviewReadOnlySession, ReviewTargets, DEEP_MAX_TOOL_CALLS, FAST_DIFF_BUDGET_BYTES,
};

#[test]
fn sandbox_blocks_sensitive_files_path_traversal_and_symlink_escapes() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    let outside = dir.path().join("outside");
    fs::create_dir_all(&workspace).unwrap();
    fs::create_dir_all(&outside).unwrap();

    fs::write(workspace.join("main.rs"), "fn main() {}\n").unwrap();
    fs::write(workspace.join(".env"), "API_KEY=secret\n").unwrap();
    fs::write(workspace.join(".env.production"), "TOKEN=secret\n").unwrap();
    fs::write(workspace.join("id_rsa"), "PRIVATE KEY\n").unwrap();
    fs::write(workspace.join("cert.pem"), "CERT\n").unwrap();
    fs::write(workspace.join("db_credentials.json"), "{}").unwrap();
    fs::write(outside.join("secret.txt"), "outside-secret").unwrap();

    // Allowed normal workspace file succeeds.
    let (_, display) = resolve_workspace_path(&workspace, &[], "main.rs", false).unwrap();
    assert_eq!(display, "main.rs");

    // Traversal outside workspace is rejected.
    assert!(resolve_workspace_path(&workspace, &[], "../outside/secret.txt", false).is_err());

    // Sensitive files and directories are rejected.
    fs::create_dir_all(workspace.join("secrets")).unwrap();
    fs::write(workspace.join("secrets/prod.json"), "{}").unwrap();
    for denied in [
        ".env",
        ".env.production",
        "id_rsa",
        "cert.pem",
        "db_credentials.json",
        "secrets/prod.json",
    ] {
        assert!(
            resolve_workspace_path(&workspace, &[], denied, false).is_err(),
            "expected {denied} to be blocked"
        );
        assert!(is_sensitive_path(std::path::Path::new(denied)));
    }

    // Symlink escaping workspace AND symlink pointing to .env are both rejected.
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(
            outside.join("secret.txt"),
            workspace.join("escape_link.txt"),
        )
        .unwrap();
        std::os::unix::fs::symlink(workspace.join(".env"), workspace.join("innocent.txt")).unwrap();
        assert!(resolve_workspace_path(&workspace, &[], "escape_link.txt", false).is_err());
        assert!(resolve_workspace_path(&workspace, &[], "innocent.txt", false).is_err());
    }
}

#[test]
fn diff_collector_covers_clean_after_commit_excludes_untracked_and_caps_budget() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };

    run_git(&["init", "-q"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test User"]);

    fs::write(repo.join("app.rs"), "fn alpha() {}\n").unwrap();
    run_git(&["add", "app.rs"]);
    run_git(&["commit", "-q", "-m", "initial"]);
    let baseline = resolve_head_commit_oid(repo).unwrap();

    // Commit a new change so working tree is completely clean afterward.
    let big_body = "let x = \"0123456789abcdef\";\n".repeat(600);
    fs::write(
        repo.join("app.rs"),
        format!("fn alpha() {{\n{big_body}}}\n"),
    )
    .unwrap();
    run_git(&["add", "app.rs"]);
    run_git(&["commit", "-q", "-m", "update app"]);

    // Add untracked sensitive + normal files; default must exclude BOTH.
    fs::write(repo.join(".env"), "SECRET=super-secret-value\n").unwrap();
    fs::write(
        repo.join("untracked_notes.txt"),
        "untracked-should-not-leak\n",
    )
    .unwrap();

    let snap = collect_bounded_diff(
        repo,
        Some(&baseline),
        &ReviewTargets::default(),
        FAST_DIFF_BUDGET_BYTES,
    )
    .unwrap();
    for (range, valid) in [("HEAD..HEAD", true), ("HEAD~987654..HEAD", false)] {
        let result = collect_bounded_diff(
            repo,
            None,
            &ReviewTargets {
                commit_range: Some(range.into()),
                ..Default::default()
            },
            FAST_DIFF_BUDGET_BYTES,
        );
        if valid {
            assert!(result.unwrap().diff.is_empty());
        } else {
            assert!(result.unwrap_err().contains("Git review failed"));
        }
    }
    assert_eq!(snap.strategy, "baseline_commits_and_working_tree");
    assert!(snap.changed_files.iter().any(|f| f == "app.rs"));
    assert!(!snap.diff.contains("super-secret-value"));
    assert!(!snap.diff.contains("untracked-should-not-leak"));
    assert!(snap.diff.len() <= FAST_DIFF_BUDGET_BYTES);
    assert!(snap.truncated);

    let mut targets = ReviewTargets {
        file_paths: vec!["a[p]p.rs".into(), "untracked_[n]otes.txt".into()],
        include_untracked: true,
        ..Default::default()
    };
    let literal =
        collect_bounded_diff(repo, Some(&baseline), &targets, FAST_DIFF_BUDGET_BYTES).unwrap();
    assert!(literal.changed_files.is_empty());
    assert!(literal.diff.is_empty());
    fs::write(repo.join("untracked_[n]otes.txt"), "literal".repeat(1200)).unwrap();
    targets.file_paths.remove(0);
    let literal = collect_bounded_diff(repo, None, &targets, FAST_DIFF_BUDGET_BYTES).unwrap();
    assert_eq!(literal.changed_files, targets.file_paths);
    assert!(literal.diff.contains("literalliteral"));
    assert!(literal.truncated);

    let session = ReviewReadOnlySession::new(
        repo.to_owned(),
        Vec::new(),
        None,
        ReviewTargets::default(),
        Arc::new(|| Ok(())),
    );
    fs::write(repo.join(".gitignore"), "ignored.txt\n").unwrap();
    fs::write(repo.join("ignored.txt"), "untracked-should-not-leak").unwrap();
    for path in ["ignored.txt", "untracked_notes.txt"] {
        assert!(execute_tool(&session, "read_file", &json!({"path":path})).is_err());
    }
    let listing = execute_tool(&session, "list_files", &json!({})).unwrap();
    assert!(listing.to_string().contains("app.rs"));
    assert!(!listing.to_string().contains("untracked_notes.txt"));
    assert!(!listing.to_string().contains("ignored.txt"));
    let search = execute_tool(
        &session,
        "search_code",
        &json!({"query":"untracked-should-not-leak"}),
    )
    .unwrap();
    assert_eq!(search["matches"], json!([]));
    let read = execute_tool(&session, "read_file", &json!({"path":"app.rs","endLine":1})).unwrap();
    assert!(read["content"].as_str().unwrap().contains("alpha"));

    assert!(execute_tool(
        &session,
        "read_diff",
        &json!({"commitRange":"HEAD~987654..HEAD"})
    )
    .is_err());
    assert!(session.is_aborted());
    for args in [
        json!({"commitRange":true}),
        json!({"path":"/invalid"}),
        json!({"commitRange":"--invalid"}),
    ] {
        let session = ReviewReadOnlySession::new(
            repo.to_owned(),
            Vec::new(),
            None,
            ReviewTargets::default(),
            Arc::new(|| Ok(())),
        );
        assert!(execute_tool(&session, "read_diff", &args).is_err());
        assert!(session.is_aborted());
    }
    assert!(ReviewTargets::from_value(Some(
        &json!({"filePaths":["/invalid"],"commitRange":"HEAD~987654..HEAD"})
    ))
    .is_err());

    // Git flag injection AND tree-ish `:` path-scoping (`HEAD:secrets`) are both rejected.
    assert!(validate_git_ref_or_range("--output=/tmp/pwn").is_err());
    assert!(validate_git_ref_or_range("HEAD..--exec=sh").is_err());
    assert!(validate_git_ref_or_range("HEAD:secrets").is_err());
    assert!(
        validate_git_ref_or_range("4b825dc642cb6eb9a060e54bf8d69288fbee4904..HEAD:secrets")
            .is_err()
    );
    assert!(super::sandbox::validate_relative_diff_path(":(top)secrets/prod.json").is_err());
    assert!(super::sandbox::validate_relative_diff_path(":(glob)*").is_err());

    // Tracked non-ASCII sensitive file (`配置/.env`) is redacted even with custom git config,
    // and requesting ONLY sensitive `filePaths` returns empty (never dumps full repo).
    fs::create_dir_all(repo.join("配置")).unwrap();
    fs::write(repo.join("配置/.env"), "NON_ASCII_SECRET=leaked-value\n").unwrap();
    run_git(&["add", "-f", "配置/.env"]);
    let snap_sensitive = collect_bounded_diff(
        repo,
        None,
        &ReviewTargets::default(),
        FAST_DIFF_BUDGET_BYTES,
    )
    .unwrap();
    assert!(!snap_sensitive.diff.contains("leaked-value"));
    assert!(snap_sensitive.omitted_sensitive_files >= 1);

    let only_denied = collect_bounded_diff(
        repo,
        Some(&baseline),
        &ReviewTargets {
            file_paths: vec![".env".to_owned(), "配置/.env".to_owned()],
            ..Default::default()
        },
        FAST_DIFF_BUDGET_BYTES,
    )
    .unwrap();
    assert_eq!(only_denied.strategy, "filtered_empty");
    assert!(only_denied.diff.is_empty());
    assert!(only_denied.changed_files.is_empty());

    // Unparseable, custom-prefix, and ambiguous `" b/"` rename headers fail closed.
    assert!(super::diff_collector::parse_diff_git_header("diff --git i/.env w/.env").is_none());
    assert!(super::diff_collector::parse_diff_git_header("diff --git .env .env").is_none());
    assert!(
        super::diff_collector::parse_diff_git_header("diff --git a/dir b/.env b/safe.txt")
            .is_none()
    );
    assert_eq!(
        super::diff_collector::parse_diff_git_header("diff --git a/x b/y.txt b/x b/y.txt"),
        Some(("x b/y.txt".to_owned(), "x b/y.txt".to_owned()))
    );
}

#[test]
fn mcp_tools_enforce_clause2_live_abort_and_cumulative_call_budget() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("doc.md"), "line1\nline2\nneedle here\n").unwrap();
    fs::write(dir.path().join(".env"), "KEY=123\n").unwrap();

    let live_ok = Arc::new(AtomicBool::new(true));
    let live_flag = Arc::clone(&live_ok);
    let session = ReviewReadOnlySession::new(
        dir.path().to_path_buf(),
        Vec::new(),
        None,
        ReviewTargets::default(),
        Arc::new(move || {
            if live_flag.load(Ordering::Acquire) {
                Ok(())
            } else {
                Err("model switched mid-flight".to_owned())
            }
        }),
    );

    // 1. list_files hides .env
    let listed = execute_tool(&session, "list_files", &json!({})).unwrap();
    let entries = listed["entries"].as_array().unwrap();
    assert!(entries.iter().any(|e| e["path"] == "doc.md"));
    assert!(!entries.iter().any(|e| e["path"] == ".env"));

    // 2. search_code finds needle and ignores .env
    let found = execute_tool(&session, "search_code", &json!({ "query": "needle" })).unwrap();
    assert_eq!(found["matches"].as_array().unwrap().len(), 1);

    // 3. Clause #2 live abort: flip flag -> next tool call fails closed immediately
    live_ok.store(false, Ordering::Release);
    let err = execute_tool(&session, "read_file", &json!({ "path": "doc.md" })).unwrap_err();
    assert!(err.contains("model switched mid-flight"));

    // 4. Fresh session enforces 24-call cumulative cap gracefully
    let session2 = ReviewReadOnlySession::new(
        dir.path().to_path_buf(),
        Vec::new(),
        None,
        ReviewTargets::default(),
        Arc::new(|| Ok(())),
    );
    for _ in 0..DEEP_MAX_TOOL_CALLS {
        let res = execute_tool(&session2, "read_file", &json!({ "path": "doc.md" })).unwrap();
        assert!(res.get("budgetExhausted").is_none());
    }
    let capped = execute_tool(&session2, "read_file", &json!({ "path": "doc.md" })).unwrap();
    assert_eq!(capped["budgetExhausted"], json!(true));
}

#[test]
fn sandbox_allows_absolute_path_under_ancestor_named_target_and_diff_uses_relative_paths() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("target").join("repo");
    let sub = repo.join("packages").join("app");
    fs::create_dir_all(sub.join("src")).unwrap();

    let run_git = |cwd: &std::path::Path, args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run_git(&repo, &["init", "-q"]);
    run_git(&repo, &["config", "user.email", "test@example.com"]);
    run_git(&repo, &["config", "user.name", "Test User"]);

    fs::write(sub.join("src/main.rs"), "fn main() {}\n").unwrap();
    fs::write(sub.join("src/deleted.rs"), "fn obsolete() {}\n").unwrap();
    fs::write(sub.join(".env"), "SECRET=1\n").unwrap();
    run_git(
        &repo,
        &[
            "add",
            "packages/app/src/main.rs",
            "packages/app/src/deleted.rs",
        ],
    );
    run_git(&repo, &["commit", "-q", "-m", "init"]);

    // Absolute path whose host ancestor contains `target` must still resolve inside workspace,
    // while workspace-internal `.env` remains denied.
    let abs_main = sub.join("src/main.rs");
    let (_, display) =
        resolve_workspace_path(&sub, &[], abs_main.to_str().unwrap(), false).unwrap();
    assert_eq!(display, "src/main.rs");
    assert!(resolve_workspace_path(&sub, &[], sub.join(".env").to_str().unwrap(), false).is_err());

    // Modify one file (with a 128 KiB minified line) and delete another inside subdirectory workspace.
    let giant_line = format!("const DATA = \"{}\";\n", "a".repeat(128 * 1024));
    fs::write(sub.join("src/main.rs"), giant_line).unwrap();
    fs::remove_file(sub.join("src/deleted.rs")).unwrap();

    let snap = collect_bounded_diff(
        &sub,
        None,
        &ReviewTargets::default(),
        FAST_DIFF_BUDGET_BYTES,
    )
    .unwrap();
    assert!(
        snap.changed_files.iter().any(|f| f == "src/main.rs"),
        "expected workspace-relative src/main.rs in {:?}",
        snap.changed_files
    );
    assert!(
        snap.changed_files
            .iter()
            .all(|f| !f.starts_with("packages/")),
        "git diff --relative should strip ancestor prefix: {:?}",
        snap.changed_files
    );
    assert!(snap.diff.len() <= FAST_DIFF_BUDGET_BYTES);

    // Deleted file diff works via read_diff path filter even though the file no longer exists.
    let session = ReviewReadOnlySession::new(
        sub.clone(),
        Vec::new(),
        None,
        ReviewTargets::default(),
        Arc::new(|| Ok(())),
    );
    let deleted_diff =
        execute_tool(&session, "read_diff", &json!({ "path": "src/deleted.rs" })).unwrap();
    assert!(
        deleted_diff["changedFiles"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "src/deleted.rs"),
        "expected deleted file diff: {deleted_diff}"
    );
}

#[test]
fn review_readonly_http_endpoint_enforces_auth_parallel_budget_and_revocation() {
    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = [
        "WEGENT_EXECUTOR_HOME",
        "WEGENT_CAPABILITIES_HOME",
        "WEGENT_WORKBENCH_HOME",
    ]
    .map(|key| crate::test_env::ScalarEnv::set(key, home.path().to_str().unwrap()));
    let dir = tempfile::tempdir().unwrap();
    // Create a ~10 KiB file so concurrent calls exercise the 24 KiB cumulative cap.
    let body = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n".repeat(160);
    fs::write(dir.path().join("big.txt"), &body).unwrap();
    // Also create a quote-heavy file that expands ~2x under JSON encoding.
    fs::write(dir.path().join("quotes.txt"), "\"\\\n".repeat(6000)).unwrap();

    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            crate::task_runtime::mcp_http::ensure_space_mcp_http_endpoint()
                .await
                .unwrap();
            let mut raw_session = ReviewReadOnlySession::new(
                dir.path().to_path_buf(),
                Vec::new(),
                None,
                ReviewTargets::default(),
                Arc::new(|| Ok(())),
            );
            raw_session.max_cumulative_bytes = 24 * 1024;
            let session = Arc::new(raw_session);
            let (guard, cfg) = crate::task_runtime::mcp_http::register_review_readonly_session(
                Arc::clone(&session),
            )
            .unwrap();
            let bearer = guard.bearer_token();
            let client = reqwest::Client::new();

            // 1. Missing/wrong bearer token returns 401 Unauthorized.
            let unauth = client
                .post(&cfg.url)
                .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}))
                .send()
                .await
                .unwrap();
            assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

            // 2. Authorized initialize + tools/list returns ONLY the 4 read-only tools.
            let init_resp: serde_json::Value = client
                .post(&cfg.url)
                .header("Authorization", format!("Bearer {bearer}"))
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": { "protocolVersion": "2025-03-26" }
                }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(
                init_resp["result"]["serverInfo"]["name"],
                super::REVIEW_READONLY_MCP_SERVER
            );

            let list_resp: serde_json::Value = client
                .post(&cfg.url)
                .header("Authorization", format!("Bearer {bearer}"))
                .json(&json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let tool_names: Vec<&str> = list_resp["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|t| t["name"].as_str())
                .collect();
            assert_eq!(tool_names, super::REVIEW_READONLY_TOOLS);

            // 3. Concurrent tools/call burst cannot exceed cumulative 24 KiB budget.
            let mut handles = Vec::new();
            for i in 0..6 {
                let c = client.clone();
                let url = cfg.url.clone();
                let auth = format!("Bearer {bearer}");
                handles.push(tokio::spawn(async move {
                    c.post(&url)
                        .header("Authorization", auth)
                        .json(&json!({
                            "jsonrpc": "2.0",
                            "id": 10 + i,
                            "method": "tools/call",
                            "params": {
                                "name": "read_file",
                                "arguments": { "path": "big.txt", "startLine": 1, "endLine": 160 }
                            }
                        }))
                        .send()
                        .await
                        .unwrap()
                        .json::<serde_json::Value>()
                        .await
                        .unwrap()
                }));
            }
            let mut saw_exhausted = false;
            for h in handles {
                let resp = h.await.unwrap();
                let text = resp["result"]["content"][0]["text"].as_str().unwrap_or("");
                if text.contains("budgetExhausted") {
                    saw_exhausted = true;
                }
            }
            assert!(
                saw_exhausted,
                "expected budgetExhausted under parallel burst"
            );
            assert!(
                session.bytes_used() <= session.max_cumulative_bytes,
                "pessimistic byte reservation violated: {} > {}",
                session.bytes_used(),
                session.max_cumulative_bytes
            );

            // 4. Dropping guard immediately revokes token and aborts session.
            drop(guard);
            assert!(session.is_aborted());
            let after_drop = client
                .post(&cfg.url)
                .header("Authorization", format!("Bearer {bearer}"))
                .json(&json!({"jsonrpc": "2.0", "id": 99, "method": "tools/list"}))
                .send()
                .await
                .unwrap();
            assert_eq!(after_drop.status(), reqwest::StatusCode::UNAUTHORIZED);
        });

    // 5. Quote-heavy content cannot overshoot cumulative byte budget after JSON encoding.
    let mut strict = ReviewReadOnlySession::new(
        dir.path().to_path_buf(),
        Vec::new(),
        None,
        ReviewTargets::default(),
        Arc::new(|| Ok(())),
    );
    strict.max_cumulative_bytes = 2048;
    let encoded = super::mcp_tools::execute_tool_json(
        &strict,
        "read_file",
        &json!({ "path": "quotes.txt", "startLine": 1, "endLine": 200 }),
    )
    .unwrap();
    assert!(encoded.len() <= 2048);
    assert!(strict.bytes_used() <= strict.max_cumulative_bytes);
}

#[test]
fn claude_settings_fallback_builds_v1_messages_request_url() {
    let _lock = crate::test_env::lock();
    let claude_home = tempfile::tempdir().unwrap();
    let _home_env =
        crate::test_env::ScalarEnv::set("WEGENT_CLAUDE_HOME", claude_home.path().to_str().unwrap());

    for (base_url, expected) in [
        (
            "https://api.anthropic.com",
            "https://api.anthropic.com/v1/messages",
        ),
        (
            "https://proxy.example.com/",
            "https://proxy.example.com/v1/messages",
        ),
        (
            "https://proxy.example.com/v1",
            "https://proxy.example.com/v1/messages",
        ),
        (
            "https://proxy.example.com/v1/messages",
            "https://proxy.example.com/v1/messages",
        ),
    ] {
        fs::write(
            claude_home.path().join("settings.json"),
            json!({
                "env": {
                    "ANTHROPIC_BASE_URL": base_url,
                    "ANTHROPIC_AUTH_TOKEN": "test-token",
                    "ANTHROPIC_MODEL": "claude-sonnet-4-6"
                }
            })
            .to_string(),
        )
        .unwrap();
        let upstream = super::runner::resolve_claude_supervisor_upstream(&json!({
            "wework_model_kind": "claude-code",
            "model_id": "claude-sonnet-4-6"
        }))
        .unwrap()
        .expect("expected resolved upstream");
        assert_eq!(upstream.resolved_request_url(), expected);
    }
}
