// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

mod auth;
pub(in crate::runtime_work::handler) mod catalog;
pub(in crate::runtime_work::handler) mod reply_prediction;
pub(in crate::runtime_work::handler) mod subagent_observer;
pub(in crate::runtime_work::handler) mod usage;

use std::path::PathBuf;

use wegent_acp_harness::{AcpError, Launch};

use super::super::{log_executor_event, ExecutionOutcome};

pub(in crate::runtime_work::handler) const ANTIGRAVITY_ID: &str = "antigravity";

pub(in crate::runtime_work::handler) fn antigravity_executable() -> String {
    dirs::home_dir()
        .map(|home| home.join(".local/bin/agy"))
        .filter(|path| path.is_file())
        .and_then(|path| path.into_os_string().into_string().ok())
        .unwrap_or_else(|| "agy".into())
}

pub(in crate::runtime_work::handler) fn antigravity_profile_root() -> PathBuf {
    crate::runtime_work::store::runtime_work_dir().join("antigravity-profiles")
}

// Keep OAuth credentials inside the isolated profile directory instead of the host's shared OS keyring.
pub(in crate::runtime_work::handler) const ISOLATED_ENV: &[(&str, &str)] = &[
    ("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1"),
    ("PYTHONUNBUFFERED", "1"),
    ("AGY_CLI_DISABLE_AUTO_UPDATE", "true"),
];

pub(in crate::runtime_work::handler) fn launch(
    executable: &str,
    profile: Option<&str>,
    cwd: PathBuf,
) -> Launch {
    let mut launch = Launch::antigravity(executable.to_owned(), cwd);
    let gemini_home = antigravity_profile_root()
        .join(profile.unwrap_or("default"))
        .display()
        .to_string();
    launch.args.extend([
        "--gemini-dir".into(),
        gemini_home.clone(),
        "--app-data-dir".into(),
        "antigravity-acp".into(),
    ]);
    launch.env.insert("GEMINI_HOME".into(), gemini_home);
    launch.env.extend(
        ISOLATED_ENV
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned())),
    );
    launch
}

pub(in crate::runtime_work::handler) fn turn_observer(
    task_id: &str,
    enabled: bool,
) -> impl Fn(&str) + '_ {
    let started = enabled.then(std::time::Instant::now);
    move |stage| {
        if let Some(started) = started {
            log_executor_event(
                "Antigravity turn stage",
                &[
                    ("task_id", task_id.to_owned()),
                    ("stage", stage.to_owned()),
                    ("elapsed_ms", started.elapsed().as_millis().to_string()),
                ],
            );
        }
    }
}

pub(in crate::runtime_work::handler) const SIGN_IN_REQUIRED_MESSAGE: &str =
    "Antigravity requires sign-in. Open Wework Settings → Coding tools → Antigravity → Edit to sign in again.";

pub(in crate::runtime_work::handler) fn authentication_failure(
    error: &AcpError,
    enabled: bool,
) -> Option<ExecutionOutcome> {
    (enabled && matches!(error, AcpError::AuthenticationRequired)).then(|| {
        ExecutionOutcome::Failed {
            message: SIGN_IN_REQUIRED_MESSAGE.into(),
        }
    })
}

const NOT_FOUND: &str = "⚠ NOT_FOUND (code 404): Requested entity was not found.";

pub(in crate::runtime_work::handler) struct TurnDiagnostics<'a> {
    pub task_id: &'a str,
    pub execution_id: u64,
    pub model: &'a str,
    pub managed: bool,
    pub resumed: bool,
    pub tools: usize,
    pub permissions: usize,
    pub elapsed: std::time::Duration,
}

impl TurnDiagnostics<'_> {
    pub(in crate::runtime_work::handler) fn settle(
        self,
        session: &wegent_acp_harness::AcpSession,
        result: &Result<wegent_acp_harness::PromptOutcome, AcpError>,
        outcome: ExecutionOutcome,
        approval_expired: bool,
        interrupted_reply: &mut String,
    ) -> ExecutionOutcome {
        let (reason, outcome) = match result {
            Err(AcpError::Rpc {
                method: "session/prompt",
                code: 404,
            }) => ("rpc_404", outcome),
            Ok(_) => match interruption(&outcome, approval_expired) {
                Some((code, message)) => {
                    if let ExecutionOutcome::Completed { content } = outcome {
                        *interrupted_reply = content;
                    }
                    (
                        code,
                        ExecutionOutcome::Failed {
                            message: message.into(),
                        },
                    )
                }
                None => return outcome,
            },
            _ => return outcome,
        };
        let stop_reason = result
            .as_ref()
            .map_or("rpc_error", |r| r.stop_reason.as_str());
        // The native session UUID correlates this turn with agy's ACP server log.
        let session_id = uuid::Uuid::parse_str(session.session_id())
            .map(|id| id.to_string())
            .unwrap_or_else(|_| "unknown".into());
        let version = session.initialization()["agentInfo"]["version"]
            .as_str()
            .unwrap_or_default();
        log_executor_event(
            "Antigravity turn interrupted",
            &[
                ("task_id", self.task_id.to_owned()),
                ("execution_id", self.execution_id.to_string()),
                ("session_id", session_id),
                ("agent_version", diagnostic_id(version)),
                ("model", diagnostic_id(self.model)),
                ("managed", self.managed.to_string()),
                ("resumed", self.resumed.to_string()),
                ("reason", reason.into()),
                ("stop_reason", diagnostic_id(stop_reason)),
                ("tools", self.tools.to_string()),
                ("permissions", self.permissions.to_string()),
                ("prompt_ms", self.elapsed.as_millis().to_string()),
            ],
        );
        outcome
    }
}

// agy may report end_turn after a transport failure. Only inspect the final
// assistant line, never tool output, reasoning or intermediate warnings.
fn interruption(outcome: &ExecutionOutcome, expired: bool) -> Option<(&'static str, &'static str)> {
    match outcome {
        ExecutionOutcome::Completed { content } => {
            let line = content
                .strip_suffix("\r\n")
                .or_else(|| content.strip_suffix('\n'))
                .unwrap_or(content);
            if line
                .strip_suffix(NOT_FOUND)
                .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with('\n'))
            {
                return Some(("NOT_FOUND_404", NOT_FOUND));
            }
        }
        ExecutionOutcome::Cancelled { .. } => {}
        _ => return None,
    }
    expired.then_some(("approval_expired", "Antigravity tool approval expired"))
}

pub(in crate::runtime_work::handler) fn diagnostic_id(value: &str) -> String {
    if (1..=96).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
    {
        value.to_owned()
    } else {
        "unknown".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_warning_and_expired_approval_override_normal_completion() {
        let completed = |content: &str| ExecutionOutcome::Completed {
            content: content.into(),
        };
        let warning = "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n";
        assert_eq!(
            interruption(&completed(warning), false),
            Some(("NOT_FOUND_404", NOT_FOUND))
        );
        assert_eq!(
            interruption(&completed(&format!("{warning}Recovered")), false),
            None
        );
        assert_eq!(interruption(&completed("HTTP 404"), false), None);
        assert_eq!(
            interruption(&completed("Checking files"), true).unwrap().0,
            "approval_expired"
        );
        let cancelled = ExecutionOutcome::Cancelled {
            message: "cancelled".into(),
        };
        assert_eq!(interruption(&cancelled, false), None);
        assert_eq!(
            interruption(&cancelled, true).unwrap().0,
            "approval_expired"
        );
    }
}
