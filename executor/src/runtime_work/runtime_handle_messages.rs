// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::{json, Map, Value};

use super::response::RuntimeTaskLink;

pub(crate) const PROVIDER_HISTORY_THREAD_ID: &str = "providerHistoryThreadId";
pub(crate) const COMPLETED_TRANSCRIPT_ASSISTANT_TAIL: &str = "completedTranscriptAssistantTail";
pub(crate) const COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_MESSAGE_ID: &str =
    "completedTranscriptAssistantTailMessageId";
pub(crate) const COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_IS_LATEST: &str =
    "completedTranscriptAssistantTailIsLatest";
const ASSISTANT_TAIL_WINDOW_CHARS: usize = 2400;

pub(crate) fn extract_assistant_message_text(message: &Value) -> Option<&str> {
    if message["role"].as_str() != Some("assistant") {
        return None;
    }
    if let Some(text) = message["content"]
        .as_str()
        .or_else(|| message["text"].as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        return Some(text);
    }
    message["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .find_map(|block| {
            if matches!(block["type"].as_str(), Some("text" | "output_text")) {
                block["content"]
                    .as_str()
                    .or_else(|| block["text"].as_str())
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
            } else {
                None
            }
        })
}

/// O(max_chars) reverse suffix truncation (never scans the whole string).
pub(crate) fn truncate_tail_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if max_chars == 0 || trimmed.is_empty() {
        return String::new();
    }
    match trimmed.char_indices().rev().nth(max_chars - 1) {
        Some((start_idx, _)) => trimmed[start_idx..].to_owned(),
        None => trimmed.to_owned(),
    }
}

pub(crate) fn extract_assistant_tail_from_messages(messages: &[Value]) -> Option<String> {
    for message in messages.iter().rev() {
        if let Some(text) = extract_assistant_message_text(message) {
            return Some(truncate_tail_chars(text, ASSISTANT_TAIL_WINDOW_CHARS));
        }
    }
    None
}

pub(crate) fn cached_messages(link: &RuntimeTaskLink) -> Vec<Value> {
    runtime_handle_messages(&link.runtime_handle, "messages")
}

pub(crate) fn completed_transcript_messages(link: &RuntimeTaskLink) -> Vec<Value> {
    completed_transcript_handle(link)
        .map(|handle| runtime_handle_messages(handle, "completedTranscriptMessages"))
        .unwrap_or_default()
}

fn completed_transcript_handle(link: &RuntimeTaskLink) -> Option<&Value> {
    link.thread_id
        .as_deref()
        .filter(|thread_id| link.runtime_handle["completedTranscriptThreadId"] == *thread_id)
        .map(|_| &link.runtime_handle)
}

const BACKGROUND_TERMINAL_COUNT: &str = "completedTranscriptBackgroundTerminalCount";

#[cfg(test)]
pub(super) fn background_terminal_count(handle: &Value) -> usize {
    handle[BACKGROUND_TERMINAL_COUNT].as_u64().map_or_else(
        || {
            handle["completedTranscriptMessages"]
                .as_array()
                .into_iter()
                .flatten()
                .map(message_background_terminal_count)
                .sum()
        },
        |count| count as usize,
    )
}

#[cfg(test)]
pub(super) fn set_background_terminal_count(handle: &mut Value, count: usize) {
    handle[BACKGROUND_TERMINAL_COUNT] = json!(count);
}

#[cfg(test)]
pub(super) fn message_background_terminal_count(message: &Value) -> usize {
    message["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| is_background_terminal(block))
        .count()
}

#[cfg(test)]
pub(super) fn is_background_terminal(block: &Value) -> bool {
    block["render_payload"]["kind"] == "command_execution"
        && block["render_payload"]["status"] == "inProgress"
        && !matches!(block["status"].as_str(), Some("done" | "error"))
}

pub(crate) fn transcript_snapshot_messages(link: &RuntimeTaskLink) -> Vec<Value> {
    transcript_snapshot_message_refs(link).cloned().collect()
}

pub(crate) fn transcript_snapshot_message_refs(
    link: &RuntimeTaskLink,
) -> impl Iterator<Item = &Value> {
    link.thread_id
        .as_deref()
        .filter(|thread_id| link.runtime_handle["transcriptSnapshotThreadId"] == *thread_id)
        .and_then(|_| link.runtime_handle["transcriptSnapshotMessages"].as_array())
        .into_iter()
        .flatten()
        .filter(|message| message.is_object())
}

pub(crate) fn transcript_snapshot_pagination(
    link: &RuntimeTaskLink,
) -> Option<(Option<String>, Option<String>)> {
    let thread_id = link.thread_id.as_deref()?;
    if link
        .runtime_handle
        .get("transcriptSnapshotThreadId")?
        .as_str()?
        != thread_id
    {
        return None;
    }
    let pagination = link
        .runtime_handle
        .get("transcriptSnapshotPagination")?
        .as_object()?;
    Some((
        pagination
            .get("beforeCursor")
            .and_then(Value::as_str)
            .map(str::to_owned),
        pagination
            .get("afterCursor")
            .and_then(Value::as_str)
            .map(str::to_owned),
    ))
}

pub(crate) fn set_runtime_handle_messages(runtime_handle: &mut Value, messages: Vec<Value>) {
    if !runtime_handle.is_object() {
        *runtime_handle = Value::Object(Map::new());
    }
    let object = runtime_handle
        .as_object_mut()
        .expect("runtime handle object was just inserted");
    object.insert("messages".to_owned(), Value::Array(messages));
}

pub(crate) fn set_transcript_snapshot_messages(
    runtime_handle: &mut Value,
    thread_id: &str,
    messages: Vec<Value>,
    before_cursor: Option<String>,
    after_cursor: Option<String>,
) {
    if thread_id.trim().is_empty() {
        return;
    }
    if !runtime_handle.is_object() {
        *runtime_handle = Value::Object(Map::new());
    }
    let object = runtime_handle
        .as_object_mut()
        .expect("runtime handle object was just inserted");
    object.insert(
        "transcriptSnapshotThreadId".to_owned(),
        Value::String(thread_id.to_owned()),
    );
    object.insert(
        "transcriptSnapshotMessages".to_owned(),
        Value::Array(messages),
    );
    object.insert(
        "transcriptSnapshotPagination".to_owned(),
        serde_json::json!({"beforeCursor": before_cursor, "afterCursor": after_cursor}),
    );
}

pub(crate) fn append_runtime_handle_message(runtime_handle: &mut Value, message: Value) {
    runtime_handle_messages_mut(runtime_handle).push(message);
}

#[cfg(test)]
pub(crate) fn append_completed_transcript_messages(
    runtime_handle: &mut Value,
    thread_id: &str,
    messages: Vec<Value>,
) {
    if thread_id.trim().is_empty() {
        return;
    }
    if !runtime_handle.is_object() {
        *runtime_handle = Value::Object(Map::new());
    }
    {
        let object = runtime_handle
            .as_object_mut()
            .expect("runtime handle object was just inserted");
        if object
            .get("completedTranscriptThreadId")
            .and_then(Value::as_str)
            != Some(thread_id)
        {
            object.remove(BACKGROUND_TERMINAL_COUNT);
            object.insert(
                "completedTranscriptMessages".to_owned(),
                Value::Array(Vec::new()),
            );
        }
        object.insert(
            "completedTranscriptThreadId".to_owned(),
            Value::String(thread_id.to_owned()),
        );
    }
    let mut background_count = background_terminal_count(runtime_handle);
    let completed_messages =
        runtime_handle_array_mut(runtime_handle, "completedTranscriptMessages");
    for message in messages {
        background_count += message_background_terminal_count(&message);
        let message_id = message.get("id").and_then(Value::as_str);
        if let Some(existing) = completed_messages.iter_mut().find(|existing| {
            message_id.is_some() && existing.get("id").and_then(Value::as_str) == message_id
        }) {
            background_count -= message_background_terminal_count(existing);
            *existing = message;
        } else {
            completed_messages.push(message);
        }
    }
    set_background_terminal_count(runtime_handle, background_count);
}

pub(crate) fn clear_runtime_handle_messages(link: &mut RuntimeTaskLink) {
    // Platform sessions read their history from this handle across native thread bindings.
    if link.has_platform_history() {
        return;
    }
    if let Some(object) = link.runtime_handle.as_object_mut() {
        object.remove("messages");
    }
}

pub(crate) fn clear_completed_transcript_messages(runtime_handle: &mut Value) {
    if let Some(object) = runtime_handle.as_object_mut() {
        object.remove("completedTranscriptMessages");
        object.remove("completedTranscriptThreadId");
        object.remove(BACKGROUND_TERMINAL_COUNT);
        object.remove(PROVIDER_HISTORY_THREAD_ID);
        object.remove(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL);
        object.remove(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_MESSAGE_ID);
        object.remove(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_IS_LATEST);
    }
}

pub(crate) fn clear_transcript_snapshot_messages(runtime_handle: &mut Value) {
    if let Some(object) = runtime_handle.as_object_mut() {
        object.remove("transcriptSnapshotMessages");
        object.remove("transcriptSnapshotThreadId");
        object.remove("transcriptSnapshotPagination");
        object.remove(PROVIDER_HISTORY_THREAD_ID);
        object.remove(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL);
        object.remove(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_MESSAGE_ID);
        object.remove(COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_IS_LATEST);
    }
}

pub(crate) fn append_unique_transcript_messages(
    target: &mut Vec<Value>,
    messages: impl IntoIterator<Item = Value>,
) {
    for mut message in messages {
        let message_id = message.get("id").and_then(Value::as_str);
        if let Some(existing) = target.iter_mut().find(|existing| {
            message_id.is_some() && existing.get("id").and_then(Value::as_str) == message_id
        }) {
            if same_user_client_message_id(existing, &message) {
                preserve_local_user_message_metadata(&mut message, existing);
            }
            *existing = merge_assistant_transcript_message(existing, message);
        } else if let Some(existing) = target
            .iter_mut()
            .find(|existing| same_user_client_message_id(existing, &message))
        {
            preserve_local_user_message_metadata(&mut message, existing);
            *existing = message;
        } else {
            target.push(message);
        }
    }
}

pub(crate) fn visit_transcript_blocks_mut(
    message: &mut Value,
    mut visit: impl FnMut(&mut Value, bool),
) {
    for key in ["blocks", "runtimeItems"] {
        let Some(items) = message.get_mut(key).and_then(Value::as_array_mut) else {
            continue;
        };
        for item in items {
            let block = if key == "runtimeItems" {
                let Some(block) = item.get_mut("block") else {
                    continue;
                };
                block
            } else {
                item
            };
            visit(block, key == "blocks");
        }
    }
}

fn is_id_only_stub(item: &Value) -> bool {
    item.as_object()
        .is_some_and(|object| object.len() == 1 && object.contains_key("id"))
}

pub(crate) fn merge_assistant_transcript_message(existing: &Value, mut incoming: Value) -> Value {
    if existing.get("role").and_then(Value::as_str) != Some("assistant")
        || incoming.get("role").and_then(Value::as_str) != Some("assistant")
    {
        return incoming;
    }
    let Some(object) = incoming.as_object_mut() else {
        return incoming;
    };
    // A live projection contains only observed notifications. Preserve native
    // history items, replacing overlapping IDs with their latest state while
    // ignoring compacted ID-only stubs from pinned completed-cache entries.
    for key in ["blocks", "runtimeItems"] {
        let mut items = existing
            .get(key)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for item in object
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if is_id_only_stub(item) {
                continue;
            }
            let id = item.get("id").and_then(Value::as_str);
            if let Some(previous) = items
                .iter_mut()
                .find(|previous| id.is_some() && previous.get("id").and_then(Value::as_str) == id)
            {
                *previous = item.clone();
            } else {
                items.push(item.clone());
            }
        }
        if !items.is_empty() {
            object.insert(key.to_owned(), Value::Array(items));
        }
    }
    for field in ["content", "text"] {
        if object
            .get(field)
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        {
            if let Some(value) = existing.get(field) {
                object.insert(field.to_owned(), value.clone());
            }
        }
    }
    if let Some(previous) = existing.as_object() {
        for (key, value) in previous {
            object.entry(key.clone()).or_insert_with(|| value.clone());
        }
    }
    incoming
}

fn same_user_client_message_id(left: &Value, right: &Value) -> bool {
    let is_user = |message: &Value| {
        message
            .get("role")
            .and_then(Value::as_str)
            .is_some_and(|role| role.eq_ignore_ascii_case("user"))
    };
    if !is_user(left) || !is_user(right) {
        return false;
    }

    user_client_message_id(left)
        .zip(user_client_message_id(right))
        .is_some_and(|(left, right)| left == right)
}

fn user_client_message_id(message: &Value) -> Option<&str> {
    message
        .get("clientUserMessageId")
        .or_else(|| message.get("client_user_message_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn preserve_local_user_message_metadata(target: &mut Value, source: &Value) {
    let Some(target) = target.as_object_mut() else {
        return;
    };
    let Some(source) = source.as_object() else {
        return;
    };
    for key in [
        "source",
        "runtimeGoalRequest",
        "runtime_goal_request",
        "attachments",
    ] {
        if target.get(key).map(Value::is_null).unwrap_or(true) {
            if let Some(value) = source.get(key) {
                target.insert(key.to_owned(), value.clone());
            }
        }
    }
}

pub(crate) fn user_message_presentations(link: &RuntimeTaskLink) -> Vec<Value> {
    iter_user_message_presentations(link).cloned().collect()
}

pub(crate) fn iter_user_message_presentations(
    link: &RuntimeTaskLink,
) -> impl Iterator<Item = &Value> {
    link.runtime_handle
        .get("userMessagePresentations")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|presentation| presentation.is_object())
}

pub(crate) fn record_runtime_presentation_at(
    runtime_handle: &mut Value,
    presentation: Value,
    index: usize,
) {
    let presentations = runtime_handle_user_message_presentations_mut(runtime_handle);
    if let Some(previous) = presentations.get_mut(index) {
        *previous = presentation;
    } else {
        presentations.push(presentation);
    }
}

pub(crate) fn upsert_runtime_handle_user_message_presentation(
    runtime_handle: &mut Value,
    presentation: Value,
) -> Option<usize> {
    let client_user_message_id = presentation
        .get("clientUserMessageId")
        .and_then(Value::as_str)?
        .to_owned();
    let presentations = runtime_handle_user_message_presentations_mut(runtime_handle);
    if let Some((index, existing)) = presentations.iter_mut().enumerate().find(|(_, existing)| {
        existing.get("clientUserMessageId").and_then(Value::as_str)
            == Some(client_user_message_id.as_str())
    }) {
        *existing = presentation;
        Some(index)
    } else {
        presentations.push(presentation);
        Some(presentations.len() - 1)
    }
}

pub(crate) fn append_runtime_handle_user_message_presentation(
    runtime_handle: &mut Value,
    presentation: Value,
) {
    let _ = upsert_runtime_handle_user_message_presentation(runtime_handle, presentation);
}

pub(crate) fn bind_runtime_handle_user_message_presentation_to_turn(
    runtime_handle: &mut Value,
    client_user_message_id: &str,
    turn_id: &str,
    native_thread: Option<&str>,
) {
    let client_user_message_id = client_user_message_id.trim();
    let turn_id = turn_id.trim();
    if client_user_message_id.is_empty() || turn_id.is_empty() {
        return;
    }
    let presentations = runtime_handle_user_message_presentations_mut(runtime_handle);
    if let Some(presentation) = presentations.iter_mut().find(|presentation| {
        presentation
            .get("clientUserMessageId")
            .or_else(|| presentation.get("client_user_message_id"))
            .and_then(Value::as_str)
            == Some(client_user_message_id)
    }) {
        presentation["turnId"] = json!(turn_id);
        if let Some(thread) = native_thread {
            presentation["sessionThreadId"] = json!(thread);
        }
    } else {
        // A plain execution can have a send identity without a display overlay.
        // Retain the explicit turn (and native thread) binding; this must not synthesize user text.
        let mut entry = json!({
            "clientUserMessageId": client_user_message_id,
            "turnId": turn_id,
            "ensureVisible": false,
        });
        if let Some(thread) = native_thread {
            entry["sessionThreadId"] = json!(thread);
        }
        presentations.push(entry);
    }
}

fn runtime_handle_messages_mut(runtime_handle: &mut Value) -> &mut Vec<Value> {
    runtime_handle_array_mut(runtime_handle, "messages")
}

fn runtime_handle_messages(runtime_handle: &Value, key: &str) -> Vec<Value> {
    runtime_handle
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|message| message.is_object())
        .cloned()
        .collect()
}

fn runtime_handle_user_message_presentations_mut(runtime_handle: &mut Value) -> &mut Vec<Value> {
    runtime_handle_array_mut(runtime_handle, "userMessagePresentations")
}

fn runtime_handle_array_mut<'a>(runtime_handle: &'a mut Value, key: &str) -> &'a mut Vec<Value> {
    if !runtime_handle.is_object() {
        *runtime_handle = Value::Object(Map::new());
    }
    let object = runtime_handle
        .as_object_mut()
        .expect("runtime handle object was just inserted");
    if !object.get(key).is_some_and(Value::is_array) {
        object.insert(key.to_owned(), Value::Array(Vec::new()));
    }
    object
        .get_mut(key)
        .and_then(Value::as_array_mut)
        .expect("runtime handle array was just inserted")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn turn_binding_records_identity_without_requiring_a_display_overlay() {
        let mut handle = json!({});
        bind_runtime_handle_user_message_presentation_to_turn(
            &mut handle,
            "client-user",
            "native-turn",
            None,
        );
        assert_eq!(
            handle["userMessagePresentations"][0]["clientUserMessageId"],
            "client-user"
        );
        assert_eq!(
            handle["userMessagePresentations"][0]["turnId"],
            "native-turn"
        );
        assert_ne!(handle["userMessagePresentations"][0]["ensureVisible"], true);
    }

    #[test]
    fn binding_a_native_thread_retains_the_platform_transcript() {
        let messages = json!([{"id":"platform-answer","role":"assistant"}]);
        let mut link = RuntimeTaskLink {
            execution_backend: Some(crate::runtime_work::response::ExecutionBackend {
                task_id: Some("42".to_owned()),
                url: "https://example.test/api".to_owned(),
                owner: 1,
                device: "local".to_owned(),
            }),
            runtime_handle: json!({"messages": messages}),
            ..RuntimeTaskLink::default()
        };
        clear_runtime_handle_messages(&mut link);
        assert_eq!(link.runtime_handle["messages"], messages);

        link.execution_backend = None;
        clear_runtime_handle_messages(&mut link);
        assert!(link.runtime_handle.get("messages").is_none());
    }

    #[test]
    fn completed_transcript_cache_is_scoped_to_provider_thread() {
        let mut link = RuntimeTaskLink {
            thread_id: Some("thread-1".to_owned()),
            ..RuntimeTaskLink::default()
        };
        append_completed_transcript_messages(
            &mut link.runtime_handle,
            "thread-1",
            vec![json!({"id": "message-1", "role": "assistant"})],
        );

        assert_eq!(completed_transcript_messages(&link).len(), 1);

        link.thread_id = Some("thread-2".to_owned());
        assert!(completed_transcript_messages(&link).is_empty());

        append_completed_transcript_messages(
            &mut link.runtime_handle,
            "thread-2",
            vec![json!({"id": "message-2", "role": "assistant"})],
        );

        let messages = completed_transcript_messages(&link);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["id"], "message-2");
    }

    #[test]
    fn transcript_snapshot_is_scoped_to_provider_thread() {
        let mut link = RuntimeTaskLink {
            thread_id: Some("thread-1".to_owned()),
            ..RuntimeTaskLink::default()
        };
        set_transcript_snapshot_messages(
            &mut link.runtime_handle,
            "thread-1",
            vec![json!({"id": "message-1", "role": "assistant"})],
            Some("native-cursor".to_owned()),
            None,
        );

        assert_eq!(
            transcript_snapshot_pagination(&link),
            Some((Some("native-cursor".to_owned()), None))
        );
        assert_eq!(transcript_snapshot_messages(&link).len(), 1);

        link.thread_id = Some("thread-2".to_owned());
        assert!(transcript_snapshot_messages(&link).is_empty());
        assert!(transcript_snapshot_pagination(&link).is_none());
        clear_transcript_snapshot_messages(&mut link.runtime_handle);
        assert!(link
            .runtime_handle
            .get("transcriptSnapshotPagination")
            .is_none());
    }
}
