// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{fs, path::Path, process::Command};

use serde_json::{json, Value};

use super::*;
use crate::runtime_work::{
    codex_global_state::CodexGlobalProjectIndex,
    handler::tests::{isolated_runtime_work_handler, ScalarEnv},
    worktrees::{same_path, WorktreeSettingsPatch},
};

fn run_git(path: &Path, args: &[&str]) {
    let output = Command::new("git")
        .arg("-C")
        .arg(path)
        .args(args)
        .output()
        .expect("git command should run");
    assert!(
        output.status.success(),
        "git {:?} in {} failed: {}",
        args,
        path.display(),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn init_repo(path: &Path, initial_branch: &str, files: &[(&str, &str)]) {
    fs::create_dir_all(path).unwrap();
    run_git(path, &["init", "-b", initial_branch]);
    run_git(path, &["config", "user.name", "Test User"]);
    run_git(path, &["config", "user.email", "test@example.com"]);
    for (rel, content) in files {
        let full = path.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(full, content).unwrap();
    }
    run_git(path, &["add", "."]);
    run_git(path, &["commit", "-m", "initial"]);
}

fn add_branch_commit(path: &Path, branch: &str, files: &[(&str, &str)]) {
    run_git(path, &["checkout", "-b", branch]);
    for (rel, content) in files {
        let full = path.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(full, content).unwrap();
    }
    run_git(path, &["add", "."]);
    run_git(path, &["commit", "-m", &format!("commit on {branch}")]);
}

fn write_local_project(runtime_home: &Path, key: &str, name: &str, roots: &[&Path]) {
    // Prepare the canonical project state before exposing this home to the process.
    let state_dir = runtime_home.join("runtime-work");
    fs::create_dir_all(&state_dir).unwrap();
    let root_entries: Vec<Value> = roots
        .iter()
        .map(|root| json!({"kind": "local", "path": root.display().to_string()}))
        .collect();
    let state = json!({
        "local-projects": {
            key: {"id": key, "name": name}
        },
        "project-writable-roots": {
            key: root_entries
        },
        "project-order": [key]
    });
    fs::write(
        state_dir.join("project-state.json"),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
}

fn worktree_turn(
    task_id: &str,
    cwd: &str,
    roots: Vec<String>,
    extra: HashMap<String, Value>,
) -> SpawnTurnRequest {
    let mut request = ExecutionRequest {
        task_id: task_id.to_owned(),
        subtask_id: "subtask-1".to_owned(),
        prompt: json!("test"),
        project_workspace_path: Some(cwd.to_owned()),
        workspace_source: Some("git_worktree".to_owned()),
        runtime_workspace_roots: roots,
        ..Default::default()
    };
    request.extra.extend(extra);
    SpawnTurnRequest {
        scoped_followup: None,
        platform_command: None,
        task_kind: None,
        local_task_id: task_id.to_owned(),
        runtime: "codex".to_owned(),
        request,
        send_payload: None,
        direct_thread_id: None,
        fork_thread_id: None,
        fork_thread_path: None,
        resume_thread_id: None,
        initial_thread_goal: None,
        claude_edit: None,
    }
}

#[test]
fn stand_in_workspace_multi_repo_resolution_and_security_boundaries() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let runtime_home = temp.path().join("executor");
    let repo_primary = temp.path().join("repo-primary");
    let repo_secondary = temp.path().join("repo-secondary");
    let docs_dir = temp.path().join("docs-folder");
    let outside_repo = temp.path().join("outside-repo");
    init_repo(&repo_primary, "develop", &[("primary.txt", "develop\n")]);
    init_repo(&repo_secondary, "main", &[("secondary.txt", "main\n")]);
    init_repo(&outside_repo, "main", &[("outside.txt", "outside\n")]);
    fs::create_dir_all(&docs_dir).unwrap();
    write_local_project(
        &runtime_home,
        "example-project",
        "Example Project",
        &[&repo_primary, &repo_secondary, &docs_dir],
    );
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", runtime_home.to_str().unwrap());

    // Omitting repositories in git_worktree mode defaults to the primary folder only
    // (avoiding eager unused worktrees for sibling repos).
    let mut default_payload = json!({"executionRequest": {}});
    super::super::stand_in_workspace::apply_stand_in_workspace(
        &mut default_payload,
        &json!({"workspace": {
            "projectKey": "example-project",
            "executionMode": "git_worktree",
            "branch": "develop"
        }}),
    )
    .unwrap();
    assert_eq!(
        default_payload["workspacePath"],
        repo_primary.display().to_string()
    );
    assert_eq!(
        default_payload["runtimeWorkspaceRoots"],
        json!([repo_primary.display().to_string()])
    );
    assert_eq!(
        default_payload["execution"]["workspace"]["branch"],
        "develop"
    );

    // Omitting repositories in current_workspace mode includes all available folders.
    let mut current_default_payload = json!({"executionRequest": {}});
    super::super::stand_in_workspace::apply_stand_in_workspace(
        &mut current_default_payload,
        &json!({"workspace": {
            "projectKey": "example-project",
            "executionMode": "current_workspace"
        }}),
    )
    .unwrap();
    assert_eq!(
        current_default_payload["runtimeWorkspaceRoots"],
        json!([
            repo_primary.display().to_string(),
            repo_secondary.display().to_string(),
            docs_dir.display().to_string()
        ])
    );

    // Explicit repositories can switch to only the secondary folder (single worktree).
    let mut switched_payload = json!({"executionRequest": {}});
    super::super::stand_in_workspace::apply_stand_in_workspace(
        &mut switched_payload,
        &json!({"workspace": {
            "projectKey": "example-project",
            "executionMode": "git_worktree",
            "branch": "develop",
            "repositories": [{"path": repo_secondary.display().to_string(), "branch": "main"}]
        }}),
    )
    .unwrap();
    assert_eq!(
        switched_payload["workspacePath"],
        repo_secondary.display().to_string()
    );
    assert_eq!(
        switched_payload["runtimeWorkspaceRoots"],
        json!([repo_secondary.display().to_string()])
    );
    assert_eq!(switched_payload["execution"]["workspace"]["branch"], "main");

    // Explicit repositories selects both Git repos with independent branches.
    let mut dual_payload = json!({"executionRequest": {}});
    super::super::stand_in_workspace::apply_stand_in_workspace(
        &mut dual_payload,
        &json!({"workspace": {
            "projectKey": "example-project",
            "executionMode": "git_worktree",
            "branch": "develop",
            "repositories": [
                {"path": repo_primary.display().to_string(), "branch": "develop"},
                {"path": repo_secondary.display().to_string(), "branch": "main"}
            ]
        }}),
    )
    .unwrap();
    assert_eq!(
        dual_payload["workspacePath"],
        repo_primary.display().to_string()
    );
    assert_eq!(
        dual_payload["runtimeWorkspaceRoots"],
        json!([
            repo_primary.display().to_string(),
            repo_secondary.display().to_string()
        ])
    );
    assert_eq!(
        dual_payload["execution"]["workspace"]["repositories"],
        json!([
            {"path": repo_primary.display().to_string(), "branch": "develop"},
            {"path": repo_secondary.display().to_string(), "branch": "main"}
        ])
    );

    // Rejects directory outside bound project roots.
    let mut outside_payload = json!({"executionRequest": {}});
    let err = super::super::stand_in_workspace::apply_stand_in_workspace(
        &mut outside_payload,
        &json!({"workspace": {
            "projectKey": "example-project",
            "executionMode": "git_worktree",
            "repositories": [{"path": outside_repo.display().to_string()}]
        }}),
    )
    .unwrap_err();
    assert_eq!(err.code, "workspace_unavailable");

    // Rejects non-Git folder in git_worktree mode (zero unisolated raw root pollution).
    let mut non_git_payload = json!({"executionRequest": {}});
    let err = super::super::stand_in_workspace::apply_stand_in_workspace(
        &mut non_git_payload,
        &json!({"workspace": {
            "projectKey": "example-project",
            "executionMode": "git_worktree",
            "repositories": [
                {"path": repo_primary.display().to_string()},
                {"path": docs_dir.display().to_string()}
            ]
        }}),
    )
    .unwrap_err();
    assert_eq!(err.code, "workspace_not_git");

    // Rejects branch override in current_workspace mode.
    let mut current_branch_payload = json!({"executionRequest": {}});
    let err = super::super::stand_in_workspace::apply_stand_in_workspace(
        &mut current_branch_payload,
        &json!({"workspace": {
            "projectKey": "example-project",
            "executionMode": "current_workspace",
            "repositories": [{"path": repo_primary.display().to_string(), "branch": "develop"}]
        }}),
    )
    .unwrap_err();
    assert_eq!(err.code, "bad_request");

    // restore_existing_task_workspace preserves all runtimeWorkspaceRoots.
    let link = RuntimeTaskLink {
        local_task_id: "existing-multi-root".into(),
        workspace_path: "/worktrees/t/primary".into(),
        runtime_workspace_roots: vec![
            "/worktrees/t/primary".into(),
            "/worktrees/t/secondary".into(),
        ],
        runtime_handle: json!({
            "executionRequest": {
                "runtime_project_key": "example-project",
                "workspace_source": "git_worktree"
            }
        }),
        ..Default::default()
    };
    let mut restored = json!({"executionRequest": {}});
    super::super::stand_in_workspace::restore_existing_task_workspace(&mut restored, &link);
    assert_eq!(
        restored["runtimeWorkspaceRoots"],
        json!(["/worktrees/t/primary", "/worktrees/t/secondary"])
    );
}

#[test]
fn multi_worktree_dual_repo_branches_and_subdirectory_scope() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let repo_a = temp.path().join("repo-primary");
    let repo_b = temp.path().join("repo-secondary");
    init_repo(
        &repo_a,
        "main",
        &[
            ("packages/web/base.txt", "main\n"),
            ("packages/admin/a.txt", "a\n"),
        ],
    );
    add_branch_commit(
        &repo_a,
        "develop",
        &[("packages/web/develop-only.txt", "from-develop\n")],
    );
    run_git(&repo_a, &["checkout", "main"]);
    init_repo(&repo_b, "main", &[("secondary-main.txt", "from-main\n")]);
    add_branch_commit(&repo_b, "feature", &[("feature.txt", "feature\n")]);

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("multi-wt-subpath");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(temp.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();

        let web_sub = repo_a.join("packages").join("web");
        let roots = vec![web_sub.display().to_string(), repo_b.display().to_string()];
        let repo_branches = vec![
            (web_sub.display().to_string(), Some("develop".to_owned())),
            (repo_b.display().to_string(), Some("main".to_owned())),
        ];
        let (planned, extra) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-dual-sub",
            &web_sub.display().to_string(),
            Some("develop"),
            &roots,
            &repo_branches,
            true,
        )
        .unwrap();
        assert_eq!(planned.managed_worktree_paths.len(), 2);
        assert!(
            planned.primary_scoped_path.ends_with("packages/web")
                || planned.primary_scoped_path.ends_with("packages\\web")
        );

        let mut turn = worktree_turn("task-dual-sub", &planned.primary_scoped_path, roots, extra);
        handler.prepare_deferred_worktree(&mut turn).await.unwrap();

        let scoped_a = PathBuf::from(turn.request.cwd().unwrap());
        let scoped_b = PathBuf::from(&turn.request.runtime_workspace_roots[1]);
        assert!(scoped_a.ends_with(Path::new("packages").join("web")));
        assert!(!same_path(
            &scoped_a.display().to_string(),
            &web_sub.display().to_string()
        ));
        assert!(!same_path(
            &scoped_b.display().to_string(),
            &repo_b.display().to_string()
        ));
        assert!(scoped_a.join("develop-only.txt").is_file());
        assert!(scoped_b.join("secondary-main.txt").is_file());
        assert!(!scoped_b.join("feature.txt").exists());
        // Original directories remain clean when writing to worktrees.
        fs::write(scoped_a.join("probe.txt"), "ok").unwrap();
        fs::write(scoped_b.join("probe.txt"), "ok").unwrap();
        assert!(!web_sub.join("probe.txt").exists());
        assert!(!repo_b.join("probe.txt").exists());

        fs::remove_dir_all(root).unwrap();
    });
}

#[test]
fn same_repo_multiple_subdirectories_commit_conflict_and_sharing() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let mono = temp.path().join("monorepo");
    init_repo(
        &mono,
        "main",
        &[
            ("packages/web/w.txt", "w\n"),
            ("packages/admin/a.txt", "a\n"),
        ],
    );
    add_branch_commit(&mono, "develop", &[("packages/web/dev.txt", "dev\n")]);
    run_git(&mono, &["checkout", "main"]);

    let (handler, root) = isolated_runtime_work_handler("same-repo-sub");
    handler
        .worktrees
        .update_settings(WorktreeSettingsPatch {
            worktree_root: Some(temp.path().join("worktrees").display().to_string()),
            ..Default::default()
        })
        .unwrap();

    let web = mono.join("packages").join("web").display().to_string();
    let admin = mono.join("packages").join("admin").display().to_string();

    // Entry 1 specifies develop, entry 2 omits branch (HEAD is main != develop) -> rejected.
    let err = plan_task_worktrees_blocking(
        &handler.worktrees,
        "task-conflict",
        &web,
        Some("develop"),
        &[web.clone(), admin.clone()],
        &[
            (web.clone(), Some("develop".to_owned())),
            (admin.clone(), None),
        ],
        true,
    )
    .err()
    .expect("conflicting commits for the same repo must be rejected");
    assert_eq!(err.code, "bad_request");

    // Both specify develop -> shares 1 single worktree, keeping both relative subpaths.
    let (shared, extra) = plan_task_worktrees_blocking(
        &handler.worktrees,
        "task-shared",
        &web,
        Some("develop"),
        &[web.clone(), admin.clone()],
        &[
            (web.clone(), Some("develop".to_owned())),
            (admin.clone(), Some("develop".to_owned())),
        ],
        true,
    )
    .unwrap();
    assert_eq!(shared.managed_worktree_paths.len(), 1);

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let mut turn = worktree_turn(
            "task-shared",
            &shared.primary_scoped_path,
            vec![web.clone(), admin.clone()],
            extra,
        );
        handler.prepare_deferred_worktree(&mut turn).await.unwrap();
        assert_eq!(turn.request.runtime_workspace_roots.len(), 2);
        assert!(Path::new(&turn.request.runtime_workspace_roots[0])
            .ends_with(Path::new("packages").join("web")));
        assert!(Path::new(&turn.request.runtime_workspace_roots[1])
            .ends_with(Path::new("packages").join("admin")));
        assert!(Path::new(&turn.request.runtime_workspace_roots[0])
            .join("dev.txt")
            .is_file());
    });

    // When HEAD == develop, omitting branch on entry 2 resolves to same commit -> shares 1 worktree.
    run_git(&mono, &["checkout", "develop"]);
    let (head_shared, _) = plan_task_worktrees_blocking(
        &handler.worktrees,
        "task-head-shared",
        &web,
        Some("develop"),
        &[web.clone(), admin.clone()],
        &[(web.clone(), Some("develop".to_owned())), (admin, None)],
        true,
    )
    .unwrap();
    assert_eq!(head_shared.managed_worktree_paths.len(), 1);

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn rollback_and_cancel_preserve_reused_worktree_and_clean_newly_created() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let repo_a = temp.path().join("repo-a");
    let repo_b = temp.path().join("repo-b");
    let repo_c = temp.path().join("repo-c");
    init_repo(&repo_a, "main", &[("a.txt", "a\n")]);
    init_repo(&repo_b, "main", &[("b.txt", "b\n")]);
    init_repo(&repo_c, "main", &[("packages/exists/c.txt", "c\n")]);
    add_branch_commit(&repo_c, "no-sub", &[("other.txt", "other\n")]);
    run_git(&repo_c, &["rm", "-rf", "packages"]);
    run_git(&repo_c, &["commit", "-m", "remove packages on no-sub"]);
    run_git(&repo_c, &["checkout", "main"]);

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("rollback-reuse");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(temp.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();

        // Pre-create worktree for repo_a so it is reused (created_fresh == false).
        let preexisting = handler
            .worktrees
            .prepare(&repo_a, "task-rollback", None, false)
            .unwrap();
        let preserved_marker = Path::new(&preexisting.path).join("uncommitted-work.txt");
        fs::write(&preserved_marker, "keep me").unwrap();

        // Plan repo_a (reused) + repo_b (fresh) + repo_c/packages/exists on branch `no-sub` (missing subpath -> fails).
        let c_sub = repo_c.join("packages").join("exists");
        let roots = vec![
            repo_a.display().to_string(),
            repo_b.display().to_string(),
            c_sub.display().to_string(),
        ];
        let (planned, extra) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-rollback",
            &roots[0],
            None,
            &roots,
            &[(c_sub.display().to_string(), Some("no-sub".to_owned()))],
            true,
        )
        .unwrap();
        let wt_b = PathBuf::from(&planned.managed_worktree_paths[1]);
        let wt_c = PathBuf::from(&planned.managed_worktree_paths[2]);

        let mut turn = worktree_turn("task-rollback", &planned.primary_scoped_path, roots, extra);
        let mut ledger = PreparedWorktreeLedger::default();
        let err =
            prepare_deferred_worktrees_with_ledger(&handler.worktrees, &mut turn, &mut ledger)
                .await
                .unwrap_err();
        assert_eq!(err.code, "worktree_subpath_missing");
        // Reused worktree #1 must remain completely intact!
        assert!(
            preserved_marker.is_file(),
            "reused worktree must be preserved on rollback"
        );
        // Newly created worktrees #2 and #3 must be rolled back!
        assert!(
            !wt_b.exists(),
            "fresh worktree #2 must be removed on rollback"
        );
        assert!(
            !wt_c.exists(),
            "fresh worktree #3 must be removed on rollback"
        );

        // Now test cancellation ledger rollback: repo_a (reused) + repo_b (fresh) both succeed, then cancel.
        let cancel_roots = vec![repo_a.display().to_string(), repo_b.display().to_string()];
        let (planned2, extra2) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-rollback",
            &cancel_roots[0],
            None,
            &cancel_roots,
            &[],
            true,
        )
        .unwrap();
        let wt_b2 = PathBuf::from(&planned2.managed_worktree_paths[1]);
        let mut cancel_turn = worktree_turn(
            "task-rollback",
            &planned2.primary_scoped_path,
            cancel_roots,
            extra2,
        );
        let mut cancel_ledger = PreparedWorktreeLedger::default();
        prepare_deferred_worktrees_with_ledger(
            &handler.worktrees,
            &mut cancel_turn,
            &mut cancel_ledger,
        )
        .await
        .unwrap();
        assert!(wt_b2.exists());
        assert_eq!(cancel_ledger.created_fresh_paths.len(), 1);
        let warnings = cancel_ledger.rollback(&handler.worktrees, "task-rollback");
        assert!(warnings.is_empty(), "{warnings:?}");
        assert!(
            preserved_marker.is_file(),
            "reused worktree must survive cancellation"
        );
        assert!(
            !wt_b2.exists(),
            "fresh worktree must be removed on cancellation"
        );

        fs::remove_dir_all(root).unwrap();
    });
}

#[test]
fn multi_worktree_restart_persistence_and_lifecycle_consumers() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let repo_a = temp.path().join("repo-alpha");
    let repo_b = temp.path().join("repo-beta");
    init_repo(&repo_a, "develop", &[("packages/app/a.txt", "a\n")]);
    init_repo(&repo_b, "main", &[("b.txt", "b\n")]);

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let (mut handler, root) = isolated_runtime_work_handler("restart-lifecycle");
        let worktree_root = temp.path().join("worktrees");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(worktree_root.display().to_string()),
                ..Default::default()
            })
            .unwrap();

        let sub_a = repo_a.join("packages").join("app").display().to_string();
        let root_b = repo_b.display().to_string();
        let (planned, extra) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-persist",
            &sub_a,
            Some("develop"),
            &[sub_a.clone(), root_b.clone()],
            &[
                (sub_a.clone(), Some("develop".to_owned())),
                (root_b.clone(), Some("main".to_owned())),
            ],
            true,
        )
        .unwrap();
        let mut link = RuntimeTaskLink::new_pending(
            "task-persist".into(),
            planned.primary_scoped_path.clone(),
            "Dual Repo Task".into(),
        );
        link.runtime_workspace_roots = vec![sub_a.clone(), root_b.clone()];
        link.managed_worktree_paths = planned.managed_worktree_paths.clone();
        handler.upsert_local_task(link);

        let mut turn = worktree_turn(
            "task-persist",
            &planned.primary_scoped_path,
            vec![sub_a, root_b],
            extra,
        );
        handler.prepare_deferred_worktree(&mut turn).await.unwrap();

        // Simulate Executor restart by reloading RuntimeWorkStore from disk.
        let index_path = handler.store.index_path().to_path_buf();
        handler.store = RuntimeWorkStore::new(index_path);
        let reloaded = handler.local_task_link("task-persist").unwrap();
        assert_eq!(reloaded.managed_worktree_paths.len(), 2);
        let wt_a = reloaded.managed_worktree_paths[0].clone();
        let wt_b = reloaded.managed_worktree_paths[1].clone();

        // worktrees.list associates the task with BOTH worktrees (including subpath primary).
        let tasks = handler.store.list_task_summaries(true);
        let listed = handler.worktrees.list(&tasks).unwrap();
        for expected_wt in [&wt_a, &wt_b] {
            let entry = listed
                .iter()
                .find(|(record, _)| same_path(&record.path, expected_wt))
                .expect("worktree must be listed");
            assert!(
                entry.1.iter().any(|task| task.local_task_id == "task-persist"),
                "worktree {expected_wt} must link to task-persist after restart"
            );
        }

        // Deleting secondary worktree by path finds & archives the owning task first.
        let deleted = handler
            .delete_worktree(json!({"path": wt_b, "preserveSnapshot": true}))
            .await
            .unwrap();
        assert_eq!(deleted["archivedTaskCount"], 1);
        assert_eq!(handler.local_task_link("task-persist").unwrap().status, "archived");
        assert!(!Path::new(&wt_b).exists());

        // Also delete primary worktree with snapshot, then unarchive_task must restore BOTH!
        handler
            .delete_worktree(json!({"path": wt_a, "preserveSnapshot": true}))
            .await
            .unwrap();
        assert!(!Path::new(&wt_a).exists());

        let unarchived = handler
            .unarchive_task(json!({"taskId": "task-persist"}))
            .await
            .unwrap();
        assert_eq!(unarchived["accepted"], true, "{unarchived}");
        assert!(Path::new(&wt_a).is_dir(), "primary worktree must be restored");
        assert!(Path::new(&wt_b).is_dir(), "secondary worktree must be restored");

        // Archive and permanently delete -> both worktrees and snapshots must be forgotten.
        handler.store.update_task("task-persist", |task| {
            task.status = "archived".into();
        });
        let archived_link = handler.local_task_link("task-persist").unwrap();
        handler
            .delete_archived_link_background(&archived_link.archived_delete_key(), false)
            .await;
        assert!(handler.local_task_link("task-persist").is_none());
        assert!(!Path::new(&wt_a).exists());
        assert!(!Path::new(&wt_b).exists());
        let after_delete = handler.worktrees.list(&[]).unwrap();
        assert!(
            !after_delete
                .iter()
                .any(|(record, _)| same_path(&record.path, &wt_a) || same_path(&record.path, &wt_b)),
            "both worktrees must be forgotten after archived task deletion: {after_delete:?}"
        );

        fs::remove_dir_all(root).unwrap();
    });
}

#[test]
fn role_workspace_summary_and_remote_intent_validation_contract() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let runtime_home = temp.path().join("executor");
    let repo_a = temp.path().join("repo-a");
    let repo_b = temp.path().join("repo-b");
    init_repo(&repo_a, "develop", &[("a.txt", "a\n")]);
    init_repo(&repo_b, "main", &[("b.txt", "b\n")]);
    write_local_project(
        &runtime_home,
        "dual-proj",
        "Dual Project",
        &[&repo_a, &repo_b],
    );
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", runtime_home.to_str().unwrap());

    let index = CodexGlobalProjectIndex::load();
    let role = json!({
        "id": "dev",
        "workspace": {
            "projectKey": "dual-proj",
            "executionMode": "git_worktree",
            "branch": "develop"
        }
    });
    let local_summary =
        super::super::stand_in_workspace::stand_in_role_workspace_summary(&role, &index, true)
            .unwrap();
    assert_eq!(local_summary["selectionSupported"], true);
    assert_eq!(local_summary["projectName"], "Dual Project");
    assert_eq!(
        local_summary["roots"],
        json!([repo_a.display().to_string(), repo_b.display().to_string()])
    );

    let remote_summary =
        super::super::stand_in_workspace::stand_in_role_workspace_summary(&role, &index, false)
            .unwrap();
    assert_eq!(remote_summary["selectionSupported"], false);
    assert!(remote_summary.get("roots").is_none());

    // Repository normalization & validation.
    let normalized = super::super::stand_in_role_delegation::normalized_role_repositories(&json!({
        "repositories": [
            {"path": repo_a.display().to_string(), "branch": "develop"},
            {"path": repo_b.display().to_string(), "branch": "main"}
        ]
    }))
    .unwrap()
    .unwrap();
    assert_eq!(normalized.as_array().unwrap().len(), 2);

    assert!(
        super::super::stand_in_role_delegation::normalized_role_repositories(&json!({
            "repositories": [
                {"path": repo_a.display().to_string()},
                {"path": repo_a.display().to_string()}
            ]
        }))
        .is_err()
    );
    assert!(
        super::super::stand_in_role_delegation::normalized_role_repositories(&json!({
            "repositories": [{"path": repo_a.display().to_string(), "projectKey": "other"}]
        }))
        .is_err()
    );

    // validate_remote_intent accepts valid repositories and rejects invalid ones.
    let root_hash = "a".repeat(64);
    let task_id = {
        use sha2::{Digest, Sha256};
        format!(
            "stand-in-role-task-{:x}",
            Sha256::digest(
                json!([root_hash, "source-1", "req-1"])
                    .to_string()
                    .as_bytes()
            )
        )
    };
    let valid_intent = json!({
        "title": "Dual work",
        "message": "Do work",
        "sourceDevice": "dev-a",
        "sourceRoute": "dev-a",
        "targetDevice": "dev-b",
        "roleId": "dev",
        "sourceTaskId": "source-1",
        "requestId": "req-1",
        "roleDelegation": {
            "root": root_hash,
            "ancestors": ["source-1"],
            "roles": ["@primary", "dev"]
        },
        "repositories": [{"path": repo_a.display().to_string(), "branch": "develop"}]
    });
    assert!(
        super::super::stand_in_role_delegation::validate_remote_intent(&valid_intent, &task_id)
            .is_ok()
    );

    let mut invalid_intent = valid_intent.clone();
    invalid_intent["repositories"] = json!([]);
    assert!(
        super::super::stand_in_role_delegation::validate_remote_intent(&invalid_intent, &task_id)
            .is_err()
    );
}

#[test]
fn role_delegation_operation_lists_local_roots_and_rejects_repositories_on_continuation() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let runtime_home = temp.path().join("executor");
    let repo_a = temp.path().join("repo-a");
    let repo_b = temp.path().join("repo-b");
    init_repo(&repo_a, "develop", &[("a.txt", "a\n")]);
    init_repo(&repo_b, "main", &[("b.txt", "b\n")]);
    write_local_project(
        &runtime_home,
        "dual-proj",
        "Dual Project",
        &[&repo_a, &repo_b],
    );
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", runtime_home.to_str().unwrap());

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let handler = RuntimeWorkRpcHandler::new("mac", "unused");
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        let mut dev = crate::test_env::stand_in_role("mac");
        dev["id"] = json!("dev");
        dev["name"] = json!("Dev");
        dev["enabled"] = json!(true);
        dev["workspace"] = json!({
            "projectKey": "dual-proj",
            "executionMode": "git_worktree",
            "branch": "develop"
        });
        settings["roles"] = json!([dev]);
        let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
        store
            .save_stand_in_delegation_route(
                7,
                "mac",
                &json!({
                    "version": settings["version"],
                    "roleId": "remote-dev",
                    "route": {
                        "id": "remote-dev",
                        "name": "Remote Dev",
                        "prompt": "Work remotely",
                        "enabled": true,
                        "executionDeviceId": "remote-host",
                        "workspace": {
                            "projectKey": "remote-proj",
                            "executionMode": "git_worktree"
                        }
                    }
                }),
            )
            .unwrap();

        let id = super::super::stand_in_conversations::conversation_task_id(7, None);
        let mut request: ExecutionRequest = serde_json::from_value(json!({
            "task_id": id,
            "user_id": 7,
            "runtime_command_id": "owner-cmd",
            "origin": {"type": "stand_in_identity", "userId": 7, "deviceId": "mac", "standInId": null}
        }))
        .unwrap();
        handler
            .stamp_stand_in_owner_request(&id, &mut request, false, true)
            .unwrap();
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: id.clone(),
            runtime: "codex".into(),
            thread_id: Some("thread-owner".into()),
            workspace_path: repo_a.display().to_string(),
            runtime_handle: json!({"origin": request.extra["origin"], "executionRequest": request}),
            ..Default::default()
        });
        let identity = crate::task_runtime::mcp::stand_in_identity(&request).unwrap();

        let listed = handler
            .role_delegation_operation(
                &identity,
                "list_delegate_roles",
                &json!({}),
                Some("owner-cmd"),
            )
            .await
            .unwrap();
        let roles = listed["roles"].as_array().unwrap();
        let local_dev = roles.iter().find(|r| r["id"] == "dev").unwrap();
        assert_eq!(local_dev["workspace"]["selectionSupported"], true);
        assert_eq!(
            local_dev["workspace"]["roots"],
            json!([repo_a.display().to_string(), repo_b.display().to_string()])
        );
        let remote_dev = roles.iter().find(|r| r["id"] == "remote-dev").unwrap();
        assert_eq!(remote_dev["workspace"]["selectionSupported"], false);
        assert!(remote_dev["workspace"].get("roots").is_none());

        // Passing repositories with taskId (continuation) must be rejected.
        let err = handler
            .role_delegation_operation(
                &identity,
                "delegate_role_task",
                &json!({
                    "roleId": "dev",
                    "requestId": "followup-1",
                    "taskId": "stand-in-role-task-existing",
                    "message": "Continue",
                    "repositories": [{"path": repo_a.display().to_string()}]
                }),
                Some("owner-cmd"),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, "bad_request");
    });
}

#[test]
fn stand_in_workspace_summary_filters_non_git_roots_and_allows_secondary_when_primary_missing() {
    let _lock = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let missing_primary = temp.path().join("missing-primary");
    let repo_b = temp.path().join("repo-b");
    let docs_dir = temp.path().join("docs");
    init_repo(&repo_b, "main", &[("README.md", "b\n")]);
    fs::create_dir_all(&docs_dir).unwrap();

    let runtime_home = temp.path().join("executor");
    let project_key = "proj-partial";
    write_local_project(
        &runtime_home,
        project_key,
        "Partial Project",
        &[&missing_primary, &repo_b, &docs_dir],
    );
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", runtime_home.to_str().unwrap());

    let index = CodexGlobalProjectIndex::load();
    let project = index
        .project_for_key(project_key)
        .expect("persisted project must be indexed");
    assert_eq!(
        project.roots,
        [&missing_primary, &repo_b, &docs_dir].map(|root| root.display().to_string())
    );
    let git_role = json!({
        "id": "dev",
        "workspace": {"projectKey": project_key, "executionMode": "git_worktree"}
    });
    let summary =
        super::super::stand_in_workspace::stand_in_role_workspace_summary(&git_role, &index, true)
            .expect("valid secondary git root must keep summary available");
    assert_eq!(summary["roots"], json!([repo_b.display().to_string()]));
    assert!(summary["primaryRoot"].is_null());

    // current_workspace still advertises non-Git docs directory.
    let local_role = json!({
        "id": "writer",
        "workspace": {"projectKey": project_key, "executionMode": "current_workspace"}
    });
    let local_summary = super::super::stand_in_workspace::stand_in_role_workspace_summary(
        &local_role,
        &index,
        true,
    )
    .unwrap();
    assert_eq!(
        local_summary["roots"],
        json!([repo_b.display().to_string(), docs_dir.display().to_string()])
    );

    // Explicit selection of secondary repo B succeeds even when primary A is missing.
    let mut explicit_payload = json!({});
    let explicit_config = json!({
        "workspace": {
            "projectKey": project_key,
            "executionMode": "git_worktree",
            "repositories": [{"path": repo_b.display().to_string(), "branch": "main"}]
        }
    });
    super::super::stand_in_workspace::apply_stand_in_workspace(
        &mut explicit_payload,
        &explicit_config,
    )
    .unwrap();
    assert_eq!(
        explicit_payload["workspacePath"],
        repo_b.display().to_string()
    );

    // Default omitted selection still requires primary A.
    let mut default_payload = json!({});
    let default_config = json!({
        "workspace": {"projectKey": project_key, "executionMode": "git_worktree"}
    });
    let err = super::super::stand_in_workspace::apply_stand_in_workspace(
        &mut default_payload,
        &default_config,
    )
    .unwrap_err();
    assert_eq!(err.code, "workspace_unavailable");
}

#[test]
fn case_colliding_repository_names_receive_distinct_worktree_targets() {
    let _lock = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let repo_upper = temp.path().join("upper").join("Repo");
    let repo_lower = temp.path().join("lower").join("repo");
    init_repo(&repo_upper, "main", &[("README.md", "upper\n")]);
    init_repo(&repo_lower, "main", &[("README.md", "lower\n")]);

    let (handler, root) = isolated_runtime_work_handler("case-collision");
    let worktree_root = temp.path().join("worktrees");
    handler
        .worktrees
        .update_settings(WorktreeSettingsPatch {
            worktree_root: Some(worktree_root.display().to_string()),
            ..Default::default()
        })
        .unwrap();

    let (planned, _extra) = plan_task_worktrees_blocking(
        &handler.worktrees,
        "task-case",
        &repo_upper.display().to_string(),
        Some("main"),
        &[
            repo_upper.display().to_string(),
            repo_lower.display().to_string(),
        ],
        &[],
        true,
    )
    .unwrap();
    assert_eq!(planned.managed_worktree_paths.len(), 2);
    let names: Vec<String> = planned
        .managed_worktree_paths
        .iter()
        .map(|path| {
            Path::new(path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .to_lowercase()
        })
        .collect();
    assert_ne!(
        names[0], names[1],
        "case-colliding repo names must allocate distinct targets: {names:?}"
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn archived_cleanup_preserves_secondary_worktree_referenced_by_active_task() {
    let _lock = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let repo_a = temp.path().join("repo-a");
    let repo_b = temp.path().join("repo-b");
    init_repo(&repo_a, "main", &[("README.md", "a\n")]);
    init_repo(&repo_b, "main", &[("README.md", "b\n")]);

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("shared-archive-cleanup");
        let worktree_root = temp.path().join("worktrees");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(worktree_root.display().to_string()),
                ..Default::default()
            })
            .unwrap();

        let (planned, extra) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-archived",
            &repo_a.display().to_string(),
            Some("main"),
            &[repo_a.display().to_string(), repo_b.display().to_string()],
            &[],
            true,
        )
        .unwrap();
        let mut archived = RuntimeTaskLink::new_pending(
            "task-archived".into(),
            planned.primary_scoped_path.clone(),
            "Archived Dual".into(),
        );
        archived.status = "archived".into();
        archived.runtime_workspace_roots =
            vec![repo_a.display().to_string(), repo_b.display().to_string()];
        archived.managed_worktree_paths = planned.managed_worktree_paths.clone();
        handler.upsert_local_task(archived);

        let mut turn = worktree_turn(
            "task-archived",
            &planned.primary_scoped_path,
            vec![repo_a.display().to_string(), repo_b.display().to_string()],
            extra,
        );
        handler.prepare_deferred_worktree(&mut turn).await.unwrap();
        let wt_a = planned.managed_worktree_paths[0].clone();
        let wt_b = planned.managed_worktree_paths[1].clone();

        // Active task shares secondary worktree wt_b.
        let mut active = RuntimeTaskLink::new_pending(
            "task-active".into(),
            wt_b.clone(),
            "Active Sharing B".into(),
        );
        active.managed_worktree_paths = vec![wt_b.clone()];
        handler.upsert_local_task(active);

        let summary = handler
            .cleanup_archived_conversations(json!({
                "items": [{"taskId": "task-archived", "workspacePath": wt_a}]
            }))
            .await
            .unwrap();
        assert_eq!(summary["success"], true);
        assert!(
            !Path::new(&wt_a).exists(),
            "unshared primary worktree must be deleted"
        );
        assert!(
            Path::new(&wt_b).is_dir(),
            "shared secondary worktree must be preserved"
        );

        // Once the other task sharing wt_b is also archived, cleaning only task-archived
        // releases wt_b on disk while preserving a restorable snapshot for task-active.
        fs::write(Path::new(&wt_b).join("uncommitted.txt"), "keep-me\n").unwrap();
        handler.store.update_task("task-active", |link| {
            link.status = "archived".into();
        });
        let summary_after_archive = handler
            .cleanup_archived_conversations(json!({
                "items": [{"taskId": "task-archived", "workspacePath": wt_a}]
            }))
            .await
            .unwrap();
        assert_eq!(summary_after_archive["success"], true);
        assert!(
            !Path::new(&wt_b).exists(),
            "worktree referenced only by archived tasks must be released"
        );
        // Unarchiving the sibling archived task must restore wt_b and its uncommitted edits.
        let unarchived = handler
            .unarchive_task(json!({"taskId": "task-active"}))
            .await
            .unwrap();
        assert_eq!(unarchived["accepted"], true, "{unarchived}");
        assert_eq!(
            fs::read_to_string(Path::new(&wt_b).join("uncommitted.txt")).unwrap(),
            "keep-me\n"
        );
        let _ = fs::remove_dir_all(root);
    });
}

#[test]
fn enclosing_context_root_of_isolated_repo_is_rebased_into_worktree() {
    let _lock = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let repo_a = temp.path().join("repo-a");
    let subdir_a = repo_a.join("packages").join("app");
    let sibling_empty = temp.path().join("sibling-empty");
    init_repo(&repo_a, "main", &[("packages/app/index.txt", "ok\n")]);
    fs::create_dir_all(&sibling_empty).unwrap();
    assert!(std::process::Command::new("git")
        .arg("init")
        .current_dir(&sibling_empty)
        .status()
        .unwrap()
        .success());

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("enclosing-context-rebase");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(temp.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();

        let (planned, extra) = plan_task_worktrees_with_context_blocking(
            &handler.worktrees,
            "task-scoped-context",
            &subdir_a.display().to_string(),
            None,
            &[],
            &[
                repo_a.display().to_string(),
                sibling_empty.display().to_string(),
            ],
            &[],
            false,
        )
        .unwrap();
        assert_eq!(planned.managed_worktree_paths.len(), 1);
        let mut turn = worktree_turn(
            "task-scoped-context",
            &planned.primary_scoped_path,
            vec![
                repo_a.display().to_string(),
                sibling_empty.display().to_string(),
            ],
            extra,
        );
        handler.prepare_deferred_worktree(&mut turn).await.unwrap();
        assert_eq!(turn.request.runtime_workspace_roots.len(), 2);
        assert!(
            same_path(
                &turn.request.runtime_workspace_roots[0],
                &planned.managed_worktree_paths[0]
            ),
            "enclosing repo root must map to the isolated worktree, not original checkout"
        );
        assert!(
            same_path(
                &turn.request.runtime_workspace_roots[1],
                &sibling_empty.display().to_string()
            ),
            "unselected empty sibling repo must remain a context directory"
        );
        let _ = fs::remove_dir_all(root);
    });
}
