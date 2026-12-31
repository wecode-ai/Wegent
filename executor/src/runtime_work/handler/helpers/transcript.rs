fn cached_transcript_response(
    link: &RuntimeTaskLink,
    shell_revisions: Vec<String>,
    mut messages: Vec<Value>,
    running: bool,
    limit: Option<usize>,
    before_cursor: Option<&str>,
    after_cursor: Option<&str>,
) -> Value {
    normalize_overload_recovery_messages(&mut messages, &link.runtime_handle);
    let mut superseded = superseded_transcript_turn_ids(&link.runtime_handle);
    superseded.extend(shell_revisions);
    retain_visible_transcript_turns(&mut messages, &superseded);
    let turn_navigation = transcript_turn_navigation(&messages);
    let history_unavailable = !running
        && link.runtime == "claude_code"
        && messages.is_empty()
        && link
            .runtime_handle
            .get("userMessagePresentations")
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty());
    let response = transcript_response(TranscriptResponseInput {
        canonical_turns: None,
        local_task_id: link.local_task_id.clone(),
        workspace_path: link.workspace_path.clone(),
        runtime: link.runtime.clone(),
        messages,
        context_usage: None,
        running,
        pagination: if runtime_has_provider_transcript_reader(&link.runtime) {
            let (before_cursor, after_cursor) =
                transcript_snapshot_pagination(link).unwrap_or((None, None));
            TranscriptPagination::Opaque {
                before_cursor,
                after_cursor,
            }
        } else {
            transcript_pagination(
                &link.runtime,
                limit,
                before_cursor.map(ToOwned::to_owned),
                after_cursor.map(ToOwned::to_owned),
            )
        },
        full_content: false,
        conversation_context_only: false,
        turn_item_source: TranscriptTurnItemSource::CachedMessages,
        turn_navigation,
    });
    finalize_cached_transcript(response, link, running, history_unavailable, superseded)
}

fn finalize_cached_transcript(
    mut response: Value,
    link: &RuntimeTaskLink,
    running: bool,
    history_unavailable: bool,
    superseded: HashSet<String>,
) -> Value {
    // Native positions restart in each provider session. Cached pages already carry
    // stable task-wide indexes, including when a turn straddles the page boundary.
    if link.handoff_count > 0 {
        for turn in response["turns"].as_array_mut().into_iter().flatten() {
            if let Some(index) = turn["messageIndex"].as_u64() {
                turn["position"] = json!(index);
            }
        }
    }
    response["historyUnavailable"] = Value::Bool(history_unavailable);
    // Non-provider runtimes own their complete message text locally. Paging
    // limits message count, not text completeness. Native caches are not proof.
    if !runtime_has_provider_transcript_reader(&link.runtime) && !link.ephemeral {
        response["fullItemContent"] = json!(true);
    }
    response["threadId"] = json!(link.thread_id);
    response["supersededTurnIds"] = json!(superseded);
    // A stored user message is complete before the runtime has answered it.
    // A terminal assistant message owns the turn status as soon as it exists.
    if running
        && response["hasMoreAfter"] == false
        && (link.runtime == "claude_code" || link.has_platform_history())
    {
        let opening = response["messages"]
            .as_array()
            .and_then(|messages| messages.last())
            .filter(|message| message["role"] == "user")
            .and_then(|message| string_field(message, "turnId"));
        if let Some(turn) = opening.and_then(|id| {
            response["turns"]
                .as_array_mut()?
                .last_mut()
                .filter(|turn| turn["id"] == id)
        }) {
            turn["status"] = json!("running");
            turn["runtimeStatus"] = json!("running");
        }
    }
    if link.runtime == "claude_code" && link.status == "interrupted" && !running {
        if let Some(turn) = response
            .get_mut("turns")
            .and_then(Value::as_array_mut)
            .and_then(|turns| turns.last_mut())
        {
            turn["status"] = json!("failed");
            turn["runtimeStatus"] = json!("failed");
            turn["error"] = json!("Execution was interrupted before its outcome was recorded");
        }
    }
    response
}

fn overload_recovery_turn_ids(runtime_handle: &Value) -> std::collections::HashSet<&str> {
    runtime_handle
        .get("overloadRecoveryTurnIds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}

fn normalize_overload_recovery_thread(thread: &mut Value, runtime_handle: &Value) {
    normalize_recovered_turns(thread,&overload_recovery_turn_ids(runtime_handle));
}

fn normalize_recovered_turns(thread: &mut Value, ids: &HashSet<&str>) {
    if let Some(turns) = thread.get_mut("turns").and_then(Value::as_array_mut) {
        for turn in turns {
            if turn
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| ids.contains(id))
            {
                turn["status"] = json!("completed");
                turn.as_object_mut()
                    .expect("turn is an object")
                    .remove("error");
            }
        }
    }
}

fn normalize_overload_recovery_messages(messages: &mut [Value], runtime_handle: &Value) {
    let ids = overload_recovery_turn_ids(runtime_handle);
    for message in messages {
        if message
            .get("turnId")
            .and_then(Value::as_str)
            .is_some_and(|id| ids.contains(id))
        {
            let object = message
                .as_object_mut()
                .expect("transcript message is an object");
            object.insert("status".to_owned(), json!("done"));
            object.insert("runtimeStatus".to_owned(), json!("completed"));
            object.remove("error");
            object.remove("errorType");
        }
    }
}

pub(super) fn remove_superseded_transcript_turns(
    messages: &mut Vec<Value>,
    runtime_handle: &Value,
) {
    retain_visible_transcript_turns(messages, &superseded_transcript_turn_ids(runtime_handle));
}

fn retain_visible_transcript_turns(messages: &mut Vec<Value>, superseded: &HashSet<String>) {
    if !superseded.is_empty() {
        messages.retain(|message| {
            transcript_message_turn_id(message).is_none_or(|turn| !superseded.contains(&turn))
        });
    }
}

fn superseded_transcript_turn_ids(runtime_handle: &Value) -> HashSet<String> {
    runtime_handle
        .get("supersededTranscriptTurnIds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|turn_id| !turn_id.is_empty())
        .map(str::to_owned)
        .collect()
}

fn merge_latest_completed_transcript_messages(
    messages: &mut Vec<Value>,
    link: &RuntimeTaskLink,
    before_cursor: Option<&str>,
    after_cursor: Option<&str>,
) {
    if before_cursor.is_some() || after_cursor.is_some() {
        return;
    }
    for completed in completed_transcript_messages(link) {
        let message_id = string_field(&completed, "id");
        if let Some(existing) = messages
            .iter_mut()
            .find(|message| message_id.is_some() && string_field(message, "id") == message_id)
        {
            merge_completed_transcript_message(existing, completed);
        } else {
            messages.push(completed);
        }
    }
}

#[derive(Clone, Copy)]
enum TranscriptTurnItemSource {
    CodexItems,
    CachedMessages,
}

struct TranscriptResponseInput {
    local_task_id: String,
    workspace_path: String,
    runtime: String,
    messages: Vec<Value>,
    canonical_turns: Option<Vec<Value>>,
    context_usage: Option<Value>,
    running: bool,
    pagination: TranscriptPagination,
    full_content: bool,
    conversation_context_only: bool,
    turn_item_source: TranscriptTurnItemSource,
    turn_navigation: Vec<Value>,
}

enum TranscriptPagination {
    Page(crate::runtime_work::transcript_page::TranscriptPage),
    Offset {
        limit: Option<usize>,
        before_cursor: Option<String>,
        after_cursor: Option<String>,
    },
    Opaque {
        before_cursor: Option<String>,
        after_cursor: Option<String>,
    },
}

struct ResolvedTranscriptPagination {
    messages: Vec<Value>,
    range_start: Option<usize>,
    range_end: Option<usize>,
    has_more_before: bool,
    before_cursor: Option<String>,
    has_more_after: bool,
    after_cursor: Option<String>,
}

impl From<crate::runtime_work::transcript_page::TranscriptPage> for ResolvedTranscriptPagination {
    fn from(page: crate::runtime_work::transcript_page::TranscriptPage) -> Self {
        Self {
            messages: page.messages,
            range_start: Some(page.range_start),
            range_end: Some(page.range_end),
            has_more_before: page.has_more_before,
            before_cursor: page.before_cursor,
            has_more_after: page.has_more_after,
            after_cursor: page.after_cursor,
        }
    }
}

fn transcript_pagination(
    runtime: &str,
    limit: Option<usize>,
    before_cursor: Option<String>,
    after_cursor: Option<String>,
) -> TranscriptPagination {
    if runtime_has_provider_transcript_reader(runtime) {
        return TranscriptPagination::Opaque {
            before_cursor: None,
            after_cursor: None,
        };
    }
    TranscriptPagination::Offset {
        limit,
        before_cursor,
        after_cursor,
    }
}

fn transcript_response(input: TranscriptResponseInput) -> Value {
    let TranscriptResponseInput {
        local_task_id,
        workspace_path,
        runtime,
        mut messages,
        canonical_turns,
        context_usage,
        running,
        pagination,
        full_content,
        conversation_context_only,
        turn_item_source,
        turn_navigation,
    } = input;
    let turn_item_source = if conversation_context_only {
        project_conversation_context_messages(&mut messages);
        TranscriptTurnItemSource::CachedMessages
    } else {
        turn_item_source
    };
    let ResolvedTranscriptPagination {
        messages,
        range_start,
        range_end,
        has_more_before,
        before_cursor,
        has_more_after,
        after_cursor,
    } = match pagination {
        TranscriptPagination::Offset {
            limit,
            before_cursor,
            after_cursor,
        } => {
            let page = transcript_page(
                messages,
                limit,
                before_cursor.as_deref(),
                after_cursor.as_deref(),
            );
            page.into()
        }
        TranscriptPagination::Page(page) => page.into(),
        TranscriptPagination::Opaque {
            before_cursor,
            after_cursor,
        } => {
            let has_more_before = before_cursor.is_some();
            let has_more_after = after_cursor.is_some();
            ResolvedTranscriptPagination {
                messages,
                range_start: None,
                range_end: None,
                has_more_before,
                before_cursor,
                has_more_after,
                after_cursor,
            }
        }
    };
    let turns = if conversation_context_only {
        transcript_canonical_turns(&messages, turn_item_source)
    } else {
        canonical_turns.unwrap_or_else(|| transcript_canonical_turns(&messages, turn_item_source))
    };
    let mut response = json!({
        "success": true,
        "taskId": local_task_id,
        "workspacePath": workspace_path,
        "runtime": runtime,
        "running": running,
        "fullContent": full_content,
        "contextUsage": context_usage.unwrap_or(Value::Null),
        "rangeStart": range_start,
        "rangeEnd": range_end,
        "hasMoreBefore": has_more_before,
        "beforeCursor": before_cursor
            .map(Value::String)
            .unwrap_or(Value::Null),
        "hasMoreAfter": has_more_after,
        "afterCursor": after_cursor
            .map(Value::String)
            .unwrap_or(Value::Null),
    });
    response["turnNavigation"] = Value::Array(turn_navigation);
    response["messages"] = Value::Array(messages);
    response["turns"] = Value::Array(turns);
    response
}

fn transcript_message_turn_id(message: &Value) -> Option<String> {
    string_field(message, "turnId")
        .or_else(|| string_field(message, "turn_id"))
        .or_else(|| string_field(message, "subtaskId"))
        .or_else(|| string_field(message, "subtask_id"))
}

fn preparation_failure_message(link: &RuntimeTaskLink) -> Option<Value> {
    if link.status != "failed" || link.running {
        return None;
    }
    let diagnostic = &link.runtime_handle["startupFailure"];
    let subtask_id = string_field(diagnostic, "subtaskId")?;
    let created_at = timestamp_ms_field(diagnostic, "createdAt")?;
    let failed_at = timestamp_ms_field(diagnostic, "failedAt")?;
    let message = string_field(diagnostic, "message")?;
    let failure_info = diagnostic.get("errorInfo")?.clone();
    Some(json!({
        "id": format!("{}:assistant:{subtask_id}", link.local_task_id),
        "role": "assistant",
        "content": "",
        "status": "failed",
        "error": message,
        "errorType": "response.failed",
        "errorCode": failure_info["code"],
        "errorInfo": failure_info,
        "subtaskId": subtask_id,
        "createdAt": created_at,
        "completedAt": failed_at,
    }))
}

// The current preparation diagnostic is a DTO overlay; native history remains authoritative.
fn append_preparation_failure(response: &mut Value, link: &RuntimeTaskLink) {
    if response["hasMoreAfter"] == true
        || response["threadId"].as_str() != link.thread_id.as_deref()
    {
        return;
    }
    let Some(message) = preparation_failure_message(link) else {
        return;
    };
    let turn_id = transcript_message_turn_id(&message).unwrap();
    if response["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|turn| {
            turn["id"] == turn_id
                && turn["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|item| item["type"] != "user_message" && item["type"] != "userMessage")
        })
    {
        return;
    }
    let Some(messages) = response["messages"].as_array_mut() else {
        return;
    };
    if messages.iter().any(|existing| {
        existing["role"] == "assistant"
            && transcript_message_turn_id(existing).as_deref() == Some(&turn_id)
    }) {
        return;
    }
    messages.push(message.clone());
    let Some(diagnostic_turn) =
        transcript_canonical_turns(&[message], TranscriptTurnItemSource::CachedMessages).pop()
    else {
        return;
    };
    let Some(turns) = response["turns"].as_array_mut() else {
        return;
    };
    merge_preparation_failure_turn(turns, &turn_id, diagnostic_turn);
}

fn merge_preparation_failure_turn(turns: &mut Vec<Value>, turn_id: &str, mut diagnostic: Value) {
    if let Some(turn) = turns.iter_mut().find(|turn| turn["id"] == turn_id) {
        if let Some(items) = turn["items"].as_array() {
            let mut merged = items.clone();
            merged.extend(
                diagnostic["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .cloned(),
            );
            diagnostic["items"] = Value::Array(merged);
        }
        if diagnostic.get("messageIndex").is_some_and(Value::is_null) {
            if let Some(existing_index) = turn.get("messageIndex").filter(|value| !value.is_null())
            {
                diagnostic["messageIndex"] = existing_index.clone();
            }
        }
        if let (Some(turn), Some(diagnostic)) = (turn.as_object_mut(), diagnostic.as_object()) {
            turn.extend(diagnostic.clone());
        }
    } else {
        turns.push(diagnostic);
    }
}

fn frozen_handoff_turns(messages: &[Value]) -> Vec<Value> {
    let mut turns = transcript_canonical_turns(messages, TranscriptTurnItemSource::CachedMessages);
    for turn in &mut turns {
        // All frozen rows precede the active native timeline, even on older pages.
        turn["sessionOffset"] = json!(-1);
        turn["position"] = turn["messageIndex"].clone();
    }
    turns
}

fn transcript_canonical_turns(
    messages: &[Value],
    item_source: TranscriptTurnItemSource,
) -> Vec<Value> {
    let mut turns: Vec<Value> = Vec::new();
    let mut turn_indexes = std::collections::HashMap::<String, usize>::new();

    for message in messages {
        let message_index = message
            .get("messageIndex")
            .or_else(|| message.get("message_index"))
            .and_then(Value::as_u64);
        let Some(turn_id) = transcript_message_turn_id(message) else {
            continue;
        };
        let turn_index = if let Some(index) = turn_indexes.get(&turn_id).copied() {
            index
        } else {
            let index = turns.len();
            turns.push(json!({
                "id": turn_id,
                "items": [],
                "messageIndex": message_index,
                "status": "done",
            }));
            turn_indexes.insert(turn_id.clone(), index);
            index
        };
        let Some(turn) = turns.get_mut(turn_index).and_then(Value::as_object_mut) else {
            continue;
        };
        if let Some(message_index) = message_index {
            let earliest_index = turn
                .get("messageIndex")
                .and_then(Value::as_u64)
                .map_or(message_index, |current| current.min(message_index));
            turn.insert("messageIndex".to_owned(), json!(earliest_index));
        }
        for key in [
            "status",
            "completedAt",
            "error",
            "errorType",
            "errorInfo",
            "stoppedNotice",
            "fileChanges",
            "references",
            "memoryCitations",
            "source",
        ] {
            if let Some(value) = message.get(key) {
                turn.insert(key.to_owned(), value.clone());
            }
        }
        if let Some(code) = message.get("errorCode") {
            turn.insert("errorType".to_owned(), code.clone());
        }
        // Status aliases must describe the same message, not an earlier user item.
        if let Some(status) = message
            .get("runtimeStatus")
            .filter(|value| !value.is_null())
            .or_else(|| message.get("status"))
        {
            turn.insert("runtimeStatus".to_owned(), status.clone());
        }
        let Some(items) = turn.get_mut("items").and_then(Value::as_array_mut) else {
            continue;
        };
        let role = string_field(message, "role").unwrap_or_default();
        if role.eq_ignore_ascii_case("user") {
            let Some(item_id) = string_field(message, "clientUserMessageId")
                .or_else(|| string_field(message, "client_user_message_id"))
                .or_else(|| string_field(message, "id"))
            else {
                continue;
            };
            items.push(json!({
                "id": item_id,
                "type": "user_message",
                "message": message,
                "position": message.get("position"),
            }));
            continue;
        }
        if !role.eq_ignore_ascii_case("assistant") {
            continue;
        }

        // Cached provider messages retain the same item identities and order as live events.
        if let Some(runtime_items) = message.get("runtimeItems").and_then(Value::as_array) {
            items.extend(runtime_items.iter().cloned());
        } else if matches!(item_source, TranscriptTurnItemSource::CachedMessages) {
            append_runtime_message_items(items, message);
        }
    }

    for turn in &mut turns {
        if let Some(position) = turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| item["position"].as_u64())
            .min()
        {
            turn["position"] = json!(position);
        }
    }
    turns
}

fn append_runtime_message_items(items: &mut Vec<Value>, message: &Value) {
    if let (Some(item_id), Some(content)) = (
        string_field(message, "assistantItemId").or_else(|| string_field(message, "id")),
        // Provisional Claude text is matched against the cached body byte for byte.
        crate::runtime_work::util::raw_string_field_ref(message, "content")
            .filter(|body| !body.trim().is_empty()),
    ) {
        let mut item = json!({
            "id": item_id,
            "type": "assistant_text",
            "content": content,
        });
        if let Some(created_at) = message
            .get("createdAt")
            .or_else(|| message.get("created_at"))
        {
            item["createdAt"] = created_at.clone();
        }
        items.push(item);
    }

    let Some(blocks) = message.get("blocks").and_then(Value::as_array) else {
        return;
    };
    let mut ordered_blocks = blocks.iter().enumerate().collect::<Vec<_>>();
    ordered_blocks.sort_by_key(|(index, block)| {
        (
            timestamp_ms_field(block, "createdAt").unwrap_or(i64::MAX),
            *index,
        )
    });
    for (_, block) in ordered_blocks {
        let Some(block_id) = string_field(block, "id") else {
            continue;
        };
        items.push(json!({
            "id": block_id,
            "type": "block",
            "block": block,
        }));
    }
}

fn transcript_context_usage(thread: &Value) -> Option<Value> {
    rollout_context_usage(thread)
}

fn transcript_turn_navigation(messages: &[Value]) -> Vec<Value> {
    transcript_turn_navigation_rows(
        messages
            .iter()
            .enumerate()
            .filter_map(|(i, row)| transcript_navigation_row(i, row, None)),
    )
}

enum TranscriptNavigationRow<'a> {
    Prompt(usize, &'a Value, &'a str),
    Reply(&'a str),
}

fn transcript_navigation_row<'a>(
    index: usize,
    message: &'a Value,
    restored: Option<&'a str>,
) -> Option<TranscriptNavigationRow<'a>> {
    if message["suppressedUserMessage"] == true {
        return None;
    }
    let role = message["role"].as_str()?.trim();
    let content = restored
        .or_else(|| message["content"].as_str())
        .unwrap_or_default();
    if role.eq_ignore_ascii_case("user") {
        Some(TranscriptNavigationRow::Prompt(index, message, content))
    } else if role.eq_ignore_ascii_case("assistant") {
        Some(TranscriptNavigationRow::Reply(content))
    } else {
        None
    }
}

fn transcript_turn_navigation_rows<'a>(
    messages: impl Iterator<Item = TranscriptNavigationRow<'a>>,
) -> Vec<Value> {
    let mut turns: Vec<Value> = Vec::new();
    let mut pending = 0;
    for row in messages {
        match row {
            TranscriptNavigationRow::Prompt(index, message, content) => turns.push(json!({
                "id": transcript_navigation_message_id(message, index),
                "turnIndex": turns.len(),
                "messageIndex": index,
                "promptPreview": transcript_user_preview(content),
                "responsePreview": "",
                "cursor": format!("offset:{index}"),
            })),
            TranscriptNavigationRow::Reply(content) if pending < turns.len() => {
                let response = truncate_navigation_preview(content);
                for turn in &mut turns[pending..] {
                    turn["responsePreview"] = Value::String(response.clone());
                }
                pending = turns.len();
            }
            TranscriptNavigationRow::Reply(_) => {}
        }
    }
    turns
}

fn transcript_navigation_from_codex_turns(navigation: CodexTranscriptNavigation) -> Vec<Value> {
    if !navigation.complete {
        return Vec::new();
    }
    navigation
        .turns
        .into_iter()
        .enumerate()
        .map(|(turn_index, entry)| {
            json!({
                "id": entry.turn_id,
                "turnId": entry.turn_id,
                "userMessageId": entry.user_message_id,
                "turnIndex": turn_index,
                "messageIndex": turn_index,
                "promptPreview": truncate_navigation_preview(&entry.prompt_preview),
                "responsePreview": truncate_navigation_preview(&entry.response_preview),
                "cursor": entry.cursor,
            })
        })
        .collect()
}

fn transcript_navigation_response(
    local_task_id: String,
    workspace_path: String,
    turn_navigation: Vec<Value>,
) -> Value {
    transcript_response(TranscriptResponseInput {
        canonical_turns: None,
        local_task_id,
        workspace_path,
        runtime: "codex".to_owned(),
        messages: Vec::new(),
        context_usage: None,
        running: false,
        pagination: TranscriptPagination::Opaque {
            before_cursor: None,
            after_cursor: None,
        },
        full_content: false,
        conversation_context_only: false,
        turn_item_source: TranscriptTurnItemSource::CodexItems,
        turn_navigation,
    })
}

/// Keep the history needed to discover questions and match their replies.
fn project_interaction_history(response: &mut Value) {
    fn interaction(block: &Value) -> bool {
        block["render_payload"]["kind"] == "request_user_input"
            || block["renderPayload"]["kind"] == "request_user_input"
    }

    fn keep_item(item: &Value) -> bool {
        item["type"] == "user_message" || interaction(&item["block"])
    }

    if let Some(messages) = response.get_mut("messages").and_then(Value::as_array_mut) {
        messages.retain_mut(|message| {
            let Some(object) = message.as_object_mut() else {
                return false;
            };
            object.remove("fileChanges");
            let keep_items = object
                .get_mut("runtimeItems")
                .and_then(Value::as_array_mut)
                .is_some_and(|items| {
                    items.retain(keep_item);
                    !items.is_empty()
                });
            if object.get("role").and_then(Value::as_str) == Some("user") {
                return true;
            }
            let keep_blocks = object
                .get_mut("blocks")
                .and_then(Value::as_array_mut)
                .is_some_and(|blocks| {
                    blocks.retain(interaction);
                    !blocks.is_empty()
                });
            keep_items || keep_blocks
        });
    }
    for field in ["turns", "runtimeTurns"] {
        if let Some(turns) = response.get_mut(field).and_then(Value::as_array_mut) {
            for turn in turns {
                if let Some(object) = turn.as_object_mut() {
                    object.remove("fileChanges");
                }
                if let Some(items) = turn.get_mut("items").and_then(Value::as_array_mut) {
                    items.retain(keep_item);
                }
            }
        }
    }
    if let Some(response) = response.as_object_mut() {
        for field in ["turnNavigation", "contextUsage"] {
            response.remove(field);
        }
    }
}

fn project_conversation_context_messages(messages: &mut Vec<Value>) {
    const KEYS: &[&str] = &[
        "id",
        "clientUserMessageId",
        "role",
        "content",
        "status",
        "runtimeStatus",
        "turnId",
        "subtaskId",
        "createdAt",
        "completedAt",
        "messageIndex",
    ];

    let owner_turns: HashSet<String> = messages
        .iter()
        .filter(|message| {
            message["role"] == "user"
                && message["source"].is_null()
                && message["sourcedUserInput"] != true
        })
        .filter_map(|message| message["turnId"].as_str().map(str::to_owned))
        .collect();
    messages.retain_mut(|message| {
        let Some(object) = message.as_object_mut() else {
            return false;
        };
        let visible_role = object
            .get("role")
            .and_then(Value::as_str)
            .is_some_and(|role| {
                role.eq_ignore_ascii_case("user") || role.eq_ignore_ascii_case("assistant")
            });
        if !visible_role {
            return false;
        }
        let sourced_input = object.get("role").and_then(Value::as_str) == Some("user")
            && (object.get("source").is_some_and(|value| !value.is_null())
                || object.get("sourcedUserInput") == Some(&Value::Bool(true)));
        let reply_item = object
            .get("runtimeItems")
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .rev()
                    .find(|item| item["type"] == "assistant_text")
            })
            .filter(|item| {
                item.get("content") == object.get("content")
                    && item["content"]
                        .as_str()
                        .is_some_and(|v| !v.trim().is_empty())
            })
            .and_then(|item| {
                if let Some(final_id) = item["deduplicatedFinalItemId"].as_str() {
                    return Some((final_id.to_owned(), true));
                }
                Some((
                    item["id"].as_str()?.to_owned(),
                    item["phase"] == "final_answer",
                ))
            });
        object.retain(|key, _| KEYS.contains(&key.as_str()));
        if sourced_input {
            object.insert("sourcedUserInput".into(), json!(true));
        }
        if object
            .get("turnId")
            .and_then(Value::as_str)
            .is_some_and(|turn| owner_turns.contains(turn))
        {
            if let Some((id, explicit_final)) = reply_item {
                if explicit_final
                    && object.get("status").and_then(Value::as_str) == Some("done")
                    && object.get("completedAt").is_some_and(|at| !at.is_null())
                {
                    object.insert("nativeFinalReplyItemId".into(), json!(id));
                }
                object.insert("nativeReplyItemId".into(), json!(id));
            }
        }
        true
    });
}

fn transcript_navigation_message_id(message: &Value, message_index: usize) -> String {
    presentation_client_id(message)
        .map(str::to_owned)
        .or_else(|| string_field(message, "id"))
        .unwrap_or_else(|| format!("message-{message_index}"))
}

pub(super) fn navigation_message(message: &Value) -> Value {
    let mut row = serde_json::Map::new();
    for key in ["id", "role", "turnId", "turn_id", "subtaskId", "subtask_id",
        "clientUserMessageId", "client_user_message_id", "createdAt", "suppressedUserMessage"] {
        if let Some(value) = message.get(key) {
            row.insert(key.into(), value.clone());
        }
    }
    row.insert("content".into(), Value::String(transcript_message_preview(message)));
    Value::Object(row)
}

fn transcript_message_preview(message: &Value) -> String {
    let content = message["content"].as_str().unwrap_or_default();
    if message["role"]
        .as_str()
        .is_some_and(|role| role.trim().eq_ignore_ascii_case("user"))
    {
        transcript_user_preview(content)
    } else {
        truncate_navigation_preview(content)
    }
}

fn transcript_user_preview(content: &str) -> String {
    truncate_navigation_preview(
        crate::runtime_work::transcript::visible_user_request_content(content.trim()),
    )
}

fn truncate_navigation_preview(content: &str) -> String {
    let mut preview = String::new();
    let mut space = false;
    let mut count = 0;
    for ch in content.chars() {
        if ch.is_whitespace() {
            space = !preview.is_empty();
            continue;
        }
        for next in space.then_some(' ').into_iter().chain(std::iter::once(ch)) {
            if count == TRANSCRIPT_NAVIGATION_PREVIEW_CHARS {
                preview.push('…');
                return preview;
            }
            preview.push(next);
            count += 1;
        }
        space = false;
    }
    preview
}

fn transcript_limit(payload: &Value) -> Option<usize> {
    integer_field(payload, "limit")
        .and_then(|value| usize::try_from(value).ok())
        .filter(|value| *value > 0)
}

fn cached_runtime_transcript_messages(link: &RuntimeTaskLink) -> Vec<Value> {
    let messages = cached_messages(link);
    if !runtime_has_provider_transcript_reader(&link.runtime) {
        return messages;
    }
    messages
        .into_iter()
        .filter(|message| {
            !string_field(message, "role")
                .is_some_and(|role| role.eq_ignore_ascii_case("assistant"))
        })
        .collect()
}

fn cached_temporary_transcript_messages(link: &RuntimeTaskLink) -> Vec<Value> {
    let mut messages = transcript_snapshot_messages(link);
    append_unique_transcript_messages(&mut messages, cached_messages(link));
    append_unique_transcript_messages(&mut messages, completed_transcript_messages(link));
    normalize_overload_recovery_messages(&mut messages, &link.runtime_handle);
    remove_superseded_transcript_turns(&mut messages, &link.runtime_handle);
    messages
}

fn attach_legacy_thread_preview(messages: &mut Vec<Value>, thread: &Value, has_older_page: bool) {
    if has_older_page || string_field(thread, "historyMode").as_deref() != Some("legacy") {
        return;
    }
    let Some(preview) = string_field(thread, "preview")
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
    else {
        return;
    };
    let oldest_turn = thread
        .get("turns")
        .and_then(Value::as_array)
        .and_then(|turns| turns.first());
    let turn_id = oldest_turn.and_then(|turn| id_field(turn, "id"));
    let oldest_turn_has_user_message = messages.iter().any(|message| {
        if string_field(message, "role").as_deref() != Some("user") {
            return false;
        }
        match turn_id.as_deref() {
            Some(turn_id) => {
                string_field(message, "turnId")
                    .or_else(|| string_field(message, "turn_id"))
                    .or_else(|| string_field(message, "subtaskId"))
                    .or_else(|| string_field(message, "subtask_id"))
                    .as_deref()
                    == Some(turn_id)
            }
            None => true,
        }
    });
    if oldest_turn_has_user_message {
        return;
    }
    let created_at = oldest_turn
        .and_then(|turn| {
            timestamp_ms_field(turn, "startedAt")
                .or_else(|| timestamp_ms_field(turn, "started_at"))
                .or_else(|| timestamp_ms_field(turn, "createdAt"))
                .or_else(|| timestamp_ms_field(turn, "created_at"))
        })
        .or_else(|| timestamp_ms_field(thread, "createdAt"))
        .unwrap_or_else(now_ms);
    let synthetic_id = turn_id
        .as_deref()
        .map(|turn_id| format!("{turn_id}-legacy-preview"))
        .unwrap_or_else(|| "legacy-thread-preview".to_owned());
    let mut synthetic = json!({
        "id": synthetic_id,
        "role": "user",
        "content": preview,
        "status": "done",
        "createdAt": created_at,
    });
    if let Some(turn_id) = turn_id {
        synthetic["turnId"] = Value::String(turn_id.clone());
        synthetic["subtaskId"] = Value::String(turn_id);
    }
    messages.insert(0, synthetic);
}

fn prepare_initial_user_message(
    local_task_id: &str,
    request: &mut ExecutionRequest,
    payload: &mut Value,
) -> Option<Value> {
    let mut message = cached_user_message(local_task_id, request, payload)?;
    // Server-created tasks must join their pre-native transcript to the native turn
    // using one durable identity, just like tasks created by the composer.
    let client_id = message
        .get("clientUserMessageId")
        .or_else(|| request.extra.get("client_user_message_id"))
        .or_else(|| request.extra.get("clientUserMessageId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| message["id"].as_str().unwrap().to_owned());
    message["clientUserMessageId"] = json!(client_id);
    payload["clientUserMessageId"] = json!(client_id);
    request
        .extra
        .insert("client_user_message_id".to_owned(), json!(client_id));
    Some(message)
}

fn cached_user_message(
    local_task_id: &str,
    request: &ExecutionRequest,
    payload: &Value,
) -> Option<Value> {
    let content = payload
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| payload.get("content").and_then(Value::as_str))
        .unwrap_or_default();
    let created_at = now_ms();
    let attachments = normalized_attachments(payload.get("attachments"), created_at);
    if content.trim().is_empty() && attachments.is_empty() {
        return None;
    }

    let mut message = Map::new();
    message.insert(
        "id".to_owned(),
        Value::String(format!(
            "{local_task_id}:user:{}",
            if !request.subtask_id.trim().is_empty() {
                request.subtask_id.clone()
            } else {
                created_at.to_string()
            }
        )),
    );
    message.insert("role".to_owned(), Value::String("user".to_owned()));
    message.insert("content".to_owned(), Value::String(content.to_owned()));
    message.insert("status".to_owned(), Value::String("done".to_owned()));
    message.insert("createdAt".to_owned(), Value::Number(created_at.into()));
    if let Some(client_user_message_id) = payload
        .get("clientUserMessageId")
        .or_else(|| payload.get("client_user_message_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        message.insert(
            "clientUserMessageId".to_owned(),
            Value::String(client_user_message_id.to_owned()),
        );
    }
    if let Some(source) = payload
        .get("source")
        .filter(|value| value.is_object())
        .cloned()
    {
        message.insert("source".to_owned(), source);
    }
    if !attachments.is_empty() {
        message.insert("attachments".to_owned(), Value::Array(attachments));
    }
    Some(Value::Object(message))
}

fn normalized_attachments(value: Option<&Value>, fallback_created_at: i64) -> Vec<Value> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|attachment| {
            let object = attachment.as_object()?;
            let mut normalized = Map::new();
            if let Some(id) = object.get("id").cloned() {
                normalized.insert("id".to_owned(), id);
            }
            let filename = object
                .get("filename")
                .or_else(|| object.get("original_filename"))
                .and_then(Value::as_str)
                .unwrap_or("attachment");
            let mime_type = object
                .get("mime_type")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("application/octet-stream");
            let file_extension = object
                .get("file_extension")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| filename.rfind('.').map_or("", |index| &filename[index..]));
            normalized.insert("filename".to_owned(), Value::String(filename.to_owned()));
            normalized.insert("mime_type".to_owned(), Value::String(mime_type.to_owned()));
            normalized.insert(
                "file_extension".to_owned(),
                Value::String(file_extension.to_owned()),
            );
            copy_attachment_field(object, &mut normalized, "file_size");
            copy_attachment_field(object, &mut normalized, "subtask_id");
            copy_attachment_field(object, &mut normalized, "text_length");
            copy_attachment_field(object, &mut normalized, "text_preview");
            copy_attachment_field_alias(
                object,
                &mut normalized,
                "local_path",
                &["local_path", "localPath"],
            );
            if let Some(local_path) = normalized
                .get("local_path")
                .and_then(Value::as_str)
                .filter(|path| !path.trim().is_empty())
                .map(|path| Value::String(path.to_owned()))
            {
                normalized.insert("local_preview_url".to_owned(), local_path);
            } else {
                copy_attachment_field_alias(
                    object,
                    &mut normalized,
                    "local_preview_url",
                    &["local_preview_url", "localPreviewUrl"],
                );
            }
            normalized.insert("status".to_owned(), Value::String("ready".to_owned()));
            let created_at = ["created_at", "createdAt"]
                .into_iter()
                .filter_map(|key| object.get(key))
                .find(|value| value.is_i64() || value.as_str().is_some_and(|text| !text.is_empty()))
                .cloned()
                .unwrap_or_else(|| json!(fallback_created_at));
            normalized.insert("created_at".to_owned(), created_at);
            Some(Value::Object(normalized))
        })
        .collect()
}

fn codex_guidance_failure_code(error: &str) -> &'static str {
    let normalized = error.to_ascii_lowercase();
    if normalized.contains("no active turn to steer")
        || (normalized.contains("expected active turn id") && normalized.contains("but found"))
    {
        "no_active_turn"
    } else {
        "guidance_failed"
    }
}

fn active_turn_id_from_steer_mismatch(error: &str) -> Option<String> {
    // Codex app-server 0.146.0 reports this mismatch only in the JSON-RPC
    // message. Prefer structured error data when the protocol exposes it.
    const PREFIX: &str = "expected active turn id `";
    const SEPARATOR: &str = "` but found `";

    error
        .strip_prefix(PREFIX)?
        .split_once(SEPARATOR)?
        .1
        .strip_suffix('`')
        .map(str::to_owned)
        .filter(|turn_id| !turn_id.trim().is_empty())
}

fn copy_attachment_field(source: &Map<String, Value>, target: &mut Map<String, Value>, key: &str) {
    if let Some(value) = source.get(key).cloned() {
        target.insert(key.to_owned(), value);
    }
}

fn copy_attachment_field_alias(
    source: &Map<String, Value>,
    target: &mut Map<String, Value>,
    target_key: &str,
    source_keys: &[&str],
) {
    for source_key in source_keys {
        if let Some(value) = source.get(*source_key).cloned() {
            target.insert(target_key.to_owned(), value);
            return;
        }
    }
}

fn runtime_handle_json(link: &RuntimeTaskLink) -> Value {
    let mut object = link
        .runtime_handle
        .as_object()
        .cloned()
        .unwrap_or_else(Map::new);
    object.remove("collaborationMemberRuntimeProfiles");
    crate::runtime_work::issue_wakeups::export(&mut object);
    object.insert(
        "threadId".to_owned(),
        link.thread_id
            .as_ref()
            .map(|thread_id| Value::String(thread_id.clone()))
            .unwrap_or(Value::Null),
    );
    Value::Object(object)
}

fn merge_completed_transcript_message(existing: &mut Value, mut completed: Value) {
    // Exit snapshots are authoritative; running commands use their live event buffer.
    visit_transcript_blocks_mut(&mut completed, |block, _| {
        if block
            .pointer("/render_payload/kind")
            .and_then(Value::as_str)
            != Some("command_execution")
        {
            return;
        }
        if let Some(native) = existing
            .get("blocks")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|native| {
                native.get("id") == block.get("id")
                    && native
                        .pointer("/render_payload/kind")
                        .and_then(Value::as_str)
                        == Some("command_execution")
                    && matches!(
                        native.get("status").and_then(Value::as_str),
                        Some("done" | "error")
                    )
            })
        {
            if let (Some(block), Some(native)) = (block.as_object_mut(), native.as_object()) {
                block.extend(native.clone());
            }
        }
    });
    *existing = merge_assistant_transcript_message(existing, completed);
}
