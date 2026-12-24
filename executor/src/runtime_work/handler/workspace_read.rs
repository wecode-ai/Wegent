// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Read-only workspace operations for an opted-in remote task client.

use std::{
    collections::HashMap,
    fs,
    path::{Component, Path, PathBuf},
    time::Duration,
};

use serde_json::Value;

use super::*;
use crate::local::{
    command::{CommandHandler, CommandRequest, CommandResult, GIT_BRANCH_LIST_ARGV},
    git_commands::{branch_diff, branch_diff_shortstat, review},
    native_git::run_git_capture,
    turn_file_changes_commands::turn_file_changes,
    workspace_files::{execute_workspace_file_command, read_attachment_chunk},
};

const MAX_DIFF_BYTES: usize = 5 * 1024 * 1024;
const MAX_BROWSED_DIRECTORIES: usize = 500;
const MAX_SCANNED_DIRECTORY_ENTRIES: usize = 5_000;
const MAX_TASK_ATTACHMENT_BYTES: u64 = 100 * 1024 * 1024;
const TASK_ATTACHMENT_READ_COMMAND: &str = "task_attachment_read_file_chunk";
const MAX_METADATA_BYTES: usize = 4096;
const MAX_BRANCH_LIST_BYTES: usize = 64 * 1024;
const METADATA_TIMEOUT_SECS: f64 = 10.0;
const DIFF_TIMEOUT_SECS: f64 = 30.0;

impl RuntimeWorkRpcHandler {
    pub(super) async fn browse_project_directories(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let home = crate::local::command::configured_home_dir().ok_or_else(|| {
            AppIpcError::new("invalid_workspace_path", "Home directory is unavailable")
        })?;
        let requested_path = match payload.get("path") {
            None | Some(Value::Null) => None,
            Some(Value::String(path)) if !path.is_empty() && path.trim() == path => {
                Some(path.clone())
            }
            _ => return Err(AppIpcError::new("bad_request", "Invalid directory path")),
        };
        let show_hidden = payload
            .get("showHidden")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        tokio::task::spawn_blocking(move || {
            browse_directories_within_root(&home, requested_path.as_deref(), show_hidden)
        })
        .await
        .map_err(|error| AppIpcError::new("internal_error", error.to_string()))?
    }

    pub(super) async fn read_workspace(&self, payload: Value) -> Result<Value, AppIpcError> {
        let command_key = string_field(&payload, "commandKey")
            .ok_or_else(|| AppIpcError::new("bad_request", "commandKey is required"))?;
        if command_key == TASK_ATTACHMENT_READ_COMMAND {
            return self.read_task_attachment_chunk(&payload).await;
        }
        let root = required_path(&payload, "root")?;
        let path = required_path(&payload, "path")?;
        if payload.get("taskId").is_some() && string_field(&payload, "taskId").is_none() {
            return Err(AppIpcError::new(
                "bad_request",
                "taskId must be a nonempty string",
            ));
        }
        if !path.starts_with(&root) || !self.remote_read_root_is_allowed(&root, &payload) {
            return Err(AppIpcError::new(
                "workspace_access_denied",
                "The requested path is outside the selected task or project workspace",
            ));
        }
        let args = match payload.get("args") {
            None => vec![],
            Some(Value::Array(items)) => items
                .iter()
                .map(|item| item.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
                .ok_or_else(|| AppIpcError::new("bad_request", "args must contain strings"))?,
            _ => return Err(AppIpcError::new("bad_request", "args must be an array")),
        };
        let path = path.to_string_lossy().into_owned();
        let continuation = review::supports(&command_key) && args.len() == 4 && args[0] == "file";
        if !continuation && command_key.starts_with("git_") {
            let within = git_repository_is_within(&root, &path).await;
            if command_key == "git_is_worktree" {
                return serde_json::to_value(CommandResult::ok(
                    if within { "true" } else { "false" }.to_owned(),
                ))
                .map_err(|error| AppIpcError::new("internal_error", error.to_string()));
            }
            if !within {
                return serde_json::to_value(CommandResult::error(
                    "Git repository is outside the selected workspace".to_owned(),
                    0.0,
                    false,
                ))
                .map_err(|error| AppIpcError::new("internal_error", error.to_string()));
            }
        }
        let result = match command_key.as_str() {
            "workspace_tree" | "workspace_read_text_file" | "workspace_read_file_chunk" => {
                execute_workspace_file_command(&command_key, Some(path), args).await
            }
            key if review::supports(key) && !args.is_empty() => {
                return Ok(self
                    .diff_pages
                    .read(root, &path, string_field(&payload, "taskId"), key, &args)
                    .await);
            }
            "git_branch_diff" => {
                branch_diff(
                    Some(path),
                    &HashMap::new(),
                    DIFF_TIMEOUT_SECS,
                    MAX_DIFF_BYTES,
                )
                .await
            }
            "git_branch_diff_shortstat" => {
                branch_diff_shortstat(
                    Some(path),
                    &HashMap::new(),
                    METADATA_TIMEOUT_SECS,
                    MAX_METADATA_BYTES,
                )
                .await
            }
            "git_branch"
            | "git_branch_list"
            | "git_status_porcelain"
            | "git_remote_url"
            | "git_diff_unstaged"
            | "git_diff_staged"
            | "git_diff_last_commit" => read_git(&command_key, path).await,
            "turn_file_changes_review" => {
                let artifact_id = args
                    .first()
                    .ok_or_else(|| AppIpcError::new("bad_request", "artifact id is required"))?;
                turn_file_changes(
                    "review",
                    artifact_id,
                    Some(&path),
                    &HashMap::new(),
                    MAX_DIFF_BYTES,
                )
                .await
            }
            "search" => {
                return self
                    .search_workspace_at_root(Path::new(&path), &payload)
                    .await;
            }
            _ => {
                return Err(AppIpcError::new(
                    "bad_request",
                    "Unsupported workspace read",
                ))
            }
        };
        serde_json::to_value(result)
            .map_err(|error| AppIpcError::new("internal_error", error.to_string()))
    }

    async fn read_task_attachment_chunk(&self, payload: &Value) -> Result<Value, AppIpcError> {
        let task_id = string_field(payload, "taskId")
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let attachment_id = match payload.get("attachmentId") {
            None | Some(Value::Null) => None,
            Some(value) => Some(value.as_i64().ok_or_else(|| {
                AppIpcError::new("bad_request", "attachmentId must be an integer")
            })?),
        };
        let path_hint =
            string_field(payload, "attachmentPath").or_else(|| string_field(payload, "path"));
        if attachment_id.is_none() && path_hint.is_none() {
            return Err(AppIpcError::new(
                "bad_request",
                "attachmentId or attachmentPath is required",
            ));
        }
        let offset = parse_task_attachment_offset(payload)?;
        let store = self.store.clone();
        let chunk = tokio::task::spawn_blocking(move || {
            let (workspace_path, recorded_path) = store.task_attachment_path(
                &task_id,
                attachment_id,
                path_hint.as_deref(),
                Duration::from_secs_f64(METADATA_TIMEOUT_SECS),
            )?;
            let authorized_roots = task_attachment_authorized_roots(&workspace_path);
            read_verified_task_attachment_chunk(&recorded_path, &authorized_roots, offset)
        })
        .await
        .map_err(|error| AppIpcError::new("internal_error", error.to_string()))??;

        serde_json::to_value(CommandResult::ok(chunk))
            .map_err(|error| AppIpcError::new("internal_error", error.to_string()))
    }

    fn remote_read_root_is_allowed(&self, root: &Path, payload: &Value) -> bool {
        if let Some(task_id) = string_field(payload, "taskId") {
            return self.store.get_task_summary(&task_id).is_some_and(|task| {
                task.status != "archived"
                    && fs::canonicalize(task.workspace_path)
                        .is_ok_and(|path| root.starts_with(path))
            });
        }
        CodexGlobalProjectIndex::load().contains_active_local_root(root)
    }
}

fn parse_task_attachment_offset(payload: &Value) -> Result<u64, AppIpcError> {
    if let Some(args) = payload.get("args") {
        let items = args
            .as_array()
            .ok_or_else(|| AppIpcError::new("bad_request", "args must be an array"))?;
        if items.len() != 1 {
            return Err(AppIpcError::new(
                "bad_request",
                "args must contain the byte offset",
            ));
        }
        let raw = items[0]
            .as_str()
            .ok_or_else(|| AppIpcError::new("bad_request", "offset must be a string"))?;
        return raw
            .parse::<u64>()
            .map_err(|_| AppIpcError::new("bad_request", "offset must be a non-negative integer"));
    }
    match payload.get("offset") {
        None | Some(Value::Null) => Ok(0),
        Some(value) => value.as_u64().ok_or_else(|| {
            AppIpcError::new("bad_request", "offset must be a non-negative integer")
        }),
    }
}

fn task_attachment_authorized_roots(workspace_path: &str) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let trimmed_workspace = workspace_path.trim();
    if !trimmed_workspace.is_empty() {
        candidates.push(PathBuf::from(trimmed_workspace));
    }
    candidates.push(
        crate::config::paths::executor_home()
            .join("workspace")
            .join("attachments"),
    );
    if let Some(home) = crate::local::command::configured_home_dir() {
        candidates.push(home.join(".wework/workspace/attachments"));
        candidates.push(home.join(".wegent-executor/workspace/attachments"));
        candidates.push(home.join(".wegent/workbench/executor/workspace/attachments"));
        candidates.push(home.join(".wecode/wegent-executor/workspace/attachments"));
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    for candidate in candidates {
        let Ok(canonical) = fs::canonicalize(&candidate) else {
            continue;
        };
        if canonical.is_dir() && !roots.iter().any(|existing| existing == &canonical) {
            roots.push(canonical);
        }
    }
    roots
}

fn read_verified_task_attachment_chunk(
    recorded_path: &str,
    authorized_roots: &[PathBuf],
    offset: u64,
) -> Result<Value, AppIpcError> {
    if recorded_path.contains('\0') {
        return Err(AppIpcError::new(
            "workspace_access_denied",
            "Attachment path is invalid",
        ));
    }
    let path = Path::new(recorded_path);
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(AppIpcError::new(
            "workspace_access_denied",
            "Attachment path must be a normalized absolute path",
        ));
    }
    let link_meta = fs::symlink_metadata(path).map_err(|_| {
        AppIpcError::new("invalid_workspace_path", "Attachment file is unavailable")
    })?;
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        return Err(AppIpcError::new(
            "workspace_access_denied",
            "Attachment target must be a regular non-symlink file",
        ));
    }
    if link_meta.len() > MAX_TASK_ATTACHMENT_BYTES {
        return Err(AppIpcError::new(
            "workspace_access_denied",
            "Attachment exceeds maximum readable size",
        ));
    }
    let parent = path.parent().ok_or_else(|| {
        AppIpcError::new(
            "workspace_access_denied",
            "Attachment parent directory is invalid",
        )
    })?;
    let canonical_parent = fs::canonicalize(parent).map_err(|_| {
        AppIpcError::new(
            "invalid_workspace_path",
            "Attachment directory is unavailable",
        )
    })?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .ok_or_else(|| {
            AppIpcError::new("workspace_access_denied", "Attachment file name is invalid")
        })?;
    let canonical_file = fs::canonicalize(path).map_err(|_| {
        AppIpcError::new("invalid_workspace_path", "Attachment file is unavailable")
    })?;
    if canonical_file.parent() != Some(canonical_parent.as_path()) {
        return Err(AppIpcError::new(
            "workspace_access_denied",
            "Attachment path resolved outside its recorded directory",
        ));
    }
    if !authorized_roots
        .iter()
        .any(|root| canonical_file.starts_with(root) && canonical_parent.starts_with(root))
    {
        return Err(AppIpcError::new(
            "workspace_access_denied",
            "Attachment path is outside the task workspace and managed attachment roots",
        ));
    }
    let mut chunk = read_attachment_chunk(
        &canonical_parent,
        &[file_name.to_owned(), offset.to_string()],
        MAX_TASK_ATTACHMENT_BYTES,
    )
    .map_err(|error| AppIpcError::new("invalid_workspace_path", error))?;
    // Redact the host filesystem directory so personal paths are never echoed in RPC responses.
    if let Some(object) = chunk.as_object_mut() {
        object.insert("path".to_owned(), Value::String(file_name.to_owned()));
    }
    Ok(chunk)
}

// Only offer paths that the project registry can persist without changing their identity.
fn project_directory_path(path: &Path) -> Option<String> {
    path.to_str()?;
    let value = crate::path_compat::strip_windows_verbatim_prefix(path)
        .into_os_string()
        .into_string()
        .ok()?;
    (normalize_workspace_path(&value) == value).then_some(value)
}

fn browse_directories_within_root(
    home_root: &Path,
    requested_path: Option<&str>,
    show_hidden: bool,
) -> Result<Value, AppIpcError> {
    let canonical_home = fs::canonicalize(home_root)
        .map_err(|_| AppIpcError::new("invalid_workspace_path", "Home directory is unavailable"))?;
    if !canonical_home.is_dir() {
        return Err(AppIpcError::new(
            "invalid_workspace_path",
            "Home directory is not a directory",
        ));
    }
    let canonical_target = match requested_path {
        None => canonical_home.clone(),
        Some(raw) => {
            let candidate = Path::new(raw);
            if !candidate.is_absolute() {
                return Err(AppIpcError::new("bad_request", "path must be absolute"));
            }
            let resolved = fs::canonicalize(candidate).map_err(|_| {
                AppIpcError::new("invalid_workspace_path", "Directory is unavailable")
            })?;
            if !resolved.is_dir() {
                return Err(AppIpcError::new(
                    "invalid_workspace_path",
                    "Requested path is not a directory",
                ));
            }
            if !resolved.starts_with(&canonical_home) {
                return Err(AppIpcError::new(
                    "workspace_access_denied",
                    "The requested directory is outside the user home directory",
                ));
            }
            resolved
        }
    };

    let invalid = || {
        AppIpcError::new(
            "invalid_workspace_path",
            "Directory path cannot be represented as a project root",
        )
    };
    let home_path = project_directory_path(&canonical_home).ok_or_else(invalid)?;
    let current_path = project_directory_path(&canonical_target).ok_or_else(invalid)?;
    let read_dir = fs::read_dir(&canonical_target).map_err(|_| {
        AppIpcError::new(
            "invalid_workspace_path",
            "Unable to list directory contents",
        )
    })?;

    let mut candidates = Vec::new();
    let mut truncated = false;
    for (scanned, entry) in read_dir.flatten().enumerate() {
        if scanned >= MAX_SCANNED_DIRECTORY_ENTRIES {
            truncated = true;
            break;
        }
        let Ok(name) = entry.file_name().into_string() else {
            truncated = true;
            continue;
        };
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() && !file_type.is_symlink() {
            continue;
        }
        candidates.push((name, entry.path()));
    }

    candidates.sort_by_cached_key(|(name, _)| (name.to_lowercase(), name.clone()));
    let mut entries = Vec::new();
    for (name, path) in candidates {
        let Ok(canonical_child) = fs::canonicalize(path) else {
            continue;
        };
        if !canonical_child.is_dir() || !canonical_child.starts_with(&canonical_home) {
            continue;
        }
        if entries.len() == MAX_BROWSED_DIRECTORIES {
            truncated = true;
            break;
        }
        let Some(child) = project_directory_path(&canonical_child) else {
            truncated = true;
            continue;
        };
        entries.push((name, child));
    }

    let parent_path = canonical_target
        .parent()
        .filter(|parent| parent.starts_with(&canonical_home))
        .and_then(project_directory_path);

    Ok(serde_json::json!({
        "homePath": home_path,
        "path": current_path,
        "parentPath": parent_path,
        "entries": entries
            .into_iter()
            .map(|(name, path)| serde_json::json!({ "name": name, "path": path }))
            .collect::<Vec<_>>(),
        "truncated": truncated,
    }))
}

fn required_path(payload: &Value, field: &str) -> Result<std::path::PathBuf, AppIpcError> {
    let value = string_field(payload, field)
        .ok_or_else(|| AppIpcError::new("bad_request", format!("{field} is required")))?;
    let path = Path::new(&value);
    if !path.is_absolute() {
        return Err(AppIpcError::new(
            "bad_request",
            format!("{field} must be absolute"),
        ));
    }
    let path = fs::canonicalize(path)
        .map_err(|_| AppIpcError::new("invalid_workspace_path", "Workspace path is unavailable"))?;
    if !path.is_dir() {
        return Err(AppIpcError::new(
            "invalid_workspace_path",
            "Workspace path is not a directory",
        ));
    }
    Ok(path)
}

async fn read_git(command_key: &str, path: String) -> CommandResult {
    let (argv, timeout_seconds, max_output_bytes): (&[&str], f64, usize) = match command_key {
        "git_branch" => (
            &["git", "symbolic-ref", "--quiet", "--short", "HEAD"],
            METADATA_TIMEOUT_SECS,
            MAX_METADATA_BYTES,
        ),
        "git_branch_list" => (
            GIT_BRANCH_LIST_ARGV,
            METADATA_TIMEOUT_SECS,
            MAX_BRANCH_LIST_BYTES,
        ),
        "git_status_porcelain" => (
            &["git", "--no-optional-locks", "status", "--porcelain"],
            METADATA_TIMEOUT_SECS,
            MAX_METADATA_BYTES,
        ),
        "git_remote_url" => (
            &["git", "remote", "get-url", "origin"],
            METADATA_TIMEOUT_SECS,
            MAX_METADATA_BYTES,
        ),
        "git_diff_unstaged" => (
            &["git", "--no-optional-locks", "diff", "--binary", "--"],
            DIFF_TIMEOUT_SECS,
            MAX_DIFF_BYTES,
        ),
        "git_diff_staged" => (
            &[
                "git",
                "--no-optional-locks",
                "diff",
                "--binary",
                "--cached",
                "--",
            ],
            DIFF_TIMEOUT_SECS,
            MAX_DIFF_BYTES,
        ),
        "git_diff_last_commit" => (
            &[
                "git",
                "--no-optional-locks",
                "diff",
                "--binary",
                "HEAD~1..HEAD",
                "--",
            ],
            DIFF_TIMEOUT_SECS,
            MAX_DIFF_BYTES,
        ),
        _ => unreachable!(),
    };
    CommandHandler
        .execute(CommandRequest {
            command_key: Some(command_key.to_owned()),
            command: argv.join(" "),
            argv: argv.iter().map(|arg| (*arg).to_owned()).collect(),
            cwd: Some(path),
            env: HashMap::new(),
            timeout_seconds,
            max_output_bytes,
        })
        .await
}

async fn git_repository_is_within(root: &Path, path: &str) -> bool {
    let args = ["--no-optional-locks", "rev-parse", "--show-toplevel"].map(str::to_owned);
    let Ok(result) = run_git_capture(
        &args,
        Some(Path::new(path)),
        &HashMap::new(),
        Duration::from_secs(METADATA_TIMEOUT_SECS as u64),
        MAX_METADATA_BYTES,
    )
    .await
    else {
        return false;
    };
    result.success
        && std::str::from_utf8(&result.stdout)
            .ok()
            .and_then(|path| fs::canonicalize(path.trim()).ok())
            .is_some_and(|git_root| git_root.starts_with(root))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work::{response::RuntimeTaskLink, store::RuntimeWorkStore};
    use serde_json::json;
    use std::process::Command;

    #[tokio::test]
    async fn task_worktree_reads_stay_inside_the_current_worktree() {
        let root = tempfile::tempdir().unwrap();
        let worktree = root.path().join("worktree");
        let other = root.path().join("other");
        fs::create_dir_all(worktree.join("src")).unwrap();
        fs::create_dir_all(&other).unwrap();
        fs::write(worktree.join("src/main.rs"), "fn main() {}").unwrap();
        fs::write(other.join("private.txt"), "private").unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("device-1", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("task-index.json"));
        handler.store.upsert_task(RuntimeTaskLink::new_pending(
            "task-1".to_owned(),
            worktree.display().to_string(),
            "Task".to_owned(),
        ));
        let read = |path: &Path, command_key: &str, args: Vec<&str>| {
            json!({
                "root": worktree,
                "path": path,
                "taskId": "task-1",
                "commandKey": command_key,
                "args": args,
            })
        };
        let listing = handler
            .read_workspace(read(&worktree, "workspace_tree", vec![]))
            .await
            .unwrap();
        assert_eq!(listing["success"], true);
        let file = handler
            .read_workspace(read(
                &worktree.join("src"),
                "workspace_read_text_file",
                vec!["main.rs"],
            ))
            .await
            .unwrap();
        assert_eq!(file["stdout"]["content"], "fn main() {}");
        assert!(handler
            .read_workspace(read(&other, "workspace_tree", vec![]))
            .await
            .is_err());
        assert!(handler
            .read_workspace(read(&worktree, "workspace_write_text_file", vec![]))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn task_reads_use_the_actual_git_worktree_not_its_source_repository() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        let worktree = root.path().join("task-worktree");
        fs::create_dir(&source).unwrap();
        let git = |directory: &Path, args: &[&str]| {
            let output = Command::new("git")
                .arg("-C")
                .arg(directory)
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&source, &["init", "-b", "main"]);
        fs::write(source.join("source-only.txt"), "source").unwrap();
        git(&source, &["add", "."]);
        git(
            &source,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.test",
                "commit",
                "-m",
                "base",
            ],
        );
        git(
            &source,
            &[
                "worktree",
                "add",
                "-b",
                "mobile",
                worktree.to_str().unwrap(),
            ],
        );
        let mut handler = RuntimeWorkRpcHandler::new("device-1", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("task-index.json"));
        handler.store.upsert_task(RuntimeTaskLink::new_pending(
            "task-1".to_owned(),
            worktree.display().to_string(),
            "Task".to_owned(),
        ));
        let branch = handler
            .read_workspace(json!({
                "root": worktree,
                "path": worktree,
                "taskId": "task-1",
                "commandKey": "git_branch",
            }))
            .await
            .unwrap();
        assert_eq!(branch["stdout"].as_str().unwrap().trim(), "mobile");
        fs::write(worktree.join("source-only.txt"), "source\nupdated\n").unwrap();
        let shortstat = handler
            .read_workspace(json!({
                "root": worktree,
                "path": worktree,
                "taskId": "task-1",
                "commandKey": "git_branch_diff_shortstat",
            }))
            .await
            .unwrap();
        assert_eq!(shortstat["success"], true);
        assert!(shortstat["stdout"]
            .as_str()
            .unwrap()
            .contains("2 insertions(+)"));
        let branches = handler
            .read_workspace(json!({
                "root": worktree,
                "path": worktree,
                "taskId": "task-1",
                "commandKey": "git_branch_list",
            }))
            .await
            .unwrap();
        assert_eq!(branches["success"], true);
        assert!(branches["stdout"].as_str().unwrap().contains("mobile"));
        let status = handler
            .read_workspace(json!({
                "root": worktree,
                "path": worktree,
                "taskId": "task-1",
                "commandKey": "git_status_porcelain",
            }))
            .await
            .unwrap();
        assert_eq!(status["success"], true);
        assert!(status["stdout"]
            .as_str()
            .unwrap()
            .contains("source-only.txt"));
        let source_read = handler
            .read_workspace(json!({
                "root": source,
                "path": source,
                "taskId": "task-1",
                "commandKey": "workspace_tree",
            }))
            .await;
        assert!(source_read.is_err());
    }

    #[test]
    fn project_directory_browsing_stays_confined_to_home_and_returns_only_directories() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let outside = root.path().join("outside");
        let projects = home.join("github");
        let nested = projects.join("alpha");
        let hidden = home.join(".secret");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(&hidden).unwrap();
        fs::write(home.join("notes.txt"), "hello").unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, home.join("escape-link")).unwrap();

        let home_listing = browse_directories_within_root(&home, None, false).unwrap();
        assert_eq!(home_listing["parentPath"], Value::Null);
        let names: Vec<&str> = home_listing["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["name"].as_str())
            .collect();
        assert_eq!(names, vec!["github"]);
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let invalid = std::ffi::OsStr::from_bytes(&[0xff]);
            assert!(project_directory_path(&home.join(invalid)).is_none());
            assert!(project_directory_path(&home.join("�")).is_some());
            for ambiguous in ["github ", "github\\"] {
                fs::create_dir(home.join(ambiguous)).unwrap();
            }
            let listing = browse_directories_within_root(&home, None, false).unwrap();
            assert_eq!(listing["entries"], home_listing["entries"]);
            assert_eq!(listing["truncated"], true);
        }

        let sub_listing =
            browse_directories_within_root(&home, Some(projects.to_str().unwrap()), false).unwrap();
        let expected_home =
            crate::path_compat::strip_windows_verbatim_prefix(&fs::canonicalize(&home).unwrap())
                .to_string_lossy()
                .into_owned();
        assert_eq!(sub_listing["parentPath"].as_str().unwrap(), expected_home);
        assert!(!sub_listing["homePath"]
            .as_str()
            .unwrap()
            .starts_with(r"\\?\"));
        assert!(!sub_listing["path"].as_str().unwrap().starts_with(r"\\?\"));
        let sub_names: Vec<&str> = sub_listing["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["name"].as_str())
            .collect();
        assert_eq!(sub_names, vec!["alpha"]);

        assert!(
            browse_directories_within_root(&home, Some(outside.to_str().unwrap()), false).is_err()
        );
        #[cfg(unix)]
        assert!(browse_directories_within_root(
            &home,
            Some(home.join("escape-link").to_str().unwrap()),
            false
        )
        .is_err());
        assert!(browse_directories_within_root(&home, Some("relative/path"), false).is_err());
    }

    #[tokio::test]
    async fn task_attachment_chunk_reads_only_verified_non_archived_recorded_files() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        let workspace_attachments = workspace.join(".wegent/attachments/1");
        let draft_dir = root
            .path()
            .join(".wegent-executor/workspace/attachments/draft/1");
        let secret_dir = root.path().join("private");
        fs::create_dir_all(&workspace_attachments).unwrap();
        fs::create_dir_all(&draft_dir).unwrap();
        fs::create_dir_all(&secret_dir).unwrap();

        let image_path = workspace_attachments.join("image.png");
        let second_path = workspace_attachments.join("second.png");
        let draft_image_path = draft_dir.join("draft.png");
        let secret_path = secret_dir.join("secret.txt");
        fs::write(&image_path, b"PNGDATA").unwrap();
        fs::write(&second_path, b"SECOND").unwrap();
        fs::write(&draft_image_path, b"DRAFTIMG").unwrap();
        fs::write(&secret_path, b"TOP_SECRET").unwrap();

        #[cfg(unix)]
        let symlink_path = workspace_attachments.join("link.png");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret_path, &symlink_path).unwrap();
        #[cfg(unix)]
        let parent_escape_dir = workspace_attachments.join("escape-dir");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret_dir, &parent_escape_dir).unwrap();

        let mut handler = RuntimeWorkRpcHandler::new("device-1", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("task-index.json"));

        let mut task = RuntimeTaskLink::new_pending(
            "task-1".to_owned(),
            workspace.display().to_string(),
            "Task 1".to_owned(),
        );
        let mut attachments = vec![
            json!({
                "id": -1001,
                "filename": "image.png",
                "local_path": image_path.to_string_lossy(),
            }),
            json!({
                "id": -1,
                "filename": "image.png",
                "local_path": image_path.to_string_lossy(),
            }),
            json!({
                "id": -1,
                "filename": "second.png",
                "local_path": second_path.to_string_lossy(),
            }),
            // Simulated injected out-of-root path recorded directly in runtime_handle.
            json!({
                "id": -1003,
                "filename": "secret.txt",
                "local_path": secret_path.to_string_lossy(),
            }),
        ];
        #[cfg(unix)]
        attachments.push(json!({
            "id": -1002,
            "filename": "link.png",
            "local_path": symlink_path.to_string_lossy(),
        }));
        #[cfg(unix)]
        attachments.push(json!({
            "id": -1004,
            "filename": "secret.txt",
            "local_path": parent_escape_dir.join("secret.txt").to_string_lossy(),
        }));
        task.runtime_handle = json!({
            "userMessagePresentations": [{
                "clientUserMessageId": "msg-1",
                "attachments": attachments,
            }]
        });
        handler.store.upsert_task(task);

        let mut archived = RuntimeTaskLink::new_pending(
            "task-archived".to_owned(),
            workspace.display().to_string(),
            "Archived".to_owned(),
        );
        archived.status = "archived".to_owned();
        archived.runtime_handle = json!({
            "userMessagePresentations": [{
                "clientUserMessageId": "msg-2",
                "attachments": [{
                    "id": -2001,
                    "filename": "image.png",
                    "local_path": image_path.to_string_lossy(),
                }]
            }]
        });
        handler.store.upsert_task(archived);

        // Allowed: recorded attachment inside the task workspace returns bytes and redacts host path.
        let ok = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-1",
                "attachmentId": -1001,
                "args": ["0"],
            }))
            .await
            .unwrap();
        assert_eq!(ok["success"], true);
        assert_eq!(ok["stdout"]["name"], "image.png");
        assert_eq!(ok["stdout"]["path"], "image.png");
        assert_eq!(ok["stdout"]["size"], 7);
        assert_eq!(ok["stdout"]["eof"], true);

        // Allowed: file inside an explicit managed attachment root passes root confinement.
        let managed_roots =
            vec![
                fs::canonicalize(root.path().join(".wegent-executor/workspace/attachments"))
                    .unwrap(),
            ];
        let managed_ok = read_verified_task_attachment_chunk(
            draft_image_path.to_str().unwrap(),
            &managed_roots,
            0,
        )
        .unwrap();
        assert_eq!(managed_ok["path"], "draft.png");
        assert_eq!(managed_ok["size"], 8);

        // Disambiguating duplicate synthetic IDs requires exact path hint.
        let ambiguous = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-1",
                "attachmentId": -1,
                "args": ["0"],
            }))
            .await
            .unwrap_err();
        assert_eq!(ambiguous.code, "workspace_access_denied");

        let disambiguated = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-1",
                "attachmentId": -1,
                "attachmentPath": second_path.to_string_lossy(),
                "args": ["0"],
            }))
            .await
            .unwrap();
        assert_eq!(disambiguated["stdout"]["name"], "second.png");
        assert_eq!(disambiguated["stdout"]["size"], 6);

        // Rejected: arbitrary unrecorded file outside workspace.
        let unrecorded = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-1",
                "attachmentPath": secret_path.to_string_lossy(),
                "args": ["0"],
            }))
            .await
            .unwrap_err();
        assert_eq!(unrecorded.code, "workspace_access_denied");

        // Rejected: even if an out-of-root path is recorded in runtime_handle, confinement blocks it.
        let injected = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-1",
                "attachmentId": -1003,
                "args": ["0"],
            }))
            .await
            .unwrap_err();
        assert_eq!(injected.code, "workspace_access_denied");

        // Rejected: archived task cannot expose local attachments.
        let archived_err = handler
            .read_workspace(json!({
                "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                "taskId": "task-archived",
                "attachmentId": -2001,
                "args": ["0"],
            }))
            .await
            .unwrap_err();
        assert_eq!(archived_err.code, "workspace_access_denied");

        // Rejected: symlinked attachment target and symlinked parent directory escaping root are blocked.
        #[cfg(unix)]
        {
            let symlink_err = handler
                .read_workspace(json!({
                    "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                    "taskId": "task-1",
                    "attachmentId": -1002,
                    "args": ["0"],
                }))
                .await
                .unwrap_err();
            assert_eq!(symlink_err.code, "workspace_access_denied");

            let parent_escape_err = handler
                .read_workspace(json!({
                    "commandKey": TASK_ATTACHMENT_READ_COMMAND,
                    "taskId": "task-1",
                    "attachmentId": -1004,
                    "args": ["0"],
                }))
                .await
                .unwrap_err();
            assert_eq!(parent_escape_err.code, "workspace_access_denied");
        }

        let continuation = json!({
            "commandKey": TASK_ATTACHMENT_READ_COMMAND, "taskId": "task-1",
            "attachmentId": -1001, "args": ["2"],
        });
        assert_eq!(
            handler.read_workspace(continuation.clone()).await.unwrap()["stdout"]["offset"],
            2
        );
        for path in [&second_path, &image_path, &second_path] {
            handler
                .store
                .update_task_without_snapshot("task-1", |link| {
                    link.runtime_handle = json!({"messages": [{"attachments": [
                        {"id": -1001, "localPreviewUrl": path},
                        {"id": -1001, "local_path": path},
                    ]}]});
                })
                .unwrap();
            let result = handler.read_workspace(continuation.clone()).await.unwrap();
            assert_eq!(
                result["stdout"]["name"],
                path.file_name().unwrap().to_str().unwrap()
            );
        }
        handler
            .store
            .update_task_without_snapshot("task-1", |link| {
                link.runtime_handle = json!({"messages": []});
            })
            .unwrap();
        assert_eq!(
            handler
                .read_workspace(continuation.clone())
                .await
                .unwrap_err()
                .code,
            "workspace_access_denied"
        );

        // The device store has a separate incremental write path. Exercise a cold multi-page
        // lookup, metadata changes, an appended attachment and replacement of the same row.
        let database = root.path().join("data/tasks.sqlite");
        handler.store =
            RuntimeWorkStore::open_device(root.path().join("device/index.json"), &database, true);
        assert!(database.is_file());
        let mut task = RuntimeTaskLink::new_pending(
            "task-1".into(),
            workspace.display().to_string(),
            "Task".into(),
        );
        task.runtime_handle = json!({"userMessagePresentations":(0..400).map(|i|json!({"clientUserMessageId":format!("row-{i}")})).collect::<Vec<_>>()});
        handler.store.try_upsert_task(task).unwrap();
        assert_eq!(
            handler
                .read_workspace(continuation.clone())
                .await
                .unwrap_err()
                .code,
            "workspace_access_denied"
        );
        for path in [&image_path, &second_path, &image_path] {
            handler.store.record_shell_message("task-1","",None,Some(json!({"clientUserMessageId":"image","attachments":[{"id":-1001,"local_path":path}]})),|_|{}).unwrap();
            handler
                .store
                .update_task_metadata("task-1", |task| {
                    task.interaction_status = Some("waiting".into())
                })
                .unwrap();
            let chunk = handler.read_workspace(continuation.clone()).await.unwrap();
            assert_eq!(
                chunk["stdout"]["name"],
                path.file_name().unwrap().to_str().unwrap()
            );
        }
    }
}
