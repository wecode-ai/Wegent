// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

mod auth;
pub(in crate::runtime_work::handler) mod catalog;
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
    // Antigravity 1.5 uses its shared keyring outside SSH, even with the file-storage flag.
    launch.env.extend([
        ("GEMINI_HOME".into(), gemini_home),
        ("AGY_ACP_FORCE_FILE_STORAGE".into(), "1".into()),
        ("SSH_CONNECTION".into(), "127.0.0.1 0 127.0.0.1 0".into()),
        ("PYTHONUNBUFFERED".into(), "1".into()),
        ("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "true".into()),
    ]);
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

pub(in crate::runtime_work::handler) fn authentication_failure(
    error: &AcpError,
    enabled: bool,
) -> Option<ExecutionOutcome> {
    (enabled && matches!(error, AcpError::AuthenticationRequired)).then(|| ExecutionOutcome::Failed {
        message: "Antigravity requires sign-in. Open Wework Settings → Coding tools → Antigravity → Edit to sign in again.".into(),
    })
}
