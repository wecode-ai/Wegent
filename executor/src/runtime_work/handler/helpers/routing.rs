fn normalize_settled_task_state(link: &mut RuntimeTaskLink) {
    if link.running || link.completed_at.is_none() || link.status == "archived" {
        return;
    }

    let settled_status = settled_task_status(link);
    link.status = settled_status.to_owned();
    if runtime_status_is_running(&link.thread_status) {
        link.thread_status = match settled_status {
            "failed" => "failed",
            "cancelled" => "idle",
            _ => "idle",
        }
        .to_owned();
    }
    if link
        .turn_status
        .as_deref()
        .is_some_and(runtime_status_is_running)
    {
        link.turn_status = Some(
            match settled_status {
                "failed" => "failed",
                "cancelled" => "interrupted",
                _ => "completed",
            }
            .to_owned(),
        );
    }
}

fn settled_task_status(link: &RuntimeTaskLink) -> &'static str {
    let statuses = [
        link.status.as_str(),
        link.thread_status.as_str(),
        link.turn_status.as_deref().unwrap_or_default(),
    ];
    if statuses.iter().any(|status| {
        matches!(
            normalized_runtime_status(status).as_str(),
            "failed" | "error" | "systemerror"
        )
    }) {
        return "failed";
    }
    if statuses.iter().any(|status| {
        matches!(
            normalized_runtime_status(status).as_str(),
            "cancelled" | "canceled" | "interrupted" | "aborted"
        )
    }) {
        return "cancelled";
    }
    "done"
}

fn normalized_runtime_status(status: &str) -> String {
    status.replace(['_', '-'], "").to_ascii_lowercase()
}

fn apply_local_execution_state(
    link: &mut RuntimeTaskLink,
    running: bool,
    queue_position: Option<usize>,
) {
    if let Some(queue_position) = queue_position {
        if link.runtime == "codex" {
            // The durable queue owns admission even when history reconciliation
            // has just projected the preceding failed turn as idle.
            let recovering = crate::runtime_work::lifecycle::native_execution_state(link)
                .is_some_and(|state| {
                    state.phase == crate::runtime_work::lifecycle::NativeExecutionPhase::Recovering
                });
            crate::runtime_work::lifecycle::queue_native_execution(
                link,
                queue_position,
                recovering,
            );
        }
        link.running = false;
        link.status = "queued".to_owned();
        link.thread_status = if link.thread_id.is_some() {
            "idle".to_owned()
        } else {
            "notLoaded".to_owned()
        };
        if link
            .turn_status
            .as_deref()
            .is_some_and(runtime_status_is_running)
        {
            link.turn_status = Some("completed".to_owned());
        }
        let mut runtime_handle = link.runtime_handle.as_object().cloned().unwrap_or_default();
        runtime_handle.insert("queuePosition".to_owned(), json!(queue_position + 1));
        link.runtime_handle = Value::Object(runtime_handle);
        return;
    }
    if let Some(state) = crate::runtime_work::lifecycle::native_execution_state(link) {
        crate::runtime_work::lifecycle::project_native_execution(link, &state);
        return;
    }
    if !running {
        link.running = false;
        normalize_settled_task_state(link);
        return;
    }

    link.running = true;
    link.status = "running".to_owned();
    link.thread_status = "active".to_owned();
    link.turn_status = Some("inProgress".to_owned());
}

fn settle_pending_native_admission(link: &mut RuntimeTaskLink, outcome: &str) {
    settle_pending_native_admission_at(link, outcome, now_ms());
}

fn settle_pending_native_admission_at(
    link: &mut RuntimeTaskLink,
    outcome: &str,
    completed_at: i64,
) {
    if crate::runtime_work::lifecycle::native_execution_state(link).is_some_and(|state| {
        state.phase == crate::runtime_work::lifecycle::NativeExecutionPhase::Starting
            && state.process_generation.is_none()
    }) {
        crate::runtime_work::lifecycle::settle_native_execution_at(link, outcome, completed_at);
    }
}

fn apply_local_task_failure(link: &mut RuntimeTaskLink, error: &AppIpcError) {
    apply_local_task_failure_at(link, error, now_ms());
}

fn apply_local_task_failure_at(
    link: &mut RuntimeTaskLink,
    error: &AppIpcError,
    failed_at: i64,
) -> i64 {
    settle_pending_native_admission_at(link, "failed", failed_at);
    link.running = false;
    link.status = "failed".to_owned();
    link.thread_status = "failed".to_owned();
    link.turn_status = Some("failed".to_owned());
    link.updated_at = failed_at;
    link.completed_at = Some(failed_at);
    normalize_settled_task_state(link);
    if !link.runtime_handle.is_object() {
        link.runtime_handle = json!({});
    }
    if let Some(runtime_handle) = link.runtime_handle.as_object_mut() {
        runtime_handle.remove("queuePosition");
        runtime_handle.insert("lastError".to_owned(), Value::String(error.message.clone()));
        runtime_handle.insert(
            "lastErrorCode".to_owned(),
            Value::String(error.code.clone()),
        );
    }
    record_runtime_start_failure(link, error);
    failed_at
}

fn record_runtime_start_failure(link: &mut RuntimeTaskLink, error: &AppIpcError) {
    if link.runtime_handle["lastTurnId"].is_null() {
        let message = crate::agents::redact_diagnostic_text(&error.message);
        link.runtime_handle["startupFailure"] = json!({
            "code":error.code,
            "message":message,
            "failedAt":link.completed_at.unwrap_or_else(now_ms)
        });
        link.runtime_handle["lastError"] = json!(message);
        link.runtime_handle["lastErrorCode"] = json!(error.code);
    }
}

fn task_fields(task_id: &str, subtask_id: &str) -> Vec<(&'static str, String)> {
    vec![
        ("task_id", task_id.to_owned()),
        ("subtask_id", subtask_id.to_owned()),
    ]
}

fn request_user_input_response(payload: &Value) -> Option<Value> {
    payload
        .get("requestUserInputResponse")
        .or_else(|| payload.get("request_user_input_response"))
        .filter(|value| value.is_object())
        .cloned()
}

fn empty_request_user_input_response() -> Value {
    json!({ "answers": {} })
}

struct RuntimeTranscriptLog<'a> {
    started_at: Instant,
    local_task_id: &'a str,
    thread_id: &'a str,
    source: &'a str,
    refresh: bool,
    running_hint: bool,
    limit: Option<usize>,
    before_cursor: Option<&'a str>,
    after_cursor: Option<&'a str>,
    message_count: usize,
    running: bool,
}

struct RuntimeProjectFilterLog<'a> {
    action: &'a str,
    reason: &'a str,
    workspace_kind: &'a str,
    group_path: Option<&'a str>,
    matched_by: Option<&'a str>,
    project_workspace_path: Option<&'a str>,
    project_name: Option<&'a str>,
    thread_hint: Option<&'a str>,
    project_count: usize,
}

fn log_runtime_project_filter_item(link: &RuntimeTaskLink, details: RuntimeProjectFilterLog<'_>) {
    log_executor_event(
        "runtime work project filter item",
        &[
            ("action", details.action.to_owned()),
            ("reason", details.reason.to_owned()),
            ("local_task_id", link.local_task_id.clone()),
            (
                "thread_id",
                link.thread_id.as_deref().unwrap_or("none").to_owned(),
            ),
            ("title", link.title.clone()),
            ("runtime", link.runtime.clone()),
            ("status", link.status.clone()),
            ("workspace_path", link.workspace_path.clone()),
            ("workspace_kind", details.workspace_kind.to_owned()),
            ("group_path", optional_str(details.group_path)),
            ("matched_by", optional_str(details.matched_by)),
            (
                "project_workspace_path",
                optional_str(details.project_workspace_path),
            ),
            ("project_name", optional_str(details.project_name)),
            ("thread_hint", optional_str(details.thread_hint)),
            ("project_count", details.project_count.to_string()),
        ],
    );
}

/// Record the resolved task link and its allowlisted model identity for read and archive events.
fn log_runtime_archive_link(event: &str, link: &RuntimeTaskLink, archived_query: bool) {
    let mut fields = vec![
        ("archived_query", archived_query.to_string()),
        ("local_task_id", link.local_task_id.clone()),
        (
            "thread_id",
            link.thread_id.as_deref().unwrap_or("none").to_owned(),
        ),
        ("workspace_path", link.workspace_path.clone()),
        ("runtime", link.runtime.clone()),
        ("status", link.status.clone()),
        ("running", link.running.to_string()),
        (
            "session_id",
            runtime_session_id_from_link(link).unwrap_or_else(|| "none".to_owned()),
        ),
    ];
    fields.extend(model_selection_log_fields(&link.runtime_handle));
    log_executor_event(event, &fields);
}

fn log_runtime_transcript_finished(details: RuntimeTranscriptLog<'_>) {
    log_executor_event(
        "runtime work transcript finished",
        &[
            ("elapsed_ms", elapsed_ms(details.started_at)),
            ("local_task_id", details.local_task_id.to_owned()),
            ("thread_id", details.thread_id.to_owned()),
            ("source", details.source.to_owned()),
            ("refresh", details.refresh.to_string()),
            ("running_hint", details.running_hint.to_string()),
            ("running", details.running.to_string()),
            ("limit", optional_usize(details.limit)),
            ("before_cursor", details.before_cursor.is_some().to_string()),
            ("after_cursor", details.after_cursor.is_some().to_string()),
            ("messages", details.message_count.to_string()),
        ],
    );
}

fn elapsed_ms(started_at: Instant) -> String {
    started_at.elapsed().as_millis().to_string()
}

fn optional_usize(value: Option<usize>) -> String {
    value
        .map(|value| value.to_string())
        .unwrap_or_else(|| "none".to_owned())
}

fn optional_str(value: Option<&str>) -> String {
    value
        .map(str::to_owned)
        .unwrap_or_else(|| "none".to_owned())
}

fn codex_project_workspaces(project_index: &CodexGlobalProjectIndex) -> Vec<RuntimeWorkspaceLink> {
    let now = now_ms();
    project_index
        .projects()
        .iter()
        .enumerate()
        .map(|(project_sidebar_order, project)| RuntimeWorkspaceLink {
            // A device workspace represents one project on one device. Its additional
            // writable roots belong in project_roots; expanding them into workspaces
            // makes two projects that share a root collapse into the same path group.
            workspace_path: project.workspace_path.clone(),
            title: project.name.clone(),
            runtime: "codex".to_owned(),
            created_at: now,
            updated_at: now,
            workspace_source: project.kind.clone(),
            remote_host_id: project.remote_host_id.clone(),
            remote_account_scope: project.remote_account_scope.clone(),
            project_key: project.key.clone(),
            project_kind: project.kind.clone(),
            project_source: project.source.clone(),
            owner_project_key: project.owner_project_key.clone(),
            project_roots: project.roots.clone(),
            project_sidebar_order: Some(project_sidebar_order),
            project_pinned: project.pinned,
            project_pinned_order: project.pinned_order,
            project_active: project.active,
            project_appearance: project.appearance.clone(),
            default_project_space: project.default_project_space.clone(),
            project_ai_settings: project.ai_settings.clone(),
        })
        .collect()
}

fn codex_started_thread_id(message: &Value) -> Option<String> {
    let notification = codex_notification(message);
    if notification.method != "thread/started" {
        return None;
    }
    notification
        .params
        .get("thread")
        .and_then(|thread| string_field(thread, "id"))
        .or_else(|| string_field(notification.params, "threadId"))
        .or_else(|| string_field(notification.params, "thread_id"))
}

fn pending_thread_event_route_id(local_task_id: &str) -> String {
    format!("{PENDING_THREAD_EVENT_ROUTE_PREFIX}{local_task_id}")
}

fn is_pending_thread_event_route_id(route_id: &str) -> bool {
    route_id.starts_with(PENDING_THREAD_EVENT_ROUTE_PREFIX)
}

fn codex_notification_thread_id(message: &Value) -> Option<String> {
    let notification = codex_notification(message);
    codex_stream_thread_id(notification.params).or_else(|| codex_stream_thread_id(message))
}

fn codex_notification_turn_id(message: &Value) -> Option<String> {
    let notification = codex_notification(message);
    if !is_root_codex_turn_event(notification.params) {
        return None;
    }
    let turn = notification.params.get("turn");
    turn.and_then(|turn| string_field(turn, "id"))
        .or_else(|| string_field(notification.params, "turnId"))
        .or_else(|| string_field(notification.params, "turn_id"))
}

fn codex_stream_thread_id(value: &Value) -> Option<String> {
    string_field(value, "threadId")
        .or_else(|| string_field(value, "thread_id"))
        .or_else(|| {
            value.get("item").and_then(|item| {
                string_field(item, "threadId").or_else(|| string_field(item, "thread_id"))
            })
        })
        .or_else(|| {
            value.get("payload").and_then(|payload| {
                string_field(payload, "threadId").or_else(|| string_field(payload, "thread_id"))
            })
        })
        .or_else(|| {
            value.get("thread").and_then(|thread| {
                string_field(thread, "id")
                    .or_else(|| string_field(thread, "threadId"))
                    .or_else(|| string_field(thread, "thread_id"))
            })
        })
}

fn debug_unrouted_codex_notification(message: &Value, reason: &str) {
    let notification = codex_notification(message);
    let raw = serde_json::to_string(message)
        .unwrap_or_else(|error| format!("<failed to serialize raw message: {error}>"));
    log_executor_event(
        "runtime work codex notification unrouted",
        &[
            ("reason", reason.to_owned()),
            ("method", notification.method),
            ("raw_len", raw.len().to_string()),
            ("raw", raw),
        ],
    );
}

fn runtime_task_uses_ephemeral_codex_thread(link: &RuntimeTaskLink) -> bool {
    let mut request = execution_request(&link.runtime_handle).unwrap_or_default();
    request.ephemeral |= link.ephemeral;
    request.uses_ephemeral_codex_thread()
}

/// Restore the sanitized Team definition on an ordinary owner reply.
fn restore_personal_conversation_team(
    request: &mut ExecutionRequest,
    link: &RuntimeTaskLink,
) -> Option<ExecutionRequest> {
    if link.runtime_handle["origin"]["type"] != "stand_in_identity"
        || request
            .extra
            .get("team_ref")
            .and_then(Value::as_str)
            .is_some()
    {
        return None;
    }
    let saved = runtime_event_request_from_link(link);
    saved.extra.get("team_ref").and_then(Value::as_str)?;
    // Grants are rebound at dispatch. Pipeline state owns the full roster;
    // its last persisted native turn only represents one participant.
    request.bot = saved.bot.clone();
    request.system_prompt = saved.system_prompt.clone();
    for key in ["team_ref", "user_id", "team_id", "collaboration_model"] {
        if let Some(value) = saved.extra.get(key) {
            request.extra.insert(key.into(), value.clone());
        }
    }
    restore_pipeline_definition(request, link, &saved);
    Some(saved)
}

fn restore_pipeline_definition(
    request: &mut ExecutionRequest,
    link: &RuntimeTaskLink,
    saved: &ExecutionRequest,
) {
    if let (Some(reference), Some(members)) = (
        saved.extra.get("team_ref"),
        link.runtime_handle["personalPipeline"]["members"].as_array(),
    ) {
        request.extra.insert("team_ref".into(), reference.clone());
        request
            .extra
            .insert("collaboration_model".into(), json!("pipeline"));
        request.bot = json!(members);
        if let Some(instructions) = link.runtime_handle["personalPipeline"]["instructions"].as_str()
        {
            request.system_prompt = instructions.to_owned();
        }
    }
}

/// Fill omitted native Home identity when replaying a saved turn.
fn restore_request_home_identity(request: &mut ExecutionRequest, link: &RuntimeTaskLink) {
    let saved = restore_personal_conversation_team(request, link).unwrap_or_else(|| {
        let saved = runtime_event_request_from_link(link);
        restore_pipeline_definition(request, link, &saved);
        saved
    });
    if crate::agents::instance_home::request_home(&saved).is_none() {
        return;
    }
    request.user_name = request.user_name.take().or(saved.user_name);
    request.team_namespace = request.team_namespace.take().or(saved.team_namespace);
    for key in [
        "user_id",
        "team_id",
        "team_name",
        "team_owner",
        "collaboration_model",
    ] {
        if let Some(value) = saved.extra.get(key) {
            request
                .extra
                .entry(key.to_owned())
                .or_insert_with(|| value.clone());
        }
    }
    let source = saved
        .bot
        .as_array()
        .and_then(|bots| bots.first())
        .unwrap_or(&saved.bot);
    if !request.bot.is_object() && !request.bot.is_array() {
        request.bot = json!([{}]);
    }
    if request.bot.as_array().is_some_and(Vec::is_empty) {
        request.bot = json!([{}]);
    }
    let target = if request.bot.is_array() {
        &mut request.bot[0]
    } else {
        &mut request.bot
    };
    if let Some(target) = target.as_object_mut() {
        for key in ["id", "shell_type"] {
            if let Some(value) = source.get(key) {
                target
                    .entry(key.to_owned())
                    .or_insert_with(|| value.clone());
            }
        }
    }
}

/// Bind a generic Codex follow-up to the backend Team Home that owns its thread.
fn restore_bound_team_home(
    request: &mut ExecutionRequest,
    link: &RuntimeTaskLink,
) -> Result<(), AppIpcError> {
    let Some(team_id) = link.runtime_handle["wegentTeam"]["id"]
        .as_u64()
        .filter(|id| *id > 0)
    else {
        return Ok(());
    };
    if request.extra.get("team_id") != Some(&json!(0))
        || !is_codex_runtime(&link.runtime)
        || link.thread_id.is_none()
    {
        return Ok(());
    }
    let invalid_home = || {
        AppIpcError::new(
            "permission_denied",
            "The saved Team Home does not match this conversation",
        )
    };
    let saved = execution_request(&link.runtime_handle).ok_or_else(invalid_home)?;
    let owner = runtime_owner::request_user_id(request);
    if saved.extra.get("team_id") != Some(&json!(team_id))
        || !owner.is_some_and(|id| id > 0 && Some(id) == runtime_owner::request_user_id(&saved))
        || request.user_name != saved.user_name
        || request.resolved_shell_type() != saved.resolved_shell_type()
    {
        return Err(invalid_home());
    }
    let home = crate::agents::instance_home::request_home(&saved)
        .filter(|home| home.is_absolute())
        .ok_or_else(invalid_home)?;
    let saved_bot = saved
        .bot
        .as_array()
        .and_then(|bots| bots.first())
        .unwrap_or(&saved.bot);
    let target = if request.bot.is_array() {
        request.bot.get_mut(0)
    } else {
        Some(&mut request.bot)
    }
    .filter(|bot| bot.get("id") == Some(&json!(0)))
    .ok_or_else(invalid_home)?;
    if let Some(id) = saved_bot.get("id") {
        target["id"] = id.clone();
    }
    request.team_namespace = saved.team_namespace.clone();
    request.extra.insert("team_id".into(), json!(team_id));
    request
        .extra
        .insert("team_name".into(), saved.extra["team_name"].clone());
    if saved
        .extra
        .get("collaboration_model")
        .and_then(Value::as_str)
        == Some("pipeline")
    {
        request
            .extra
            .insert("collaboration_model".into(), json!("pipeline"));
    }
    if crate::agents::instance_home::request_home(request) != Some(home) {
        return Err(invalid_home());
    }
    Ok(())
}

fn runtime_event_request_from_link(link: &RuntimeTaskLink) -> ExecutionRequest {
    let mut request = execution_request(&link.runtime_handle).unwrap_or_default();
    request.task_id = link.local_task_id.clone();
    request.subtask_id = format!("{}-context-compact", link.local_task_id);
    request.project_workspace_path = Some(link.workspace_path.clone());
    request.prompt = Value::String(link.title.clone());
    request.history.clear();
    request.message_id = None;
    request.auth_token = None;
    request.runtime_auth_token = None;
    request.skill_identity_token = None;
    set_runtime_task_title(&mut request, &link.title);
    restore_cloud_project_id(&mut request, &link.runtime_handle);
    restore_origin(&mut request, &link.runtime_handle);
    if !link.project_plugin_ids.is_empty() {
        request.extra.insert(
            "project_plugin_ids".to_owned(),
            json!(link.project_plugin_ids),
        );
    }
    if request.extra.contains_key("runtime_permission_profile")
        || request.extra.contains_key("runtimePermissionProfile")
    {
        return request;
    }
    if let Some(permission_mode) = link
        .runtime_handle
        .get("modelSelection")
        .or_else(|| link.runtime_handle.get("model_selection"))
        .and_then(|selection| selection.get("options"))
        .and_then(|options| {
            options
                .get("permissionMode")
                .or_else(|| options.get("permission_mode"))
        })
        .and_then(Value::as_str)
    {
        let profile = match permission_mode {
            "read-only" => CODEX_READ_ONLY_PERMISSION_PROFILE,
            "workspace-write" => CODEX_WORKSPACE_PERMISSION_PROFILE,
            _ => CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE,
        };
        request.extra.insert(
            "runtime_permission_profile".to_owned(),
            Value::String(profile.to_owned()),
        );
    }
    request
}

pub(in crate::runtime_work::handler) fn store_runtime_execution_request(
    runtime_handle: &mut Value,
    request: &ExecutionRequest,
) {
    let mut persisted = request.clone();
    persisted.task_id.clear();
    persisted.subtask_id.clear();
    persisted.prompt = Value::String(String::new());
    persisted.history.clear();
    persisted.new_session = false;
    persisted.legacy_session_fallback = false;
    persisted.message_id = None;
    persisted.backend_url = None;
    persisted.auth_token = None;
    persisted.runtime_auth_token = None;
    persisted
        .extra
        .remove(crate::runtime_work::handler::runtime_rpc::REMOTE_RUNTIME_USER);
    persisted.skill_identity_token = None;
    let project_pipeline = persisted
        .extra
        .get("collaboration_model")
        .and_then(Value::as_str)
        == Some("pipeline")
        && persisted
            .extra
            .get("origin")
            .is_some_and(|origin| origin["projectStore"] == "local");
    let owned_team = persisted
        .extra
        .get("team_ref")
        .and_then(Value::as_str)
        .is_some_and(|id| id.starts_with("stand-in-team-"));
    if project_pipeline || owned_team {
        personal_pipeline::strip_personal_bot_mcp(&mut persisted.bot);
    }
    redact_execution_profile_secrets(&mut persisted.bot);
    redact_execution_profile_secrets(&mut persisted.model_config);
    // Output budgets are numeric model settings, even though their names contain "token".
    for field in ["max_output_tokens", "maxOutputTokens"] {
        if let Some(limit) = request
            .model_config
            .get(field)
            .and_then(|value| {
                value
                    .as_u64()
                    .or_else(|| value.as_str()?.trim().parse().ok())
            })
            .filter(|limit| *limit > 0)
        {
            persisted.model_config[field] = json!(limit);
        }
    }
    for server in &mut persisted.mcp_servers {
        redact_execution_profile_secrets(server);
    }
    redact_execution_profile_secrets(&mut persisted.validation_params);
    persisted.extra.retain(|key, _| {
        matches!(
            key.as_str(),
            "additional_skills"
                | "deferred_project_environment"
                | "enable_tools"
                | "additionalSkills"
                | "cloudProjectId"
                | "cloud_project_id"
                | "client_user_message_id"
                | "issue_comment_trigger_id"
                | "collaborationMode"
                | "collaboration_mode"
                | "team_ref"
                | "collaboration_model"
                | "conversationContext"
                | "modelSelection"
                | "model_selection"
                | "origin"
                | "persist_runtime_thread"
                | "preload_skills"
                | "projectId"
                | "project_plugin_ids"
                | "projectPluginIds"
                | "runtime_command_approval"
                | "runtime_permission_profile"
                | "runtimePermissionProfile"
                | "runtime_command_id"
                | "submittedModelBinding"
                | "skill_names"
                | "standaloneChatWorkspace"
                | "standInDelegation"
                | "standInIssueCoordinationCommand"
                | "standInOwnerRequest"
                | "standInHandoff"
                | "standInReportTo"
                | "standInRoleResultRoot"
                | "standInRoleResultTaskId"
                | "standInRoleResultAttempt"
                | "standInSchedule"
                | "standInSourceBindings"
                | "team_id"
                | "team_name"
                | "team_owner"
                | "user_id"
                | "user_selected_skills"
        )
    });
    if request.project_group_execution() {
        persisted.retain_project_group_scope();
    }
    for value in persisted.extra.values_mut() {
        redact_execution_profile_secrets(value);
    }
    if !runtime_handle.is_object() {
        *runtime_handle = json!({});
    }
    // A queued CI command may start after its subscription has already closed.
    // Keep only its command identity, never replay the event keys.
    if control::connection_events::ci::is_ci_input(request) {
        if let Some(command) = request
            .extra
            .get("runtime_command_id")
            .and_then(Value::as_str)
        {
            runtime_handle["delegatedCiClosedCommand"] = json!(command);
        }
    }
    stand_in_role_delegation::retain_issue_coordination_grant(runtime_handle, request);
    if let Some(runtime_handle) = runtime_handle.as_object_mut() {
        if let Some(mode) = request
            .extra
            .get("claude_permission_mode")
            .and_then(Value::as_str)
            .filter(|mode| crate::runtime_work::store::HandoffTaskMetadataPatch::valid_claude_mode(mode))
        {
            runtime_handle.insert("claudePermissionMode".into(), Value::from(mode));
        }
        runtime_handle.remove("execution_request");
        runtime_handle.insert(
            "executionRequest".to_owned(),
            serde_json::to_value(persisted).unwrap_or_else(|_| json!({})),
        );
    }
}

#[cfg(test)]
mod stand_in_request_snapshot_tests {
    use super::*;

    #[test]
    fn a_project_pipeline_execution_snapshot_cannot_retain_rehydrated_bot_mcp() {
        let mut request = ExecutionRequest::default();
        request
            .extra
            .insert("collaboration_model".into(), json!("pipeline"));
        request
            .extra
            .insert("origin".into(), json!({"projectStore":"local"}));
        request.bot = json!([{
            "id": "member",
            "native_capability_scope": "bot",
            "mcpServers": {"api":{"env":{"CUSTOM_CREDENTIAL":"granted-secret"}}},
            "mcp_servers": {"runner":{"args":["separate-granted-secret"]}}
        }]);
        let mut handle = json!({});
        store_runtime_execution_request(&mut handle, &request);
        let saved = &handle["executionRequest"]["bot"][0];
        assert_eq!(saved["id"], "member");
        assert!(saved.get("mcp_servers").is_none());
        assert!(saved.get("mcpServers").is_none());
        assert!(request.bot[0].get("mcpServers").is_some());
    }

    #[test]
    fn native_collaboration_mode_survives_saved_execution_round_trip() {
        for mode in ["default", "plan", "single"] {
            let mut request = ExecutionRequest::default();
            request.extra.extend(
                json!({"collaborationMode":mode,"collaboration_model":"single"})
                    .as_object()
                    .unwrap()
                    .clone(),
            );
            let mut handle = json!({});
            store_runtime_execution_request(&mut handle, &request);
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("index.json");
            RuntimeWorkStore::new(path.clone()).upsert_task(RuntimeTaskLink {
                local_task_id: "native-mode".into(),
                runtime_handle: handle,
                ..Default::default()
            });
            let restored = RuntimeWorkStore::new(path)
                .get_task_summary("native-mode")
                .unwrap();
            let request = runtime_event_request_from_link(&restored);
            assert_eq!(request.extra["collaborationMode"], mode);
            assert_eq!(request.extra["collaboration_model"], "single");
        }
    }

    #[test]
    fn project_group_scope_survives_resume_without_persisting_personal_task_data() {
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "task_data".into(),
            json!({"project_group_execution":true,"user_mcps":{"private":"secret"}}),
        );
        let mut handle = json!({});
        store_runtime_execution_request(&mut handle, &request);
        let mut resumed = ExecutionRequest {
            auth_token: Some("personal".into()),
            model_config: json!({"api_key":"personal"}),
            ..Default::default()
        };
        restore_origin(&mut resumed, &handle);
        assert!(resumed.auth_token.is_none());
        assert!(resumed.model_config["api_key"].is_null());
        assert!(resumed.project_group_execution());
        assert_eq!(
            handle["executionRequest"]["task_data"],
            json!({"project_group_execution":true})
        );
    }

    #[test]
    fn stand_in_bindings_and_request_identity_survive_snapshots_without_one_time_permission() {
        let mut request = ExecutionRequest {
            task_id: "work".into(),
            subtask_id: "transient-subtask".into(),
            auth_token: Some("SYNTHETIC_SECRET".into()),
            model_config: json!({
                "model_id":"model",
                "api_key":"SYNTHETIC_SECRET",
                "max_output_tokens":16384,
                "maxOutputTokens":"SYNTHETIC_SECRET",
            }),
            ..Default::default()
        };
        let fields = json!({"user_id":7,"runtime_command_id":"command-1", "client_user_message_id":"message-1",
            "conversationContext":"private_discussion",
            "enable_tools":false,
            "standInReportTo":{"userId":7,"taskId":"stand-in-chat-7-primary"},
            "standInSourceBindings":[{"recordId":"record","source":{"id":"group","profile":"corp","kind":"group"}}]});
        request.extra.extend(fields.as_object().unwrap().clone());
        request
            .extra
            .insert("standInManualConfirmation".into(), json!(true));
        request.extra.insert("standInManualDispatch".into(), json!(true));
        request.extra.insert(
            "runtime_command_input".into(),
            json!({"message":"Do not retain command payload"}),
        );
        let mut handle = json!({});
        store_runtime_execution_request(&mut handle, &request);
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("runtime.json");
        RuntimeWorkStore::new(path.clone()).upsert_task(RuntimeTaskLink {
            local_task_id: "work".into(),
            runtime_handle: handle,
            ..Default::default()
        });
        let saved = RuntimeWorkStore::new(path)
            .get_task_summary("work")
            .unwrap()
            .runtime_handle;
        for (key, expected) in fields.as_object().unwrap() {
            assert_eq!(
                &saved["executionRequest"][key], expected,
                "Missing persisted host field {key}"
            );
        }
        let execution = &saved["executionRequest"];
        assert!(execution.get("standInManualConfirmation").is_none());
        assert!(execution.get("standInManualDispatch").is_none());
        assert!(execution.get("runtime_command_input").is_none());
        assert_eq!(execution["subtask_id"], "");
        assert_eq!(execution["model_config"]["max_output_tokens"], 16_384);
        assert!(execution["model_config"].get("maxOutputTokens").is_none());
        assert!(!saved.to_string().contains("SYNTHETIC_SECRET"));
    }
}

fn redact_execution_profile_secrets(value: &mut Value) {
    match value {
        Value::Object(object) => {
            object.retain(|key, _| {
                let normalized = key.to_ascii_lowercase().replace(['-', '_'], "");
                ![
                    "apikey",
                    "authorization",
                    "cookie",
                    "defaultheaders",
                    "envhttpheaders",
                    "httpheaders",
                    "password",
                    "privatekey",
                    "secret",
                    "token",
                ]
                .iter()
                .any(|secret| normalized.contains(secret))
            });
            for value in object.values_mut() {
                redact_execution_profile_secrets(value);
            }
        }
        Value::Array(values) => {
            for value in values {
                redact_execution_profile_secrets(value);
            }
        }
        _ => {}
    }
}

fn runtime_project_workspace_path(
    payload: &Value,
    project_index: &CodexGlobalProjectIndex,
) -> Option<String> {
    workspace_path(payload)
        .map(|path| {
            project_index
                .project_for_key(&path)
                .map(|project| project.workspace_path.clone())
                .unwrap_or_else(|| workspace_group_path(&path))
        })
        .or_else(|| {
            let key = string_field(payload, "runtimeProjectKey")
                .or_else(|| string_field(payload, "runtime_project_key"))?;
            let normalized_key = key.strip_prefix("local:").unwrap_or(&key);
            project_index
                .project_for_key(normalized_key)
                .map(|project| project.workspace_path.clone())
                .or_else(|| Some(super::util::normalize_workspace_path(normalized_key)))
        })
}

fn codex_thread_list_params(archived: bool, cursor: Option<&str>) -> Value {
    let mut params = json!({
        "limit": CODEX_THREAD_LIST_PAGE_SIZE,
        "sortKey": "recency_at",
        "sortDirection": "desc",
        "sourceKinds": CODEX_THREAD_SOURCE_KINDS,
        "archived": archived,
        "useStateDbOnly": true,
    });
    if let Some(cursor) = cursor {
        params["cursor"] = Value::String(cursor.to_owned());
    }
    params
}

fn payload_runtime_is_codex(payload: &Value) -> bool {
    string_field(payload, "runtime")
        .map(|runtime| is_codex_runtime(&runtime))
        .unwrap_or(true)
}

fn thread_already_listed(link: &RuntimeTaskLink, thread_ids: &HashSet<String>) -> bool {
    link.thread_id
        .as_ref()
        .is_some_and(|id| thread_ids.contains(id))
}

fn is_claude_runtime(runtime: &str) -> bool {
    matches!(
        runtime.trim().to_ascii_lowercase().as_str(),
        "claude" | "claudecode" | "claude_code"
    )
}

fn append_unique_links(links: &mut Vec<RuntimeTaskLink>, new_links: Vec<RuntimeTaskLink>) {
    let mut keys = links.iter().map(link_key).collect::<HashSet<_>>();
    for link in new_links {
        if keys.insert(link_key(&link)) {
            links.push(link);
        }
    }
}

fn link_key(link: &RuntimeTaskLink) -> String {
    link.thread_id
        .clone()
        .unwrap_or_else(|| link.local_task_id.clone())
}

fn text_match(text: &str, query: &str) -> Option<(usize, usize)> {
    let normalized_query = query.trim().to_ascii_lowercase();
    if normalized_query.is_empty() {
        return None;
    }
    let normalized_text = text.to_ascii_lowercase();
    normalized_text
        .find(&normalized_query)
        .map(|start| (start, start + normalized_query.len()))
}

fn first_message_search_result(
    link: &RuntimeTaskLink,
    device_id: &str,
    messages: Vec<Value>,
    query: &str,
) -> Option<Value> {
    for message in messages {
        let content = string_field(&message, "content").unwrap_or_default();
        let Some((match_start, match_end)) = text_match(&content, query) else {
            continue;
        };
        let snippet = bounded_search_snippet(&content, match_start, match_end);
        return Some(search_result_item(
            link,
            device_id,
            SearchResultMatch {
                snippet: snippet.text,
                match_start: snippet.match_start,
                match_end: snippet.match_end,
                message_id: string_field(&message, "id").unwrap_or_default(),
                message_role: string_field(&message, "role")
                    .unwrap_or_else(|| "message".to_owned()),
                message_created_at: message.get("createdAt").cloned().unwrap_or(Value::Null),
            },
        ));
    }
    None
}

struct SearchSnippet {
    text: String,
    match_start: usize,
    match_end: usize,
}

fn bounded_search_snippet(text: &str, match_start: usize, match_end: usize) -> SearchSnippet {
    let total_chars = text.chars().count();
    if total_chars <= SEARCH_SNIPPET_MAX_CHARS {
        return SearchSnippet {
            text: text.to_owned(),
            match_start,
            match_end,
        };
    }

    let match_start_char = text[..match_start].chars().count();
    let match_end_char = text[..match_end].chars().count();
    let match_chars = match_end_char.saturating_sub(match_start_char);
    let context_budget = SEARCH_SNIPPET_MAX_CHARS.saturating_sub(match_chars);
    let before_budget = context_budget.min(SEARCH_SNIPPET_CONTEXT_CHARS);
    let after_budget = context_budget.saturating_sub(before_budget);
    let before_chars = before_budget.min(match_start_char);
    let mut after_chars = after_budget.min(total_chars.saturating_sub(match_end_char));

    let unused_before_budget = before_budget.saturating_sub(before_chars);
    if unused_before_budget > 0 {
        after_chars =
            (after_chars + unused_before_budget).min(total_chars.saturating_sub(match_end_char));
    }

    let snippet_start_char = match_start_char.saturating_sub(before_chars);
    let snippet_end_char = (match_end_char + after_chars).min(total_chars);
    let snippet_start_byte = byte_index_for_char(text, snippet_start_char);
    let snippet_end_byte = byte_index_for_char(text, snippet_end_char);

    SearchSnippet {
        text: text[snippet_start_byte..snippet_end_byte].to_owned(),
        match_start: match_start.saturating_sub(snippet_start_byte),
        match_end: match_end.saturating_sub(snippet_start_byte),
    }
}

fn byte_index_for_char(text: &str, char_index: usize) -> usize {
    text.char_indices()
        .nth(char_index)
        .map(|(byte_index, _)| byte_index)
        .unwrap_or(text.len())
}

fn runtime_model_request(
    link: &RuntimeTaskLink,
    payload: &Value,
) -> Result<ExecutionRequest, AppIpcError> {
    let mut request = runtime_event_request_from_link(link);
    if let Some(submitted) = payload.get("executionRequest") {
        let submitted = submitted.as_object().ok_or_else(|| {
            AppIpcError::new("bad_request", "executionRequest must be an object")
        })?;
        // Local App IPC may supply the current task credentials for a model
        // action. Identity and routing context remain owned by the task link.
        for (field, target) in [
            ("auth_token", &mut request.auth_token),
            ("runtime_auth_token", &mut request.runtime_auth_token),
            ("skill_identity_token", &mut request.skill_identity_token),
            ("backend_url", &mut request.backend_url),
        ] {
            overlay_model_action_string(submitted, field, target)?;
        }
    }
    if let Some(model_config) = payload.get("modelConfig") {
        if !model_config.is_object() || model_config.as_object().is_some_and(Map::is_empty) {
            return Err(AppIpcError::new(
                "bad_request",
                "modelConfig must be a non-empty object",
            ));
        }
        // The stored profile intentionally has no credentials or default headers.
        // Model-consuming actions receive a freshly materialized configuration.
        request.model_config = model_config.clone();
    }
    Ok(request)
}

fn overlay_model_action_string(
    submitted: &Map<String, Value>,
    field: &str,
    target: &mut Option<String>,
) -> Result<(), AppIpcError> {
    match submitted.get(field) {
        None => Ok(()),
        Some(Value::Null) => {
            *target = None;
            Ok(())
        }
        Some(Value::String(value)) => {
            *target = (!value.trim().is_empty()).then(|| value.clone());
            Ok(())
        }
        Some(_) => Err(AppIpcError::new(
            "bad_request",
            format!("executionRequest.{field} must be a string or null"),
        )),
    }
}

#[cfg(test)]
mod model_action_tests {
    use super::*;

    #[test]
    fn model_action_uses_submitted_credentials_without_changing_link_identity() {
        let link = RuntimeTaskLink {
            local_task_id: "task-1".to_owned(),
            workspace_path: "/tmp/project".to_owned(),
            title: "Compaction test".to_owned(),
            runtime_handle: json!({
                "origin": {"type": "ordinary", "cloudProjectId": "project-1"},
                "cloudProjectId": "project-1",
                "executionRequest": {
                    "user_name": "canonical-user",
                    "bot": [{"shell_type": "Codex", "name": "canonical-bot"}],
                    "system_prompt": "canonical system prompt",
                    "model_config": {"model": "stored"}
                }
            }),
            project_plugin_ids: vec!["plugin-1".to_owned()],
            ..RuntimeTaskLink::default()
        };
        let request = runtime_model_request(
            &link,
            &json!({
                "executionRequest": {
                    "auth_token": "current-task-token",
                    "runtime_auth_token": "current-runtime-token",
                    "skill_identity_token": "current-skill-token",
                    "backend_url": "http://127.0.0.1:8000/api",
                    "user_name": "untrusted-user",
                    "team_id": 999,
                    "bot": [{"shell_type": "ClaudeCode", "name": "untrusted-bot"}],
                    "system_prompt": "untrusted system prompt",
                    "origin": {"type": "connection_work", "userId": 999},
                    "history": [{"role": "user"}]
                },
                "modelConfig": {"model": "fresh"}
            }),
        )
        .unwrap();

        assert_eq!(request.task_id, "task-1");
        assert_eq!(request.subtask_id, "task-1-context-compact");
        assert_eq!(request.project_workspace_path.as_deref(), Some("/tmp/project"));
        assert_eq!(request.prompt, json!("Compaction test"));
        assert!(request.history.is_empty());
        assert!(!request.new_session);
        assert_eq!(request.user_name.as_deref(), Some("canonical-user"));
        assert_eq!(
            request.bot,
            json!([{"shell_type": "Codex", "name": "canonical-bot"}])
        );
        assert_eq!(request.system_prompt, "canonical system prompt");
        assert_eq!(request.extra["origin"]["type"], json!("ordinary"));
        assert_eq!(request.auth_token.as_deref(), Some("current-task-token"));
        assert_eq!(
            request.runtime_auth_token.as_deref(),
            Some("current-runtime-token")
        );
        assert_eq!(
            request.skill_identity_token.as_deref(),
            Some("current-skill-token")
        );
        assert_eq!(
            request.backend_url.as_deref(),
            Some("http://127.0.0.1:8000/api")
        );
        assert_eq!(request.model_config, json!({"model": "fresh"}));
        assert_eq!(request.extra["project_plugin_ids"], json!(["plugin-1"]));
    }
}
