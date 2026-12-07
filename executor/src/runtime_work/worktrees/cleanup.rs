// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::io::Seek as _;
use std::process::Stdio;
use std::sync::LazyLock;

use super::*;

pub(super) fn with_registry_removal_lock(
    common_dir: &Path,
    remove: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    // Git inspects sibling registrations during removal. Keep this lock
    // separate from checkout lifetime locks so snapshots can run in parallel.
    static LOCKS: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = LazyLock::new(Mutex::default);
    let key = fs::canonicalize(common_dir)
        .map_err(|error| format!("Cannot identify Git common directory: {error}"))?;
    let lock_table = || {
        LOCKS
            .lock()
            .map_err(|_| "Git worktree registry locks are unavailable".to_owned())
    };
    let lock = Arc::clone(lock_table()?.entry(key.clone()).or_default());
    let result = lock
        .lock()
        .map_err(|_| "Git worktree registry lock is unavailable".to_owned())
        .and_then(|_guard| remove());

    // Drop this caller's reference under the table lock, so the last caller
    // can remove the entry without scanning other repositories.
    let mut locks = lock_table()?;
    if Arc::strong_count(&lock) == 2 {
        locks.remove(&key);
    }
    drop(lock);
    result
}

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
        && (has_staged_changes(path)?
            || git_output(
                path,
                &["ls-files", "--others", "--exclude-standard", "-z"],
                None,
            )?
            .split('\0')
            .any(|entry| entry.ends_with('/'))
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
    if automatic && checkout_has_transforms(path, snapshot_dir)? {
        return Ok(false);
    }
    if preserve_snapshot {
        let Some(snapshot) = measure_stage(&record.worktree_id, "delete_snapshot", || {
            snapshot_worktree(path, snapshot_dir, automatic)
        })?
        else {
            return Ok(false);
        };
        if automatic && !checkout_matches_snapshot(path, &snapshot.commit, snapshot_dir)? {
            return Ok(false);
        }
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

fn has_staged_changes(path: &Path) -> Result<bool, String> {
    let output = git_workspace_command(path, &["diff", "--cached", "--quiet", "--"], None)
        .output()
        .map_err(|error| error.to_string())?;
    match output.status.code() {
        Some(0) => Ok(false),
        Some(1) => Ok(true),
        _ => command_result(output).map(|_| false),
    }
}

fn checkout_uses_crlf(path: &Path) -> Result<(bool, bool), String> {
    let common_dir = git_common_dir(path)?;
    let config = |key| {
        let output = git_common_dir_command(&common_dir)
            .args(["config", "--get", key])
            .output()
            .map_err(|error| error.to_string())?;
        if output.status.code() == Some(1) {
            return Ok(String::new());
        }
        command_result(output)
    };
    let autocrlf = config("core.autocrlf")?.to_ascii_lowercase();
    let auto = matches!(autocrlf.as_str(), "true" | "yes" | "on" | "1");
    let text = auto
        || (autocrlf != "input"
            && match config("core.eol")?.to_ascii_lowercase().as_str() {
                "crlf" => true,
                "" | "native" => cfg!(windows),
                _ => false,
            });
    Ok((auto, text))
}

fn checkout_has_transforms(path: &Path, snapshot_dir: &Path) -> Result<bool, String> {
    fs::create_dir_all(snapshot_dir).map_err(|error| error.to_string())?;
    let files = git_workspace_command(
        path,
        &[
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ],
        None,
    )
    .output()
    .map_err(|error| error.to_string())?;
    if !files.status.success() {
        return command_result(files).map(|_| false);
    }
    let mut input = tempfile::tempfile_in(snapshot_dir).map_err(|error| error.to_string())?;
    input
        .write_all(&files.stdout)
        .map_err(|error| error.to_string())?;
    input.rewind().map_err(|error| error.to_string())?;
    let output = git_workspace_command(
        path,
        &[
            "check-attr",
            "-z",
            "--stdin",
            "filter",
            "working-tree-encoding",
            "ident",
            "eol",
        ],
        None,
    )
    .stdin(Stdio::from(input))
    .output()
    .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return command_result(output).map(|_| false);
    }
    Ok(output
        .stdout
        .split(|byte| *byte == 0)
        .skip(2)
        .step_by(3)
        .any(|value| value != b"unspecified" && value != b"unset"))
}

// Check the raw blob bytes, without allowing clean filters or line-ending
// normalization to hide data the checkout cannot recover from the snapshot.
pub(super) fn checkout_matches_snapshot(
    path: &Path,
    commit: &str,
    snapshot_dir: &Path,
) -> Result<bool, String> {
    let parent = format!("{commit}^");
    let heads = git_output(path, &["rev-parse", "HEAD", &parent], None)?;
    if !heads
        .split_once('\n')
        .is_some_and(|(head, parent)| head == parent)
    {
        return Ok(false);
    }
    if has_staged_changes(path)? || checkout_has_transforms(path, snapshot_dir)? {
        return Ok(false);
    }
    let tree = git_workspace_command(path, &["ls-tree", "-rz", commit], None)
        .output()
        .map_err(|error| error.to_string())?;
    if !tree.status.success() {
        return command_result(tree).map(|_| false);
    }
    let Ok(tree) = String::from_utf8(tree.stdout) else {
        return Ok(false);
    };
    let mut files = Vec::new();
    for entry in tree.split_terminator('\0') {
        let Some((header, name)) = entry.split_once('\t') else {
            return Ok(false);
        };
        let mut fields = header.split_ascii_whitespace();
        let Some(mode @ ("100644" | "100755")) = fields.next() else {
            return Ok(false);
        };
        if fields.next() != Some("blob") {
            return Ok(false);
        }
        let Some(hash) = fields.next() else {
            return Ok(false);
        };
        let relative = Path::new(name);
        if !relative
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)))
        {
            return Ok(false);
        }
        let mut full_path = path.to_path_buf();
        let mut components = relative.components().peekable();
        while let Some(component) = components.next() {
            full_path.push(component);
            let metadata = match fs::symlink_metadata(&full_path) {
                Ok(metadata) if !metadata.file_type().is_symlink() => metadata,
                _ => return Ok(false),
            };
            if components.peek().is_none() {
                if !metadata.is_file() {
                    return Ok(false);
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if (metadata.permissions().mode() & 0o100 != 0) != (mode == "100755") {
                        return Ok(false);
                    }
                }
                #[cfg(not(unix))]
                let _ = mode;
            }
        }
        files.push((name, hash));
    }
    let mut input = tempfile::tempfile_in(snapshot_dir).map_err(|error| error.to_string())?;
    for (name, _) in &files {
        let quoted = name
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('\n', "\\n")
            .replace('\r', "\\r")
            .replace('\t', "\\t");
        writeln!(input, "\"{quoted}\"").map_err(|error| error.to_string())?;
    }
    input.rewind().map_err(|error| error.to_string())?;
    let hashes = git_workspace_command(
        path,
        &["hash-object", "--no-filters", "--stdin-paths"],
        None,
    )
    .stdin(Stdio::from(input))
    .output()
    .map_err(|error| error.to_string())?;
    if !hashes.status.success()
        || !String::from_utf8_lossy(&hashes.stdout)
            .lines()
            .eq(files.iter().map(|(_, hash)| *hash))
    {
        return Ok(false);
    }
    let index = tempfile::tempdir_in(snapshot_dir).map_err(|error| error.to_string())?;
    let index_path = index.path().join("index");
    let envs = [(
        "GIT_INDEX_FILE",
        index_path.to_str().ok_or("Invalid snapshot index path")?,
    )];
    git_output(path, &["read-tree", commit], Some(&envs))?;
    if !git_output(path, &["ls-files", "--others", "-z"], Some(&envs))?.is_empty() {
        return Ok(false);
    }
    let (auto, text) = checkout_uses_crlf(path)?;
    if !text {
        return Ok(true);
    }
    let eol = git_output(path, &["ls-files", "--eol", "-z"], Some(&envs))?;
    Ok(!eol.split('\0').any(|entry| {
        let Some((info, _)) = entry.split_once('\t') else {
            return false;
        };
        let mut fields = info.split_ascii_whitespace();
        matches!(fields.next(), Some("i/lf" | "i/mixed"))
            && match fields.nth(1) {
                Some("attr/-text") => false,
                Some("attr/") => auto,
                _ => true,
            }
    }))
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
