// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{collections::HashMap, fs, path::Path, process::Command, sync::Arc, time::Instant};

use serde_json::{json, Value};

use super::*;
use crate::runtime_work::{
    codex_global_state::CodexGlobalProjectIndex,
    handler::tests::{isolated_runtime_work_handler, ScalarEnv},
    response::RuntimeTaskLink,
    worktrees::{
        compute_relative_subpath, same_path, target_dir_name_valid, WorktreeSettingsPatch,
    },
};

fn run_git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Tester")
        .env("GIT_AUTHOR_EMAIL", "tester@example.com")
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "tester@example.com")
        .output()
        .expect("git command should run");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn init_repo(dir: &Path, branch: &str, files: &[(&str, &str)]) -> String {
    fs::create_dir_all(dir).unwrap();
    run_git(dir, &["init", "-b", branch]);
    for (rel, content) in files {
        let full = dir.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&full, content).unwrap();
    }
    run_git(dir, &["add", "."]);
    run_git(dir, &["commit", "-m", "init"]);
    run_git(dir, &["rev-parse", "HEAD"])
}

fn worktree_turn(
    task_id: &str,
    cwd: &str,
    roots: Vec<String>,
    extra: HashMap<String, Value>,
) -> SpawnTurnRequest {
    let mut request = ExecutionRequest {
        task_id: task_id.to_owned(),
        subtask_id: format!("{task_id}-sub-1"),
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
fn malformed_metadata_and_unmapped_roots_fail_closed_with_rollback() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let repo_a = temp.path().join("repo-a");
    let repo_b = temp.path().join("repo-b");
    init_repo(&repo_a, "main", &[("a.txt", "a\n")]);
    init_repo(&repo_b, "main", &[("b.txt", "b\n")]);

    let runtime = crate::test_env::runtime();
    runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("multi-wt-fail-closed");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(temp.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();

        let root_a = repo_a.display().to_string();
        let root_b = repo_b.display().to_string();

        // 1. Corrupted deferred_additional_worktrees must reject before preparing any worktree.
        let (planned, mut bad_additional_extra) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-bad-additional",
            &root_a,
            None,
            &[root_a.clone(), root_b.clone()],
            &[],
            true,
        )
        .unwrap();
        bad_additional_extra.insert(DEFERRED_ADDITIONAL_WORKTREES.to_owned(), json!("corrupted"));
        let mut turn = worktree_turn(
            "task-bad-additional",
            &planned.primary_scoped_path,
            vec![root_a.clone(), root_b.clone()],
            bad_additional_extra,
        );
        let err = handler
            .prepare_deferred_worktree(&mut turn)
            .await
            .unwrap_err();
        assert_eq!(err.code, "worktree_prepare_failed");
        assert!(
            !Path::new(&planned.managed_worktree_paths[0]).exists(),
            "corrupted metadata must not prepare primary worktree"
        );

        // 2. Corrupted deferred_worktree_shared_roots must fail closed too.
        let (planned_shared, mut bad_shared_extra) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-bad-shared",
            &root_a,
            None,
            std::slice::from_ref(&root_a),
            &[],
            true,
        )
        .unwrap();
        bad_shared_extra.insert(DEFERRED_WORKTREE_SHARED_ROOTS.to_owned(), json!([123]));
        let mut shared_turn = worktree_turn(
            "task-bad-shared",
            &planned_shared.primary_scoped_path,
            vec![root_a.clone()],
            bad_shared_extra,
        );
        let err = handler
            .prepare_deferred_worktree(&mut shared_turn)
            .await
            .unwrap_err();
        assert_eq!(err.code, "worktree_prepare_failed");

        // 3. Unmapped extra Git root in runtime_workspace_roots must fail closed AND roll back
        //    the freshly created primary worktree so no raw source repo enters writable roots.
        let (planned_unmapped, extra_unmapped) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-unmapped-root",
            &root_a,
            None,
            std::slice::from_ref(&root_a),
            &[],
            true,
        )
        .unwrap();
        let primary_wt = planned_unmapped.managed_worktree_paths[0].clone();
        let mut unmapped_turn = worktree_turn(
            "task-unmapped-root",
            &planned_unmapped.primary_scoped_path,
            vec![root_a.clone(), root_b.clone()],
            extra_unmapped,
        );
        let err = handler
            .prepare_deferred_worktree(&mut unmapped_turn)
            .await
            .unwrap_err();
        assert_eq!(err.code, "worktree_prepare_failed");
        assert!(
            !Path::new(&primary_wt).exists(),
            "freshly created primary worktree must be rolled back when an unmapped root fails validation"
        );

        // 4. Even in ordinary mode (require_all_git = false), an unmapped Git repo must be rejected.
        let (planned_ord, extra_ord) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-unmapped-ord",
            &root_a,
            None,
            std::slice::from_ref(&root_a),
            &[],
            false,
        )
        .unwrap();
        let ord_wt = planned_ord.managed_worktree_paths[0].clone();
        let mut ord_turn = worktree_turn(
            "task-unmapped-ord",
            &planned_ord.primary_scoped_path,
            vec![root_a.clone(), root_b],
            extra_ord,
        );
        let err = handler
            .prepare_deferred_worktree(&mut ord_turn)
            .await
            .unwrap_err();
        assert_eq!(err.code, "worktree_prepare_failed");
        assert!(!Path::new(&ord_wt).exists());

        // 5. Ordinary-mode non-Git auxiliary root deleted after planning must be rejected at prepare.
        let non_git_aux = temp.path().join("aux-docs");
        fs::create_dir_all(&non_git_aux).unwrap();
        let aux_str = non_git_aux.display().to_string();
        let (planned_aux, extra_aux) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-deleted-aux",
            &root_a,
            None,
            &[root_a.clone(), aux_str.clone()],
            &[],
            false,
        )
        .unwrap();
        let aux_wt = planned_aux.managed_worktree_paths[0].clone();
        fs::remove_dir_all(&non_git_aux).unwrap();
        let mut aux_turn = worktree_turn(
            "task-deleted-aux",
            &planned_aux.primary_scoped_path,
            vec![root_a, aux_str],
            extra_aux,
        );
        let err = handler
            .prepare_deferred_worktree(&mut aux_turn)
            .await
            .unwrap_err();
        assert_eq!(err.code, "worktree_prepare_failed");
        assert!(
            !Path::new(&aux_wt).exists(),
            "primary worktree must roll back when an allowed non-Git root disappears before prepare"
        );

        fs::remove_dir_all(root).unwrap();
    });
}

#[test]
fn forked_task_inherits_managed_worktree_paths_and_protects_secondary_worktree() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let repo_a = temp.path().join("repo-a");
    let repo_b = temp.path().join("repo-b");
    init_repo(&repo_a, "develop", &[("a.txt", "a\n")]);
    init_repo(&repo_b, "main", &[("b.txt", "b\n")]);

    let runtime = crate::test_env::runtime();
    runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("forked-multi-wt");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(temp.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();

        let root_a = repo_a.display().to_string();
        let root_b = repo_b.display().to_string();
        let (planned, extra) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-parent",
            &root_a,
            Some("develop"),
            &[root_a.clone(), root_b.clone()],
            &[
                (root_a.clone(), Some("develop".to_owned())),
                (root_b.clone(), Some("main".to_owned())),
            ],
            true,
        )
        .unwrap();
        let mut parent = RuntimeTaskLink::new_pending(
            "task-parent".into(),
            planned.primary_scoped_path.clone(),
            "Parent Task".into(),
        );
        parent.runtime_workspace_roots = vec![root_a.clone(), root_b.clone()];
        parent.managed_worktree_paths = planned.managed_worktree_paths.clone();
        handler.upsert_local_task(parent);

        let mut turn = worktree_turn(
            "task-parent",
            &planned.primary_scoped_path,
            vec![root_a, root_b],
            extra,
        );
        handler.prepare_deferred_worktree(&mut turn).await.unwrap();

        let parent_live = handler.local_task_link("task-parent").unwrap();
        let wt_a = parent_live.managed_worktree_paths[0].clone();
        let wt_b = parent_live.managed_worktree_paths[1].clone();

        // Fork the task and verify managed_worktree_paths are inherited and indexed.
        let forked = super::super::tasks::forked_task_link(
            &parent_live,
            "task-fork".into(),
            "thread-fork".into(),
            "Forked Task".into(),
            json!({"taskId": "task-parent"}),
        );
        assert_eq!(
            forked.managed_worktree_paths,
            parent_live.managed_worktree_paths
        );
        handler.upsert_local_task(forked);

        // Archive & delete parent -> BOTH primary and secondary worktrees must survive for fork.
        handler.store.update_task("task-parent", |task| {
            task.status = "archived".into();
        });
        let archived_parent = handler.local_task_link("task-parent").unwrap();
        handler
            .delete_archived_link_background(&archived_parent.archived_delete_key(), false)
            .await;
        assert!(
            Path::new(&wt_a).is_dir(),
            "primary worktree must remain for forked task"
        );
        assert!(
            Path::new(&wt_b).is_dir(),
            "secondary worktree must remain for forked task after parent deletion"
        );

        // Once the forked task is also archived & deleted, both worktrees are cleaned up.
        handler.store.update_task("task-fork", |task| {
            task.status = "archived".into();
        });
        let archived_fork = handler.local_task_link("task-fork").unwrap();
        handler
            .delete_archived_link_background(&archived_fork.archived_delete_key(), false)
            .await;
        assert!(!Path::new(&wt_a).exists());
        assert!(!Path::new(&wt_b).exists());

        fs::remove_dir_all(root).unwrap();
    });
}

#[test]
fn same_repo_merged_worktree_pins_planned_commit_against_branch_movement() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let mono = temp.path().join("monorepo");
    let commit_c1 = init_repo(
        &mono,
        "main",
        &[
            ("packages/web/a.txt", "c1\n"),
            ("packages/admin/b.txt", "c1\n"),
        ],
    );
    // Create develop pointing to the exact same commit C1 as main.
    run_git(&mono, &["branch", "develop"]);

    let runtime = crate::test_env::runtime();
    runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("pinned-commit-wt");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(temp.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();

        let web = mono.join("packages/web").display().to_string();
        let admin = mono.join("packages/admin").display().to_string();
        let (planned, extra) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-pinned",
            &web,
            Some("develop"),
            &[web.clone(), admin.clone()],
            &[
                (web.clone(), Some("develop".to_owned())),
                (admin.clone(), Some("main".to_owned())),
            ],
            true,
        )
        .unwrap();
        assert_eq!(planned.managed_worktree_paths.len(), 1);
        assert_eq!(
            extra.get(DEFERRED_WORKTREE_TARGET_COMMIT).and_then(Value::as_str),
            Some(commit_c1.as_str())
        );

        // Advance `develop` AFTER planning, BEFORE preparation.
        run_git(&mono, &["checkout", "develop"]);
        fs::write(mono.join("packages/web/moved-after-plan.txt"), "c2\n").unwrap();
        run_git(&mono, &["add", "."]);
        run_git(&mono, &["commit", "-m", "advance develop to c2"]);
        let commit_c2 = run_git(&mono, &["rev-parse", "HEAD"]);
        assert_ne!(commit_c1, commit_c2);

        let mut turn = worktree_turn(
            "task-pinned",
            &planned.primary_scoped_path,
            vec![web, admin],
            extra,
        );
        handler.prepare_deferred_worktree(&mut turn).await.unwrap();

        let wt_root = Path::new(&planned.managed_worktree_paths[0]);
        let actual_head = run_git(wt_root, &["rev-parse", "HEAD"]);
        assert_eq!(
            actual_head, commit_c1,
            "prepared worktree must stay pinned to the planned commit C1 even if develop moved to C2"
        );
        assert!(!wt_root.join("packages/web/moved-after-plan.txt").exists());

        fs::remove_dir_all(root).unwrap();
    });
}

#[test]
fn compute_relative_subpath_rejects_path_outside_repository_root() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    let sub = repo.join("packages/app");
    let outside = temp.path().join("outside");
    fs::create_dir_all(&sub).unwrap();
    fs::create_dir_all(&outside).unwrap();

    assert_eq!(
        compute_relative_subpath(&repo, &repo).unwrap(),
        std::path::PathBuf::new()
    );
    assert_eq!(
        compute_relative_subpath(&sub, &repo).unwrap(),
        std::path::PathBuf::from("packages/app")
    );
    let err = compute_relative_subpath(&outside, &repo).unwrap_err();
    assert!(
        err.starts_with("worktree_source_invalid:"),
        "expected worktree_source_invalid, got: {err}"
    );
}

#[test]
fn multi_repo_planning_1_8_16_and_shared_project_index_reuse() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let codex_home = temp.path().join("codex");
    fs::create_dir_all(&codex_home).unwrap();
    let mut local_projects = serde_json::Map::new();
    let mut writable_roots = serde_json::Map::new();
    let mut order = Vec::new();
    for idx in 0..100 {
        let key = format!("proj-{idx}");
        let dir = temp.path().join(&key);
        fs::create_dir_all(&dir).unwrap();
        local_projects.insert(
            key.clone(),
            json!({"id": key, "name": format!("Project {idx}")}),
        );
        writable_roots.insert(
            key.clone(),
            json!([{"kind": "local", "path": dir.display().to_string()}]),
        );
        order.push(key);
    }
    fs::write(
        codex_home.join(".codex-global-state.json"),
        serde_json::to_vec(&json!({
            "local-projects": local_projects,
            "project-writable-roots": writable_roots,
            "project-order": order
        }))
        .unwrap(),
    )
    .unwrap();
    let _codex = ScalarEnv::set("CODEX_HOME", codex_home.to_str().unwrap());
    let executor_home = temp.path().join("executor-home");
    let _executor = ScalarEnv::set("WEGENT_EXECUTOR_HOME", executor_home.to_str().unwrap());

    let load_started = Instant::now();
    let shared_a = CodexGlobalProjectIndex::load_shared();
    let cold_load_us = load_started.elapsed().as_micros();
    let hit_started = Instant::now();
    let shared_b = CodexGlobalProjectIndex::load_shared();
    let hot_load_us = hit_started.elapsed().as_micros();
    assert_eq!(shared_a.projects().len(), 100);
    assert!(
        Arc::ptr_eq(&shared_a, &shared_b),
        "load_shared must return the same Arc without deep-cloning the index"
    );
    eprintln!("project_index_100 cold_us={cold_load_us} hot_shared_us={hot_load_us}");

    let mut repos = Vec::new();
    for idx in 0..16 {
        let dir = temp.path().join(format!("bench-repo-{idx}"));
        init_repo(&dir, "main", &[("README.md", "ok\n")]);
        repos.push(dir.display().to_string());
    }

    let runtime = crate::test_env::runtime();
    runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("bench-multi-wt");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(temp.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();

        for count in [1_usize, 8, 16] {
            let slice = &repos[..count];
            let task_id = format!("task-bench-{count}");
            let plan_started = Instant::now();
            let (planned, extra) = plan_task_worktrees_blocking(
                &handler.worktrees,
                &task_id,
                &slice[0],
                Some("main"),
                slice,
                &[],
                true,
            )
            .unwrap();
            let plan_ms = plan_started.elapsed().as_millis();
            assert_eq!(planned.managed_worktree_paths.len(), count);

            let prep_started = Instant::now();
            let mut turn = worktree_turn(
                &task_id,
                &planned.primary_scoped_path,
                slice.to_vec(),
                extra,
            );
            handler.prepare_deferred_worktree(&mut turn).await.unwrap();
            let prepare_ms = prep_started.elapsed().as_millis();
            assert_eq!(turn.request.runtime_workspace_roots.len(), count);
            eprintln!("multi_worktree count={count} plan_ms={plan_ms} prepare_ms={prepare_ms}");
        }

        // Verify all planned roots are unique managed paths.
        let (planned_16, _) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-bench-verify-16",
            &repos[0],
            Some("main"),
            &repos,
            &[],
            true,
        )
        .unwrap();
        assert_eq!(planned_16.managed_worktree_paths.len(), 16);
        assert!(planned_16
            .managed_worktree_paths
            .iter()
            .enumerate()
            .all(|(i, p)| planned_16.managed_worktree_paths[i + 1..]
                .iter()
                .all(|other| !same_path(p, other))));

        fs::remove_dir_all(root).unwrap();
    });
}

#[test]
fn key_only_worktree_uses_moved_project_root_for_local_alias() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("executor");
    let codex_home = temp.path().join("codex");
    let _executor = ScalarEnv::set("WEGENT_EXECUTOR_HOME", home.to_str().unwrap());
    let _codex = ScalarEnv::set("CODEX_HOME", codex_home.to_str().unwrap());
    let key = temp.path().join("old").display().to_string();
    let repo = temp.path().join("current");
    init_repo(&repo, "main", &[("marker", "current")]);
    let path = repo.canonicalize().unwrap().display().to_string();
    crate::runtime_work::codex_global_state::upsert_codex_global_local_project(
        &key,
        "Moved",
        std::slice::from_ref(&path),
        None,
        None,
        None,
    )
    .unwrap();

    let runtime = crate::test_env::runtime();
    let root = runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("key-only-worktree");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(temp.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();
        let alias = format!("local:{key}");
        let created = handler
            .create_task(json!({
                "schemaVersion": 2,
                "deviceId": handler.device_id,
                "taskId": "key-only-worktree",
                "message": "hello",
                "runtimeProjectKey": alias,
                "runtime": "codex",
                "execution": {"workspace": {"source": "git_worktree", "branch": "main"}},
                "executionRequest": {
                    "prompt": "hello",
                    "runtime_project_key": alias,
                    "workspace_source": "git_worktree"
                }
            }))
            .await
            .unwrap();
        let link = handler
            .local_task_link(created["taskId"].as_str().unwrap())
            .unwrap();
        assert_eq!(link.runtime_project_key.as_deref(), Some(alias.as_str()));
        assert_eq!(link.managed_worktree_paths.len(), 1);
        let worktree = Path::new(&link.workspace_path);
        assert!(same_path(
            &link.workspace_path,
            &link.managed_worktree_paths[0]
        ));
        let common_dir = run_git(
            worktree,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        );
        assert_eq!(
            fs::canonicalize(common_dir).unwrap(),
            repo.join(".git").canonicalize().unwrap()
        );
        assert_eq!(
            fs::read_to_string(worktree.join("marker")).unwrap(),
            "current"
        );
        root
    });
    drop(runtime);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn create_task_strips_injected_deferred_worktree_metadata() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let repo_a = temp.path().join("repo-a");
    let repo_b = temp.path().join("repo-b");
    init_repo(&repo_a, "main", &[("a.txt", "a\n")]);
    init_repo(&repo_b, "main", &[("b.txt", "b\n")]);

    let runtime = crate::test_env::runtime();
    let root = runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("strip-injected-deferred");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(temp.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();

        let injected = json!([{
            "sourcePath": repo_b.display().to_string(),
            "path": temp.path().join("worktrees/injected/repo-b").display().to_string(),
            "repoRootFingerprint": "sha256:0000000000000000",
            "roots": [{"originalRoot": repo_b.display().to_string()}]
        }]);
        let created = handler
            .create_task(json!({
                "runtime": "codex",
                "title": "Single Repo Task",
                "workspacePath": repo_a.display().to_string(),
                "execution": {
                    "workspace": { "source": "git_worktree" }
                },
                "executionRequest": {
                    "prompt": "hello",
                    "workspace_source": "git_worktree",
                    "deferred_additional_worktrees": injected,
                    "deferred_worktree_shared_roots": [{"originalRoot": repo_b.display().to_string()}]
                }
            }))
            .await
            .unwrap();
        let task_id = created["taskId"]
            .as_str()
            .or_else(|| created["localTaskId"].as_str())
            .unwrap();
        let link = handler.local_task_link(task_id).unwrap();
        assert_eq!(link.managed_worktree_paths.len(), 1);
        assert!(!temp.path().join("worktrees/injected/repo-b").exists());
        let saved_req = &link.runtime_handle["executionRequest"];
        assert!(
            saved_req.get(DEFERRED_ADDITIONAL_WORKTREES).is_none(),
            "single-repo create_task must strip caller-supplied deferred_additional_worktrees: {saved_req}"
        );
        assert!(
            saved_req.get(DEFERRED_WORKTREE_SHARED_ROOTS).is_none(),
            "single-repo create_task must strip caller-supplied deferred_worktree_shared_roots: {saved_req}"
        );

        // Non-worktree task must also strip injected deferred worktree keys.
        let local_created = handler
            .create_task(json!({
                "runtime": "codex",
                "title": "Local Task",
                "workspacePath": repo_a.display().to_string(),
                "executionRequest": {
                    "prompt": "hello",
                    "deferred_worktree_source_path": repo_b.display().to_string(),
                    "deferred_additional_worktrees": injected
                }
            }))
            .await
            .unwrap();
        let local_id = local_created["taskId"]
            .as_str()
            .or_else(|| local_created["localTaskId"].as_str())
            .unwrap();
        let local_link = handler.local_task_link(local_id).unwrap();
        let local_req = &local_link.runtime_handle["executionRequest"];
        assert!(local_req.get("deferred_worktree_source_path").is_none());
        assert!(local_req.get(DEFERRED_ADDITIONAL_WORKTREES).is_none());

        root
    });
    // Let the runtime stop any background writers before deleting their state.
    drop(runtime);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn deferred_environment_multi_git_repo_plans_and_prepares_both_worktrees() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let _workspace_root = ScalarEnv::set("WORKSPACE_ROOT", temp.path().to_str().unwrap());
    let repo_primary = temp.path().join("env-primary");
    let repo_dep = temp.path().join("env-dep");
    init_repo(&repo_primary, "main", &[("primary.txt", "p\n")]);
    init_repo(&repo_dep, "main", &[("dep.txt", "d\n")]);

    let runtime = crate::test_env::runtime();
    runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("deferred-env-multi-git");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(temp.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();

        let task_id = "task-deferred-env-multi";
        handler.upsert_local_task(RuntimeTaskLink::new_pending(
            task_id.into(),
            String::new(),
            "Deferred Env Multi Repo".into(),
        ));
        let mut turn = worktree_turn(task_id, "", Vec::new(), HashMap::new());
        super::super::project_preparation::configure(
            &mut turn.request,
            &json!({
                "execution": {
                    "workspace": { "source": "git_worktree" },
                    "environment": {
                        "environmentId": "dual-repo-env",
                        "repositories": [
                            { "name": "primary", "url": repo_primary.display().to_string(), "path": "primary", "primary": true },
                            { "name": "dep", "url": repo_dep.display().to_string(), "path": "dep", "primary": false }
                        ],
                        "setupSteps": [
                            { "command": "printf generated > dep-setup-output.txt", "workingDirectory": "dep" }
                        ]
                    }
                }
            }),
        )
        .unwrap();

        handler.prepare_project_environment(&mut turn).await.unwrap();
        let raw_roots = turn.request.runtime_workspace_roots.clone();
        assert_eq!(raw_roots.len(), 2);

        handler.prepare_deferred_worktree(&mut turn).await.unwrap();
        assert_eq!(turn.request.runtime_workspace_roots.len(), 2);
        assert!(
            !same_path(&raw_roots[0], &turn.request.runtime_workspace_roots[0]),
            "primary repo must be rebased to worktree"
        );
        assert!(
            same_path(&raw_roots[1], &turn.request.runtime_workspace_roots[1]),
            "secondary environment checkout must stay intact to preserve setup outputs"
        );
        assert!(Path::new(&turn.request.runtime_workspace_roots[0])
            .join("primary.txt")
            .is_file());
        assert!(Path::new(&turn.request.runtime_workspace_roots[1])
            .join("dep.txt")
            .is_file());
        assert!(Path::new(&turn.request.runtime_workspace_roots[1])
            .join("dep-setup-output.txt")
            .is_file());
        let saved = handler.local_task_link(task_id).unwrap();
        assert_eq!(saved.managed_worktree_paths.len(), 1);

        fs::remove_dir_all(root).unwrap();
    });
}

#[test]
fn restore_existing_task_workspace_preserves_per_repo_branches_on_retry() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let repo_a = temp.path().join("repo-a");
    let repo_b = temp.path().join("repo-b");
    init_repo(&repo_a, "develop", &[("a.txt", "a\n")]);
    init_repo(&repo_b, "main", &[("b.txt", "b\n")]);

    let (handler, root) = isolated_runtime_work_handler("restore-retry-branches");
    handler
        .worktrees
        .update_settings(WorktreeSettingsPatch {
            worktree_root: Some(temp.path().join("worktrees").display().to_string()),
            ..Default::default()
        })
        .unwrap();

    let root_a = repo_a.display().to_string();
    let root_b = repo_b.display().to_string();
    let (planned, extra) = plan_task_worktrees_blocking(
        &handler.worktrees,
        "task-retry",
        &root_a,
        Some("develop"),
        &[root_a.clone(), root_b.clone()],
        &[
            (root_a.clone(), Some("develop".to_owned())),
            (root_b.clone(), Some("main".to_owned())),
        ],
        true,
    )
    .unwrap();

    let mut link = RuntimeTaskLink::new_pending(
        "task-retry".into(),
        planned.primary_scoped_path.clone(),
        "Retry Task".into(),
    );
    link.runtime_workspace_roots = vec![root_a.clone(), root_b.clone()];
    let mut saved_req = serde_json::Map::new();
    saved_req.insert("workspace_source".into(), json!("git_worktree"));
    for (k, v) in extra {
        saved_req.insert(k, v);
    }
    link.runtime_handle["executionRequest"] = Value::Object(saved_req);

    let mut retry_payload = json!({ "executionRequest": {} });
    super::super::stand_in_workspace::restore_existing_task_workspace(&mut retry_payload, &link);

    assert_eq!(
        retry_payload
            .pointer("/execution/workspace/source")
            .and_then(Value::as_str),
        Some("git_worktree")
    );
    assert_eq!(
        retry_payload
            .pointer("/execution/workspace/branch")
            .and_then(Value::as_str),
        Some("develop")
    );
    let restored_branches = extract_repository_branches(&retry_payload);
    assert_eq!(restored_branches.len(), 2);
    assert!(restored_branches
        .iter()
        .any(|(p, b)| same_path(p, &root_a) && b.as_deref() == Some("develop")));
    assert!(restored_branches
        .iter()
        .any(|(p, b)| same_path(p, &root_b) && b.as_deref() == Some("main")));

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn validate_remote_intent_rejects_repositories_on_primary_and_followup() {
    use sha2::{Digest, Sha256};

    let root_hash = "b".repeat(64);
    let primary_id = super::super::stand_in_tasks::primary_task_id(7, "src-1", "req-1");
    let primary_intent = json!({
        "userId": 7,
        "title": "Primary",
        "message": "Run",
        "sourceDevice": "dev-a",
        "sourceRoute": "dev-a",
        "targetDevice": "dev-b",
        "roleId": "@primary",
        "sourceTaskId": "src-1",
        "requestId": "req-1",
        "roleDelegation": {
            "root": root_hash,
            "ancestors": ["src-1"],
            "roles": ["@primary", "@primary"]
        },
        "repositories": [{"path": "/tmp/repo-a"}]
    });
    assert!(
        super::super::stand_in_role_delegation::validate_remote_intent(
            &primary_intent,
            &primary_id
        )
        .is_err(),
        "@primary remote intent must reject repositories"
    );

    let role_id = format!(
        "stand-in-role-task-{:x}",
        Sha256::digest(json!([root_hash, "src-1", "req-2"]).to_string().as_bytes())
    );
    let followup_intent = json!({
        "title": "Followup",
        "message": "Continue",
        "sourceDevice": "dev-a",
        "sourceRoute": "dev-a",
        "targetDevice": "dev-b",
        "roleId": "dev",
        "sourceTaskId": "src-1",
        "requestId": "req-2",
        "followupRequestId": "followup-1",
        "roleDelegation": {
            "root": root_hash,
            "ancestors": ["src-1"],
            "roles": ["@primary", "dev"]
        },
        "repositories": [{"path": "/tmp/repo-a"}]
    });
    let err =
        super::super::stand_in_role_delegation::validate_remote_intent(&followup_intent, &role_id)
            .unwrap_err();
    assert_eq!(err.code, "bad_request");
}

#[test]
fn same_name_repositories_disambiguate_and_validate_both_plan_and_prepare() {
    let _guard = crate::test_env::lock();
    let temp = tempfile::tempdir().unwrap();
    let repo_one = temp.path().join("org-a").join("service");
    let repo_two = temp.path().join("org-b").join("service");
    init_repo(&repo_one, "main", &[("one.txt", "1\n")]);
    init_repo(&repo_two, "main", &[("two.txt", "2\n")]);

    let fp = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert!(target_dir_name_valid("service", "service", fp));
    assert!(target_dir_name_valid("service-01234567", "service", fp));
    assert!(target_dir_name_valid("service-0123456789ab", "service", fp));
    assert!(!target_dir_name_valid("service-0123456", "service", fp));
    assert!(!target_dir_name_valid("service-sha256:0", "service", fp));
    assert!(!target_dir_name_valid("service-ffffffff", "service", fp));
    assert!(!target_dir_name_valid("../service", "service", fp));

    let runtime = crate::test_env::runtime();
    runtime.block_on(async {
        let (handler, root) = isolated_runtime_work_handler("same-name-repos");
        handler
            .worktrees
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(temp.path().join("worktrees").display().to_string()),
                ..Default::default()
            })
            .unwrap();

        let r1 = repo_one.display().to_string();
        let r2 = repo_two.display().to_string();
        let (planned, extra) = plan_task_worktrees_blocking(
            &handler.worktrees,
            "task-same-name",
            &r1,
            None,
            &[r1.clone(), r2.clone()],
            &[],
            true,
        )
        .unwrap();
        assert_eq!(planned.managed_worktree_paths.len(), 2);
        assert_ne!(
            planned.managed_worktree_paths[0],
            planned.managed_worktree_paths[1]
        );

        let mut turn = worktree_turn(
            "task-same-name",
            &planned.primary_scoped_path,
            vec![r1, r2],
            extra,
        );
        handler.prepare_deferred_worktree(&mut turn).await.unwrap();
        assert!(Path::new(&turn.request.runtime_workspace_roots[0])
            .join("one.txt")
            .is_file());
        assert!(Path::new(&turn.request.runtime_workspace_roots[1])
            .join("two.txt")
            .is_file());

        fs::remove_dir_all(root).unwrap();
    });
}
