// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{env, future::Future, path::PathBuf, pin::Pin};

use serde_json::Value;

mod agno;
pub(crate) mod backend_url;
use wegent_workspace::cargo_cache;
mod claude_code;
use wegent_claude_harness::claude_options;
mod codex;
#[cfg(test)]
pub(crate) use codex::turn_context_for_test;
pub(crate) use codex::{codex_error_type, codex_guidance_input, CodexTurnConnection};
pub(crate) use codex::{existing_rollout_path, is_rollout_path, read_rollout_header};
pub(crate) use codex::{
    managed_mcp_keeps_native_policy, prepare_provider_migration, provider_state_is_current,
    redact_diagnostic_text,
};
mod completed_file_changes;
#[cfg(test)]
pub(crate) use codex::LaunchEnvironment as CodexLaunchEnvironment;
mod codex_log_db;
pub use codex::CodexInputAdmission;
pub(crate) use codex::CodexScopedInputAdmission;
pub use codex::EventGoalAdmission;
pub(crate) use codex::ModelActionRegistration;
pub(crate) const AUTOMATIC_INPUT_WAITING_FOR_HUMAN: &str = "automatic_input_waiting_for_human";
mod dify;
pub(crate) use wegent_workspace::environment_setup;
mod coordinate_dispatch;
pub(crate) mod git_auth;
pub(crate) mod git_workspace;
mod image_validator;
mod manager_tools;
pub(crate) mod model_gateway;
pub(crate) use instance_home::{agent_homes, validate_session};
pub use wegent_mcp_runtime::interactive_mcp;
pub(crate) use wegent_native_home::instance_home;
use wegent_workspace::pnpm_worktree;
pub(crate) mod runtime_capabilities;
mod skill_download;
mod task_identity;

use crate::{
    emitter::ResponsesEventBuilder,
    logging::{log_executor_event, task_fields},
    process::{CommandSpec, StreamProcessEngine},
    protocol::{AgentKind, ExecutionRequest},
    runner::{AgentEngine, EventSink, ExecutionOutcome},
};

pub use agno::build_agno_options;
pub(crate) use backend_url::bind_backend_model_gateway;
pub(crate) use backend_url::request_backend_url;
pub use claude_code::build_claude_command;
pub(crate) use claude_code::{claude_config_dir, claude_task_dir, model_id, prompt_text};
use claude_code::{
    configure_claude_default_settings, configure_claude_file_edit_hooks,
    restore_claude_plugin_cache, run_pre_execute_hook,
};
pub use claude_options::{extract_claude_options, ClaudeOptions};
pub(crate) use codex::{
    codex_auto_approve_commands, codex_notification_requires_user_input,
    codex_request_inherits_wework_default, codex_runtime_approval_policy,
    completed_native_codex_turn, configured_inference_model_provider, executor_home,
    mcp_server_elicitation_request_user_input_params, normalize_reasoning_effort_alias,
    prepare_codex_runtime_notification, reload_skill_configuration, replace_config,
    restrict_stand_in_approval, same_goal_configuration, select_wework_codex_user_instructions,
    wework_codex_home, CodexAppToolError, CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE,
    CODEX_READ_ONLY_PERMISSION_PROFILE, CODEX_WORKSPACE_PERMISSION_PROFILE,
};
pub use codex::{
    run_codex_app_server_turn, run_codex_app_server_turn_with_cancel, CodexActiveTurnCallback,
    CodexActiveTurnFinishedCallback, CodexAppServerClient, CodexAppServerEngine,
    CodexAppServerTurn, CodexAppServerTurnOptions, CodexCancellationState, CodexIdleMutationError,
    CodexNotification, CodexNotificationSender, CodexQuotaRecovery, CodexRequestUserInputReceiver,
    CodexResponseValueOrigin, CodexThreadStartedCallback, CodexTurnInterrupter,
    CODEX_APP_SERVER_ACTIVE_GOAL_INTERRUPTED, CODEX_APP_SERVER_EXECUTOR_SHUTDOWN,
    CODEX_APP_SERVER_TURN_CANCELLED,
};
pub use dify::{build_dify_config, saved_dify_task_id, DifyEngine};
pub use image_validator::ImageValidatorEngine;
mod shutdown;
pub use codex::AgentShutdownError;
pub(crate) use instance_home::{
    task_skills_directory, task_skills_directory_at, TaskSkillsDirectory,
};
pub use shutdown::{agent_shutdown_deadline, remaining_shutdown_budget};

/// Terminates every agent process owned by this executor.
///
/// Call this when the executor's owner goes away, so the agents it was driving
/// cannot outlive it. Returns the number of confirmed terminations.
pub async fn terminate_agent_processes() -> Result<usize, AgentShutdownError> {
    codex::terminate_shared_codex_app_servers().await
}

/// Call after dropping the async runtime so cancelled startups have queued cleanup.
#[cfg(windows)]
pub fn confirm_dropped_agent_processes_exited() -> Result<(), String> {
    codex::confirm_dropped_codex_processes_exited()
}

const DEFAULT_CLAUDE_CODE_PROCESS_TIMEOUT_SECONDS: u64 = 24 * 60 * 60;
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentCommandPlanner {
    claude_binary: String,
    codex_binary: String,
}

impl AgentCommandPlanner {
    pub fn new(claude_binary: impl Into<String>, codex_binary: impl Into<String>) -> Self {
        Self {
            claude_binary: claude_binary.into(),
            codex_binary: codex_binary.into(),
        }
    }

    pub fn from_env() -> Self {
        Self::new(resolve_claude_binary(), resolve_codex_binary())
    }

    pub fn command_for(&self, request: &ExecutionRequest) -> Result<CommandSpec, String> {
        let spec = match request.resolved_agent_kind() {
            AgentKind::ClaudeCode => build_claude_command(
                request,
                request
                    .extra
                    .get("runtime_executable_path")
                    .or_else(|| request.extra.get("runtimeExecutablePath"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or(&self.claude_binary),
            ),
            AgentKind::CodeX => build_codex_app_server_command(&self.codex_binary),
            agent_kind => return Err(format!("unsupported agent kind: {agent_kind:?}")),
        };
        Ok(pnpm_worktree::configure_command(
            request,
            cargo_cache::configure_command(request, spec),
        ))
    }
}

use wegent_runtime_config::executables::resolve_claude_binary;
pub use wegent_runtime_config::executables::{
    resolve_claude_binary_path, resolve_codex_binary, resolve_codex_binary_path,
};

pub fn build_codex_app_server_command(binary: &str) -> CommandSpec {
    CommandSpec::new(binary).arg("app-server")
}

fn claude_code_process_timeout_seconds() -> u64 {
    env::var("WEGENT_CLAUDE_CODE_PROCESS_TIMEOUT_SECONDS")
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_CLAUDE_CODE_PROCESS_TIMEOUT_SECONDS)
}

fn stream_process_engine_for(agent_kind: &AgentKind, spec: CommandSpec) -> StreamProcessEngine {
    match agent_kind {
        AgentKind::ClaudeCode => {
            let timeout_seconds = claude_code_process_timeout_seconds();
            // Let the executor's deadline own termination. Claude's shorter
            // print-mode ceiling otherwise kills still-running subagents.
            let spec = spec
                .env(
                    "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS",
                    timeout_seconds.saturating_mul(1000).to_string(),
                )
                .env("CLAUDE_CODE_BG_TASKS_REPORT_RUNNING", "1");
            StreamProcessEngine::new(
                spec,
                timeout_seconds,
                std::sync::Arc::new(crate::process_environment::CredentialEnvironment),
                env!("CARGO_PKG_VERSION"),
            )
        }
        agent_kind => unreachable!("unsupported process agent kind: {agent_kind:?}"),
    }
}

fn request_process_engine(
    request: &ExecutionRequest,
    kind: &AgentKind,
    spec: CommandSpec,
) -> Result<StreamProcessEngine, String> {
    if crate::task_runtime::mcp::native_project_manager(request)? {
        manager_tools::check_shell_values(
            request,
            spec.args()
                .iter()
                .chain(spec.envs().values())
                .map(String::as_str)
                .chain(spec.stdin_input()),
        )?;
        Ok(stream_process_engine_for(kind, spec).with_manager(
            std::sync::Arc::new(manager_tools::ManagerTools::new(request)?),
            std::sync::Arc::new(crate::process_environment::ManagerEnvironment),
        ))
    } else {
        Ok(stream_process_engine_for(kind, spec))
    }
}

#[derive(Debug, Clone)]
pub struct AgentProcessEngine {
    planner: AgentCommandPlanner,
    codex_engine: CodexAppServerEngine,
}

impl AgentProcessEngine {
    pub fn new(planner: AgentCommandPlanner) -> Self {
        let codex_engine = CodexAppServerEngine::new(planner.codex_binary.clone());
        Self {
            planner,
            codex_engine,
        }
    }

    pub(crate) fn with_gateway_connection(
        mut self,
        connection: Option<model_gateway::ConnectionSnapshot>,
    ) -> Self {
        self.codex_engine = self.codex_engine.with_gateway_connection(connection);
        self
    }
}

async fn prepare_standard_codex_request(
    request: ExecutionRequest,
) -> Result<ExecutionRequest, String> {
    git_auth::setup_git_authentication(&request).await;
    let mut request = git_workspace::prepare_git_workspace(request).await?;
    let task_dir = request
        .cwd()
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::workspace_paths::task_workspace_dir(&request.task_id));
    std::fs::create_dir_all(&task_dir).map_err(|error| {
        format!(
            "failed to create Codex task workspace {}: {error}",
            task_dir.display()
        )
    })?;
    request.project_workspace_path = Some(task_dir.display().to_string());
    Ok(request)
}

impl AgentEngine for AgentProcessEngine {
    type RunFuture = Pin<Box<dyn Future<Output = ExecutionOutcome> + Send>>;

    fn cancel_pending(
        &self,
        task_id: &str,
        subtask_id: Option<&str>,
    ) -> Option<crate::emitter::EventEnvelope> {
        self.codex_engine.cancel_pending(task_id, subtask_id)
    }

    fn run(&self, request: ExecutionRequest) -> Self::RunFuture {
        let agent_kind = request.resolved_agent_kind();
        let bot_count = request.bot.as_array().map(|bots| bots.len()).unwrap_or(0);
        log_executor_event(
            "agent dispatch kind",
            &[
                ("task_id", request.task_id.clone()),
                ("agent_kind", format!("{agent_kind:?}")),
                ("bot_count", bot_count.to_string()),
            ],
        );
        let planner = self.planner.clone();
        let codex_engine = self.codex_engine.clone();
        Box::pin(async move {
            let agent_kind = request.resolved_agent_kind();
            let capability_lease = if agent_kind == AgentKind::ClaudeCode {
                Some(crate::services::capability_activation::begin_execution().await)
            } else {
                None
            };
            let mut execution_home = if agent_kind == AgentKind::ClaudeCode {
                match instance_home::acquire_claude(&request).await {
                    Ok(lease) => lease,
                    Err(message) => {
                        let mut fields = task_fields(&request.task_id, &request.subtask_id);
                        fields.push(("phase", "agent_home".to_owned()));
                        fields.push(("error", message.clone()));
                        log_executor_event("agent preparation failed", &fields);
                        return ExecutionOutcome::Failed { message };
                    }
                }
            } else {
                None
            };
            let _workspace_lease = match git_workspace::acquire_execution_lease(&request) {
                Ok(lease) => lease,
                Err(message) => return ExecutionOutcome::Failed { message },
            };
            let mut fields = task_fields(&request.task_id, &request.subtask_id);
            fields.push(("agent", format!("{agent_kind:?}")));
            log_executor_event("agent dispatch", &fields);

            match agent_kind {
                AgentKind::CodeX => {
                    if request
                        .extra
                        .get("interactive_form_answer")
                        .is_some_and(|answer| !answer.is_null())
                    {
                        return codex_engine.run(request).await;
                    }
                    let request = match prepare_standard_codex_request(request).await {
                        Ok(request) => request,
                        Err(message) => {
                            log_executor_event(
                                "codex runtime preparation failed",
                                &[("error_len", message.len().to_string())],
                            );
                            return ExecutionOutcome::Failed { message };
                        }
                    };
                    codex_engine.run(request).await
                }
                AgentKind::Dify => DifyEngine::new().run(request).await,
                AgentKind::ImageValidator => ImageValidatorEngine.run(request).await,
                _ => {
                    let mut request = if agent_kind == AgentKind::ClaudeCode {
                        let request =
                            runtime_capabilities::prepare_claude_execution_request(request).await;
                        match git_workspace::prepare_git_workspace(request).await {
                            Ok(request) => request,
                            Err(message) => {
                                let mut failed_fields = fields.clone();
                                failed_fields.push(("error_len", message.len().to_string()));
                                log_executor_event(
                                    "git workspace preparation failed",
                                    &failed_fields,
                                );
                                return ExecutionOutcome::Failed { message };
                            }
                        }
                    } else {
                        request
                    };
                    let warnings = if agent_kind == AgentKind::ClaudeCode {
                        match coordinate_dispatch::prepare(&mut request) {
                            Ok(warnings) => warnings,
                            Err(message) => return ExecutionOutcome::Failed { message },
                        }
                    } else {
                        Vec::new()
                    };
                    if let Err(message) =
                        environment_setup::prepare_execution_environment(&request).await
                    {
                        return ExecutionOutcome::Failed { message };
                    }
                    match planner.command_for(&request) {
                        Ok(mut spec) => {
                            let mut command_fields = fields.clone();
                            command_fields.push(("program", spec.program().to_owned()));
                            command_fields.push(("arg_count", spec.args().len().to_string()));
                            if let Some(cwd) = spec.current_dir() {
                                command_fields.push(("cwd", cwd.display().to_string()));
                            }
                            log_executor_event("command planned", &command_fields);
                            if request.resolved_agent_kind() == AgentKind::ClaudeCode {
                                if let Some(home) = &mut execution_home {
                                    spec = match home.configure(spec) {
                                        Ok(spec) => spec,
                                        Err(message) => {
                                            return ExecutionOutcome::Failed { message }
                                        }
                                    };
                                }
                                spec = match runtime_capabilities::prepare_claude_runtime(
                                    &request, spec,
                                )
                                .await
                                {
                                    Ok(spec) => spec,
                                    Err(message) => {
                                        let mut failed_fields =
                                            task_fields(&request.task_id, &request.subtask_id);
                                        failed_fields
                                            .push(("error_len", message.len().to_string()));
                                        log_executor_event(
                                            "claude runtime capability preparation failed",
                                            &failed_fields,
                                        );
                                        return ExecutionOutcome::Failed { message };
                                    }
                                };
                                restore_claude_plugin_cache(&request, &spec);
                                configure_claude_default_settings(&request, &spec);
                                configure_claude_file_edit_hooks(&request, &spec);
                                spec = match git_auth::apply_task_git_authentication(&request, spec)
                                {
                                    Ok(spec) => spec,
                                    Err(message) => {
                                        let mut failed_fields =
                                            task_fields(&request.task_id, &request.subtask_id);
                                        failed_fields
                                            .push(("reason", "git_auth_failed".to_owned()));
                                        log_executor_event(
                                            "Claude task Git authentication failed",
                                            &failed_fields,
                                        );
                                        return ExecutionOutcome::Failed { message };
                                    }
                                };
                                run_pre_execute_hook(&request, &spec).await;
                                if let Some(home) = &mut execution_home {
                                    if let Err(message) = home.activate() {
                                        return ExecutionOutcome::Failed { message };
                                    }
                                }
                            }
                            drop(capability_lease);
                            match request_process_engine(&request, &agent_kind, spec) {
                                Ok(engine) => coordinate_dispatch::summarize(
                                    engine.run(request).await,
                                    warnings,
                                ),
                                Err(message) => ExecutionOutcome::Failed { message },
                            }
                        }
                        Err(message) => {
                            let mut failed_fields = fields;
                            failed_fields.push(("error_len", message.len().to_string()));
                            log_executor_event("command planning failed", &failed_fields);
                            ExecutionOutcome::Failed { message }
                        }
                    }
                }
            }
        })
    }

    fn run_with_events<S>(
        &self,
        request: ExecutionRequest,
        sink: S,
        builder: ResponsesEventBuilder,
    ) -> Pin<Box<dyn Future<Output = ExecutionOutcome> + Send>>
    where
        S: EventSink,
    {
        let agent_kind = request.resolved_agent_kind();
        let bot_count = request.bot.as_array().map(|bots| bots.len()).unwrap_or(0);
        log_executor_event(
            "agent dispatch kind",
            &[
                ("task_id", request.task_id.clone()),
                ("agent_kind", format!("{agent_kind:?}")),
                ("bot_count", bot_count.to_string()),
            ],
        );
        let planner = self.planner.clone();
        let codex_engine = self.codex_engine.clone();
        Box::pin(async move {
            let agent_kind = request.resolved_agent_kind();
            let capability_lease = if agent_kind == AgentKind::ClaudeCode {
                Some(crate::services::capability_activation::begin_execution().await)
            } else {
                None
            };
            let mut execution_home = if agent_kind == AgentKind::ClaudeCode {
                match instance_home::acquire_claude(&request).await {
                    Ok(lease) => lease,
                    Err(message) => {
                        let mut fields = task_fields(&request.task_id, &request.subtask_id);
                        fields.push(("phase", "agent_home".to_owned()));
                        fields.push(("error", message.clone()));
                        log_executor_event("agent preparation failed", &fields);
                        return ExecutionOutcome::Failed { message };
                    }
                }
            } else {
                None
            };
            let _workspace_lease = match git_workspace::acquire_execution_lease(&request) {
                Ok(lease) => lease,
                Err(message) => return ExecutionOutcome::Failed { message },
            };
            let mut fields = task_fields(&request.task_id, &request.subtask_id);
            fields.push(("agent", format!("{agent_kind:?}")));
            log_executor_event("agent dispatch", &fields);

            match agent_kind {
                AgentKind::CodeX => {
                    if request
                        .extra
                        .get("interactive_form_answer")
                        .is_some_and(|answer| !answer.is_null())
                    {
                        return codex_engine.run_with_events(request, sink, builder).await;
                    }
                    let request = match prepare_standard_codex_request(request).await {
                        Ok(request) => request,
                        Err(message) => {
                            log_executor_event(
                                "codex runtime preparation failed",
                                &[("error_len", message.len().to_string())],
                            );
                            return ExecutionOutcome::Failed { message };
                        }
                    };
                    codex_engine.run_with_events(request, sink, builder).await
                }
                AgentKind::Dify => DifyEngine::new().run(request).await,
                AgentKind::ImageValidator => ImageValidatorEngine.run(request).await,
                _ => {
                    let mut request = if agent_kind == AgentKind::ClaudeCode {
                        let request =
                            runtime_capabilities::prepare_claude_execution_request(request).await;
                        match git_workspace::prepare_git_workspace(request).await {
                            Ok(request) => request,
                            Err(message) => {
                                let mut failed_fields = fields.clone();
                                failed_fields.push(("error_len", message.len().to_string()));
                                log_executor_event(
                                    "git workspace preparation failed",
                                    &failed_fields,
                                );
                                return ExecutionOutcome::Failed { message };
                            }
                        }
                    } else {
                        request
                    };
                    let warnings = if agent_kind == AgentKind::ClaudeCode {
                        match coordinate_dispatch::prepare(&mut request) {
                            Ok(warnings) => warnings,
                            Err(message) => return ExecutionOutcome::Failed { message },
                        }
                    } else {
                        Vec::new()
                    };
                    if let Err(message) =
                        environment_setup::prepare_execution_environment(&request).await
                    {
                        return ExecutionOutcome::Failed { message };
                    }
                    match planner.command_for(&request) {
                        Ok(mut spec) => {
                            let mut command_fields = fields.clone();
                            command_fields.push(("program", spec.program().to_owned()));
                            command_fields.push(("arg_count", spec.args().len().to_string()));
                            if let Some(cwd) = spec.current_dir() {
                                command_fields.push(("cwd", cwd.display().to_string()));
                            }
                            log_executor_event("command planned", &command_fields);
                            if request.resolved_agent_kind() == AgentKind::ClaudeCode {
                                if let Some(home) = &mut execution_home {
                                    spec = match home.configure(spec) {
                                        Ok(spec) => spec,
                                        Err(message) => {
                                            return ExecutionOutcome::Failed { message }
                                        }
                                    };
                                }
                                spec = match runtime_capabilities::prepare_claude_runtime(
                                    &request, spec,
                                )
                                .await
                                {
                                    Ok(spec) => spec,
                                    Err(message) => {
                                        let mut failed_fields =
                                            task_fields(&request.task_id, &request.subtask_id);
                                        failed_fields
                                            .push(("error_len", message.len().to_string()));
                                        log_executor_event(
                                            "claude runtime capability preparation failed",
                                            &failed_fields,
                                        );
                                        return ExecutionOutcome::Failed { message };
                                    }
                                };
                                restore_claude_plugin_cache(&request, &spec);
                                configure_claude_default_settings(&request, &spec);
                                configure_claude_file_edit_hooks(&request, &spec);
                                spec = match git_auth::apply_task_git_authentication(&request, spec)
                                {
                                    Ok(spec) => spec,
                                    Err(message) => {
                                        let mut failed_fields =
                                            task_fields(&request.task_id, &request.subtask_id);
                                        failed_fields
                                            .push(("reason", "git_auth_failed".to_owned()));
                                        log_executor_event(
                                            "Claude task Git authentication failed",
                                            &failed_fields,
                                        );
                                        return ExecutionOutcome::Failed { message };
                                    }
                                };
                                run_pre_execute_hook(&request, &spec).await;
                                if let Some(home) = &mut execution_home {
                                    if let Err(message) = home.activate() {
                                        return ExecutionOutcome::Failed { message };
                                    }
                                }
                            }
                            drop(capability_lease);
                            let workspace = spec.current_dir().map(PathBuf::from);
                            let engine = match request_process_engine(&request, &agent_kind, spec) {
                                Ok(engine) => engine,
                                Err(message) => return ExecutionOutcome::Failed { message },
                            };
                            let outcome = completed_file_changes::capture_completed_file_changes(
                                &request,
                                workspace,
                                &builder,
                                || engine.run_with_events(request.clone(), sink, builder.clone()),
                            )
                            .await;
                            coordinate_dispatch::summarize(outcome, warnings)
                        }
                        Err(message) => {
                            let mut failed_fields = fields;
                            failed_fields.push(("error_len", message.len().to_string()));
                            log_executor_event("command planning failed", &failed_fields);
                            ExecutionOutcome::Failed { message }
                        }
                    }
                }
            }
        })
    }
}

/// Reload active Codex sessions after publishing a skill-only capability change.
pub struct CodexSkillConfigurationReloader;

impl wegent_plugin_packages::SkillConfigurationReloader for CodexSkillConfigurationReloader {
    fn reload<'a>(
        &'a self,
        home: &'a std::path::Path,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<usize, String>> + Send + 'a>>
    {
        Box::pin(reload_skill_configuration(home))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Mutex, MutexGuard, OnceLock};

    use super::*;

    fn env_lock() -> MutexGuard<'static, ()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    struct EnvGuard {
        key: &'static str,
        previous: Option<String>,
    }

    impl EnvGuard {
        fn set(key: &'static str, value: &str) -> Self {
            let previous = std::env::var(key).ok();
            std::env::set_var(key, value);
            Self { key, previous }
        }

        fn remove(key: &'static str) -> Self {
            let previous = std::env::var(key).ok();
            std::env::remove_var(key);
            Self { key, previous }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            if let Some(previous) = &self.previous {
                std::env::set_var(self.key, previous);
            } else {
                std::env::remove_var(self.key);
            }
        }
    }

    #[test]
    fn claude_code_process_timeout_uses_claude_specific_env_var() {
        let _lock = env_lock();
        let _old_timeout = EnvGuard::remove("WEGENT_EXECUTOR_PROCESS_TIMEOUT_SECONDS");
        let _timeout = EnvGuard::set("WEGENT_CLAUDE_CODE_PROCESS_TIMEOUT_SECONDS", "42");

        assert_eq!(claude_code_process_timeout_seconds(), 42);
    }

    #[test]
    fn claude_code_process_timeout_ignores_generic_process_env_var() {
        let _lock = env_lock();
        let _old_timeout = EnvGuard::set("WEGENT_EXECUTOR_PROCESS_TIMEOUT_SECONDS", "1");
        let _timeout = EnvGuard::remove("WEGENT_CLAUDE_CODE_PROCESS_TIMEOUT_SECONDS");

        assert_eq!(claude_code_process_timeout_seconds(), 86_400);
    }

    #[cfg(unix)]
    #[test]
    fn claude_background_wait_uses_the_executor_deadline() {
        let _lock = env_lock();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let _ceiling = EnvGuard::set("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS", "600000");
        let _report = EnvGuard::set("CLAUDE_CODE_BG_TASKS_REPORT_RUNNING", "0");
        for (configured, expected) in [
            (None, 86_400_000),
            (Some("1200"), 1_200_000),
            (Some("42"), 42_000),
        ] {
            let _timeout = match configured {
                Some(value) => EnvGuard::set("WEGENT_CLAUDE_CODE_PROCESS_TIMEOUT_SECONDS", value),
                None => EnvGuard::remove("WEGENT_CLAUDE_CODE_PROCESS_TIMEOUT_SECONDS"),
            };
            let spec = CommandSpec::new("sh")
                .arg("-c")
                .arg(r#"printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"$CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS:$CLAUDE_CODE_BG_TASKS_REPORT_RUNNING\"}]}}" '{"type":"result","subtype":"success","is_error":false}'"#)
                .env("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS", "600000")
                .env("CLAUDE_CODE_BG_TASKS_REPORT_RUNNING", "0");

            let outcome = runtime.block_on(
                stream_process_engine_for(&AgentKind::ClaudeCode, spec)
                    .run(ExecutionRequest::default()),
            );

            assert_eq!(
                outcome,
                ExecutionOutcome::Completed {
                    content: format!("{expected}:1")
                }
            );
        }
    }
}

#[cfg(all(test, unix))]
mod pipeline_session_archive_tests;
