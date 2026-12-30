// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
};

use serde_json::json;

use super::{
    diff_collector::{
        collect_bounded_diff, resolve_head_commit_oid, review_git, validate_git_ref_or_range,
    },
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

    // An extra project root is reachable explicitly, never as a substitute for the primary.
    fs::write(outside.join("main.rs"), "other project").unwrap();
    let session = |primary| {
        ReviewReadOnlySession::new(
            primary,
            vec![outside.clone()],
            None,
            ReviewTargets::default(),
            Arc::new(|| Ok(())),
        )
    };
    let valid = session(workspace.clone());
    let relative = json!({"path":"main.rs"});
    let absolute = json!({"path": outside.join("main.rs")});
    assert_eq!(
        execute_tool(&valid, "read_file", &relative).unwrap()["content"],
        "1: fn main() {}\n"
    );
    assert_eq!(
        execute_tool(&valid, "read_file", &absolute).unwrap()["content"],
        "1: other project\n"
    );
    let missing = session(dir.path().join("missing"));
    for (tool, args) in [
        ("read_file", relative),
        ("read_file", absolute),
        ("search_code", json!({"query":"other"})),
        ("list_files", json!({})),
        ("read_diff", json!({})),
    ] {
        assert!(execute_tool(&missing, tool, &args).is_err());
    }
    assert!(missing.is_aborted());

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
        let out = review_git(repo).args(args).output().unwrap();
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

    // Real conflicts produce a staged unmerged-path record and an unstaged combined diff.
    run_git(&["commit", "-q", "-m", "add settings"]);
    let other = resolve_head_commit_oid(repo).unwrap();
    run_git(&["checkout", "-q", "--detach", "HEAD^"]);
    fs::create_dir_all(repo.join("配置")).unwrap();
    fs::write(repo.join("配置/.env"), "other-side\n").unwrap();
    run_git(&["add", "-f", "配置/.env"]);
    run_git(&["commit", "-q", "-m", "other settings"]);
    let merge = review_git(repo)
        .args(["merge", "--no-edit", &other])
        .output()
        .unwrap();
    assert_eq!(merge.status.code(), Some(1), "{merge:?}");
    assert!(fs::read_to_string(repo.join("配置/.env"))
        .unwrap()
        .contains("<<<<<<<"));
    fs::write(repo.join("before.txt"), "staged-before\n").unwrap();
    fs::write(repo.join("配置/after.txt"), "staged-after\n").unwrap();
    run_git(&["add", "before.txt", "配置/after.txt"]);
    fs::write(repo.join("配置/after.txt"), "unstaged-after\n").unwrap();
    let conflict = collect_bounded_diff(
        repo,
        None,
        &ReviewTargets::default(),
        FAST_DIFF_BUDGET_BYTES,
    )
    .unwrap();
    assert_eq!(conflict.changed_files, ["before.txt", "配置/after.txt"]);
    for allowed in ["+staged-before", "+staged-after", "+unstaged-after"] {
        assert!(conflict.diff.contains(allowed));
    }
    for excluded in [".env", "leaked-value", "other-side"] {
        assert!(!conflict.diff.contains(excluded));
    }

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
fn git_scope_truncation_reaches_list_and_search_without_authorizing_partial_paths() {
    use std::io::{BufWriter, Write};
    use std::process::Stdio;

    let _lock = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let _homes = crate::test_env::isolated_executor_home(home.path());
    let repo = tempfile::tempdir().unwrap();
    let git = |args: &[&str]| {
        let output = review_git(repo.path()).args(args).output().unwrap();
        assert!(output.status.success(), "git {args:?} failed: {output:?}");
        String::from_utf8(output.stdout).unwrap()
    };
    git(&["init", "-q"]);
    for path in ["a/first", "z/last"] {
        let file = repo.path().join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, "needle").unwrap();
    }
    git(&["add", "a", "z"]);
    let blob = git(&["rev-parse", ":a/first"]);
    let blob = blob.trim();
    // Populate the real index in one batch without creating thousands of files.
    let mut update = review_git(repo.path())
        .args(["update-index", "--index-info"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let mut index = BufWriter::new(update.stdin.take().unwrap());
        for i in 1..32_768 {
            writeln!(index, "100644 {blob}\ta/missing/{i:05}").unwrap();
        }
        // 1,024 records of 2,048 bytes, minus six bytes so only the NUL of z/last is cut.
        let padding = format!("/{}", "p".repeat(126)).repeat(16);
        for i in 0..1024 {
            let width = if i == 0 { 5 } else { 11 };
            writeln!(index, "100644 {blob}\tz/a/{i:0width$}{padding}").unwrap();
        }
        index.flush().unwrap();
    }
    assert!(update.wait().unwrap().success());

    let session = ReviewReadOnlySession::new(
        repo.path().to_path_buf(),
        Vec::new(),
        None,
        ReviewTargets::default(),
        Arc::new(|| Ok(())),
    );
    let list = |path: &str| execute_tool(&session, "list_files", &json!({"path": path})).unwrap();
    let root = list(".");
    assert_eq!(root["truncated"], true);
    assert_eq!(
        root["entries"],
        json!([{"path":"a","kind":"dir"},{"path":"a/first","kind":"file"}])
    );
    assert_eq!(list("a")["truncated"], false);
    // Entering an untracked subtree would trip the per-directory cap and
    // incorrectly mark the result for the tracked subtree incomplete.
    let unrelated = repo.path().join("a/untracked");
    fs::create_dir(&unrelated).unwrap();
    for i in 0..513 {
        fs::write(unrelated.join(i.to_string()), "").unwrap();
    }
    let tracked = execute_tool(
        &session,
        "search_code",
        &json!({"path":"a","query":"needle"}),
    )
    .unwrap();
    assert_eq!(
        tracked["matches"],
        json!([{"path":"a/first","line":1,"text":"needle"}])
    );
    assert_eq!(tracked["truncated"], false);
    let tail = list("z");
    assert_eq!(tail["truncated"], true);
    assert_eq!(tail["entries"], json!([]));
    let search = execute_tool(
        &session,
        "search_code",
        &json!({"path":"z","query":"needle"}),
    )
    .unwrap();
    assert_eq!(search["truncated"], true);
    assert_eq!(search["matches"], json!([]));
    let read = execute_tool(&session, "read_file", &json!({"path":"z/last"})).unwrap();
    assert_eq!(read["content"], "1: needle\n");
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
        let out = review_git(cwd).args(args).output().unwrap();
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
            let verified = Arc::new(AtomicUsize::new(0));
            let live_checks = Arc::clone(&verified);
            let (release, gate) = tokio::sync::watch::channel(false);
            let mut raw_session = ReviewReadOnlySession::new(
                dir.path().to_path_buf(),
                Vec::new(),
                None,
                ReviewTargets::default(),
                Arc::new(move || {
                    live_checks.fetch_add(1, Ordering::Relaxed);
                    let mut gate = gate.clone();
                    tokio::runtime::Handle::current()
                        .block_on(gate.wait_for(|open| *open))
                        .map(|_| ())
                        .map_err(|_| "review cancelled".to_owned())
                }),
            );
            raw_session.max_calls = 6;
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

            // Keep the workers occupied. The excess call must finish without waiting.
            let mut handles = tokio::task::JoinSet::new();
            for i in 0..=session.max_calls {
                let c = client.clone();
                let url = cfg.url.clone();
                let auth = format!("Bearer {bearer}");
                handles.spawn(async move {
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
                });
            }
            let overflow =
                tokio::time::timeout(std::time::Duration::from_secs(3), handles.join_next())
                    .await
                    .expect("over-budget call waited for an execution slot")
                    .unwrap()
                    .unwrap();
            release.send(true).unwrap();
            let result: serde_json::Value =
                serde_json::from_str(overflow["result"]["content"][0]["text"].as_str().unwrap())
                    .unwrap();
            assert_eq!(result["budgetExhausted"], true);

            // The six admitted requests still share the 24 KiB byte budget.
            let mut executed = 0;
            let mut saw_exhausted = false;
            while let Some(response) = handles.join_next().await {
                let resp = response.unwrap();
                assert_eq!(resp["result"]["isError"], false);
                let text = resp["result"]["content"][0]["text"].as_str().unwrap();
                let result: serde_json::Value = serde_json::from_str(text).unwrap();
                if result["budgetExhausted"] == true {
                    saw_exhausted = true;
                } else {
                    executed += 1;
                }
            }
            assert!(executed > 0);
            assert_eq!(verified.load(Ordering::Relaxed), executed);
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

            // Check the actual text delivered to the model, including errors and the limit notice.
            let mixed = Arc::new(ReviewReadOnlySession::new(
                dir.path().to_path_buf(),
                Vec::new(),
                None,
                ReviewTargets::default(),
                Arc::new(|| Ok(())),
            ));
            let (guard, cfg) =
                crate::task_runtime::mcp_http::register_review_readonly_session(Arc::clone(&mixed))
                    .unwrap();
            let missing = "缺".repeat(6_000);
            let mut delivered = 0;
            for i in 0..6 {
                let path = if i == 0 { "big.txt" } else { &missing };
                let response = client
                    .post(&cfg.url)
                    .bearer_auth(guard.bearer_token())
                    .json(&json!({
                        "jsonrpc": "2.0", "id": i, "method": "tools/call",
                        "params": { "name": "read_file", "arguments": { "path": path } }
                    }))
                    .send()
                    .await
                    .unwrap()
                    .json::<serde_json::Value>()
                    .await
                    .unwrap();
                let result = &response["result"];
                let text = result["content"][0]["text"].as_str().unwrap();
                if i == 0 {
                    assert_eq!(result["isError"], false);
                    assert!(text.contains("0123456789abcdef"));
                } else if i <= 4 {
                    assert_eq!(result["isError"], true);
                    assert!(text.contains("Path not found"));
                } else {
                    assert_eq!(
                        serde_json::from_str::<serde_json::Value>(text).unwrap()["budgetExhausted"],
                        true
                    );
                }
                delivered += text.len();
                assert!(
                    delivered <= mixed.max_cumulative_bytes,
                    "returned {delivered} bytes"
                );
                assert_eq!(mixed.bytes_used(), delivered);
            }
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
        (
            "https://proxy.example.com/prefix/v1/?route=tenant/#anchor",
            "https://proxy.example.com/prefix/v1/messages?route=tenant/",
        ),
        (
            "https://proxy.example.com/?route=/messages",
            "https://proxy.example.com/v1/messages?route=/messages",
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
        .upstream;
        assert_eq!(upstream.resolved_request_url(), expected);
    }
}
