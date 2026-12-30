// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    env, fs,
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    pin::Pin,
    process::Stdio,
    time::Duration,
    time::Instant,
};

use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

use crate::{
    agent_session,
    emitter::ResponsesEventBuilder,
    interactive_mcp::{
        deferred_proxy_response_decision, deferred_proxy_unavailable, parse_mcp_tool_name,
        proxy_deferred_mcp_tool, ClaudeFollowUpQuery, DeferredMcpResponseAction,
        MCP_UNAVAILABLE_MESSAGE,
    },
    logging::{log_executor_event, task_fields},
    protocol::ExecutionRequest,
    runner::{streaming::StreamingEventDispatcher, AgentEngine, EventSink, ExecutionOutcome},
    stream::{
        collect_claude_stream_summary, compact_claude_stdout_line, extract_claude_message_blocks,
        extract_claude_result_error, extract_claude_subagent_update, extract_reasoning,
        extract_text, ClaudeAsyncTaskTracker, ClaudeChildBlock, ClaudeMessageBlock,
        ClaudePartialMessages, ClaudeStdoutJsonBuffer, ClaudeStdoutJsonError, ClaudeToolResult,
        ClaudeToolUse,
    },
};

use crate::ChildEnvironment;
use std::sync::{Arc, Mutex};
use wegent_subprocess::{decode_output, run_prepared_command, GroupedChild};
pub use wegent_subprocess::{hide_windows_console, spawn_program_parts};

mod claude_resume;
mod isolated_review;
mod journal;
mod manager;
mod protected_claude;
pub use isolated_review::IsolatedClaudeReviewLaunch;
pub use manager::ManagerOperations;
pub use protected_claude::{ProtectedClaudeLaunch, ProtectedClaudeOutcome};
use wegent_runtime_logging::native_stdout as debug_stdout;
mod stream_diagnostics;
mod stream_session;
use claude_resume::follow_up_spec as claude_follow_up_resume_spec;
use debug_stdout::line as debug_claude_stdout_line;

const DEFAULT_STREAM_TEXT_CHUNK_CHARS: usize = 256;
const DEFAULT_STREAM_REASONING_CHUNK_CHARS: usize = 4_096;
const MAX_DEFERRED_MCP_RETRIES: usize = 2;
const MAX_API_ERROR_RETRIES: usize = 3;
const STDERR_PREVIEW_MAX_CHARS: usize = 500;

fn valid_native_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

#[derive(Clone, Default)]
struct NoopEventSink;

impl EventSink for NoopEventSink {
    type SendFuture = std::future::Ready<Result<(), String>>;

    fn send(&self, _event: crate::emitter::EventEnvelope) -> Self::SendFuture {
        std::future::ready(Ok(()))
    }
}

#[derive(Default)]
struct ClaudeOutputTextState {
    item_id: Option<String>,
    offset: usize,
    segment_start: usize,
    segment_count: usize,
}

type SharedOutputText = Arc<Mutex<ClaudeOutputTextState>>;

impl ClaudeOutputTextState {
    fn item_id(&mut self, task_id: &str, subtask_id: &str) -> String {
        if let Some(item_id) = self.item_id.as_ref() {
            return item_id.clone();
        }
        self.segment_count += 1;
        let item_id = format!(
            "claude-{task_id}-{subtask_id}-output-{}",
            self.segment_count
        );
        self.item_id = Some(item_id.clone());
        item_id
    }

    fn finish_segment(&mut self) {
        self.item_id = None;
        // HTTP callbacks use a turn-wide offset; native clients also need the item offset.
        self.segment_start = self.offset;
    }
}

#[derive(Clone)]
enum FollowUpCommandRunner<S>
where
    S: EventSink,
{
    Silent {
        environment: Arc<dyn ChildEnvironment>,
    },
    Streaming {
        environment: Arc<dyn ChildEnvironment>,
        sink: S,
        builder: Box<ResponsesEventBuilder>,
        task_id: String,
        subtask_id: String,
        session: stream_session::SessionRecorder,
        output_text: Option<SharedOutputText>,
    },
}

impl<S> FollowUpCommandRunner<S>
where
    S: EventSink,
{
    async fn finish(&self, summary: crate::stream::ClaudeStreamSummary) -> ExecutionOutcome {
        let mut outcome = summary.outcome;
        let (
            Self::Streaming {
                sink,
                builder,
                task_id,
                subtask_id,
                output_text: Some(output_text),
                ..
            },
            ExecutionOutcome::Completed { content },
            Some(report),
        ) = (self, &mut outcome, summary.final_report)
        else {
            return outcome;
        };
        let mut state = std::mem::take(&mut *output_text.lock().unwrap());
        state.finish_segment();
        let dispatcher = StreamingEventDispatcher::new(sink.clone());
        emit_claude_output_text(
            &dispatcher,
            builder,
            &report,
            &mut state,
            task_id,
            subtask_id,
        );
        dispatcher
            .compact_pending_and_flush(task_id, subtask_id)
            .await;
        if !content.is_empty() {
            content.push_str("\n\n");
        }
        content.push_str(&report);
        builder.record_final_report(report);
        outcome
    }

    fn summarize(
        &self,
        stdout: &str,
        request: &ExecutionRequest,
        follow_up_session: Option<&str>,
    ) -> crate::stream::ClaudeStreamSummary {
        claude_launch_summary_with_report(
            request,
            stdout,
            follow_up_session,
            matches!(self, Self::Streaming { .. }) && uses_subscription_report(request),
        )
    }

    async fn run(&self, spec: CommandSpec, timeout_seconds: u64) -> CommandOutcome {
        match self {
            FollowUpCommandRunner::Silent { environment } => {
                run_command_output(spec, timeout_seconds, environment.as_ref()).await
            }
            FollowUpCommandRunner::Streaming {
                environment,
                sink,
                builder,
                task_id,
                subtask_id,
                session,
                output_text,
            } => {
                run_streaming_command_output(
                    spec,
                    timeout_seconds,
                    sink.clone(),
                    builder.as_ref().clone(),
                    (task_id.clone(), subtask_id.clone()),
                    (session.for_reader(), output_text.clone()),
                    environment.as_ref(),
                )
                .await
            }
        }
    }
}

use wegent_subprocess::CommandOutcome;
pub use wegent_subprocess::CommandSpec;
mod output_io;
use output_io::*;
mod events;
use events::*;
mod diagnostics;
use diagnostics::*;

fn uses_subscription_report(request: &ExecutionRequest) -> bool {
    request.is_subscription() && wegent_execution_contracts::is_coordinate_team(request)
}

const SUBSCRIPTION_REPORT_SCHEMA: &str = r#"{"type":"object","properties":{"final_report":{"type":"string"}},"additionalProperties":false}"#;

fn subscription_report_spec(mut spec: CommandSpec) -> CommandSpec {
    const INSTRUCTION: &str = "For this subscription, submit the complete business report only in the structured final_report field after all required work is done. Preserve the report's final notification directive, if any. The executor displays the report in chat. Keep ordinary assistant text for progress and follow-up messages, without repeating the report. Leave final_report out of drafts, progress, and later tool or monitor notifications.";
    if let Some(index) = spec
        .args()
        .windows(2)
        .position(|args| args[0] == "--append-system-prompt")
    {
        let prompt = format!("{}\n\n{INSTRUCTION}", spec.args()[index + 1]);
        spec.replace_arg(index + 1, prompt);
    } else {
        spec = spec.arg("--append-system-prompt").arg(INSTRUCTION);
    }
    spec.arg("--json-schema").arg(SUBSCRIPTION_REPORT_SCHEMA)
}

#[derive(Debug, Clone)]
pub struct ProcessEngine {
    spec: CommandSpec,
    timeout_seconds: u64,
    environment: Arc<dyn ChildEnvironment>,
}

impl ProcessEngine {
    pub fn new(
        spec: CommandSpec,
        timeout_seconds: u64,
        environment: Arc<dyn ChildEnvironment>,
    ) -> Self {
        assert!(timeout_seconds > 0, "timeout_seconds must be positive");
        Self {
            spec,
            timeout_seconds,
            environment,
        }
    }
}

impl AgentEngine for ProcessEngine {
    type RunFuture = Pin<Box<dyn Future<Output = ExecutionOutcome> + Send>>;

    fn run(&self, _request: ExecutionRequest) -> Self::RunFuture {
        let spec = self.spec.clone();
        let timeout_seconds = self.timeout_seconds;
        let environment = Arc::clone(&self.environment);
        Box::pin(async move { run_command(spec, timeout_seconds, environment.as_ref()).await })
    }
}

#[derive(Debug, Clone)]
pub struct StreamProcessEngine {
    manager: Option<Arc<dyn ManagerOperations>>,
    spec: CommandSpec,
    timeout_seconds: u64,
    environment: Arc<dyn ChildEnvironment>,
    client_version: &'static str,
}

impl StreamProcessEngine {
    pub fn with_manager(
        mut self,
        manager: Arc<dyn ManagerOperations>,
        environment: Arc<dyn ChildEnvironment>,
    ) -> Self {
        self.environment = environment;
        self.manager = Some(manager);
        self
    }

    pub fn new(
        spec: CommandSpec,
        timeout_seconds: u64,
        environment: Arc<dyn ChildEnvironment>,
        client_version: &'static str,
    ) -> Self {
        assert!(timeout_seconds > 0, "timeout_seconds must be positive");
        Self {
            manager: None,
            spec,
            timeout_seconds,
            environment,
            client_version,
        }
    }
}

impl AgentEngine for StreamProcessEngine {
    type RunFuture = Pin<Box<dyn Future<Output = ExecutionOutcome> + Send>>;

    fn run(&self, request: ExecutionRequest) -> Self::RunFuture {
        let spec = self.spec.clone();
        let timeout_seconds = self.timeout_seconds;
        let environment = Arc::clone(&self.environment);
        let client_version = self.client_version;
        let manager = self.manager.clone();
        Box::pin(async move {
            if request.claude_edit.is_some() {
                return invalid_claude_edit();
            }
            let runner = FollowUpCommandRunner::<NoopEventSink>::Silent {
                environment: Arc::clone(&environment),
            };
            if let Some(manager) = manager {
                return manager::run(
                    &request,
                    spec,
                    timeout_seconds,
                    &runner,
                    manager.as_ref(),
                    client_version,
                )
                .await;
            }
            let (spec, outcome) =
                claude_resume::run(&request, spec, timeout_seconds, &runner).await;
            match outcome {
                CommandOutcome::Success { stdout } => {
                    let summary = claude_launch_summary(&request, &stdout, None);
                    if let Some(session_id) = &summary.session_id {
                        agent_session::save_session_id(&request, session_id);
                    }
                    let summary = handle_retryable_api_errors(
                        spec.clone(),
                        &request,
                        summary,
                        timeout_seconds,
                        FollowUpCommandRunner::<NoopEventSink>::Silent {
                            environment: Arc::clone(&environment),
                        },
                    )
                    .await;
                    if summary.deferred_tool_use.is_some() {
                        handle_deferred_mcp_loop(
                            spec,
                            request,
                            summary,
                            timeout_seconds,
                            FollowUpCommandRunner::<NoopEventSink>::Silent {
                                environment: Arc::clone(&environment),
                            },
                            client_version,
                        )
                        .await
                    } else {
                        summary.outcome
                    }
                }
                CommandOutcome::Failure { stderr, stdout, .. } => {
                    let stderr_text = decode_output(stderr.clone().into_bytes());
                    let stdout_text = decode_output(stdout.clone().into_bytes());
                    if is_stale_claude_session_failure(&stderr_text, &stdout_text) {
                        if let Some(failure) = claude_session_restore_failure(&request) {
                            return failure;
                        }
                        agent_session::delete_saved_session_files(&request);
                        let retry_spec = claude_spec_without_resume(&spec);
                        match run_command_output(retry_spec, timeout_seconds, environment.as_ref())
                            .await
                        {
                            CommandOutcome::Success { stdout } => {
                                let summary = claude_launch_summary(&request, &stdout, None);
                                if let Some(session_id) = &summary.session_id {
                                    agent_session::save_session_id(&request, session_id);
                                }
                                summary.outcome
                            }
                            CommandOutcome::Failure { stderr, stdout, .. } => {
                                ExecutionOutcome::Failed {
                                    message: failure_message(
                                        stderr.into_bytes(),
                                        stdout.into_bytes(),
                                    ),
                                }
                            }
                        }
                    } else {
                        ExecutionOutcome::Failed {
                            message: failure_message(stderr.into_bytes(), stdout.into_bytes()),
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
        let spec = self.spec.clone();
        let timeout_seconds = self.timeout_seconds;
        let environment = Arc::clone(&self.environment);
        let client_version = self.client_version;
        let manager = self.manager.clone();
        Box::pin(async move {
            if manager.is_some() && request.claude_edit.is_some() {
                return invalid_claude_edit();
            }
            let capture_report = manager.is_none() && uses_subscription_report(&request);
            let output_text = capture_report.then(|| Arc::new(Mutex::new(Default::default())));
            let runner = FollowUpCommandRunner::Streaming {
                environment: Arc::clone(&environment),
                sink: sink.clone(),
                builder: Box::new(builder.clone()),
                task_id: request.task_id.clone(),
                subtask_id: request.subtask_id.clone(),
                session: stream_session::SessionRecorder::new(&request),
                output_text: output_text.clone(),
            };
            if let Some(manager) = manager {
                return manager::run(
                    &request,
                    spec,
                    timeout_seconds,
                    &runner,
                    manager.as_ref(),
                    client_version,
                )
                .await;
            }
            let spec = if capture_report {
                subscription_report_spec(spec)
            } else {
                spec
            };
            let journal = journal::TurnJournal::before_launch(&spec, &request).await;
            let (spec, outcome) = if request.claude_edit.is_some() {
                let Some(launch) = claude_resume::edit_launch_spec(&spec, &request).await else {
                    return invalid_claude_edit();
                };
                // The one-shot fork flags must never reach retries or tool-result resumes.
                (spec, runner.run(launch, timeout_seconds).await)
            } else {
                claude_resume::run(&request, spec, timeout_seconds, &runner).await
            };
            match outcome {
                CommandOutcome::Success { stdout } => {
                    let summary = runner.summarize(
                        &stdout,
                        &request,
                        capture_report
                            .then(|| claude_resume::explicit_launch_session(&spec))
                            .flatten(),
                    );
                    if let Some(session_id) = summary
                        .session_id
                        .as_ref()
                        .filter(|_| request.claude_edit.is_none())
                    {
                        agent_session::save_session_id(&request, session_id);
                        sink.native_session_observed(session_id);
                    }
                    record_native_journal(journal, &request, &summary, &sink).await;
                    let follow_up_runner = FollowUpCommandRunner::Streaming {
                        environment: Arc::clone(&environment),
                        sink,
                        builder: Box::new(builder),
                        task_id: request.task_id.clone(),
                        subtask_id: request.subtask_id.clone(),
                        session: stream_session::SessionRecorder::new(&request),
                        output_text,
                    };
                    let summary = handle_retryable_api_errors(
                        spec.clone(),
                        &request,
                        summary,
                        timeout_seconds,
                        follow_up_runner.clone(),
                    )
                    .await;
                    if summary.deferred_tool_use.is_some() {
                        handle_deferred_mcp_loop(
                            spec,
                            request,
                            summary,
                            timeout_seconds,
                            follow_up_runner,
                            client_version,
                        )
                        .await
                    } else {
                        follow_up_runner.finish(summary).await
                    }
                }
                CommandOutcome::Failure { stderr, stdout, .. } => {
                    let stderr_text = decode_output(stderr.clone().into_bytes());
                    let stdout_text = decode_output(stdout.clone().into_bytes());
                    if is_stale_claude_session_failure(&stderr_text, &stdout_text) {
                        if let Some(failure) = claude_session_restore_failure(&request) {
                            return failure;
                        }
                        agent_session::delete_saved_session_files(&request);
                        let retry_spec = claude_spec_without_resume(&spec);
                        let runner = FollowUpCommandRunner::Streaming {
                            environment: Arc::clone(&environment),
                            sink: sink.clone(),
                            builder: Box::new(builder.clone()),
                            task_id: request.task_id.clone(),
                            subtask_id: request.subtask_id.clone(),
                            session: stream_session::SessionRecorder::new(&request),
                            output_text,
                        };
                        match runner.run(retry_spec, timeout_seconds).await {
                            CommandOutcome::Success { stdout } => {
                                let summary = runner.summarize(&stdout, &request, None);
                                if let Some(session_id) = &summary.session_id {
                                    agent_session::save_session_id(&request, session_id);
                                    sink.native_session_observed(session_id);
                                }
                                let summary = handle_retryable_api_errors(
                                    spec.clone(),
                                    &request,
                                    summary,
                                    timeout_seconds,
                                    runner.clone(),
                                )
                                .await;
                                if summary.deferred_tool_use.is_some() {
                                    handle_deferred_mcp_loop(
                                        spec,
                                        request,
                                        summary,
                                        timeout_seconds,
                                        runner,
                                        client_version,
                                    )
                                    .await
                                } else {
                                    runner.finish(summary).await
                                }
                            }
                            CommandOutcome::Failure { stderr, stdout, .. } => {
                                ExecutionOutcome::Failed {
                                    message: failure_message(
                                        stderr.into_bytes(),
                                        stdout.into_bytes(),
                                    ),
                                }
                            }
                        }
                    } else {
                        ExecutionOutcome::Failed {
                            message: failure_message(stderr.into_bytes(), stdout.into_bytes()),
                        }
                    }
                }
            }
        })
    }
}

fn invalid_claude_edit() -> ExecutionOutcome {
    ExecutionOutcome::Failed {
        message: "The original Claude turn could not be verified for editing.".into(),
    }
}

async fn record_native_journal(
    journal: Option<journal::TurnJournal>,
    request: &ExecutionRequest,
    summary: &crate::stream::ClaudeStreamSummary,
    sink: &impl EventSink,
) {
    let (Some(journal), Some(session)) = (journal, summary.session_id.clone()) else {
        return;
    };
    if summary.retryable_api_error
        || !matches!(
            &summary.outcome,
            ExecutionOutcome::Completed { .. } | ExecutionOutcome::WaitingForUserInput { .. }
        )
    {
        return;
    }
    let user = request
        .claude_input_id
        .as_ref()
        .filter(|id| {
            summary.user_message_id.as_ref() == Some(*id)
                && summary.deferred_tool_use.is_none()
                && matches!(&summary.outcome, ExecutionOutcome::Completed { .. })
        })
        .cloned();
    let memory = summary.auto_memory_path.as_ref().map(PathBuf::from);
    let observation =
        tokio::task::spawn_blocking(move || journal.observe(session, memory, user)).await;
    if let Ok(Some(observation)) = observation {
        sink.claude_journal_observed(observation);
    }
}

async fn handle_retryable_api_errors(
    base_spec: CommandSpec,
    request: &ExecutionRequest,
    mut summary: crate::stream::ClaudeStreamSummary,
    timeout_seconds: u64,
    runner: FollowUpCommandRunner<impl EventSink>,
) -> crate::stream::ClaudeStreamSummary {
    let fields = task_fields(&request.task_id, &request.subtask_id);
    let mut retry_count = 0;
    while summary.retryable_api_error && retry_count < MAX_API_ERROR_RETRIES {
        let Some(session_id) = summary.session_id.clone() else {
            return summary;
        };
        retry_count += 1;
        let mut retry_fields = fields.clone();
        retry_fields.push(("retry_count", retry_count.to_string()));
        log_executor_event("claude api error retry started", &retry_fields);
        let retry_spec = claude_follow_up_resume_spec(
            &base_spec,
            &session_id,
            ClaudeFollowUpQuery::Prompt("Retry to proceed".to_owned()),
        );
        match runner.run(retry_spec, timeout_seconds).await {
            CommandOutcome::Success { stdout } => {
                summary = runner
                    .summarize(&stdout, request, Some(&session_id))
                    .with_preceding_report(&mut summary);
                if let Some(session_id) = &summary.session_id {
                    agent_session::save_session_id(request, session_id);
                }
            }
            CommandOutcome::Failure { stderr, stdout, .. } => {
                return crate::stream::ClaudeStreamSummary {
                    outcome: ExecutionOutcome::Failed {
                        message: failure_message(stderr.into_bytes(), stdout.into_bytes()),
                    },
                    final_report: None,
                    session_id: Some(session_id),
                    user_message_id: None,
                    auto_memory_path: None,
                    deferred_tool_use: None,
                    stop_reason: None,
                    usage: Value::Null,
                    retryable_api_error: false,
                };
            }
        }
    }
    summary
}

async fn handle_deferred_mcp_loop(
    mut base_spec: CommandSpec,
    request: ExecutionRequest,
    mut summary: crate::stream::ClaudeStreamSummary,
    timeout_seconds: u64,
    runner: FollowUpCommandRunner<impl EventSink>,
    client_version: &str,
) -> ExecutionOutcome {
    let mut mcp_servers = mcp_servers_from_spec(&base_spec).unwrap_or(Value::Null);
    // Claude expands these references in its child environment. The executor's
    // deferred HTTP proxy must use the same execution bindings, only in memory.
    if let Some(servers) = mcp_servers
        .get_mut("mcpServers")
        .and_then(Value::as_object_mut)
    {
        servers.retain(|name, server| {
            let available =
                wegent_mcp_runtime::mcp_environment::resolve_context(server, base_spec.envs())
                    .is_ok();
            if !available {
                wegent_mcp_runtime::mcp_environment::log_server_unavailable(
                    &request,
                    name,
                    "deferred_context",
                );
            }
            available
        });
    }
    let mut retry_count = 0;
    let mut unavailable_servers = HashSet::new();
    let mut stale_answer_defer_drained = false;
    let fields = task_fields(&request.task_id, &request.subtask_id);

    loop {
        let Some(deferred_tool_use) = summary.deferred_tool_use.clone() else {
            return runner.finish(summary).await;
        };
        let answered_tool_use_id = answered_interactive_form_tool_use_id(&request);
        if answered_tool_use_id.as_deref() == Some(deferred_tool_use.id.as_str())
            && wegent_mcp_runtime::interactive_mcp::is_interactive_form_tool(
                &deferred_tool_use.name,
            )
            && completed_with_content(&summary)
        {
            log_executor_event("ignoring stale deferred form after answer", &fields);
            return runner.finish(summary).await;
        }
        if !stale_answer_defer_drained
            && answered_tool_use_id.as_deref() == Some(deferred_tool_use.id.as_str())
            && wegent_mcp_runtime::interactive_mcp::is_interactive_form_tool(
                &deferred_tool_use.name,
            )
        {
            stale_answer_defer_drained = true;
            log_executor_event("draining stale answered interactive form defer", &fields);
            match runner.run(base_spec.clone(), timeout_seconds).await {
                CommandOutcome::Success { stdout } => {
                    summary = runner
                        .summarize(&stdout, &request, summary.session_id.as_deref())
                        .with_preceding_report(&mut summary);
                    if let Some(session_id) = &summary.session_id {
                        agent_session::save_session_id(&request, session_id);
                    }
                    continue;
                }
                CommandOutcome::Failure { stderr, stdout, .. } => {
                    return ExecutionOutcome::Failed {
                        message: failure_message(stderr.into_bytes(), stdout.into_bytes()),
                    }
                }
            }
        }
        let mut proxy_fields = fields.clone();
        proxy_fields.push(("tool_use_id", deferred_tool_use.id.clone()));
        proxy_fields.push(("tool_name", deferred_tool_use.name.clone()));
        log_executor_event("deferred mcp proxy started", &proxy_fields);
        let server_name = parse_mcp_tool_name(&deferred_tool_use.name)
            .map(|name| name.server_name)
            .unwrap_or_else(|| deferred_tool_use.name.clone());
        let decision = if unavailable_servers.contains(&server_name) {
            deferred_proxy_unavailable(&deferred_tool_use, "service_disabled")
        } else {
            match proxy_deferred_mcp_tool(&deferred_tool_use, &mcp_servers, client_version).await {
                Ok(proxy_result) => deferred_proxy_response_decision(
                    &proxy_result,
                    summary.stop_reason.as_deref().unwrap_or("tool_deferred"),
                    summary.usage.clone(),
                    retry_count,
                    MAX_DEFERRED_MCP_RETRIES,
                ),
                Err(error) => {
                    wegent_mcp_runtime::mcp_environment::log_server_unavailable(
                        &request,
                        &server_name,
                        "deferred_call",
                    );
                    deferred_proxy_unavailable(&deferred_tool_use, &error)
                }
            }
        };
        match decision.action {
            DeferredMcpResponseAction::CompleteWaitingForUser => {
                log_executor_event("deferred mcp proxy waiting for user", &fields);
                return ExecutionOutcome::WaitingForUserInput {
                    stop_reason: decision
                        .done
                        .as_ref()
                        .map(|done| done.stop_reason.clone())
                        .unwrap_or_else(|| "tool_deferred".to_owned()),
                };
            }
            DeferredMcpResponseAction::ContinueWithoutServer | DeferredMcpResponseAction::Retry => {
                if decision.action == DeferredMcpResponseAction::ContinueWithoutServer
                    && unavailable_servers.insert(server_name.clone())
                {
                    base_spec = without_mcp_tools(base_spec, &server_name);
                }
                let Some(retry_query) = decision.retry_query else {
                    return ExecutionOutcome::Completed {
                        content: MCP_UNAVAILABLE_MESSAGE.to_owned(),
                    };
                };
                let Some(session_id) = summary.session_id.clone() else {
                    return ExecutionOutcome::Completed {
                        content: MCP_UNAVAILABLE_MESSAGE.to_owned(),
                    };
                };
                retry_count += 1;
                log_executor_event("deferred mcp retry started", &fields);
                let retry_spec = claude_follow_up_resume_spec(
                    &base_spec,
                    &session_id,
                    ClaudeFollowUpQuery::ToolResult(retry_query),
                );
                match runner.run(retry_spec, timeout_seconds).await {
                    CommandOutcome::Success { stdout } => {
                        summary = runner
                            .summarize(&stdout, &request, Some(&session_id))
                            .with_preceding_report(&mut summary);
                        if let Some(session_id) = &summary.session_id {
                            agent_session::save_session_id(&request, session_id);
                        }
                        if summary.deferred_tool_use.is_none() {
                            return runner.finish(summary).await;
                        }
                    }
                    CommandOutcome::Failure { stderr, stdout, .. } => {
                        return ExecutionOutcome::Failed {
                            message: failure_message(stderr.into_bytes(), stdout.into_bytes()),
                        }
                    }
                }
            }
        }
    }
}

fn without_mcp_tools(mut spec: CommandSpec, server: &str) -> CommandSpec {
    let pattern = format!("mcp__{server}__*");
    if let Some(index) = spec
        .args()
        .windows(2)
        .position(|args| args[0] == "--disallowedTools")
    {
        spec.replace_arg(index + 1, format!("{},{}", spec.args()[index + 1], pattern));
        spec
    } else {
        spec.arg("--disallowedTools").arg(pattern)
    }
}

fn completed_with_content(summary: &crate::stream::ClaudeStreamSummary) -> bool {
    matches!(&summary.outcome, ExecutionOutcome::Completed { content }
        if summary.final_report.is_some() || !content.trim().is_empty())
}

fn answered_interactive_form_tool_use_id(request: &ExecutionRequest) -> Option<String> {
    request
        .extra
        .get("interactive_form_answer")?
        .get("tool_use_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

/// Build a fresh-session retry with the original input protocol and role setup.
///
/// Used when the saved Claude session is no longer present in the sandbox and the
/// initial `--resume` execution fails with "No conversation found with session ID".
fn claude_spec_without_resume(base_spec: &CommandSpec) -> CommandSpec {
    let mut spec = base_spec.clone().with_args(Vec::new());
    let mut skip_next = false;
    for arg in base_spec.args() {
        if skip_next {
            skip_next = false;
            continue;
        }
        if arg == "--resume" {
            skip_next = true;
            continue;
        }
        spec = spec.arg(arg.clone());
    }
    spec
}

fn claude_launch_summary(
    request: &ExecutionRequest,
    stdout: &str,
    follow_up_session: Option<&str>,
) -> crate::stream::ClaudeStreamSummary {
    claude_launch_summary_with_report(request, stdout, follow_up_session, false)
}

fn claude_launch_summary_with_report(
    request: &ExecutionRequest,
    stdout: &str,
    follow_up_session: Option<&str>,
    capture_report: bool,
) -> crate::stream::ClaudeStreamSummary {
    let bound = request
        .claude_edit
        .as_ref()
        .map(|edit| edit.target_session_id.as_str())
        .or(request.bound_claude_session_id.as_deref())
        .or(follow_up_session.filter(|_| request.new_session || capture_report));
    let mut summary = crate::stream::collect_stream_summary(
        stdout,
        request.new_session || bound.is_some() || capture_report,
        capture_report,
    );
    if let Some(bound) = bound {
        let confirmed = summary.session_id.as_deref() == Some(bound);
        let diagnostic_without_session = summary.session_id.is_none()
            && matches!(&summary.outcome, ExecutionOutcome::Failed { .. })
            && !summary.retryable_api_error
            && summary.deferred_tool_use.is_none();
        if !confirmed && !diagnostic_without_session {
            summary.outcome = ExecutionOutcome::Failed {
                message: "Claude Code did not confirm the saved conversation session".into(),
            };
            summary.final_report = None;
            summary.session_id = None;
            summary.deferred_tool_use = None;
            summary.retryable_api_error = false;
        }
    }
    summary
}

fn claude_session_restore_failure(request: &ExecutionRequest) -> Option<ExecutionOutcome> {
    if wegent_native_home::instance_home::request_home(request).is_some() {
        return Some(ExecutionOutcome::Failed {
            message: "The isolated Bot's existing Claude session could not be restored; its session marker was preserved and no new conversation was started".to_owned(),
        });
    }
    request
        .bound_claude_session_id
        .as_ref()
        .map(|_| ExecutionOutcome::Failed {
            message: "Claude Code could not restore this conversation's saved session".to_owned(),
        })
}

fn is_stale_claude_session_failure(stderr: &str, stdout: &str) -> bool {
    stderr.contains("No conversation found with session ID")
        || stdout.contains("No conversation found with session ID")
}

fn mcp_servers_from_spec(spec: &CommandSpec) -> Option<Value> {
    if let Some(path) = spec.envs().get("WEGENT_MCP_CONFIG_PATH") {
        return read_json_file(path);
    }
    spec.args()
        .windows(2)
        .find_map(|window| {
            (window[0] == "--mcp-config").then(|| {
                serde_json::from_str::<Value>(&window[1])
                    .ok()
                    .or_else(|| read_json_file(&window[1]))
            })
        })
        .flatten()
}

fn read_json_file(path: &str) -> Option<Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|content| serde_json::from_str::<Value>(&content).ok())
}

#[cfg(test)]
mod output_text_tests;

#[cfg(test)]
mod tests;
