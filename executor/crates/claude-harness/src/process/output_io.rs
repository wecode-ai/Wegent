//! Command spawning and bounded output consumption.
use super::*;

pub(super) async fn run_command(
    spec: CommandSpec,
    timeout_seconds: u64,
    environment: &dyn ChildEnvironment,
) -> ExecutionOutcome {
    match run_command_output(spec, timeout_seconds, environment).await {
        CommandOutcome::Success { stdout } => ExecutionOutcome::Completed { content: stdout },
        CommandOutcome::Failure { stderr, stdout, .. } => ExecutionOutcome::Failed {
            message: failure_message(stderr.into_bytes(), stdout.into_bytes()),
        },
    }
}

pub(super) enum StreamingStdoutOutcome {
    Success(String),
    InvalidStream {
        stdout: String,
        message: String,
    },
    InvalidJson {
        stdout: String,
        error: ClaudeStdoutJsonError,
    },
}

pub(super) async fn run_command_output(
    spec: CommandSpec,
    timeout_seconds: u64,
    environment: &dyn ChildEnvironment,
) -> CommandOutcome {
    let mut command = command_from_spec(&spec, environment);
    hide_windows_console(&mut command);
    if let Some(cwd) = spec.current_dir() {
        if let Err(error) = fs::create_dir_all(cwd) {
            return CommandOutcome::Failure {
                stderr: format!("failed to create command cwd {}: {error}", cwd.display()),
                stdout: String::new(),
                exit_code: None,
            };
        }
        command.current_dir(cwd);
    }

    let mut fields = command_log_fields(&spec);
    fields.push(("timeout_seconds", timeout_seconds.to_string()));
    log_executor_event("process started", &fields);
    let started = Instant::now();
    let outcome = match timeout(
        Duration::from_secs(timeout_seconds),
        run_prepared_command(command, spec.stdin_input().map(str::to_owned)),
    )
    .await
    {
        Err(_) => CommandOutcome::Failure {
            stderr: format!("command timed out after {timeout_seconds}s"),
            stdout: String::new(),
            exit_code: None,
        },
        Ok(result) => command_outcome(result),
    };
    fields.push(("elapsed_ms", started.elapsed().as_millis().to_string()));
    fields.extend(command_outcome_fields(&outcome));
    fields.extend(debug_claude_stdout_fields(&spec, &outcome, None, None));
    log_executor_event("process finished", &fields);
    outcome
}

pub(super) async fn run_streaming_command_output<S>(
    spec: CommandSpec,
    timeout_seconds: u64,
    sink: S,
    builder: ResponsesEventBuilder,
    task: (String, String),
    turn: (stream_session::SessionRecorder, Option<SharedOutputText>),
    environment: &dyn ChildEnvironment,
) -> CommandOutcome
where
    S: EventSink,
{
    let (task_id, subtask_id) = task;
    let (session, output_text) = turn;
    let approval = if crate::permission::interactive(&spec) {
        match crate::permission::handler() {
            Some(handler) => Some(handler),
            None => {
                return CommandOutcome::Failure {
                    stderr: "Claude approval handler is unavailable".into(),
                    stdout: String::new(),
                    exit_code: None,
                }
            }
        }
    } else {
        None
    };
    let mut command = command_from_spec(&spec, environment);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_windows_console(&mut command);
    if let Some(cwd) = spec.current_dir() {
        if let Err(error) = fs::create_dir_all(cwd) {
            return CommandOutcome::Failure {
                stderr: format!("failed to create command cwd {}: {error}", cwd.display()),
                stdout: String::new(),
                exit_code: None,
            };
        }
        command.current_dir(cwd);
    }

    let mut fields = command_log_fields(&spec);
    fields.push(("timeout_seconds", timeout_seconds.to_string()));
    let debug_stdout_path =
        debug_claude_stdout_path_for_spec(&spec, Some(&task_id), Some(&subtask_id));
    fields.extend([
        ("task_id", task_id.clone()),
        ("subtask_id", subtask_id.clone()),
        (
            "include_partial_messages",
            spec.args()
                .iter()
                .any(|arg| arg == "--include-partial-messages")
                .to_string(),
        ),
    ]);
    if let Some(path) = debug_stdout_path.as_ref() {
        fields.push(("debug_stdout_path", path.display().to_string()));
    }
    let captures_subscription_report = spec
        .args()
        .windows(2)
        .any(|args| args[0] == "--json-schema" && args[1] == SUBSCRIPTION_REPORT_SCHEMA);
    let expected_report_session = captures_subscription_report
        .then(|| {
            session
                .bound_session_id()
                .or_else(|| claude_resume::explicit_launch_session(&spec).map(str::to_owned))
        })
        .flatten();
    log_executor_event("process started", &fields);
    let started = Instant::now();
    let outcome = match timeout(
        Duration::from_secs(timeout_seconds),
        run_prepared_streaming_command(
            command,
            spec.stdin_input().map(str::to_owned),
            sink,
            builder,
            (task_id.clone(), subtask_id.clone()),
            StreamingOutputOptions {
                debug_stdout_path,
                captures_subscription_report,
                expected_report_session,
                output_text,
            },
            (session, approval),
        ),
    )
    .await
    {
        Err(_) => CommandOutcome::Failure {
            stderr: format!("command timed out after {timeout_seconds}s"),
            stdout: String::new(),
            exit_code: None,
        },
        Ok(result) => result,
    };
    fields.push(("elapsed_ms", started.elapsed().as_millis().to_string()));
    fields.extend(command_outcome_fields(&outcome));
    if let Some(path) = debug_claude_stdout_path_for_spec(&spec, Some(&task_id), Some(&subtask_id))
    {
        fields.push(("debug_stdout_path", path.display().to_string()));
    }
    log_executor_event("process finished", &fields);
    outcome
}

pub(super) fn command_from_spec(spec: &CommandSpec, environment: &dyn ChildEnvironment) -> Command {
    let extra_env = spec
        .envs()
        .iter()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect::<Vec<_>>();
    let (program, prefix_args) = spawn_program_parts(spec.program());
    let mut command = Command::new(program);
    command
        .args(prefix_args)
        .args(spec.args())
        .env_clear()
        .envs(environment.environment(&extra_env))
        .kill_on_drop(true);
    command
}

#[derive(Default)]
pub(super) struct StreamingOutputOptions {
    pub(super) debug_stdout_path: Option<PathBuf>,
    pub(super) captures_subscription_report: bool,
    pub(super) expected_report_session: Option<String>,
    pub(super) output_text: Option<SharedOutputText>,
}

struct OutputTextLease {
    shared: Option<SharedOutputText>,
    state: ClaudeOutputTextState,
}

impl OutputTextLease {
    fn take(options: &mut StreamingOutputOptions) -> Self {
        let shared = options.output_text.take();
        let mut state = shared
            .as_ref()
            .map(|state| std::mem::take(&mut *state.lock().unwrap()))
            .unwrap_or_default();
        if options.captures_subscription_report {
            state.subscription_text.get_or_insert_with(Default::default);
        }
        state.finish_segment();
        Self { shared, state }
    }
}

impl Drop for OutputTextLease {
    fn drop(&mut self) {
        if let Some(shared) = self.shared.as_ref() {
            *shared.lock().unwrap() = std::mem::take(&mut self.state);
        }
    }
}

pub(super) async fn run_prepared_streaming_command<S>(
    mut command: Command,
    stdin: Option<String>,
    sink: S,
    builder: ResponsesEventBuilder,
    task_ids: (String, String),
    output_options: StreamingOutputOptions,
    session: (
        stream_session::SessionRecorder,
        Option<Arc<dyn crate::permission::ToolApproval>>,
    ),
) -> CommandOutcome
where
    S: EventSink,
{
    let (task_id, subtask_id) = task_ids;
    let (session, approval) = session;
    let spawn = match crate::permission::handler() {
        Some(host) => host.spawn(&mut command).await,
        None => GroupedChild::spawn(&mut command),
    };
    let mut child = match spawn {
        Ok(child) => child,
        Err(error) => {
            return CommandOutcome::Failure {
                stderr: error.to_string(),
                stdout: String::new(),
                exit_code: None,
            };
        }
    };

    let (session_tx, mut session_rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let mut permission =
        approval.map(|owner| crate::permission::PermissionSession::new(owner, session_tx));
    let interactive = permission.is_some();
    let writer = stdin.and_then(|input| {
        child.take_stdin().map(|mut child_stdin| {
            let startup = permission.as_mut().map(|session| {
                let (init, prompt, ack) = session.initialize(&input);
                (init, prompt.to_owned(), ack)
            });
            let writer_task_id = task_id.clone();
            let writer_subtask_id = subtask_id.clone();
            tokio::spawn(async move {
                if let Some((init, prompt, ack)) = startup {
                    child_stdin
                        .write_all(format!("{init}\n").as_bytes())
                        .await?;
                    if !timeout(Duration::from_secs(30), ack)
                        .await
                        .is_ok_and(|result| result == Ok(true))
                    {
                        return Err(std::io::Error::other(
                            "Claude did not initialize tool approval",
                        ));
                    }
                    child_stdin.write_all(prompt.as_bytes()).await?;
                } else {
                    child_stdin.write_all(input.as_bytes()).await?;
                }
                if interactive {
                    let diagnose = std::env::var_os("WEWORK_E2E_CONTROL_URL").is_some();
                    while let Some(response) = session_rx.recv().await {
                        let line = format!("{response}\n");
                        if !diagnose {
                            child_stdin.write_all(line.as_bytes()).await?;
                            continue;
                        }
                        // Only correlate opaque UUIDs and fixed event categories.
                        // Control frame contents can contain private tool inputs.
                        let id = response["response"]["request_id"]
                            .as_str()
                            .filter(|id| {
                                id.len() == 36
                                    && id
                                        .bytes()
                                        .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
                            })
                            .unwrap_or("non_uuid");
                        let kind = match response["response"]["response"]["behavior"].as_str() {
                            Some("allow" | "deny") => "approval",
                            _ => "other",
                        };
                        let mut fields = vec![
                            ("task_id", writer_task_id.clone()),
                            ("subtask_id", writer_subtask_id.clone()),
                            ("request_id", id.to_owned()),
                            ("kind", kind.to_owned()),
                        ];
                        log_executor_event("claude interactive response write started", &fields);
                        let result = child_stdin.write_all(line.as_bytes()).await;
                        fields.push(("ok", result.is_ok().to_string()));
                        log_executor_event("claude interactive response write finished", &fields);
                        result?;
                    }
                }
                Ok::<(), std::io::Error>(())
            })
        })
    });
    let stdout = child.take_stdout();
    let stderr = child.take_stderr();
    let stdout_task_id = task_id.clone();
    let stdout_subtask_id = subtask_id.clone();
    let stdout_task = stdout.map(|stdout| {
        tokio::spawn(read_streaming_stdout(
            stdout,
            sink,
            builder,
            (stdout_task_id, stdout_subtask_id),
            output_options,
            Some(session.clone()),
            permission,
        ))
    });
    let _stdout_guard = stdout_task
        .as_ref()
        .map(|handle| stream_session::ReaderGuard::new(handle.abort_handle(), session));
    let stderr_task = stderr.map(|stderr| tokio::spawn(read_process_output(stderr)));

    let stdout = join_streaming_stdout(stdout_task).await;
    let writer_error = match writer {
        Some(writer) => writer.await.ok().and_then(Result::err),
        None => None,
    };
    let stderr = join_output(stderr_task).await;
    let status = child.wait().await;

    if let Some(error) =
        writer_error.filter(|_| status.as_ref().is_ok_and(|status| status.success()))
    {
        return CommandOutcome::Failure {
            stderr: error.to_string(),
            stdout: String::new(),
            exit_code: None,
        };
    }

    let stdout = match stdout {
        StreamingStdoutOutcome::Success(stdout) => stdout,
        StreamingStdoutOutcome::InvalidStream { stdout, message } => {
            return CommandOutcome::Failure {
                stderr: message,
                stdout,
                exit_code: status.ok().and_then(|status| status.code()),
            };
        }
        StreamingStdoutOutcome::InvalidJson { stdout, error } => {
            let fields = vec![
                ("task_id", task_id.to_string()),
                ("subtask_id", subtask_id.to_string()),
                ("line_number", error.line_number.to_string()),
                ("error", error.message.clone()),
                ("preview", error.preview.clone()),
            ];
            log_executor_event("invalid claude stdout json", &fields);
            return CommandOutcome::Failure {
                stderr: error.failure_message(),
                stdout,
                exit_code: status.ok().and_then(|status| status.code()),
            };
        }
    };

    match status {
        Ok(status) if status.success() => CommandOutcome::Success { stdout },
        Ok(status) => CommandOutcome::Failure {
            stderr,
            stdout,
            exit_code: status.code(),
        },
        Err(error) => CommandOutcome::Failure {
            stderr: error.to_string(),
            stdout,
            exit_code: None,
        },
    }
}

pub(super) async fn read_streaming_stdout<R, S>(
    stdout: R,
    sink: S,
    builder: ResponsesEventBuilder,
    task: (String, String),
    mut options: StreamingOutputOptions,
    session: Option<stream_session::SessionRecorder>,
    mut permission: Option<crate::permission::PermissionSession>,
) -> StreamingStdoutOutcome
where
    R: AsyncRead + Unpin,
    S: EventSink,
{
    let (task_id, subtask_id) = task;
    let mut output = String::new();
    let mut text_lease = OutputTextLease::take(&mut options);
    let output_text_state = &mut text_lease.state;
    let mut debug_stdout_file = options
        .debug_stdout_path
        .and_then(|path| open_debug_claude_stdout_file(&path).ok());
    let mut anonymous_block_count = 0usize;
    let mut received_report = false;
    let mut expected_report_session = options.expected_report_session;
    let mut tool_uses: HashMap<String, ClaudeToolUse> = HashMap::new();
    let mut lines = BufReader::new(stdout).lines();
    let mut line_number = 0usize;
    let mut json_buffer = ClaudeStdoutJsonBuffer::default();
    let mut async_tasks = ClaudeAsyncTaskTracker::default();
    let mut diagnostics = stream_diagnostics::ClaudeStreamDiagnostics::new();
    let mut partial_messages = ClaudePartialMessages::default();
    let mut completed_compactions = BTreeSet::new();
    let dispatcher = StreamingEventDispatcher::new(sink.clone());
    while let Ok(Some(line)) = lines.next_line().await {
        line_number += 1;
        // Catalog responses may contain full MCP transport configurations. Keep
        // control frames out of transcripts, diagnostics and raw stdout captures.
        if let Some(session) = permission.as_mut() {
            if line.contains("\"control_response\"") {
                if let Ok(frame) = serde_json::from_str::<Value>(&line) {
                    if frame["type"] == "control_response" {
                        session.observe_response(&frame["response"]);
                        continue;
                    }
                }
            }
        }
        let line = match compact_claude_stdout_line(&line, line_number) {
            Ok(line) => line,
            Err(error) => {
                dispatcher.flush().await;
                return StreamingStdoutOutcome::InvalidJson {
                    stdout: output,
                    error,
                };
            }
        };
        output.push_str(&line);
        output.push('\n');
        if let Some(file) = debug_stdout_file.as_mut() {
            let _ = writeln!(file, "{}", debug_claude_stdout_line(&line));
        }
        let Some(value) = (match json_buffer.push_line(&line, line_number) {
            Ok(value) => value,
            Err(error) => {
                dispatcher.flush().await;
                return StreamingStdoutOutcome::InvalidJson {
                    stdout: output,
                    error,
                };
            }
        }) else {
            continue;
        };
        async_tasks.observe(&value);
        if value["type"] == "result" && !async_tasks.has_active_task() {
            permission.take();
        } else if let Some(permission) = permission.as_mut() {
            permission.observe(&value);
        }
        if let Some(session) = &session {
            if let Some(id) = session.observe(&value) {
                if output_text_state.subscription_text.is_some() {
                    expected_report_session.get_or_insert_with(|| id.to_owned());
                }
                sink.claude_session_started(id);
            }
        }
        diagnostics.observe(&value, &task_id, &subtask_id);
        if value["type"] == "system" && value["subtype"] == "compact_boundary" {
            match value["uuid"].as_str() {
                Some(id)
                    if !crate::stream::is_child_agent_event(&value)
                        && valid_native_uuid(id)
                        && completed_compactions.insert(id.to_owned()) =>
                {
                    output_text_state.finish_segment();
                    dispatcher.send(
                        builder.response_context_compaction_completed(id),
                        "streaming context compaction callback failed",
                        task_fields(&task_id, &subtask_id),
                    );
                }
                _ => {}
            }
            continue;
        }
        let value = match partial_messages.normalize(value) {
            Ok(Some(value)) => value,
            Ok(None) => continue,
            Err(message) => {
                dispatcher.flush().await;
                return StreamingStdoutOutcome::InvalidStream {
                    stdout: output,
                    message,
                };
            }
        };
        if value.get("type").and_then(Value::as_str) == Some("user") {
            output_text_state.finish_segment();
        }
        if !received_report
            && output_text_state.subscription_text.is_some()
            && expected_report_session.as_deref().is_none_or(|expected| {
                value["session_id"].as_str().map(str::trim) == Some(expected)
            })
        {
            if let Some(report) = crate::stream::submitted_report(&value, &async_tasks) {
                received_report = true;
                let already_visible = match output_text_state.subscription_text.as_mut() {
                    Some(visible) => match visible.contains(report).await {
                        Ok(matched) => matched,
                        Err(error) => {
                            dispatcher.flush().await;
                            return StreamingStdoutOutcome::InvalidStream {
                                stdout: output,
                                message: format!("Claude visible report search failed: {error}"),
                            };
                        }
                    },
                    None => false,
                };
                if !already_visible {
                    output_text_state.finish_segment();
                    emit_claude_output_text(
                        &dispatcher,
                        &builder,
                        report,
                        output_text_state,
                        &task_id,
                        &subtask_id,
                    );
                    output_text_state.finish_segment();
                }
            }
        }
        if let Some(update) = extract_claude_subagent_update(&value) {
            let parent_tool_use_id = tool_uses
                .get(&update.tool_use_id)
                .and_then(|tool_use| tool_use.parent_tool_use_id.as_deref());
            emit_claude_subagent_update(
                &dispatcher,
                &builder,
                &update.tool_use_id,
                &update.status,
                None,
                update.summary.as_deref(),
                parent_tool_use_id,
                &task_id,
                &subtask_id,
            );
        }
        let message_blocks = extract_claude_message_blocks(&value);
        if !message_blocks.is_empty() {
            emit_claude_message_blocks(
                &dispatcher,
                &builder,
                message_blocks,
                &mut tool_uses,
                &mut anonymous_block_count,
                output_text_state,
                !async_tasks.has_active_task(),
                &task_id,
                &subtask_id,
            );
            continue;
        }
        if let Some(reasoning) = extract_reasoning(&value) {
            if !reasoning.is_empty() {
                output_text_state.finish_segment();
                emit_reasoning_chunks(&dispatcher, &builder, &reasoning, &task_id, &subtask_id);
            }
        }
        if async_tasks.has_active_task() {
            continue;
        }
        let Some(text) = extract_text(&value) else {
            continue;
        };
        if text.is_empty() {
            continue;
        }
        emit_claude_output_text(
            &dispatcher,
            &builder,
            &text,
            output_text_state,
            &task_id,
            &subtask_id,
        );
    }
    diagnostics.finish(&task_id, &subtask_id);
    dispatcher
        .compact_pending_and_flush(&task_id, &subtask_id)
        .await;
    StreamingStdoutOutcome::Success(output.trim().to_owned())
}
