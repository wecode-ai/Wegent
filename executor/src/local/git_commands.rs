// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Native Git command implementations for device commands that previously
//! depended on a `bash` or `python3` interpreter. Git for Windows installs
//! `git.exe` in `cmd\` while `bash.exe` lives in `bin\`, so spawning `bash`
//! for every Git query fails on common Windows setups with "program not
//! found" even though `git` itself resolves. Running `git` directly with argv
//! keeps the same behavior on every platform without an interpreter.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};

use serde_json::{json, Value};
use tokio::{process::Command, time};

use crate::{
    local::command::{build_env, CommandResult, GIT_CURRENT_BRANCH_ARGV},
    local::native_git::{run_git_capture, run_git_capture_with_input, GitEnvironment},
    process::hide_windows_console,
};

pub(crate) mod file_pages;
pub(crate) mod review;

const GIT_CALL_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_DIFF_OUTPUT_BYTES: usize = 5 * 1024 * 1024;

async fn run_git(
    args: &[String],
    cwd: Option<&Path>,
    env: &HashMap<String, String>,
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<(Vec<u8>, String, bool), (String, bool)> {
    let capture = run_git_capture(args, cwd, env, timeout, max_output_bytes)
        .await
        .map_err(|error| (error.message, error.timed_out))?;
    Ok((capture.stdout, capture.stderr, capture.success))
}

fn stdout_text(stdout: &[u8]) -> String {
    String::from_utf8_lossy(stdout).into_owned()
}

fn trim_empty(value: String) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn owned_args(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_owned()).collect()
}

/// Probe whether a git command produced a successful result.
async fn git_probe_succeeds(
    args: &[&str],
    cwd: Option<&Path>,
    env: &HashMap<String, String>,
    timeout: Duration,
) -> bool {
    let args = args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
    match run_git(&args, cwd, env, timeout, 4096).await {
        Ok((_, _, success)) => success,
        Err(_) => false,
    }
}

async fn git_stdout_trimmed(
    args: &[&str],
    cwd: Option<&Path>,
    env: &HashMap<String, String>,
    timeout: Duration,
) -> Option<String> {
    let args = args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
    match run_git(&args, cwd, env, timeout, 64 * 1024).await {
        Ok((stdout, _, success)) if success => trim_empty(stdout_text(&stdout)),
        _ => None,
    }
}

/// Ordered base candidates for branch diffs.
///
/// Fork workflows compare the fork branch against the parent remote
/// (`upstream/HEAD`, then `upstream/main`/`upstream/master`) before falling
/// back to the fork's own `origin` and finally the local default branches.
/// This mirrors the candidate order the replaced shell scripts used.
fn diff_base_candidates(upstream_head: Option<String>, origin_head: Option<String>) -> Vec<String> {
    let mut candidates = Vec::new();
    for candidate in [
        upstream_head,
        Some("upstream/main".to_owned()),
        Some("upstream/master".to_owned()),
        origin_head,
        Some("origin/main".to_owned()),
        Some("origin/master".to_owned()),
        Some("main".to_owned()),
        Some("master".to_owned()),
    ]
    .into_iter()
    .flatten()
    {
        if !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    }
    candidates
}

/// Resolve the branch base used by diff commands: the fork parent remote's
/// default branch when present, otherwise origin, otherwise a local default
/// branch.
async fn resolve_diff_base(
    cwd: Option<&Path>,
    env: &HashMap<String, String>,
    timeout: Duration,
) -> Option<String> {
    let upstream_head = git_stdout_trimmed(
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/upstream/HEAD",
        ],
        cwd,
        env,
        timeout,
    )
    .await;
    let origin_head = git_stdout_trimmed(
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
        cwd,
        env,
        timeout,
    )
    .await;
    let candidates = diff_base_candidates(upstream_head, origin_head);
    let input: String = candidates
        .iter()
        .map(|candidate| format!("{candidate}^{{commit}}\n"))
        .collect();
    // Use the same revision expressions as rev-parse, including Git's DWIM
    // lookup and tag peeling, and keep the original precedence by input order.
    let capture = run_git_capture_with_input(
        &owned_args(&["cat-file", "--batch-check=%(objecttype)"]),
        input.as_bytes(),
        cwd,
        env,
        timeout,
        256 * 1024,
    )
    .await
    .ok()?;
    let mut remaining = candidates.into_iter();
    for line in capture
        .stdout
        .split_inclusive(|byte| *byte == b'\n')
        .take_while(|line| line.ends_with(b"\n"))
    {
        let candidate = remaining.next()?;
        if matches!(line, b"commit\n" | b"commit\r\n") {
            return Some(candidate);
        }
    }
    // Git can abort the batch on a corrupt object. Probe only the
    // unresolved suffix independently so one bad ref cannot hide a good one.
    for candidate in remaining {
        let revision = format!("{candidate}^{{commit}}");
        if git_probe_succeeds(
            &["rev-parse", "--verify", "--quiet", &revision],
            cwd,
            env,
            timeout,
        )
        .await
        {
            return Some(candidate);
        }
    }
    None
}

async fn head_commit_exists(
    cwd: Option<&Path>,
    env: &HashMap<String, String>,
    timeout: Duration,
) -> bool {
    git_probe_succeeds(
        &["rev-parse", "--verify", "--quiet", "HEAD"],
        cwd,
        env,
        timeout,
    )
    .await
}

async fn merge_base_of(
    base: &str,
    cwd: Option<&Path>,
    env: &HashMap<String, String>,
    timeout: Duration,
) -> Option<String> {
    git_stdout_trimmed(&["merge-base", base, "HEAD"], cwd, env, timeout).await
}

/// Append `git diff --no-index` output for every untracked file so the
/// workspace and branch diffs include new files, matching the shell scripts.
async fn append_untracked_diffs(
    cwd: Option<&Path>,
    env: &HashMap<String, String>,
    timeout: Duration,
    max_output_bytes: usize,
) -> Vec<u8> {
    let args = ["ls-files", "--others", "--exclude-standard", "-z"]
        .iter()
        .map(|arg| (*arg).to_owned())
        .collect::<Vec<_>>();
    let Ok(git) = GitEnvironment::new(env) else {
        return Vec::new();
    };
    let Ok(files) = git.capture(&args, cwd, timeout, max_output_bytes).await else {
        return Vec::new();
    };

    let mut combined = Vec::new();
    for entry in files.stdout.split(|byte| *byte == 0) {
        if entry.is_empty() {
            continue;
        }
        let file = stdout_text(entry);
        if file.is_empty() {
            continue;
        }
        let diff_args = ["diff", "--binary", "--no-index", "--", "/dev/null", &file]
            .iter()
            .map(|arg| (*arg).to_owned())
            .collect::<Vec<_>>();
        // Untracked file diffs are best-effort in the original scripts too.
        if let Ok(diff) = git
            .capture(&diff_args, cwd, timeout, max_output_bytes)
            .await
        {
            combined.extend_from_slice(&diff.stdout);
            if combined.len() >= max_output_bytes {
                combined.truncate(max_output_bytes);
                break;
            }
        }
    }
    combined
}

fn build_result(
    started_at: Instant,
    success: bool,
    stdout: Vec<u8>,
    stderr: String,
    error: Option<String>,
) -> CommandResult {
    CommandResult {
        success,
        exit_code: if success { Some(0) } else { None },
        stdout: Value::String(stdout_text(&stdout)),
        stderr,
        duration: started_at.elapsed().as_secs_f64(),
        timed_out: false,
        stdout_truncated: false,
        stderr_truncated: false,
        error,
    }
}

fn cwd_error(cwd: Option<&Path>) -> Option<CommandResult> {
    let cwd = cwd?;
    if cwd.is_dir() {
        None
    } else {
        Some(CommandResult::error(
            format!("Working directory does not exist: {}", cwd.display()),
            0.0,
            false,
        ))
    }
}

async fn run_diff_with_timeout<F>(timeout_seconds: f64, run: F) -> CommandResult
where
    F: std::future::Future<Output = CommandResult>,
{
    let timeout = Duration::from_secs_f64(timeout_seconds.max(0.001));
    match time::timeout(timeout, run).await {
        Ok(value) => value,
        Err(_) => CommandResult::error(
            format!("Command timed out after {timeout_seconds} seconds"),
            0.0,
            true,
        ),
    }
}

/// Workspace diff: tracked changes against HEAD (or the index when HEAD does
/// not exist yet) plus untracked files.
pub async fn workspace_diff(
    cwd: Option<String>,
    env: &HashMap<String, String>,
    timeout_seconds: f64,
    max_output_bytes: usize,
) -> CommandResult {
    let started_at = Instant::now();
    let cwd_path = cwd.as_deref().map(Path::new);
    if let Some(error) = cwd_error(cwd_path) {
        return error;
    }
    let process_env = build_env(env);
    let call_timeout = GIT_CALL_TIMEOUT.min(Duration::from_secs_f64(timeout_seconds.max(1.0)));
    let max_output_bytes = max_output_bytes.clamp(1, MAX_DIFF_OUTPUT_BYTES);

    run_diff_with_timeout(timeout_seconds, async {
        let head_exists = head_commit_exists(cwd_path, &process_env, call_timeout).await;
        let tracked_args = if head_exists {
            vec!["diff", "--binary", "HEAD", "--"]
        } else {
            vec!["diff", "--binary", "--"]
        }
        .into_iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
        let (tracked_stdout, tracked_stderr, tracked_success) = run_git(
            &tracked_args,
            cwd_path,
            &process_env,
            call_timeout,
            max_output_bytes,
        )
        .await
        .unwrap_or_else(|(message, _)| (Vec::new(), message, false));
        let untracked =
            append_untracked_diffs(cwd_path, &process_env, call_timeout, max_output_bytes).await;

        let mut stdout = tracked_stdout;
        stdout.extend_from_slice(&untracked);
        stdout.truncate(max_output_bytes);
        build_result(
            started_at,
            tracked_success || !untracked.is_empty(),
            stdout,
            tracked_stderr,
            None,
        )
    })
    .await
}

/// Branch diff: changes on the current branch against its merge base with the
/// primary branch, or against HEAD when no base resolves, plus untracked
/// files.
pub async fn branch_diff(
    cwd: Option<String>,
    env: &HashMap<String, String>,
    timeout_seconds: f64,
    max_output_bytes: usize,
) -> CommandResult {
    let started_at = Instant::now();
    let cwd_path = cwd.as_deref().map(Path::new);
    if let Some(error) = cwd_error(cwd_path) {
        return error;
    }
    let process_env = build_env(env);
    let call_timeout = GIT_CALL_TIMEOUT.min(Duration::from_secs_f64(timeout_seconds.max(1.0)));
    let max_output_bytes = max_output_bytes.clamp(1, MAX_DIFF_OUTPUT_BYTES);

    run_diff_with_timeout(timeout_seconds, async {
        let base = resolve_diff_base(cwd_path, &process_env, call_timeout).await;
        let merge_base = match base.as_deref() {
            Some(base) => merge_base_of(base, cwd_path, &process_env, call_timeout).await,
            None => None,
        };
        let head_exists = head_commit_exists(cwd_path, &process_env, call_timeout).await;
        let tracked_args = if let Some(merge_base) = merge_base {
            owned_args(&["diff", "--binary", &merge_base, "--"])
        } else if head_exists {
            owned_args(&["diff", "--binary", "HEAD", "--"])
        } else {
            owned_args(&["diff", "--binary", "--"])
        };
        let (tracked_stdout, tracked_stderr, tracked_success) = run_git(
            &tracked_args,
            cwd_path,
            &process_env,
            call_timeout,
            max_output_bytes,
        )
        .await
        .unwrap_or_else(|(message, _)| (Vec::new(), message, false));
        let untracked =
            append_untracked_diffs(cwd_path, &process_env, call_timeout, max_output_bytes).await;

        let mut stdout = tracked_stdout;
        stdout.extend_from_slice(&untracked);
        stdout.truncate(max_output_bytes);
        build_result(
            started_at,
            tracked_success || !untracked.is_empty(),
            stdout,
            tracked_stderr,
            None,
        )
    })
    .await
}

/// Branch diff shortstat used by the environment summary, matching the
/// `git diff --shortstat` shape the UI already parses.
pub async fn branch_diff_shortstat(
    cwd: Option<String>,
    env: &HashMap<String, String>,
    timeout_seconds: f64,
    max_output_bytes: usize,
) -> CommandResult {
    let started_at = Instant::now();
    let cwd_path = cwd.as_deref().map(Path::new);
    if let Some(error) = cwd_error(cwd_path) {
        return error;
    }
    let process_env = build_env(env);
    let call_timeout = GIT_CALL_TIMEOUT.min(Duration::from_secs_f64(timeout_seconds.max(1.0)));
    let max_output_bytes = max_output_bytes.clamp(1, MAX_DIFF_OUTPUT_BYTES);

    run_diff_with_timeout(timeout_seconds, async {
        let base = resolve_diff_base(cwd_path, &process_env, call_timeout).await;
        let merge_base = match base.as_deref() {
            Some(base) => merge_base_of(base, cwd_path, &process_env, call_timeout).await,
            None => None,
        };
        let args = if let Some(merge_base) = merge_base {
            owned_args(&["diff", "--shortstat", &merge_base, "--"])
        } else {
            owned_args(&["diff", "--shortstat", "HEAD", "--"])
        };
        let (stdout, stderr, success) = run_git(
            &args,
            cwd_path,
            &process_env,
            call_timeout,
            max_output_bytes,
        )
        .await
        .unwrap_or_else(|(message, _)| (Vec::new(), message, false));
        build_result(started_at, success, stdout, stderr, None)
    })
    .await
}

/// Push the current branch to origin, replacing the previous `sh` script.
pub async fn push_current_branch(
    cwd: Option<String>,
    env: &HashMap<String, String>,
    timeout_seconds: f64,
    max_output_bytes: usize,
) -> CommandResult {
    let started_at = Instant::now();
    let cwd_path = cwd.as_deref().map(Path::new);
    if let Some(error) = cwd_error(cwd_path) {
        return error;
    }
    let process_env = build_env(env);
    let call_timeout = GIT_CALL_TIMEOUT.min(Duration::from_secs_f64(timeout_seconds.max(1.0)));
    let max_output_bytes = max_output_bytes.clamp(1, MAX_DIFF_OUTPUT_BYTES);

    run_diff_with_timeout(timeout_seconds, async {
        let branch_args = owned_args(&GIT_CURRENT_BRANCH_ARGV[1..]);
        let (branch_stdout, _, success) =
            run_git(&branch_args, cwd_path, &process_env, call_timeout, 4096)
                .await
                .unwrap_or_else(|(message, _)| (Vec::new(), message, false));
        let Some(branch) = trim_empty(stdout_text(&branch_stdout)).filter(|_| success) else {
            return CommandResult {
                success: false,
                exit_code: Some(64),
                stdout: Value::String(String::new()),
                stderr: "Cannot push detached HEAD".to_owned(),
                duration: started_at.elapsed().as_secs_f64(),
                timed_out: false,
                stdout_truncated: false,
                stderr_truncated: false,
                error: Some("Cannot push detached HEAD".to_owned()),
            };
        };
        let push_args = owned_args(&["push", "-u", "origin", &branch]);
        let (stdout, stderr, success) = run_git(
            &push_args,
            cwd_path,
            &process_env,
            call_timeout,
            max_output_bytes,
        )
        .await
        .unwrap_or_else(|(message, _)| (Vec::new(), message, false));
        build_result(started_at, success, stdout, stderr, None)
    })
    .await
}

/// Add a git worktree, replacing the previous `sh` script. `args` carries
/// `source`, `target` and an optional branch ref.
pub async fn worktree_add(
    args: &[String],
    env: &HashMap<String, String>,
    timeout_seconds: f64,
    max_output_bytes: usize,
) -> CommandResult {
    let started_at = Instant::now();
    if args.len() < 2 {
        return CommandResult::error(
            "source and target worktree paths are required".to_owned(),
            0.0,
            false,
        );
    }
    let source = &args[0];
    let target = &args[1];
    let branch = args.get(2).filter(|value| !value.trim().is_empty());
    let process_env = build_env(env);
    let call_timeout = GIT_CALL_TIMEOUT.min(Duration::from_secs_f64(timeout_seconds.max(1.0)));
    let max_output_bytes = max_output_bytes.clamp(1, MAX_DIFF_OUTPUT_BYTES);
    let target_path = Path::new(target);

    run_diff_with_timeout(timeout_seconds, async {
        if let Some(parent) = target_path.parent() {
            if let Err(error) = std::fs::create_dir_all(parent) {
                return CommandResult::error(
                    format!("Failed to create worktree parent directory: {error}"),
                    0.0,
                    false,
                );
            }
        }
        let probe_args = owned_args(&["rev-parse", "--show-toplevel"]);
        let (probe_stdout, _, probe_success) = run_git(
            &probe_args,
            Some(target_path),
            &process_env,
            call_timeout,
            4096,
        )
        .await
        .unwrap_or_else(|(message, _)| (Vec::new(), message, false));
        // `--is-inside-work-tree` is true for any directory inside a repository,
        // so compare the resolved repository top level with the target itself;
        // only a real worktree root may be reused or force-checked-out.
        let already_worktree = probe_success
            && Path::new(stdout_text(&probe_stdout).trim())
                .canonicalize()
                .ok()
                == target_path.canonicalize().ok();
        if already_worktree {
            if let Some(branch) = branch {
                let checkout_args = owned_args(&["checkout", "--force", "--detach", branch]);
                let (stdout, stderr, success) = run_git(
                    &checkout_args,
                    Some(target_path),
                    &process_env,
                    call_timeout,
                    max_output_bytes,
                )
                .await
                .unwrap_or_else(|(message, _)| (Vec::new(), message, false));
                return build_result(started_at, success, stdout, stderr, None);
            }
            return build_result(started_at, true, Vec::new(), String::new(), None);
        }
        if target_path.exists() {
            return CommandResult {
                success: false,
                exit_code: Some(64),
                stdout: Value::String(String::new()),
                stderr: "target exists and is not a Git worktree".to_owned(),
                duration: started_at.elapsed().as_secs_f64(),
                timed_out: false,
                stdout_truncated: false,
                stderr_truncated: false,
                error: Some("target exists and is not a Git worktree".to_owned()),
            };
        }
        let mut add_args = vec![
            "worktree".to_owned(),
            "add".to_owned(),
            "--detach".to_owned(),
            target.clone(),
        ];
        if let Some(branch) = branch {
            add_args.push(branch.clone());
        }
        let (stdout, stderr, success) = run_git(
            &add_args,
            Some(Path::new(source)),
            &process_env,
            call_timeout,
            max_output_bytes,
        )
        .await
        .unwrap_or_else(|(message, _)| (Vec::new(), message, false));
        build_result(started_at, success, stdout, stderr, None)
    })
    .await
}

/// Remove a git worktree, replacing the previous `sh` script. The target is
/// passed as the last arg (callers historically repeated the path twice).
pub async fn worktree_remove(
    args: &[String],
    env: &HashMap<String, String>,
    timeout_seconds: f64,
    max_output_bytes: usize,
) -> CommandResult {
    let started_at = Instant::now();
    let target = args
        .last()
        .map(String::as_str)
        .unwrap_or_default()
        .to_owned();
    if target.is_empty() {
        return CommandResult::error("target worktree path is required".to_owned(), 0.0, false);
    }
    let process_env = build_env(env);
    let call_timeout = GIT_CALL_TIMEOUT.min(Duration::from_secs_f64(timeout_seconds.max(1.0)));
    let max_output_bytes = max_output_bytes.clamp(1, MAX_DIFF_OUTPUT_BYTES);
    let args = owned_args(&["worktree", "remove", "--force", &target]);
    let (stdout, stderr, success) = crate::local::native_git::run_git_capture_for_removal(
        &args,
        Path::new(&target),
        &process_env,
        call_timeout,
        max_output_bytes,
    )
    .await
    .map(|capture| (capture.stdout, capture.stderr, capture.success))
    .unwrap_or_else(|error| (Vec::new(), error.message, false));
    build_result(started_at, success, stdout, stderr, None)
}

/// Locate a CLI using the executor PATH with Windows PATHEXT handling.
pub(crate) fn resolve_cli_executable(tool: &str, env: &HashMap<String, String>) -> Option<PathBuf> {
    let path = env.get("PATH").map(String::as_str).unwrap_or_default();
    #[cfg(windows)]
    let extensions = env
        .get("PATHEXT")
        .map(|value| {
            value
                .split(';')
                .filter(|entry| !entry.is_empty())
                .map(|entry| entry.to_owned())
                .collect::<Vec<_>>()
        })
        .filter(|entries| !entries.is_empty())
        .unwrap_or_else(|| {
            vec![
                ".COM".to_owned(),
                ".EXE".to_owned(),
                ".BAT".to_owned(),
                ".CMD".to_owned(),
            ]
        });
    #[cfg(not(windows))]
    let extensions: Vec<String> = Vec::new();

    let check_exact_name = extensions.is_empty() || Path::new(tool).extension().is_some();
    for directory in std::env::split_paths(path) {
        let base = directory.join(tool);
        if check_exact_name && base.is_file() {
            return Some(base);
        }
        for extension in &extensions {
            let candidate = PathBuf::from(format!("{}{}", base.display(), extension));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Git hosting CLI status detection previously implemented with an embedded
/// python3 script. Returns the same JSON shape (`git_github_cli_status` /
/// `git_gitlab_cli_status`) without depending on a Python interpreter.
pub async fn hosting_cli_status(
    tool: &'static str,
    env: &HashMap<String, String>,
    timeout_seconds: f64,
) -> CommandResult {
    let started_at = Instant::now();
    let process_env = build_env(env);
    let timeout = Duration::from_secs_f64(timeout_seconds.clamp(1.0, 60.0));

    let Some(executable) = resolve_cli_executable(tool, &process_env) else {
        return CommandResult {
            success: true,
            exit_code: Some(0),
            stdout: json!({
                "tool": tool,
                "installed": false,
                "authenticated": false,
                "executablePath": Value::Null,
                "version": Value::Null,
                "detectionError": Value::Null,
            }),
            stderr: String::new(),
            duration: started_at.elapsed().as_secs_f64(),
            timed_out: false,
            stdout_truncated: false,
            stderr_truncated: false,
            error: None,
        };
    };

    let version_value =
        match run_cli_probe(&executable, &process_env, &["--version"], timeout).await {
            Ok(output) => stdout_text(&output.stdout)
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(str::to_owned),
            Err(probe_error) => {
                if probe_error.1 {
                    return cli_timeout_result(tool, &executable, started_at, None);
                }
                return cli_result(
                    tool,
                    &executable,
                    started_at,
                    false,
                    None,
                    None,
                    probe_error.0,
                );
            }
        };
    if tool == "gh" {
        let health =
            crate::services::github_cli::health(&process_env, timeout, "code_hosting").await;
        if health["errorCode"] == "gh_health_timeout" {
            return cli_timeout_result(tool, &executable, started_at, version_value);
        }
        return cli_result(
            tool,
            &executable,
            started_at,
            health["status"] == "ok",
            version_value,
            health["errorCode"].as_str().map(str::to_owned),
            String::new(),
        );
    }
    let auth_output =
        match run_cli_probe(&executable, &process_env, &["auth", "status"], timeout).await {
            Ok(output) => output,
            Err(probe_error) => {
                if probe_error.1 {
                    return cli_timeout_result(tool, &executable, started_at, version_value);
                }
                return cli_result(
                    tool,
                    &executable,
                    started_at,
                    false,
                    version_value,
                    None,
                    probe_error.0,
                );
            }
        };

    let authenticated = if auth_output.status.success() {
        true
    } else if tool != "glab" {
        false
    } else {
        let output = format!(
            "{}{}",
            stdout_text(&auth_output.stdout),
            String::from_utf8_lossy(&auth_output.stderr)
        );
        regex::Regex::new(r"(?m)^\s*[✓✔]\s+Logged in to\s+")
            .map(|pattern| pattern.is_match(&output))
            .unwrap_or(false)
    };

    cli_result(
        tool,
        &executable,
        started_at,
        authenticated,
        version_value,
        None,
        String::new(),
    )
}

/// Run one `gh`/`glab` probe and return its output.
pub(super) async fn run_cli_probe(
    executable: &Path,
    env: &HashMap<String, String>,
    args: &[&str],
    timeout: Duration,
) -> Result<std::process::Output, (String, bool)> {
    let (program, prefix_args) =
        crate::process::spawn_program_parts(executable.to_string_lossy().as_ref());
    let mut command = Command::new(program);
    hide_windows_console(&mut command);
    command.args(prefix_args);
    command.args(args);
    command.env_clear();
    command.envs(env);
    command.stdin(Stdio::null());
    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());
    command.kill_on_drop(true);

    let child = command
        .spawn()
        .map_err(|error| (error.to_string(), false))?;
    let output = time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| ("CLI command timed out".to_owned(), true))?;
    output.map_err(|error| (error.to_string(), false))
}

fn cli_timeout_result(
    tool: &str,
    executable: &Path,
    started_at: Instant,
    version: Option<String>,
) -> CommandResult {
    CommandResult {
        success: true,
        exit_code: Some(0),
        stdout: json!({
            "tool": tool,
            "installed": true,
            "authenticated": false,
            "executablePath": executable.display().to_string(),
            "version": version,
            "detectionError": "timeout",
        }),
        stderr: String::new(),
        duration: started_at.elapsed().as_secs_f64(),
        timed_out: true,
        stdout_truncated: false,
        stderr_truncated: false,
        error: None,
    }
}

#[allow(clippy::too_many_arguments)]
fn cli_result(
    tool: &str,
    executable: &Path,
    started_at: Instant,
    authenticated: bool,
    version: Option<String>,
    detection_error: Option<String>,
    stderr: String,
) -> CommandResult {
    CommandResult {
        success: true,
        exit_code: Some(0),
        stdout: json!({
            "tool": tool,
            "installed": true,
            "authenticated": authenticated,
            "executablePath": executable.display().to_string(),
            "version": version,
            "detectionError": detection_error,
        }),
        stderr,
        duration: started_at.elapsed().as_secs_f64(),
        timed_out: false,
        stdout_truncated: false,
        stderr_truncated: false,
        error: None,
    }
}

#[cfg(test)]
mod tests {

    fn init_repo_with_commit(repo: &Path) {
        run_git_setup(repo, &["init", "-q", "-b", "main"]);
        run_git_setup(repo, &["config", "user.email", "executor@test.local"]);
        run_git_setup(repo, &["config", "user.name", "Executor Test"]);
        std::fs::write(repo.join("tracked.txt"), "one\ntwo\nthree\nfour\nfive\n")
            .expect("seed file should be written");
        run_git_setup(repo, &["add", "tracked.txt"]);
        run_git_setup(repo, &["commit", "-q", "-m", "seed"]);
    }

    fn run_git_setup(repo: &Path, args: &[&str]) -> String {
        let output = StdCommand::new("git")
            .args(args)
            .current_dir(repo)
            .env_clear()
            .envs(git_setup_env(repo))
            .output()
            .expect("git setup should run");
        assert!(
            output.status.success(),
            "git setup failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    }

    use std::process::Command as StdCommand;

    use super::*;

    #[cfg(windows)]
    #[test]
    fn cli_lookup_checks_dotted_names_before_appending_pathext() {
        let directory = tempfile::tempdir().unwrap();
        let executable = directory.path().join("agy.exe");
        let versioned = directory.path().join("agy.v2.cmd");
        std::fs::write(&executable, "").unwrap();
        std::fs::write(&versioned, "").unwrap();
        let env = HashMap::from([
            ("PATH".to_owned(), directory.path().display().to_string()),
            ("PATHEXT".to_owned(), ".exe;.cmd".to_owned()),
        ]);
        assert_eq!(
            resolve_cli_executable("agy", &env),
            Some(executable.clone())
        );
        assert_eq!(resolve_cli_executable("agy.exe", &env), Some(executable));
        assert_eq!(resolve_cli_executable("agy.v2", &env), Some(versioned));
    }

    fn git_setup_env(home: &Path) -> HashMap<String, String> {
        // Build a minimal environment so ambient GIT_* variables or a parent
        // repository cannot redirect the fixture repository operations.
        let mut env = HashMap::new();
        if let Ok(path) = std::env::var("PATH") {
            env.insert("PATH".to_owned(), path);
        }
        env.insert("HOME".to_owned(), home.display().to_string());
        env.insert("GIT_CONFIG_NOSYSTEM".to_owned(), "1".to_owned());
        env
    }

    fn empty_env() -> HashMap<String, String> {
        HashMap::new()
    }

    #[tokio::test]
    async fn diff_base_preserves_git_revision_resolution_and_candidate_order() {
        let directory = tempfile::tempdir().expect("temporary directory should be created");
        let repo = directory.path();
        init_repo_with_commit(repo);
        let env = git_setup_env(repo);
        run_git_setup(repo, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
        run_git_setup(repo, &["update-ref", "refs/remotes/upstream/main", "HEAD"]);
        run_git_setup(repo, &["update-ref", "refs/remotes/upstream/trunk", "HEAD"]);
        run_git_setup(
            repo,
            &[
                "symbolic-ref",
                "refs/remotes/upstream/HEAD",
                "refs/remotes/upstream/trunk",
            ],
        );

        assert_eq!(
            resolve_diff_base(Some(repo), &env, GIT_CALL_TIMEOUT)
                .await
                .as_deref(),
            Some("upstream/trunk")
        );

        run_git_setup(
            repo,
            &["symbolic-ref", "--delete", "refs/remotes/upstream/HEAD"],
        );
        run_git_setup(repo, &["tag", "-a", "upstream/main", "-m", "annotated"]);
        assert_eq!(
            resolve_diff_base(Some(repo), &env, GIT_CALL_TIMEOUT)
                .await
                .as_deref(),
            Some("upstream/main")
        );

        // DWIM lookup finds the tag before the remote-tracking branch.
        run_git_setup(repo, &["tag", "-f", "upstream/main", "HEAD:tracked.txt"]);
        assert_eq!(
            resolve_diff_base(Some(repo), &env, GIT_CALL_TIMEOUT)
                .await
                .as_deref(),
            Some("origin/main")
        );

        run_git_setup(repo, &["commit", "--allow-empty", "-qm", "later candidate"]);
        run_git_setup(repo, &["update-ref", "refs/remotes/origin/master", "HEAD"]);
        run_git_setup(
            repo,
            &["update-ref", "refs/remotes/upstream/broken", "HEAD"],
        );
        let object = run_git_setup(repo, &["rev-parse", "HEAD"]);
        let (prefix, suffix) = object.split_at(2);
        let loose_object = repo.join(".git/objects").join(prefix).join(suffix);
        std::fs::remove_file(&loose_object).unwrap();
        std::fs::write(loose_object, b"invalid zlib").unwrap();

        assert_eq!(
            resolve_diff_base(Some(repo), &env, GIT_CALL_TIMEOUT)
                .await
                .as_deref(),
            Some("origin/main")
        );

        run_git_setup(
            repo,
            &[
                "symbolic-ref",
                "refs/remotes/upstream/HEAD",
                "refs/remotes/upstream/broken",
            ],
        );
        assert_eq!(
            resolve_diff_base(Some(repo), &env, GIT_CALL_TIMEOUT)
                .await
                .as_deref(),
            Some("origin/main")
        );
    }

    #[tokio::test]
    async fn branch_diff_shortstat_matches_git_line_counts() {
        let directory = tempfile::tempdir().expect("temporary directory should be created");
        let repo = directory.path();
        init_repo_with_commit(repo);
        std::fs::write(
            repo.join("tracked.txt"),
            "one\ntwo\nthree\nfour\nfive\nsix\n",
        )
        .expect("tracked file should be updated");
        std::fs::write(repo.join("untracked.txt"), "new\n")
            .expect("untracked file should be written");

        let result =
            branch_diff_shortstat(Some(repo.display().to_string()), &empty_env(), 10.0, 4096).await;

        assert!(
            result.success,
            "shortstat should succeed: {:?}",
            result.error
        );
        assert_eq!(
            result.stdout,
            Value::String(" 1 file changed, 1 insertion(+)\n".to_owned())
        );
    }

    #[tokio::test]
    async fn branch_diff_and_workspace_diff_include_untracked_files() {
        let directory = tempfile::tempdir().expect("temporary directory should be created");
        let repo = directory.path();
        init_repo_with_commit(repo);
        std::fs::write(repo.join("untracked.txt"), "brand new\n")
            .expect("untracked file should be written");
        std::fs::write(
            repo.join("tracked.txt"),
            "one\ntwo\nthree\nfour\nfive\nchanged\n",
        )
        .expect("tracked file should be updated");

        for diff in [
            branch_diff(
                Some(repo.display().to_string()),
                &empty_env(),
                10.0,
                1 << 20,
            )
            .await,
            workspace_diff(
                Some(repo.display().to_string()),
                &empty_env(),
                10.0,
                1 << 20,
            )
            .await,
        ] {
            assert!(diff.success, "diff should succeed: {:?}", diff.error);
            let stdout = diff.stdout.as_str().unwrap_or_default();
            assert!(
                stdout.contains("untracked.txt"),
                "missing untracked diff in: {stdout}"
            );
            assert!(
                stdout.contains("tracked.txt"),
                "missing tracked diff in: {stdout}"
            );
        }
    }

    #[tokio::test]
    async fn worktree_add_does_not_force_checkout_a_nested_repository_directory() {
        let directory = tempfile::tempdir().expect("temporary directory should be created");
        let repo = directory.path().join("repo");
        std::fs::create_dir_all(&repo).expect("repo directory should be created");
        let setup = |args: &[&str]| {
            let output = StdCommand::new("git")
                .args(args)
                .current_dir(&repo)
                .env_clear()
                .envs(git_setup_env(&repo))
                .output()
                .expect("git setup should run");
            assert!(
                output.status.success(),
                "git setup failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        setup(&["init", "-q", "-b", "main"]);
        setup(&["config", "user.email", "executor@test.local"]);
        setup(&["config", "user.name", "Executor Test"]);
        std::fs::write(repo.join("tracked.txt"), "one\n").expect("seed file should be written");
        setup(&["add", "tracked.txt"]);
        setup(&["commit", "-q", "-m", "seed"]);

        // A nested directory inside the source repository is not a worktree
        // root; the add must reject it instead of force-checking out the
        // enclosing repository.
        let nested = repo.join("nested");
        std::fs::create_dir_all(&nested).expect("nested directory should be created");
        std::fs::write(nested.join("untracked.txt"), "keep me\n")
            .expect("nested content should be written");
        let args = vec![repo.display().to_string(), nested.display().to_string()];
        let result = worktree_add(&args, &empty_env(), 10.0, 1 << 20).await;
        assert!(!result.success);
        assert_eq!(
            result.error.as_deref(),
            Some("target exists and is not a Git worktree")
        );
        assert!(
            std::fs::read_to_string(nested.join("untracked.txt"))
                .map(|content| content == "keep me\n")
                .unwrap_or(false),
            "nested repository content must not be force-checked out"
        );
    }
}
