// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) fn remove_existing_worktree(
    record: &mut ManagedWorktree,
    path: &Path,
    preserve_snapshot: bool,
    snapshot_dir: &Path,
    automatic: bool,
    register_snapshot: impl Fn(&ManagedWorktree) -> Result<(), String>,
    remove_checkout: impl FnOnce(&mut ManagedWorktree) -> Result<bool, String>,
) -> Result<bool, String> {
    if is_orphaned_worktree_residue(record, path) {
        if automatic {
            return Ok(false);
        }
        if preserve_snapshot {
            return Err(worktree_target_conflict(format!(
                "Cannot snapshot {} without a linked Git worktree",
                path.display()
            )));
        }
        return measure_stage(&record.worktree_id, "delete_orphaned_residue", || {
            fs::remove_dir_all(path)
                .map(|()| true)
                .map_err(|error| format!("Failed to remove {}: {error}", path.display()))
        });
    }
    let validated = measure_stage(&record.worktree_id, "delete_validate", || {
        validate_record_worktree_identity(record, path)
    });
    if automatic
        && matches!(&validated, Err(error) if error.starts_with("worktree_target_conflict:"))
    {
        return Ok(false);
    }
    validated?;
    if automatic
        && (!git_output(path, &["diff", "--cached", "--name-only", "--"], None)?.is_empty()
            || !git_output(
                path,
                &[
                    "ls-files",
                    "--others",
                    "--ignored",
                    "--exclude-standard",
                    "--directory",
                    "--no-empty-directory",
                ],
                None,
            )?
            .is_empty())
    {
        return Ok(false);
    }
    if preserve_snapshot {
        let Some(snapshot) = measure_stage(&record.worktree_id, "delete_snapshot", || {
            snapshot_worktree(path, snapshot_dir, automatic)
        })?
        else {
            return Ok(false);
        };
        record.pending_snapshot = Some(snapshot.clone());
        register_snapshot(record)?;
        git_output(
            path,
            &["update-ref", &snapshot.reference, &snapshot.commit],
            None,
        )?;
        record.promote_snapshot(snapshot);
        register_snapshot(record)?;
    }
    let worktree_id = record.worktree_id.clone();
    measure_stage(&worktree_id, "delete_remove_git_worktree", || {
        remove_checkout(record)
    })
}

fn is_orphaned_worktree_residue(record: &ManagedWorktree, path: &Path) -> bool {
    let marker = path.join(".git");
    match fs::symlink_metadata(&marker) {
        Err(error) => return error.kind() == std::io::ErrorKind::NotFound && path.is_dir(),
        Ok(metadata) if !metadata.is_file() => return false,
        _ => {}
    }
    let Some(common_dir) = record
        .git_common_dir
        .as_deref()
        .and_then(|dir| fs::canonicalize(dir).ok())
    else {
        return false;
    };
    let Ok(contents) = fs::read_to_string(&marker) else {
        return false;
    };
    let Some(target) = contents
        .trim_end_matches(['\r', '\n'])
        .strip_prefix("gitdir: ")
    else {
        return false;
    };
    let registration = path.join(target);
    // Pruning the last registration can remove worktrees/ itself. Resolve the
    // common directory, which still exists for both relative and absolute links.
    let Some(parent) = registration.parent() else {
        return false;
    };
    let owner = parent.parent().and_then(|dir| fs::canonicalize(dir).ok());
    if registration.file_name().is_none()
        || !parent.ends_with("worktrees")
        || owner.as_ref() != Some(&common_dir)
    {
        return false;
    }

    // Git can reuse a pruned registration name. Its gitdir backlink identifies
    // the current checkout even when rev-parse succeeds in the stale checkout.
    match fs::symlink_metadata(&registration) {
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        Ok(metadata) if metadata.is_dir() => fs::read_to_string(registration.join("gitdir"))
            .ok()
            .and_then(|backlink| {
                fs::canonicalize(registration.join(backlink.trim_end_matches(['\r', '\n']))).ok()
            })
            .filter(|registered| registered.ends_with(".git") && registered.is_file())
            .zip(fs::canonicalize(marker).ok())
            .is_some_and(|(registered, actual)| registered != actual),
        _ => false,
    }
}
