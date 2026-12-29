// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Isolated read-only Claude Code subprocess launcher for background supervisor
//! evaluations. Completely independent from `ProtectedClaudeLaunch` (which powers
//! Assistant Delegation / Stand-in with `/bin/sh` hosted commands).
//!
//! Security boundary:
//! - Always disables ALL built-in Claude tools (`--tools ""`) — zero Bash/Edit/Write/Read/Grep/Glob.
//! - Always disables user/project settings, hooks, plugins, and session persistence
//!   (`--setting-sources ""`, `--no-session-persistence`, `--strict-mcp-config`).
//! - Fast mode attaches ZERO MCP servers (`{"mcpServers":{}}`) and `--max-turns 1`.
//! - Deep mode attaches ONLY the host-owned `wework_review_readonly` HTTP MCP endpoint
//!   with explicit `--allowedTools` limited to the 4 read-only tools.

use std::{ffi::OsString, io};

use serde_json::json;
use wegent_execution_contracts::harness_model_route;

use super::*;

const REVIEW_MCP_TOKEN_ENV: &str = "WEWORK_REVIEW_READONLY_MCP_TOKEN";
const REVIEW_MCP_PATH: &str = "/review/readonly-mcp";
const REVIEW_ALLOWED_TOOLS: &str = "mcp__wework_review_readonly__read_file,mcp__wework_review_readonly__search_code,mcp__wework_review_readonly__read_diff,mcp__wework_review_readonly__list_files";

#[derive(Clone)]
pub struct IsolatedClaudeReviewLaunch {
    pub executable: PathBuf,
    pub private_root: PathBuf,
    /// Optional canonical workspace path (required in Deep mode, optional in Fast 0-tool mode).
    pub workspace: Option<PathBuf>,
    /// Loopback local harness router URL (`http://127.0.0.1:<port>/v1/harness-router/...`).
    pub model_url: String,
    pub model_id: String,
    /// `None` for Fast mode (0 tools, 0 MCPs); `Some((url, bearer_uuid))` for Deep mode.
    pub readonly_mcp: Option<(String, String)>,
    pub system_prompt: String,
    pub prompt: String,
    pub max_turns: u32,
}

impl IsolatedClaudeReviewLaunch {
    pub async fn run(&self, timeout_seconds: u64, task_id: String) -> Result<String, String> {
        let this = self.clone();
        let command = tokio::task::spawn_blocking(move || this.command())
            .await
            .map_err(|_| "Isolated Claude supervisor command setup task failed".to_owned())?
            .map_err(|error| error.to_string())?;
        let stdin = format!(
            "{}\n",
            json!({
                "type": "user",
                "message": { "role": "user", "content": self.prompt },
                "parent_tool_use_id": null,
                "session_id": ""
            })
        );
        let builder = ResponsesEventBuilder::new(
            task_id.clone(),
            "supervisor-claude-review".to_owned(),
            self.model_id.clone(),
        );
        let session = stream_session::SessionRecorder::protected(Arc::new(Mutex::new(None)));
        let result = timeout(
            Duration::from_secs(timeout_seconds),
            run_prepared_streaming_command(
                command,
                Some(stdin),
                NoopEventSink,
                builder,
                (task_id, "supervisor-claude-review".to_owned()),
                StreamingOutputOptions::default(),
                (session, None),
            ),
        )
        .await;
        match result {
            Ok(CommandOutcome::Success { stdout }) => {
                let summary = collect_claude_stream_summary(&stdout);
                match summary.outcome {
                    ExecutionOutcome::Completed { content } => Ok(content),
                    ExecutionOutcome::Failed { message } => Err(message),
                    outcome => Err(format!(
                        "Isolated Claude supervisor review did not complete: {outcome:?}"
                    )),
                }
            }
            Ok(CommandOutcome::Failure { stderr, stdout, .. }) => {
                Err(failure_message(stderr.into_bytes(), stdout.into_bytes()))
            }
            Err(_) => Err("Isolated Claude supervisor review timed out".to_owned()),
        }
    }

    pub fn command(&self) -> io::Result<Command> {
        if let Some(workspace) = self.workspace.as_ref() {
            if !workspace.is_absolute()
                || workspace.canonicalize()? != *workspace
                || !workspace.is_dir()
                || workspace.starts_with(&self.private_root)
                || self.private_root.starts_with(workspace)
            {
                return Err(invalid(
                    "Expected a canonical workspace separate from isolated review state",
                ));
            }
        } else if self.readonly_mcp.is_some() {
            return Err(invalid(
                "Deep isolated Claude review requires a canonical workspace path",
            ));
        }
        let args = self.arguments()?;

        #[cfg(target_os = "macos")]
        let mut command = {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(
                &self.private_root,
                std::fs::Permissions::from_mode(0o700),
            );
            wegent_subprocess::macos_readonly::command(&self.executable, &args, &self.private_root)?
        };
        #[cfg(windows)]
        let mut command = {
            let (program, prefix_args) = spawn_program_parts(&self.executable.to_string_lossy());
            let mut cmd = Command::new(program);
            cmd.args(prefix_args).args(&args);
            cmd
        };
        #[cfg(all(unix, not(target_os = "macos")))]
        let mut command = {
            let mut cmd = Command::new(&self.executable);
            cmd.args(&args);
            cmd
        };

        command
            .current_dir(&self.private_root)
            .env_clear()
            .env("HOME", &self.private_root)
            .env("CLAUDE_CONFIG_DIR", &self.private_root)
            .env("TMPDIR", &self.private_root)
            .env("CLAUDE_CODE_TMPDIR", &self.private_root)
            .env("DISABLE_NONESSENTIAL_TRAFFIC", "1")
            .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
            .env("ENABLE_TOOL_SEARCH", "false")
            .env("MCP_TOOL_TIMEOUT", "60000")
            .env("ANTHROPIC_BASE_URL", &self.model_url)
            .env("ANTHROPIC_API_KEY", "wework-local-router")
            .env("ANTHROPIC_AUTH_TOKEN", "wework-local-router")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(unix)]
        {
            let mut path_entries: Vec<PathBuf> = Vec::new();
            if let Some(parent) = self.executable.parent() {
                path_entries.push(parent.to_path_buf());
            }
            for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
                let p = PathBuf::from(dir);
                if !path_entries.contains(&p) {
                    path_entries.push(p);
                }
            }
            if let Ok(joined) = std::env::join_paths(path_entries) {
                command.env("PATH", joined);
            } else {
                command.env("PATH", "/usr/bin:/bin");
            }
        }
        #[cfg(windows)]
        {
            command
                .env("USERPROFILE", &self.private_root)
                .env("TEMP", &self.private_root)
                .env("TMP", &self.private_root);
            for key in ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"] {
                if let Some(val) = std::env::var_os(key) {
                    command.env(key, val);
                }
            }
            let mut path_entries: Vec<PathBuf> = Vec::new();
            if let Some(parent) = self.executable.parent() {
                path_entries.push(parent.to_path_buf());
            }
            if let Some(sysroot) = std::env::var_os("SYSTEMROOT") {
                path_entries.push(PathBuf::from(sysroot).join("System32"));
            }
            if let Ok(joined) = std::env::join_paths(path_entries) {
                command.env("PATH", joined);
            }
        }

        if let Some((_, bearer)) = &self.readonly_mcp {
            command.env(REVIEW_MCP_TOKEN_ENV, bearer);
        }
        hide_windows_console(&mut command);
        Ok(command)
    }

    pub fn arguments(&self) -> io::Result<Vec<OsString>> {
        let model_token = loopback_path(&self.model_url)
            .and_then(|path| path.strip_prefix(harness_model_route::BASE_PATH));
        if !model_token.is_some_and(harness_model_route::is_turn_token) {
            return Err(invalid(
                "Expected a scoped loopback harness model route for isolated Claude review",
            ));
        }
        if self.model_id.is_empty()
            || !self
                .model_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"/-_.:@".contains(&b))
            || self.model_id.starts_with('-')
        {
            return Err(invalid("Invalid isolated Claude review model id"));
        }

        let mcp_config = match &self.readonly_mcp {
            Some((url, bearer)) => {
                if loopback_path(url) != Some(REVIEW_MCP_PATH) || !valid_native_uuid(bearer) {
                    return Err(invalid(
                        "Expected a scoped loopback read-only MCP endpoint and UUID bearer token",
                    ));
                }
                json!({
                    "mcpServers": {
                        "wework_review_readonly": {
                            "type": "http",
                            "url": url,
                            "headers": {
                                "Authorization": format!("Bearer ${{{REVIEW_MCP_TOKEN_ENV}}}")
                            }
                        }
                    }
                })
                .to_string()
            }
            None => r#"{"mcpServers":{}}"#.to_owned(),
        };

        let max_turns = self.max_turns.clamp(1, 32).to_string();
        let mut args: Vec<OsString> = vec![
            "-p".into(),
            "--input-format".into(),
            "stream-json".into(),
            "--output-format".into(),
            "stream-json".into(),
            "--verbose".into(),
            "--setting-sources".into(),
            "".into(),
            "--no-session-persistence".into(),
            "--settings".into(),
            r#"{"sandbox":{"enabled":false}}"#.into(),
            "--strict-mcp-config".into(),
            "--mcp-config".into(),
            mcp_config.into(),
            "--tools".into(),
            "".into(),
            "--permission-mode".into(),
            "default".into(),
            "--max-turns".into(),
            max_turns.into(),
            "--model".into(),
            self.model_id.clone().into(),
        ];
        if self.readonly_mcp.is_some() {
            args.push("--allowedTools".into());
            args.push(REVIEW_ALLOWED_TOOLS.into());
        }
        if !self.system_prompt.is_empty() {
            args.push(format!("--append-system-prompt={}", self.system_prompt).into());
        }
        Ok(args)
    }
}

fn loopback_path(url: &str) -> Option<&str> {
    let (port, path) = url.strip_prefix("http://127.0.0.1:")?.split_once('/')?;
    if !port.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    (port.parse::<u16>().ok()? != 0).then(|| &url[url.len() - path.len() - 1..])
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_launch(readonly_mcp: Option<(String, String)>) -> IsolatedClaudeReviewLaunch {
        IsolatedClaudeReviewLaunch {
            executable: "/usr/bin/true".into(),
            private_root: "/tmp/private-review".into(),
            workspace: readonly_mcp
                .as_ref()
                .map(|_| PathBuf::from("/tmp/workspace")),
            model_url:
                "http://127.0.0.1:4321/v1/harness-router/task-00112233445566778899aabbccddeeff"
                    .into(),
            model_id: "claude-sonnet-4-6".into(),
            readonly_mcp,
            system_prompt: "Check the latest progress".into(),
            prompt: "Evaluate".into(),
            max_turns: 1,
        }
    }

    #[test]
    fn fast_mode_disables_all_tools_and_attaches_empty_mcp_config() {
        let launch = base_launch(None);
        let args: Vec<String> = launch
            .arguments()
            .unwrap()
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(2).any(|w| w == ["--tools", ""]));
        assert!(args.windows(2).any(|w| w == ["--setting-sources", ""]));
        assert!(args.contains(&"--no-session-persistence".to_owned()));
        assert!(args.contains(&"--strict-mcp-config".to_owned()));
        assert!(args
            .windows(2)
            .any(|w| w == ["--mcp-config", r#"{"mcpServers":{}}"#]));
        assert!(!args.contains(&"--allowedTools".to_owned()));
        assert!(!args.iter().any(|a| a.contains("wework_hosted_commands")));
        assert!(!args.iter().any(|a| a.contains("Bash")));
    }

    #[test]
    fn deep_mode_exposes_only_four_readonly_mcp_tools_without_leaking_bearer() {
        let bearer = "11111111-2222-3333-4444-555555555555".to_owned();
        let mut launch = base_launch(Some((
            "http://127.0.0.1:1234/review/readonly-mcp".into(),
            bearer.clone(),
        )));
        launch.max_turns = 28;
        let args: Vec<String> = launch
            .arguments()
            .unwrap()
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(2).any(|w| w == ["--tools", ""]));
        assert!(args
            .windows(2)
            .any(|w| w == ["--allowedTools", REVIEW_ALLOWED_TOOLS]));
        assert!(args.iter().all(|a| !a.contains(&bearer)));
        assert!(!args.iter().any(|a| a.contains("wework_hosted_commands")));
    }

    #[test]
    fn rejects_non_loopback_or_wrong_path_mcp_endpoint() {
        let launch = base_launch(Some((
            "http://127.0.0.1:1234/execution/command-mcp".into(),
            "11111111-2222-3333-4444-555555555555".into(),
        )));
        assert!(launch.arguments().is_err());
    }

    #[test]
    fn command_uses_macos_readonly_sandbox_and_preserves_executable_parent_in_path() {
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("custom-node-bin");
        let private_root = dir.path().join("private");
        let workspace = dir.path().join("workspace");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&private_root).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();
        let fake_cli = bin_dir.join("claude");
        std::fs::write(&fake_cli, "#!/usr/bin/env node\n").unwrap();

        let canon_cli = fake_cli.canonicalize().unwrap();
        let canon_private = private_root.canonicalize().unwrap();
        let canon_ws = workspace.canonicalize().unwrap();

        let mut launch = base_launch(Some((
            "http://127.0.0.1:1234/review/readonly-mcp".into(),
            "11111111-2222-3333-4444-555555555555".into(),
        )));
        launch.executable = canon_cli.clone();
        launch.private_root = canon_private;
        launch.workspace = Some(canon_ws);

        let cmd = launch.command().unwrap();
        let std_cmd = cmd.as_std();
        #[cfg(target_os = "macos")]
        assert_eq!(std_cmd.get_program(), "/usr/bin/sandbox-exec");
        let path_val = std_cmd
            .get_envs()
            .find(|(k, _)| *k == "PATH")
            .and_then(|(_, v)| v)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(
            path_val.contains(&canon_cli.parent().unwrap().to_string_lossy().into_owned()),
            "expected executable parent in PATH: {path_val}"
        );
    }
}
