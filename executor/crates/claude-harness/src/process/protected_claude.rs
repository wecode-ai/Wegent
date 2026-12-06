// SPDX-License-Identifier: Apache-2.0

use std::{ffi::OsString, io, sync::Mutex};

use serde_json::json;

use super::*;

/// Values established by the Executor for one authorized protected turn.
pub struct ProtectedClaudeLaunch {
    pub executable: PathBuf,
    pub private_root: PathBuf,
    pub workspace: PathBuf,
    pub workspace_directory: Option<Arc<std::fs::File>>,
    pub model_url: String,
    pub model_id: String,
    pub broker_url: String,
    pub broker_bearer: String,
    pub native_session: Option<String>,
    pub trusted_system_prompt: String,
    pub prompt: String,
}

pub struct ProtectedClaudeOutcome {
    pub outcome: ExecutionOutcome,
    pub native_session: Option<String>,
}

const HOSTED_TOOL: &str = "mcp__wework_hosted_commands__run_command";
const BROKER_TOKEN_ENV: &str = "WEWORK_PROTECTED_CLAUDE_MCP_TOKEN";
const MODEL_PATH: &str = "/v1/harness-router/task-";
const BROKER_PATH: &str = "/execution/command-mcp";

impl ProtectedClaudeLaunch {
    pub async fn run<S: EventSink>(
        &self,
        timeout_seconds: u64,
        sink: S,
        builder: ResponsesEventBuilder,
        task: (String, String),
    ) -> ProtectedClaudeOutcome {
        if crate::permission::handler().is_none() {
            return failed("Protected Claude launch requires the active Executor spawn authority");
        }
        let command = match self.command() {
            Ok(command) => command,
            Err(error) => return failed(error.to_string()),
        };
        let observed = Arc::new(Mutex::new(None));
        let session = stream_session::SessionRecorder::protected(observed.clone());
        let stdin = format!(
            "{}\n",
            json!({"type":"user","message":{"role":"user","content":self.prompt},
                "parent_tool_use_id":null,"session_id":""})
        );
        // The registered broker performs the owner approval, so there is no
        // native SDK initialization or inherited hook / permission callback here.
        let result = timeout(
            Duration::from_secs(timeout_seconds),
            run_prepared_streaming_command(
                command,
                Some(stdin),
                sink,
                builder,
                task,
                None,
                (session, None),
            ),
        )
        .await;
        let native_session = observed.lock().unwrap().take();
        if self.native_session.is_some()
            && native_session.is_some()
            && self.native_session != native_session
        {
            return failed("Protected Claude resumed a different native session");
        }
        let outcome = match result {
            Ok(CommandOutcome::Success { stdout }) => {
                let summary = collect_claude_stream_summary(&stdout);
                if native_session.is_none() {
                    return failed("Protected Claude did not report a valid native session");
                }
                summary.outcome
            }
            Ok(CommandOutcome::Failure { stderr, stdout, .. }) => ExecutionOutcome::Failed {
                message: failure_message(stderr.into_bytes(), stdout.into_bytes()),
            },
            Err(_) => ExecutionOutcome::Failed {
                message: "Protected Claude turn timed out".into(),
            },
        };
        ProtectedClaudeOutcome {
            outcome,
            native_session,
        }
    }

    fn command(&self) -> io::Result<Command> {
        if !self.workspace.is_absolute()
            || self.workspace.canonicalize()? != self.workspace
            || !self.workspace.is_dir()
            || self.workspace.starts_with(&self.private_root)
            || self.private_root.starts_with(&self.workspace)
        {
            return Err(invalid(
                "Expected a canonical workspace separate from private Claude state",
            ));
        }
        let args = self.arguments()?;
        let mut command = wegent_subprocess::macos_readonly::command(
            &self.executable,
            &args,
            &self.private_root,
        )?;
        let directory = self
            .workspace_directory
            .as_ref()
            .ok_or_else(|| invalid("Protected Claude requires a pinned workspace"))?;
        wegent_subprocess::macos_readonly::pin_workspace(
            &mut command,
            &self.workspace,
            Arc::clone(directory),
        )?;
        command
            .env_clear()
            .env("HOME", &self.private_root)
            .env("CLAUDE_CONFIG_DIR", &self.private_root)
            .env("TMPDIR", &self.private_root)
            .env("CLAUDE_CODE_TMPDIR", &self.private_root)
            .env("PATH", "/usr/bin:/bin")
            .env("DISABLE_NONESSENTIAL_TRAFFIC", "1")
            .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
            .env("ENABLE_TOOL_SEARCH", "false")
            .env("MCP_TOOL_TIMEOUT", "435000")
            .env("ANTHROPIC_BASE_URL", &self.model_url)
            .env("ANTHROPIC_API_KEY", "wework-local-router")
            .env("ANTHROPIC_AUTH_TOKEN", "wework-local-router")
            .env(BROKER_TOKEN_ENV, &self.broker_bearer)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        Ok(command)
    }

    fn arguments(&self) -> io::Result<Vec<OsString>> {
        let model_path =
            loopback_path(&self.model_url).and_then(|path| path.strip_prefix(MODEL_PATH));
        if !model_path
            .is_some_and(|value| value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit()))
            || loopback_path(&self.broker_url) != Some(BROKER_PATH)
            || !valid_session(&self.broker_bearer)
        {
            return Err(invalid(
                "Expected the scoped local model and command broker endpoints",
            ));
        }
        if self.model_id.is_empty()
            || !self
                .model_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"/-_.:@".contains(&b))
            || self.model_id.starts_with('-')
            || self
                .native_session
                .as_deref()
                .is_some_and(|id| !valid_session(id))
        {
            return Err(invalid("Invalid protected Claude model or native session"));
        }
        let broker = json!({"mcpServers":{"wework_hosted_commands":{
            "type":"http","url":self.broker_url,
            "headers":{"Authorization":format!("Bearer ${{{BROKER_TOKEN_ENV}}}")}
        }}})
        .to_string();
        let allowed_tools = format!("Read,Grep,Glob,{HOSTED_TOOL}");
        let mut args: Vec<OsString> = [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--setting-sources",
            "",
            "--settings",
            r#"{"sandbox":{"enabled":false}}"#,
            "--strict-mcp-config",
            "--mcp-config",
            &broker,
            "--tools",
            "Read,Grep,Glob",
            "--allowedTools",
            &allowed_tools,
            "--permission-mode",
            "default",
            "--model",
            &self.model_id,
        ]
        .into_iter()
        .map(OsString::from)
        .collect();
        if let Some(id) = &self.native_session {
            args.extend(["--resume", id].into_iter().map(OsString::from));
        }
        if !self.trusted_system_prompt.is_empty() {
            args.push(format!("--append-system-prompt={}", self.trusted_system_prompt).into());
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

pub(super) fn valid_session(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

fn failed(message: impl Into<String>) -> ProtectedClaudeOutcome {
    ProtectedClaudeOutcome {
        outcome: ExecutionOutcome::Failed {
            message: message.into(),
        },
        native_session: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn launch() -> ProtectedClaudeLaunch {
        ProtectedClaudeLaunch {
            executable: "/bin/sh".into(),
            private_root: "/state".into(),
            workspace: "/workspace".into(),
            workspace_directory: None,
            model_url:
                "http://127.0.0.1:4321/v1/harness-router/task-00112233445566778899aabbccddeeff"
                    .into(),
            model_id: "claude-sonnet-4-6".into(),
            broker_url: "http://127.0.0.1:1234/execution/command-mcp".into(),
            broker_bearer: "11111111-2222-3333-4444-555555555555".into(),
            native_session: Some("00000000-2222-3333-4444-555555555555".into()),
            trusted_system_prompt: "--test system prompt".into(),
            prompt: "Untrusted text".into(),
        }
    }

    #[test]
    fn protected_arguments_contain_only_one_registered_broker_without_secret() {
        let launch = launch();
        let args = launch.arguments().unwrap();
        let read_option = |name| {
            args.windows(2).find(|pair| pair[0] == name).unwrap()[1]
                .to_str()
                .unwrap()
        };
        assert_eq!(read_option("--setting-sources"), "");
        assert_eq!(read_option("--tools"), "Read,Grep,Glob");
        assert!(read_option("--allowedTools").ends_with(HOSTED_TOOL));
        assert_eq!(
            read_option("--resume"),
            launch.native_session.as_deref().unwrap()
        );
        let mcp: Value = serde_json::from_str(read_option("--mcp-config")).unwrap();
        assert_eq!(mcp["mcpServers"].as_object().unwrap().len(), 1);
        assert_eq!(
            mcp["mcpServers"]["wework_hosted_commands"]["headers"]["Authorization"],
            "Bearer ${WEWORK_PROTECTED_CLAUDE_MCP_TOKEN}",
        );
        assert!(args
            .iter()
            .all(|arg| arg.to_str().unwrap() != launch.broker_bearer));
        assert!(args
            .iter()
            .any(|arg| arg == "--append-system-prompt=--test system prompt"));
    }

    #[test]
    fn protected_arguments_reject_external_endpoints_and_arbitrary_resume_paths() {
        let mut bad_model = launch();
        bad_model.model_url =
            "https://example.invalid/v1/harness-router/task-00112233445566778899aabbccddeeff"
                .into();
        assert!(bad_model.arguments().is_err());
        let mut bad_session = launch();
        bad_session.native_session = Some("/outside/claude.jsonl".into());
        assert!(bad_session.arguments().is_err());
    }
}
