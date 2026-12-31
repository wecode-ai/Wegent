fn runtime_session_id_from_link(link: &RuntimeTaskLink) -> Option<String> {
    link.thread_id
        .clone()
        .or_else(|| runtime_session_id_from_handle(&link.runtime_handle))
}
fn codex_thread_id_from_link(link: &RuntimeTaskLink) -> Option<String> {
    is_codex_runtime(&link.runtime)
        .then(|| runtime_session_id_from_link(link))
        .flatten()
        .filter(|thread_id| is_codex_thread_id(thread_id))
}

fn is_codex_thread_id(thread_id: &str) -> bool {
    let thread_id = thread_id.strip_prefix("urn:uuid:").unwrap_or(thread_id);
    thread_id.len() == 36
        && thread_id
            .chars()
            .enumerate()
            .all(|(index, character)| match index {
                8 | 13 | 18 | 23 => character == '-',
                _ => character.is_ascii_hexdigit(),
            })
}

fn runtime_thread_path_from_link(link: &RuntimeTaskLink) -> Option<String> {
    string_field(&link.runtime_handle, "threadPath")
        .or_else(|| string_field(&link.runtime_handle, "thread_path"))
        .or_else(|| string_field(&link.runtime_handle, "path"))
        .filter(|path| !path.trim().is_empty())
}

fn archived_link_from_payload_item(
    item: &Value,
    local_task_id: String,
    thread_id: Option<String>,
) -> RuntimeTaskLink {
    let workspace_path = workspace_path(item).unwrap_or_default();
    let title = string_field(item, "title").unwrap_or_else(|| local_task_id.clone());
    let mut link = RuntimeTaskLink::new_pending(local_task_id.clone(), workspace_path, title);
    link.thread_id = thread_id;
    if let Some(runtime_handle) = item
        .get("runtimeHandle")
        .or_else(|| item.get("runtime_handle"))
        .cloned()
    {
        link.runtime_handle = runtime_handle;
    }
    link.status = "archived".to_owned();
    link.running = false;
    link.continuable = false;
    link
}

fn runtime_session_id_from_payload(payload: &Value) -> Option<String> {
    let address = payload.get("address");
    string_field(payload, "threadId")
        .or_else(|| string_field(payload, "thread_id"))
        .or_else(|| address.and_then(|address| string_field(address, "threadId")))
        .or_else(|| address.and_then(|address| string_field(address, "thread_id")))
        .or_else(|| {
            payload
                .get("runtimeHandle")
                .or_else(|| payload.get("runtime_handle"))
                .and_then(runtime_session_id_from_handle)
        })
        .or_else(|| {
            address.and_then(|address| {
                address
                    .get("runtimeHandle")
                    .or_else(|| address.get("runtime_handle"))
                    .and_then(runtime_session_id_from_handle)
            })
        })
        .or_else(|| string_field(payload, "providerSessionId"))
        .or_else(|| string_field(payload, "provider_session_id"))
        .or_else(|| address.and_then(|address| string_field(address, "providerSessionId")))
        .or_else(|| address.and_then(|address| string_field(address, "provider_session_id")))
}

fn initial_thread_goal_from_payload(payload: &Value) -> Option<Value> {
    payload
        .get("initialGoal")
        .or_else(|| payload.get("initial_goal"))
        .filter(|goal| goal.is_object())
        .cloned()
}

fn side_source_address(payload: &Value) -> Option<&Value> {
    payload
        .get("sideSource")
        .or_else(|| payload.get("side_source"))
}

fn acp_side_source_address(payload: &Value) -> Option<&Value> {
    side_source_address(payload).filter(|address| {
        address["runtime"] == "acp" || runtime_session_id_from_payload(address).is_none()
    })
}

fn side_source_thread(payload: &Value) -> Result<Option<SideSourceThread>, AppIpcError> {
    let Some(source) = side_source_address(payload) else {
        return Ok(None);
    };
    let handle = source
        .get("runtimeHandle")
        .or_else(|| source.get("runtime_handle"));
    let thread_id = string_field(source, "threadId")
        .or_else(|| string_field(source, "thread_id"))
        .or_else(|| handle.and_then(runtime_session_id_from_handle))
        .filter(|thread_id| !thread_id.trim().is_empty())
        .ok_or_else(|| AppIpcError::new("bad_request", "sideSource threadId is required"))?;
    let thread_path = string_field(source, "threadPath")
        .or_else(|| string_field(source, "thread_path"))
        .or_else(|| string_field(source, "path"))
        .or_else(|| {
            handle.and_then(|handle| {
                string_field(handle, "threadPath")
                    .or_else(|| string_field(handle, "thread_path"))
                    .or_else(|| string_field(handle, "path"))
            })
        })
        .filter(|path| !path.trim().is_empty());
    let workspace_path = string_field(source, "workspacePath")
        .or_else(|| string_field(source, "workspace_path"))
        .filter(|path| !path.trim().is_empty())
        .ok_or_else(|| AppIpcError::new("bad_request", "sideSource workspacePath is required"))?;
    Ok(Some(SideSourceThread {
        thread_id,
        thread_path,
        workspace_path,
    }))
}

fn runtime_session_id_from_handle(handle: &Value) -> Option<String> {
    string_field(handle, "sessionId")
        .or_else(|| string_field(handle, "session_id"))
        .or_else(|| string_field(handle, "threadId"))
        .or_else(|| string_field(handle, "thread_id"))
        .or_else(|| string_field(handle, "conversationId"))
        .or_else(|| string_field(handle, "conversation_id"))
}

fn runtime_has_provider_transcript_reader(runtime: &str) -> bool {
    runtime.trim().eq_ignore_ascii_case("codex")
}

pub(super) fn has_provider_history_evidence(link: &RuntimeTaskLink) -> bool {
    if link.thread_id.as_deref().is_some_and(|thread_id| {
        link.runtime_handle[crate::runtime_work::runtime_handle_messages::PROVIDER_HISTORY_THREAD_ID]
            == thread_id
    }) {
        return true;
    }
    [
        ("completedTranscriptThreadId", "completedTranscriptMessages"),
        ("transcriptSnapshotThreadId", "transcriptSnapshotMessages"),
    ]
    .iter()
    .any(|(thread_key, messages_key)| {
        link.thread_id.as_deref().is_some_and(|thread_id| {
            link.runtime_handle[*thread_key] == thread_id
                && link.runtime_handle[*messages_key]
                    .as_array()
                    .is_some_and(|messages| !messages.is_empty())
        })
    }) || link
        .runtime_handle
        .get("turnIdsBySubtask")
        .or_else(|| link.runtime_handle.get("turn_ids_by_subtask"))
        .and_then(Value::as_object)
        .is_some_and(|turns| {
            turns.values().any(|turn_id| {
                turn_id
                    .as_str()
                    .is_some_and(|turn_id| !turn_id.trim().is_empty())
            })
        })
}

fn provider_transcript_is_unmaterialized(link: &RuntimeTaskLink) -> bool {
    if !runtime_has_provider_transcript_reader(&link.runtime) || has_provider_history_evidence(link)
    {
        return false;
    }
    if string_field(&link.runtime_handle, "lastTurnId")
        .or_else(|| string_field(&link.runtime_handle, "last_turn_id"))
        .is_some()
    {
        return false;
    }

    let presentations = link.runtime_handle["userMessagePresentations"].as_array();
    presentations.is_some_and(|presentations| {
        presentations.iter().any(Value::is_object)
            && presentations
                .iter()
                .filter(|value| value.is_object())
                .all(|presentation| {
                    string_field(presentation, "turnId")
                        .or_else(|| string_field(presentation, "turn_id"))
                        .is_none()
                })
    })
}

fn source_parent_json(source: &super::fork_transfer::SourceTaskIdentity) -> Value {
    let mut parent = Map::new();
    if let Some(device_id) = &source.device_id {
        parent.insert("deviceId".to_owned(), Value::String(device_id.clone()));
    }
    if let Some(workspace_path) = &source.workspace_path {
        parent.insert(
            "workspacePath".to_owned(),
            Value::String(workspace_path.clone()),
        );
    }
    parent.insert(
        "taskId".to_owned(),
        Value::String(source.local_task_id.clone()),
    );
    if let Some(thread_id) = &source.thread_id {
        parent.insert("threadId".to_owned(), Value::String(thread_id.clone()));
    }
    if let Some(runtime) = &source.runtime {
        parent.insert("runtime".to_owned(), Value::String(runtime.clone()));
    }
    Value::Object(parent)
}

fn fork_error_response(code: &str, error: String) -> Value {
    json!({
        "success": false,
        "error": error,
        "code": code,
    })
}

fn ensure_claude_execution_identity(local_task_id: &str, request: &mut ExecutionRequest) {
    if request.bot.is_null() || request.bot.as_array().is_some_and(Vec::is_empty) {
        request.bot = json!([{"id":0,"shell_type":"ClaudeCode"}]);
    }
    if request.task_id.trim().is_empty() {
        request.task_id = local_task_id.to_owned();
    }
    if request.subtask_id.trim().is_empty() {
        request.subtask_id = uuid::Uuid::new_v4().to_string();
    }
}

enum ClaudeContinuation {
    Send,
    Edit,
}

fn restore_claude_launch_settings(
    request: &mut ExecutionRequest,
    link: &RuntimeTaskLink,
    action: ClaudeContinuation,
) -> Result<(), AppIpcError> {
    for (key, saved) in [
        ("runtime_executable_path", "runtimeExecutablePath"),
        ("claude_permission_mode", "claudePermissionMode"),
    ] {
        // An edit forks the saved session. It cannot select a different local
        // binary or permission mode through the replacement message.
        if matches!(action, ClaudeContinuation::Edit) {
            request.extra.remove(key);
            request.extra.remove(saved);
        } else if request.extra.contains_key(key) {
            continue;
        }
        let Some(raw) = link.runtime_handle.get(saved) else {
            continue;
        };
        let value = raw
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .filter(|value| {
                key != "claude_permission_mode"
                    || crate::runtime_work::store::HandoffTaskMetadataPatch::valid_claude_mode(
                        value,
                    )
            })
            .ok_or_else(|| {
                AppIpcError::new(
                    "invalid_claude_settings",
                    "Invalid saved Claude launch settings",
                )
            })?;
        request.extra.insert(key.to_owned(), Value::from(value));
    }
    Ok(())
}
