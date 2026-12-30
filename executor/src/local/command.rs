// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::HashMap,
    future::Future,
    path::Path,
    pin::Pin,
    process::Stdio,
    time::{Duration, Instant},
};

use serde_json::Value;
use tokio::{process::Command, time};

use crate::{local::native_git::clear_local_git_env, process_environment};

pub(crate) const GIT_CURRENT_BRANCH_ARGV: &[&str] =
    &["git", "symbolic-ref", "--quiet", "--short", "HEAD"];
pub(crate) const GIT_BRANCH_LIST_ARGV: &[&str] = &[
    "git",
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads/",
];

pub(crate) const GIT_PUSH_REMOTE_URL_ARGV: &[&str] = &["git", "remote", "get-url", "--push"];

fn prepare_git_branch_query(request: &mut CommandRequest) -> bool {
    let (legacy, portable): (&[&str], &[&str]) = match request.command_key.as_deref() {
        Some("git_branch") => (
            &["git", "branch", "--show-current"],
            GIT_CURRENT_BRANCH_ARGV,
        ),
        Some("git_branch_list") => (
            &["git", "branch", "--format=%(refname:short)"],
            GIT_BRANCH_LIST_ARGV,
        ),
        _ => return false,
    };
    // Backend-forwarded built-ins and local IPC use the same portable query.
    // Preserve explicitly configured commands instead of overriding their argv.
    if request.argv == legacy
        || (request.argv.is_empty()
            && (request.command == legacy.join(" ") || request.command == portable.join(" ")))
    {
        request.argv = portable.iter().map(|arg| (*arg).to_owned()).collect();
        request.command = portable.join(" ");
    }
    request.command_key.as_deref() == Some("git_branch") && request.argv == portable
}

pub use wegent_execution_contracts::command::{
    CommandRequest, CommandResult, DeviceCommandHandler,
};

#[derive(Debug, Default, Clone)]
pub struct CommandHandler;

impl DeviceCommandHandler for CommandHandler {
    fn handle_execute_command<'a>(
        &'a self,
        request: CommandRequest,
    ) -> Pin<Box<dyn Future<Output = CommandResult> + Send + 'a>> {
        Box::pin(async move { self.execute(request).await })
    }
}

impl CommandHandler {
    pub async fn execute(&self, mut request: CommandRequest) -> CommandResult {
        let started_at = Instant::now();
        log_directory_command_phase(&request, "execute_enter", started_at);
        let current_branch_query = prepare_git_branch_query(&mut request);
        let origin_remote_query = request.command_key.as_deref() == Some("git_remote_url")
            && request.command == "git remote get-url origin";
        if request.command_key.as_deref() == Some("project_workspace_root") {
            return CommandResult::ok(
                crate::workspace_paths::projects_root()
                    .display()
                    .to_string(),
            );
        }
        if request.command.trim().is_empty() {
            return CommandResult::error(
                "command is required".to_owned(),
                elapsed_seconds(started_at),
                false,
            );
        }

        if let Some(cwd) = request.cwd.as_deref() {
            if !Path::new(cwd).is_dir() {
                return CommandResult::error(
                    format!("Working directory does not exist: {cwd}"),
                    elapsed_seconds(started_at),
                    false,
                );
            }
        }

        #[cfg(windows)]
        if let Some(result) = execute_windows_builtin_command(&request).await {
            return result;
        }

        if request.command_key.as_deref() == Some("git_push_remote_url")
            && request.command == GIT_PUSH_REMOTE_URL_ARGV.join(" ")
        {
            return execute_git_push_remote_url(&request, started_at).await;
        }

        if let Some(result) = execute_directory_command(&request).await {
            return result;
        }

        log_directory_command_phase(&request, "prepare_environment", started_at);
        let mut command = process_command(&request);
        command.env_clear();
        command.envs(build_env(&request.env));
        // Workspace reads must use the same repository as the cwd boundary check.
        if origin_remote_query
            || matches!(
                request.command_key.as_deref(),
                Some(
                    "git_branch"
                        | "git_branch_list"
                        | "git_status_porcelain"
                        | "git_is_worktree"
                        | "git_diff_unstaged"
                        | "git_diff_staged"
                        | "git_diff_last_commit"
                )
            )
        {
            clear_local_git_env(command.as_std_mut());
        }
        log_directory_command_phase(&request, "environment_ready", started_at);
        if let Some(cwd) = request.cwd.as_deref() {
            command.current_dir(cwd);
        }
        command.stdin(Stdio::null());
        command.stdout(Stdio::piped());
        command.stderr(Stdio::piped());
        command.kill_on_drop(true);

        let child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                return CommandResult::error(error.to_string(), elapsed_seconds(started_at), false);
            }
        };
        log_directory_command_phase(&request, "spawned", started_at);

        let timeout = Duration::from_secs_f64(request.timeout_seconds.max(0.001));
        let output = match time::timeout(timeout, child.wait_with_output()).await {
            Ok(Ok(output)) => output,
            Ok(Err(error)) => {
                return CommandResult::error(error.to_string(), elapsed_seconds(started_at), false);
            }
            Err(_) => {
                return CommandResult::error(
                    format!(
                        "Command timed out after {} seconds",
                        request.timeout_seconds.max(0.001)
                    ),
                    elapsed_seconds(started_at),
                    true,
                );
            }
        };
        log_directory_command_phase(&request, "exited", started_at);

        let (stdout, stdout_truncated) =
            decode_and_truncate(&output.stdout, request.max_output_bytes);
        let (stderr, stderr_truncated) =
            decode_and_truncate(&output.stderr, request.max_output_bytes);
        let mut exit_code = output.status.code();
        // symbolic-ref exits 1 for detached HEAD; branch --show-current returns
        // successful empty output. Other failures retain their original status.
        if current_branch_query
            && exit_code == Some(1)
            && !stdout_truncated
            && !stderr_truncated
            && stdout.is_empty()
            && stderr.is_empty()
        {
            exit_code = Some(0);
        }

        let stdout = if origin_remote_query {
            if stdout_truncated || exit_code != Some(0) {
                None
            } else {
                // get-url returns one logical URL, which may contain an escaped
                // newline in the Git config. Sanitize before adding its terminator.
                let value = stdout.trim_end_matches(['\r', '\n']);
                let terminator = &stdout[value.len()..];
                strip_http_userinfo(value).map(|value| format!("{value}{terminator}"))
            }
        } else {
            Some(stdout)
        };
        let error =
            (origin_remote_query && !stdout_truncated && exit_code == Some(0) && stdout.is_none())
                .then(|| "Invalid Git remote URL".to_owned());
        CommandResult {
            success: exit_code == Some(0) && stdout.is_some(),
            exit_code,
            stdout: Value::String(stdout.unwrap_or_default()),
            stderr,
            duration: elapsed_seconds(started_at),
            timed_out: false,
            stdout_truncated,
            stderr_truncated,
            error,
        }
    }
}

pub(crate) fn strip_http_userinfo(value: &str) -> Option<String> {
    if let Ok(mut url) = url::Url::parse(value.trim()) {
        if matches!(url.scheme(), "http" | "https") {
            if value.trim().chars().any(char::is_control) {
                return None;
            }
            url.set_username("").ok()?;
            url.set_password(None).ok()?;
            return Some(url.into());
        }
    }

    // Invalid HTTP-like values can contain credential fragments. The URL
    // parser recognizes noncanonical HTTP separators and strips tab/newline
    // characters, so detect the scheme independently when parsing fails.
    let http_like = value
        .trim_start_matches(|character: char| {
            character.is_ascii_control() || character.is_ascii_whitespace() || character == '"'
        })
        .split_once(':')
        .is_some_and(|(scheme, _)| {
            let scheme = scheme.replace(['\r', '\n', '\t'], "");
            scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
        });
    (!http_like).then(|| value.to_owned())
}

async fn execute_git_push_remote_url(
    request: &CommandRequest,
    started_at: Instant,
) -> CommandResult {
    let Some(branch) = request.argv.get(GIT_PUSH_REMOTE_URL_ARGV.len()) else {
        return CommandResult::error("Branch is required".into(), 0.0, false);
    };
    if request.cwd.is_none() || request.argv.len() != GIT_PUSH_REMOTE_URL_ARGV.len() + 1 {
        return CommandResult::error("Workspace and branch are required".into(), 0.0, false);
    }

    let environment = build_env(&request.env);
    let git = |args: Vec<String>| {
        let mut command = Command::new("git");
        crate::process::hide_windows_console(&mut command);
        command
            .args(args)
            .env_clear()
            .envs(&environment)
            .current_dir(request.cwd.as_deref().expect("validated workspace"))
            .stdin(Stdio::null())
            .kill_on_drop(true);
        clear_local_git_env(command.as_std_mut());
        async move { command.output().await }
    };
    let read = async {
        let output = git(vec![
            "config".into(),
            "--null".into(),
            "--get-regexp".into(),
            r"^(branch\..*\.(pushremote|remote)|remote\.pushdefault)$".into(),
        ])
        .await?;
        if !(output.status.success() || output.status.code() == Some(1) && output.stderr.is_empty())
        {
            return Ok(output);
        }
        let keys = [
            format!("branch.{branch}.pushremote"),
            "remote.pushdefault".into(),
            format!("branch.{branch}.remote"),
        ];
        let config = String::from_utf8_lossy(&output.stdout);
        let mut values = [None; 3];
        for entry in config.split_terminator('\0') {
            let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
            if let Some(index) = keys.iter().position(|wanted| wanted == key) {
                // Git uses the last value of each key across configuration scopes.
                values[index] = Some(value.trim_end_matches(['\r', '\n']));
            }
        }
        let remote = values.into_iter().flatten().next().map(str::to_owned);
        let remote = match remote {
            Some(remote) => remote,
            None => {
                let output = git(vec!["remote".into()]).await?;
                if !output.status.success() {
                    return Ok(output);
                }
                let names = String::from_utf8_lossy(&output.stdout);
                let mut names = names.lines();
                match (names.next(), names.next()) {
                    (Some(name), None) => name.to_owned(),
                    _ => "origin".to_owned(),
                }
            }
        };
        git(vec![
            "remote".into(),
            "get-url".into(),
            "--push".into(),
            "--".into(),
            remote,
        ])
        .await
    };
    match time::timeout(
        Duration::from_secs_f64(request.timeout_seconds.max(0.001)),
        read,
    )
    .await
    {
        Ok(Ok(output)) => {
            let (stdout, stdout_truncated) =
                decode_and_truncate(&output.stdout, request.max_output_bytes);
            let (stderr, stderr_truncated) =
                decode_and_truncate(&output.stderr, request.max_output_bytes);
            let remote_url = if stdout_truncated || !output.status.success() {
                None
            } else {
                strip_http_userinfo(stdout.trim())
            };
            let error = (output.status.success() && !stdout_truncated && remote_url.is_none())
                .then(|| "Invalid Git remote URL".to_owned());
            CommandResult {
                success: output.status.success() && remote_url.is_some(),
                exit_code: output.status.code(),
                stdout: serde_json::json!({"remoteUrl": remote_url.unwrap_or_default()}),
                stderr,
                duration: elapsed_seconds(started_at),
                timed_out: false,
                stdout_truncated,
                stderr_truncated,
                error,
            }
        }
        Ok(Err(error)) => {
            CommandResult::error(error.to_string(), elapsed_seconds(started_at), false)
        }
        Err(_) => CommandResult::error(
            "Git push remote lookup timed out".into(),
            elapsed_seconds(started_at),
            true,
        ),
    }
}

fn log_directory_command_phase(request: &CommandRequest, phase: &str, started_at: Instant) {
    let Some(command_key @ ("home_dir" | "ls_dirs")) = request.command_key.as_deref() else {
        return;
    };
    crate::logging::log_executor_event(
        "device directory command phase",
        &[
            ("command_key", command_key.to_owned()),
            ("phase", phase.to_owned()),
            ("elapsed_ms", started_at.elapsed().as_millis().to_string()),
        ],
    );
}

async fn execute_directory_command(request: &CommandRequest) -> Option<CommandResult> {
    let expected: &[&str] = match request.command_key.as_deref() {
        Some("home_dir") => &["printenv", "HOME"],
        Some("ls_dirs") => &["ls", "-a", "-p"],
        _ => return None,
    };
    // Explicit custom command definitions retain their command execution path.
    if request.command != expected.join(" ")
        || (!request.argv.is_empty() && request.argv != expected)
    {
        return None;
    }
    let started_at = Instant::now();
    let output = if request.command_key.as_deref() == Some("home_dir") {
        match build_env(&request.env).get("HOME") {
            Some(home) => Ok(format!("{home}\n")),
            None => Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "HOME is not configured",
            )),
        }
    } else {
        directory_command_output(request.cwd.as_deref().unwrap_or(".")).await
    };
    let mut result = match output {
        Ok(output) => directory_result(&output, request.max_output_bytes),
        Err(error) => CommandResult::error(error.to_string(), 0.0, false),
    };
    result.duration = elapsed_seconds(started_at);
    log_directory_command_phase(request, "native_completed", started_at);
    Some(result)
}

fn directory_result(output: &str, limit: usize) -> CommandResult {
    let (text, truncated) = decode_and_truncate(output.as_bytes(), limit);
    let mut result = CommandResult::ok(text);
    result.stdout_truncated = truncated;
    result
}

async fn directory_command_output(path: &str) -> std::io::Result<String> {
    let mut entries = tokio::fs::read_dir(path).await?;
    let mut names = vec!["./".to_owned(), "../".to_owned()];
    while let Some(entry) = entries.next_entry().await? {
        let mut name = entry.file_name().to_string_lossy().into_owned();
        // Like `ls -p`, symbolic links are not treated as directories.
        if entry.file_type().await?.is_dir() {
            name.push('/');
        }
        names.push(name);
    }
    names.sort();
    Ok(format!("{}\n", names.join("\n")))
}

pub(crate) use wegent_runtime_config::home::configured_home_dir;
#[cfg(test)]
use wegent_runtime_config::home::normalize_windows_home_path;

#[cfg(any(windows, test))]
async fn project_home_output(home: &Path) -> String {
    let marker = home.join(".wegent").join(".executor-home-id");
    let docker = tokio::fs::metadata(marker)
        .await
        .is_ok_and(|meta| meta.is_file());
    let kind = if docker { "docker" } else { "process" };
    format!("{kind}:{}", home.display())
}

#[cfg(windows)]
async fn execute_windows_builtin_command(request: &CommandRequest) -> Option<CommandResult> {
    match request.command_key.as_deref() {
        Some("project_home") => {
            let Some(home) = configured_home_dir() else {
                return Some(CommandResult::error(
                    "HOME is not configured".into(),
                    0.0,
                    false,
                ));
            };
            let timeout = Duration::from_secs_f64(request.timeout_seconds.max(0.001));
            let start = Instant::now();
            let mut result = match time::timeout(timeout, project_home_output(&home)).await {
                Ok(output) => directory_result(&output, request.max_output_bytes),
                Err(_) => CommandResult::error("Project home query timed out".into(), 0.0, true),
            };
            result.duration = elapsed_seconds(start);
            Some(result)
        }
        Some("home_dir") => Some(CommandResult::ok(
            configured_home_dir()
                .map(|path| path.display().to_string())
                .unwrap_or_else(|| ".".to_owned()),
        )),
        Some("pwd") => Some(CommandResult::ok(request.cwd.clone().unwrap_or_else(
            || {
                std::env::current_dir()
                    .map(|path| path.display().to_string())
                    .unwrap_or_else(|_| ".".to_owned())
            },
        ))),
        _ => None,
    }
}

pub fn build_env(extra_env: &HashMap<String, String>) -> HashMap<String, String> {
    process_environment::process_env(
        &extra_env
            .iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect::<Vec<_>>(),
    )
}

fn process_command(request: &CommandRequest) -> Command {
    if !request.argv.is_empty() {
        let (program, prefix_args) = crate::process::spawn_program_parts(&request.argv[0]);
        let mut command = Command::new(program);
        crate::process::hide_windows_console(&mut command);
        command.args(prefix_args);
        command.args(&request.argv[1..]);
        return command;
    }

    shell_command(&request.command)
}

#[cfg(windows)]
fn shell_command(command_line: &str) -> Command {
    wegent_subprocess::windows_shell_command(command_line)
}

#[cfg(not(windows))]
fn shell_command(command_line: &str) -> Command {
    let mut command = Command::new("sh");
    command.args(["-c", command_line]);
    command
}

fn decode_and_truncate(data: &[u8], max_bytes: usize) -> (String, bool) {
    let truncated = data.len() > max_bytes;
    let bytes = if truncated { &data[..max_bytes] } else { data };
    (String::from_utf8_lossy(bytes).to_string(), truncated)
}

fn elapsed_seconds(started_at: Instant) -> f64 {
    let elapsed = started_at.elapsed().as_secs_f64();
    (elapsed * 1_000_000.0).round() / 1_000_000.0
}

#[cfg(test)]
mod tests {
    use super::normalize_windows_home_path;
    use std::path::PathBuf;

    #[tokio::test]
    async fn workspace_reads_use_cwd_despite_inherited_repository_selectors() {
        use super::{CommandHandler, CommandRequest};
        use std::process::Command;

        let workspace = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let mut command = Command::new("git");
            super::clear_local_git_env(&mut command);
            let status = command
                .args(args)
                .current_dir(workspace.path())
                .status()
                .unwrap();
            assert!(status.success());
        };
        git(&["init", "--quiet"]);
        std::fs::write(workspace.path().join("tracked.txt"), "workspace content\n").unwrap();
        git(&["add", "tracked.txt"]);
        for (key, argv, expected) in [
            (
                "git_diff_staged",
                &["git", "diff", "--binary", "--cached", "--"][..],
                "+workspace content",
            ),
            ("git_branch_list", super::GIT_BRANCH_LIST_ARGV, ""),
            (
                "git_status_porcelain",
                &["git", "--no-optional-locks", "status", "--porcelain"],
                "A  tracked.txt",
            ),
        ] {
            let result = CommandHandler
                .execute(CommandRequest {
                    command_key: Some(key.into()),
                    command: argv.join(" "),
                    argv: argv.iter().map(|arg| (*arg).to_owned()).collect(),
                    cwd: Some(workspace.path().to_string_lossy().into_owned()),
                    env: [
                        ("GIT_DIR".to_owned(), "foreign-git-dir".to_owned()),
                        ("GIT_INDEX_FILE".to_owned(), "foreign-index".to_owned()),
                    ]
                    .into(),
                    timeout_seconds: 10.0,
                    max_output_bytes: 4096,
                })
                .await;
            assert!(result.success, "{key} failed");
            let output = result.stdout.as_str().unwrap();
            if expected.is_empty() {
                assert!(output.is_empty(), "{key}");
            } else {
                assert!(output.contains(expected), "{key}");
            }
        }
    }

    #[tokio::test]
    async fn git_push_remote_url_obeys_git_precedence_and_pushurl() {
        use super::{CommandHandler, CommandRequest, GIT_PUSH_REMOTE_URL_ARGV};
        use std::{collections::HashMap, process::Command};

        let workspace = tempfile::tempdir().unwrap();
        let global_config = workspace.path().join("global.gitconfig");
        std::fs::write(&global_config, "").unwrap();
        let environment = HashMap::from([
            (
                "GIT_CONFIG_GLOBAL".to_owned(),
                global_config.to_string_lossy().into_owned(),
            ),
            ("GIT_CONFIG_NOSYSTEM".to_owned(), "1".to_owned()),
            ("GIT_CONFIG_COUNT".to_owned(), "0".to_owned()),
            ("GIT_CONFIG_PARAMETERS".to_owned(), String::new()),
        ]);
        let git = |args: &[&str]| {
            let output = Command::new("git")
                .args(args)
                .env_clear()
                .envs(
                    std::env::vars()
                        .filter(|(key, _)| !key.to_ascii_uppercase().starts_with("GIT_")),
                )
                .envs(&environment)
                .current_dir(workspace.path())
                .output()
                .unwrap();
            assert!(output.status.success(), "{:?}", args);
        };
        git(&["init"]);
        git(&[
            "remote",
            "add",
            "fork",
            "https://github.com/upstream/repo.git",
        ]);
        git(&[
            "remote",
            "set-url",
            "--push",
            "fork",
            "https:////fixture:synthetic@GITHUB.COM:443/fork/repo.git",
        ]);
        let branch = "feature/nested";
        let mut request = CommandRequest {
            command_key: Some("git_push_remote_url".into()),
            command: GIT_PUSH_REMOTE_URL_ARGV.join(" "),
            argv: GIT_PUSH_REMOTE_URL_ARGV
                .iter()
                .copied()
                .chain([branch])
                .map(str::to_owned)
                .collect(),
            cwd: Some(workspace.path().to_string_lossy().into_owned()),
            env: environment.clone(),
            timeout_seconds: 10.0,
            max_output_bytes: 4096,
        };
        request.env.insert(
            "GIT_DIR".into(),
            workspace
                .path()
                .join("foreign-git-dir")
                .to_string_lossy()
                .into_owned(),
        );
        let result = CommandHandler.execute(request.clone()).await;
        assert!(result.success);
        assert_eq!(
            result.stdout["remoteUrl"],
            "https://github.com/fork/repo.git"
        );
        let truncated = CommandHandler
            .execute(CommandRequest {
                max_output_bytes: 12,
                ..request.clone()
            })
            .await;
        assert!(!truncated.success);
        assert_eq!(truncated.stdout["remoteUrl"], "");
        git(&[
            "remote",
            "set-url",
            "--push",
            "fork",
            "https://fixture:synthetic",
        ]);
        let malformed = CommandHandler.execute(request.clone()).await;
        assert!(!malformed.success);
        assert_eq!(malformed.stdout["remoteUrl"], "");
        assert_eq!(malformed.error.as_deref(), Some("Invalid Git remote URL"));
        git(&[
            "remote",
            "set-url",
            "--push",
            "fork",
            "git@github.com:fork/repo.git",
        ]);
        git(&[
            "remote",
            "add",
            "origin",
            "https:////fixture:synthetic@GITHUB.COM:443/upstream/repo.git",
        ]);
        let origin_request = CommandRequest {
            command_key: Some("git_remote_url".into()),
            command: "git remote get-url origin".into(),
            argv: ["git", "remote", "get-url", "origin"]
                .into_iter()
                .map(str::to_owned)
                .collect(),
            ..request.clone()
        };
        let origin = CommandHandler.execute(origin_request.clone()).await;
        assert!(origin.success);
        assert_eq!(origin.stdout, "https://github.com/upstream/repo.git\n");
        git(&[
            "remote",
            "set-url",
            "origin",
            "https://fixture:synthetic\n@github.com/upstream/repo.git",
        ]);
        let malformed = CommandHandler.execute(origin_request).await;
        assert!(!malformed.success);
        assert_eq!(malformed.stdout, "");
        assert_eq!(malformed.error.as_deref(), Some("Invalid Git remote URL"));
        git(&[
            "remote",
            "set-url",
            "origin",
            "https://github.com/upstream/repo.git",
        ]);
        git(&[
            "remote",
            "add",
            "tracking",
            "https://github.com/tracking/repo.git",
        ]);
        git(&[
            "remote",
            "add",
            "default",
            "https://github.com/default/repo.git",
        ]);
        for (setting, expected) in [
            (None, "https://github.com/upstream/repo.git"),
            (
                Some(("branch.feature/nested.remote", "tracking")),
                "https://github.com/tracking/repo.git",
            ),
            (
                Some(("remote.pushDefault", "default")),
                "https://github.com/default/repo.git",
            ),
            (
                Some(("branch.feature/nested.pushRemote", "fork")),
                "git@github.com:fork/repo.git",
            ),
        ] {
            if let Some((key, value)) = setting {
                git(&["config", "--local", key, value]);
            }
            let result = CommandHandler.execute(request.clone()).await;
            assert!(result.success, "{:?}", result);
            assert_eq!(result.stdout["remoteUrl"], expected);
        }
    }

    #[tokio::test]
    async fn project_home_only_reports_docker_for_a_volume_identity_file() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let data = home.join(".wegent");
        std::fs::create_dir(&data).unwrap();
        assert_eq!(
            super::project_home_output(home).await,
            format!("process:{}", home.display())
        );
        std::fs::write(data.join(".executor-home-id"), "private-id").unwrap();
        assert_eq!(
            super::project_home_output(home).await,
            format!("docker:{}", home.display())
        );
    }

    #[test]
    fn windows_home_path_converts_msys_drive_paths() {
        assert_eq!(
            normalize_windows_home_path(PathBuf::from("/d/a/Wegent/Wegent")),
            PathBuf::from(r"D:\a\Wegent\Wegent")
        );
    }

    #[test]
    fn windows_home_path_preserves_native_paths() {
        assert_eq!(
            normalize_windows_home_path(PathBuf::from(r"D:\a\Wegent\Wegent")),
            PathBuf::from(r"D:\a\Wegent\Wegent")
        );
    }
}
