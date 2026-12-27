// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Read-only workspace operations for an opted-in remote task client.

use std::{collections::HashMap, fs, path::Path, time::Duration};

use serde_json::Value;

use super::*;
use crate::local::{
    command::{CommandHandler, CommandRequest, CommandResult, GIT_BRANCH_LIST_ARGV},
    git_commands::{branch_diff, branch_diff_shortstat, review},
    native_git::run_git_capture,
    turn_file_changes_commands::turn_file_changes,
    workspace_files::execute_workspace_file_command,
};

const MAX_DIFF_BYTES: usize = 5 * 1024 * 1024;
const MAX_METADATA_BYTES: usize = 4096;
const MAX_BRANCH_LIST_BYTES: usize = 64 * 1024;
const METADATA_TIMEOUT_SECS: f64 = 10.0;
const DIFF_TIMEOUT_SECS: f64 = 30.0;

impl RuntimeWorkRpcHandler {
    pub(super) async fn read_workspace(&self, payload: Value) -> Result<Value, AppIpcError> {
        let root = required_path(&payload, "root")?;
        let path = required_path(&payload, "path")?;
        let command_key = string_field(&payload, "commandKey")
            .ok_or_else(|| AppIpcError::new("bad_request", "commandKey is required"))?;
        let task_id = string_field(&payload, "taskId");
        if payload.get("taskId").is_some() && task_id.is_none() {
            return Err(AppIpcError::new(
                "bad_request",
                "taskId must be a nonempty string",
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
        if !self.workspace_read_is_allowed(&root, &path, task_id.as_deref(), &command_key, &args) {
            return Err(AppIpcError::new(
                "workspace_access_denied",
                "The requested path is outside the selected task or project workspace",
            ));
        }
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
                return Ok(self.diff_pages.read(root, &path, task_id, key, &args).await);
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

    fn workspace_read_is_allowed(
        &self,
        root: &Path,
        path: &Path,
        task_id: Option<&str>,
        command: &str,
        args: &[String],
    ) -> bool {
        let Some(task_id) = task_id else {
            return path.starts_with(root)
                && CodexGlobalProjectIndex::load().contains_active_local_root(root);
        };
        let workspace = self.store.read_task(task_id, |task| {
            (task.status != "archived").then(|| task.workspace_path.clone())
        });
        let Some(workspace) = workspace.flatten() else {
            return false;
        };
        if !fs::canonicalize(workspace).is_ok_and(|workspace| root.starts_with(workspace)) {
            return false;
        }
        path.starts_with(root)
            || task_visualization_chunk_is_allowed(
                &crate::workspace_paths::workspace_root(),
                task_id,
                path,
                command,
                args,
            )
    }
}

// A worktree and its task's generated HTML can live on different volumes.
// Compare the canonical request directory against an executor-owned prefix.
// Resolving the task directory itself would trust redirects into another task.
fn task_visualization_chunk_is_allowed(
    workspace_root: &Path,
    task_id: &str,
    directory: &Path,
    command: &str,
    args: &[String],
) -> bool {
    let [name, _offset] = args else {
        return false;
    };
    let file = Path::new(name);
    if command != "workspace_read_file_chunk"
        || Path::new(task_id).file_name() != Some(task_id.as_ref())
        || file.file_name() != Some(name.as_ref())
        || !file
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| {
                ["html", "htm", "xhtml"]
                    .iter()
                    .any(|suffix| ext.eq_ignore_ascii_case(suffix))
            })
    {
        return false;
    }
    fs::canonicalize(workspace_root).is_ok_and(|base| {
        directory.starts_with(base.join(task_id).join("outputs/visualizations"))
            && fs::symlink_metadata(directory.join(file)).is_ok_and(|meta| meta.is_file())
    })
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

    #[test]
    fn task_output_read_requires_the_active_task_and_its_worktree() {
        crate::test_env::run_with_executor_home(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("workspace");
            let _workspace =
                crate::test_env::ScalarEnv::set("WORKSPACE_ROOT", root.to_str().unwrap());
            let worktree = temp.path().join("worktrees/runtime-123/repo");
            let output = root.join("runtime-123/outputs/visualizations");
            fs::create_dir_all(&worktree).unwrap();
            fs::create_dir_all(&output).unwrap();
            fs::write(output.join("ui.html"), "<b>Hi</b>").unwrap();
            let mut handler = RuntimeWorkRpcHandler::new("device-1", "unused");
            handler.store = RuntimeWorkStore::new(temp.path().join("task-index.json"));
            let mut task = RuntimeTaskLink::new_pending(
                "runtime-123".to_owned(),
                worktree.display().to_string(),
                "Task".to_owned(),
            );
            handler.store.upsert_task(task.clone());
            let read = |root: &Path| {
                handler.read_workspace(json!({
                    "root":root, "path":output, "taskId":"runtime-123",
                    "commandKey":"workspace_read_file_chunk", "args":["ui.html","0"],
                }))
            };
            let file = read(&worktree).await.unwrap();
            assert_eq!(file["stdout"]["content_base64"], "PGI+SGk8L2I+");
            assert_eq!(
                read(&root).await.unwrap_err().code,
                "workspace_access_denied"
            );
            task.status = "archived".to_owned();
            handler.store.upsert_task(task);
            assert_eq!(
                read(&worktree).await.unwrap_err().code,
                "workspace_access_denied"
            );
        });
    }

    #[test]
    fn separate_task_outputs_only_allow_reading_the_owners_visualization_chunks() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let directory = root.join("runtime-123/outputs/visualizations/diagrams");
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("chart.html"), "<button>test</button>").unwrap();
        fs::write(directory.join("private.txt"), "private").unwrap();
        let allowed = |id: &str, path: &Path, command: &str, name: &str| {
            task_visualization_chunk_is_allowed(
                &root,
                id,
                path,
                command,
                &[name.to_owned(), "0".to_owned()],
            )
        };
        let chunk = "workspace_read_file_chunk";
        assert!(allowed("runtime-123", &directory, chunk, "chart.html"));
        for id in [
            "runtime-12",
            "runtime-456",
            "../runtime-123",
            "/runtime-123",
        ] {
            assert!(!allowed(id, &directory, chunk, "chart.html"));
        }
        for name in ["private.txt", "../chart.html", "diagrams/chart.html"] {
            assert!(!allowed("runtime-123", &directory, chunk, name));
        }
        assert!(!allowed(
            "runtime-123",
            &directory,
            "workspace_tree",
            "chart.html"
        ));
        let sibling = root.join("runtime-123/outputs/visualizations-other");
        fs::create_dir_all(&sibling).unwrap();
        fs::write(sibling.join("chart.html"), "<p>other</p>").unwrap();
        assert!(!allowed("runtime-123", &sibling, chunk, "chart.html"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(sibling.join("chart.html"), directory.join("link.html")).unwrap();
            assert!(!allowed("runtime-123", &directory, chunk, "link.html"));
            symlink(&sibling, directory.join("redirect")).unwrap();
            let redirect = directory.join("redirect").canonicalize().unwrap();
            assert!(!allowed("runtime-123", &redirect, chunk, "chart.html"));
        }
    }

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
}
