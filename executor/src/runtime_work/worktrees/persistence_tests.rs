// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::sync::Barrier;

#[test]
fn cleanup_survives_removed_source_worktree_and_recovers_failed_record() {
    let root = tempfile::tempdir().unwrap();
    let repository = root.path().join("repository");
    super::tests::initialize_repository(&repository);
    let source = root.path().join("source");
    super::tests::run_git(
        &repository,
        &["worktree", "add", "--detach", source.to_str().unwrap()],
    );
    let manager = WorktreeManager::new(root.path().join("runtime-work/worktrees.json"));
    manager
        .update_settings(WorktreeSettingsPatch {
            worktree_root: Some(root.path().join("managed").display().to_string()),
            ..WorktreeSettingsPatch::default()
        })
        .unwrap();
    let record = manager.prepare(&source, "task-1", None, false).unwrap();
    let path = Path::new(&record.path);
    super::tests::run_git(
        &repository,
        &["worktree", "remove", source.to_str().unwrap()],
    );
    let mut state = manager.load();
    let failed = state.records.get_mut(&normalized_path_key(path)).unwrap();
    failed.state = STATE_FAILED.to_owned();
    failed.last_error = Some("worktree_source_missing".to_owned());
    manager.save(&state).unwrap();

    let listed = manager.list(&[]).unwrap();
    assert_eq!(listed[0].0.state, STATE_ACTIVE);
    assert_eq!(listed[0].0.last_error, None);
    manager.delete(path, false).unwrap();
    assert!(!path.exists());
}

#[test]
fn cleanup_removes_orphaned_worktree_residue_after_git_removal() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    super::tests::initialize_repository(&source);
    let manager = WorktreeManager::new(root.path().join("runtime-work/worktrees.json"));
    manager
        .update_settings(WorktreeSettingsPatch {
            worktree_root: Some(root.path().join("managed").display().to_string()),
            ..WorktreeSettingsPatch::default()
        })
        .unwrap();
    let record = manager.prepare(&source, "task-1", None, false).unwrap();
    let path = PathBuf::from(&record.path);
    super::tests::run_git(&source, &["worktree", "remove", "--force", &record.path]);
    assert!(!path.exists());

    fs::create_dir_all(path.join(".pids")).unwrap();
    fs::write(path.join(".pids/terminal.pid"), "123\n").unwrap();
    let mut state = manager.load();
    let failed = state.records.get_mut(&normalized_path_key(&path)).unwrap();
    failed.state = STATE_FAILED.to_owned();
    failed.last_error =
        Some("worktree_target_conflict: Existing path is not a linked Git worktree".to_owned());
    manager.save(&state).unwrap();

    manager.delete(&path, false).unwrap();

    assert!(!path.exists());
    assert!(!manager
        .load()
        .records
        .contains_key(&normalized_path_key(&path)));
}

#[test]
fn cleanup_handles_pruned_and_reused_registrations() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    super::tests::initialize_repository(&source);
    super::tests::run_git(&source, &["config", "worktree.useRelativePaths", "true"]);
    let manager = WorktreeManager::new(root.path().join("runtime-work/worktrees.json"));
    manager
        .update_settings(WorktreeSettingsPatch {
            worktree_root: Some(root.path().join("managed").display().to_string()),
            ..Default::default()
        })
        .unwrap();

    for reuse in [false, true] {
        let record = manager.prepare(&source, "archived", None, false).unwrap();
        let path = Path::new(&record.path);
        let moved = root.path().join("moved");
        fs::rename(path, &moved).unwrap();
        super::tests::run_git(&source, &["worktree", "prune", "--expire", "now"]);
        fs::rename(&moved, path).unwrap();
        let live = root.path().join("live/source");
        if reuse {
            super::tests::run_git(
                &source,
                &["worktree", "add", "--detach", live.to_str().unwrap()],
            );
            assert_eq!(
                git_output(&live, &["rev-parse", "--absolute-git-dir"], None).unwrap(),
                git_output(path, &["rev-parse", "--absolute-git-dir"], None).unwrap()
            );
            fs::write(live.join("unsaved"), "keep").unwrap();
        }
        assert!(manager.delete(path, true).is_err());
        assert!(path.is_dir());
        manager.delete(path, false).unwrap();
        assert!(!path.exists());
        assert!(!manager
            .load()
            .records
            .contains_key(&normalized_path_key(path)));
        if reuse {
            assert_eq!(fs::read_to_string(live.join("unsaved")).unwrap(), "keep");
            super::tests::run_git(&live, &["status", "--porcelain"]);
            super::tests::run_git(
                &source,
                &["worktree", "remove", "--force", live.to_str().unwrap()],
            );
        }
    }
}

#[test]
fn snapshot_cleanup_preserves_recreated_residue_without_git_metadata() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    super::tests::initialize_repository(&source);
    let manager = WorktreeManager::new(root.path().join("runtime-work/worktrees.json"));
    manager
        .update_settings(WorktreeSettingsPatch {
            worktree_root: Some(root.path().join("managed").display().to_string()),
            ..WorktreeSettingsPatch::default()
        })
        .unwrap();
    let record = manager.prepare(&source, "task-1", None, false).unwrap();
    let path = PathBuf::from(&record.path);
    super::tests::run_git(&source, &["worktree", "remove", "--force", &record.path]);
    assert!(!path.exists());

    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("unsaved.txt"), "keep me\n").unwrap();

    let error = manager.delete(&path, true).unwrap_err();
    assert!(error.contains("linked Git worktree"), "{error}");
    assert_eq!(
        fs::read_to_string(path.join("unsaved.txt")).unwrap(),
        "keep me\n"
    );
    assert!(manager
        .load()
        .records
        .contains_key(&normalized_path_key(&path)));

    manager.delete(&path, false).unwrap();
    assert!(!path.exists());
}

#[test]
fn cleanup_still_rejects_worktree_from_another_repository() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    let other = root.path().join("other");
    super::tests::initialize_repository(&source);
    super::tests::initialize_repository(&other);
    let manager = WorktreeManager::new(root.path().join("runtime-work/worktrees.json"));
    manager
        .update_settings(WorktreeSettingsPatch {
            worktree_root: Some(root.path().join("managed").display().to_string()),
            ..WorktreeSettingsPatch::default()
        })
        .unwrap();
    let record = manager.prepare(&source, "task-1", None, false).unwrap();
    super::tests::run_git(&source, &["worktree", "remove", &record.path]);
    super::tests::run_git(&other, &["worktree", "add", "--detach", &record.path]);

    assert!(manager
        .delete(Path::new(&record.path), false)
        .unwrap_err()
        .contains("another repository"));
    assert!(Path::new(&record.path).exists());
}

#[test]
fn concurrent_state_writes_keep_temporary_files_independent() {
    let directory = tempfile::tempdir().unwrap();
    let state_path = directory.path().join("runtime-work/worktrees.json");
    let barrier = Barrier::new(8);
    let failures = std::thread::scope(|scope| {
        let writers = (0..8)
            .map(|_| {
                let state_path = &state_path;
                let barrier = &barrier;
                scope.spawn(move || {
                    let manager = WorktreeManager::new(state_path.clone());
                    let state = initial_worktree_state(state_path);
                    let mut failures = Vec::new();
                    for _ in 0..16 {
                        barrier.wait();
                        if let Err(error) = manager.save(&state) {
                            failures.push(error);
                        }
                    }
                    failures
                })
            })
            .collect::<Vec<_>>();
        writers
            .into_iter()
            .flat_map(|writer| writer.join().unwrap())
            .collect::<Vec<_>>()
    });

    assert!(
        failures.is_empty(),
        "concurrent writes failed: {failures:?}"
    );
    serde_json::from_slice::<WorktreeState>(&fs::read(&state_path).unwrap()).unwrap();
    let files = fs::read_dir(state_path.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect::<Vec<_>>();
    assert_eq!(files, ["worktrees.json"]);
}
