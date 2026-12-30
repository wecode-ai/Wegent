// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::{
    agents::executor_home,
    protocol::{CODEX_FILES_MENTIONED_HEADER, CODEX_REQUEST_MARKER},
    services::turn_file_changes::persist_named_artifact,
};

use super::codex_user_input::async_question_render_payload;
use super::util::{
    bool_field, codex_wrapped_item_payload, extract_text, id_field, integer_field,
    is_codex_context_compaction_item_type, is_codex_tool_item_type, is_codex_tool_output_item_type,
    is_likely_codex_tool_item_type, is_likely_codex_tool_output_item_type, item_id, item_type,
    normalize_workspace_path, now_ms, raw_string_field, raw_string_field_ref, reasoning_content,
    string_field, timestamp_ms_field,
};

const MAX_TRANSCRIPT_TOOL_OUTPUT_BYTES: usize = 64 * 1024;
const MAX_TRANSCRIPT_MESSAGE_CONTENT_CHARS: usize = 200_000;
const MAX_TRANSCRIPT_BLOCK_CONTENT_CHARS: usize = 120_000;

#[derive(Clone, Copy)]
pub(crate) struct TranscriptBuildOptions {
    include_turns: bool,
    truncate_content: bool,
    materialize_artifacts: bool,
    immutable_artifacts: bool,
    persist_patch_artifacts: bool,
}

impl TranscriptBuildOptions {
    fn truncated() -> Self {
        Self {
            include_turns: true,
            truncate_content: true,
            materialize_artifacts: true,
            immutable_artifacts: false,
            persist_patch_artifacts: true,
        }
    }

    fn full_content() -> Self {
        Self {
            include_turns: true,
            truncate_content: false,
            materialize_artifacts: true,
            immutable_artifacts: false,
            persist_patch_artifacts: true,
        }
    }
}

pub(crate) fn transcript_messages(thread: &Value, device_id: &str) -> Vec<Value> {
    transcript_messages_with_options(thread, device_id, TranscriptBuildOptions::truncated())
}

#[cfg(all(test, unix))]
pub(crate) fn full_transcript_messages(thread: &Value, device_id: &str) -> Vec<Value> {
    transcript_messages_with_options(thread, device_id, TranscriptBuildOptions::full_content())
}

// Search reuses presentation without writing diff or generated-image artifacts.
pub(super) fn search_transcript_messages(thread: &Value) -> Vec<Value> {
    transcript_messages_with_options(
        thread,
        "",
        TranscriptBuildOptions {
            include_turns: true,
            truncate_content: false,
            materialize_artifacts: false,
            immutable_artifacts: false,
            persist_patch_artifacts: false,
        },
    )
}

fn transcript_messages_with_options(
    thread: &Value,
    device_id: &str,
    options: TranscriptBuildOptions,
) -> Vec<Value> {
    project_transcript_with_options(
        thread,
        device_id,
        TranscriptBuildOptions {
            include_turns: false,
            ..options
        },
    )
    .messages
}

pub(crate) struct TranscriptProjection {
    pub messages: Vec<Value>,
    pub turns: Vec<Value>,
}

/// Presentation ownership needs page identities and time bounds, never tool bodies.
pub(super) fn transcript_page_identity(thread: &Value) -> Vec<Value> {
    let mut identities = Vec::new();
    for (index, turn) in thread["turns"].as_array().into_iter().flatten().enumerate() {
        let turn_id = stable_indexed_id(turn, "turn", index);
        let started_at = turn_started_at(turn);
        identities.push(json!({"turnId":turn_id,"createdAt":started_at}));
        for item in turn["items"].as_array().into_iter().flatten() {
            if let Some(timestamp) = item_timestamp(item) {
                identities.push(json!({"turnId":turn_id,"createdAt":timestamp}));
            }
        }
    }
    identities
}

#[cfg(test)]
mod cancellation_tests {
    use super::*;

    #[test]
    fn a_long_turn_observes_cancellation_between_native_items() {
        let items = (0..7_001)
            .map(|index| {
                json!({
                    "id":format!("item-{index}"),"type":"reasoning","summary":[{"text":"working"}]
                })
            })
            .collect::<Vec<_>>();
        let thread =
            json!({"id":"thread","turns":[{"id":"long","status":"completed","items":items}]});
        let checkpoints = std::cell::Cell::new(0);
        let result = project_transcript_checked(
            &thread,
            "device",
            TranscriptBuildOptions::full_content(),
            &|| {
                let next = checkpoints.get() + 1;
                checkpoints.set(next);
                if next == 32 {
                    Err(crate::local::app_ipc::AppIpcError::new(
                        "request_cancelled",
                        "cancelled",
                    ))
                } else {
                    Ok(())
                }
            },
        );
        assert_eq!(result.err().unwrap().code, "request_cancelled");
        assert_eq!(checkpoints.get(), 32);
    }
}

#[cfg(test)]
pub(crate) fn project_transcript(
    thread: &Value,
    device_id: &str,
    full_content: bool,
) -> TranscriptProjection {
    project_transcript_with_options(
        thread,
        device_id,
        if full_content {
            TranscriptBuildOptions::full_content()
        } else {
            TranscriptBuildOptions::truncated()
        },
    )
}

fn project_transcript_with_options(
    thread: &Value,
    device_id: &str,
    options: TranscriptBuildOptions,
) -> TranscriptProjection {
    project_transcript_checked(thread, device_id, options, &|| Ok(()))
        .expect("uncancelled transcript projection cannot fail")
}

pub(super) fn project_transcript_cancellable(
    thread: &Value,
    device_id: &str,
    full_content: bool,
    immutable_artifacts: bool,
    persist_patch_artifacts: bool,
    cancellation: &super::transcript_work::Cancellation,
) -> Result<TranscriptProjection, crate::local::app_ipc::AppIpcError> {
    let mut options = if full_content {
        TranscriptBuildOptions::full_content()
    } else {
        TranscriptBuildOptions::truncated()
    };
    options.immutable_artifacts = immutable_artifacts;
    options.persist_patch_artifacts = persist_patch_artifacts;
    project_transcript_checked(thread, device_id, options, &|| cancellation.check())
}

type RestoreOutput<'a> =
    dyn FnMut(&str, &mut Value) -> Result<Option<String>, crate::local::app_ipc::AppIpcError> + 'a;

pub(super) fn project_handoff_messages(
    thread: &Value,
    device_id: &str,
    cancellation: &super::transcript_work::Cancellation,
    message_ids: &mut HashSet<String>,
    restore: &mut RestoreOutput<'_>,
) -> Result<Vec<Value>, crate::local::app_ipc::AppIpcError> {
    Ok(project_with_outputs(
        thread,
        device_id,
        TranscriptBuildOptions {
            include_turns: false,
            ..TranscriptBuildOptions::full_content()
        },
        &|| cancellation.check(),
        message_ids,
        restore,
    )?
    .messages)
}

fn project_transcript_checked(
    thread: &Value,
    device_id: &str,
    options: TranscriptBuildOptions,
    checkpoint: &dyn Fn() -> Result<(), crate::local::app_ipc::AppIpcError>,
) -> Result<TranscriptProjection, crate::local::app_ipc::AppIpcError> {
    project_with_outputs(
        thread,
        device_id,
        options,
        checkpoint,
        &mut HashSet::new(),
        &mut |_, _| Ok(None),
    )
}

fn project_with_outputs(
    thread: &Value,
    device_id: &str,
    options: TranscriptBuildOptions,
    checkpoint: &dyn Fn() -> Result<(), crate::local::app_ipc::AppIpcError>,
    message_ids: &mut HashSet<String>,
    restore: &mut RestoreOutput<'_>,
) -> Result<TranscriptProjection, crate::local::app_ipc::AppIpcError> {
    let workspace_path = string_field(thread, "cwd").unwrap_or_default();
    let root_thread_id = string_field(thread, "id");
    let mut messages = Vec::new();
    let mut turns = Vec::new();
    for (turn_index, turn) in thread
        .get("turns")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
    {
        checkpoint()?;
        if !is_root_transcript_item(turn)
            || !is_root_thread_transcript_item(turn, root_thread_id.as_deref())
        {
            continue;
        }
        let message_start = messages.len();
        let items = TurnTranscriptProjector::new(
            &mut messages,
            turn,
            turn_index,
            device_id,
            &workspace_path,
            root_thread_id.as_deref(),
            options,
        )
        .project(checkpoint, restore)?;
        let error_type = turn.get("error").and_then(crate::agents::codex_error_type);
        for message in &mut messages[message_start..] {
            if message["role"] == "assistant" && message["status"] == "failed" {
                message["errorType"] = json!(error_type);
            }
        }
        if !options.include_turns {
            continue;
        }
        let mut normalized = json!({
            "id": stable_indexed_id(turn, "turn", turn_index),
            "status": turn_assistant_status(turn),
            "startedAt": turn_started_at(turn),
            "completedAt": turn_completed_at(turn, turn_started_at(turn)),
            "durationMs": integer_field(turn, "durationMs").or_else(|| integer_field(turn, "duration_ms")),
            "error": turn_error_message(turn),
            "errorType": error_type,
            "position": turn.get("position"),
        });
        normalized["items"] = Value::Array(items);
        if let Some(item_merge) = turn.get("itemMerge") {
            normalized["itemMerge"] = item_merge.clone();
        }
        for message in &messages[message_start..] {
            for key in [
                "fileChanges",
                "references",
                "memoryCitations",
                "stoppedNotice",
                "errorType",
            ] {
                if let Some(value) = message.get(key) {
                    normalized[key] = if key == "fileChanges" {
                        merge_file_changes(normalized.get(key).cloned(), value.clone())
                            .unwrap_or(Value::Null)
                    } else {
                        value.clone()
                    };
                }
            }
        }
        turns.push(normalized);
    }
    reserve_message_ids(&mut messages, message_ids);
    Ok(TranscriptProjection { messages, turns })
}

/// A parent can stop while a native child continues on its own.
pub(crate) fn unsettled_children_of_interrupted_turn(turn: &Value) -> HashSet<String> {
    let mut children = HashSet::new();
    if !turn_interrupted(turn) {
        return children;
    }
    for raw in turn["items"].as_array().into_iter().flatten() {
        match item_type(raw).as_str() {
            "subagentactivity" => {
                if let Some(id) = string_field(raw, "agentThreadId")
                    .or_else(|| string_field(raw, "agent_thread_id"))
                {
                    if subagent_activity_status(raw) == "streaming" {
                        children.insert(id);
                    } else {
                        children.remove(&id);
                    }
                }
            }
            "collabagenttoolcall" => {
                for id in collab_agent_ids(raw) {
                    if collab_agent_block_status(raw, &id) == "streaming" {
                        children.insert(id);
                    } else {
                        children.remove(&id);
                    }
                }
            }
            _ => {}
        }
    }
    children
}

struct TurnTranscriptProjector<'a> {
    messages: &'a mut Vec<Value>,
    normalized_items: Vec<Value>,
    items: Vec<Value>,
    device_id: &'a str,
    workspace_path: &'a str,
    turn_id: String,
    subtask_id: String,
    created_at: i64,
    completed_at: Option<i64>,
    assistant_status: &'static str,
    assistant_error: Option<String>,
    child_terminal_statuses: Option<&'a Map<String, Value>>,
    fold_commentary: bool,
    unphased_progress_item_ids: HashSet<String>,
    options: TranscriptBuildOptions,
    assistant_segment_index: usize,
    assistant: AssistantTurnAccumulation,
    seen_user_messages: HashMap<String, usize>,
}

impl<'a> TurnTranscriptProjector<'a> {
    fn new(
        messages: &'a mut Vec<Value>,
        turn: &'a Value,
        turn_index: usize,
        device_id: &'a str,
        workspace_path: &'a str,
        root_thread_id: Option<&str>,
        options: TranscriptBuildOptions,
    ) -> Self {
        let turn_id = stable_indexed_id(turn, "turn", turn_index);
        let items = canonical_turn_items(turn, &turn_id, root_thread_id);
        let unphased_progress_item_ids = unphased_progress_item_ids(&items, turn_interrupted(turn));
        let created_at = turn_started_at(turn);
        Self {
            messages,
            normalized_items: Vec::new(),
            items,
            device_id,
            workspace_path,
            subtask_id: turn_subtask_id(turn, &turn_id),
            completed_at: turn_completed_at(turn, created_at),
            assistant_status: turn_assistant_status(turn),
            assistant_error: turn_error_message(turn),
            child_terminal_statuses: turn["childTerminalStatuses"].as_object(),
            fold_commentary: turn_should_fold_commentary(turn),
            unphased_progress_item_ids,
            assistant: AssistantTurnAccumulation::new(file_changes(turn)),
            turn_id,
            created_at,
            options,
            assistant_segment_index: 0,
            seen_user_messages: HashMap::new(),
        }
    }

    fn project(
        mut self,
        checkpoint: &dyn Fn() -> Result<(), crate::local::app_ipc::AppIpcError>,
        restore: &mut RestoreOutput<'_>,
    ) -> Result<Vec<Value>, crate::local::app_ipc::AppIpcError> {
        let message_start = self.messages.len();
        let mut positions = HashMap::new();
        let items = std::mem::take(&mut self.items);
        for mut item in items {
            checkpoint()?;
            let deferred = restore(&self.turn_id, &mut item)?;
            let previous_block_count = self.assistant.blocks.len();
            let previous_assistant_part_count = self.assistant.assistant_part_count();
            self.project_item(&item);
            self.assistant
                .record_new_items(previous_block_count, previous_assistant_part_count);
            if let Some(token) = deferred {
                if let Some(block) = self.assistant.tool_block_mut(&tool_call_id(&item)) {
                    if block["tool_output"].is_string() && block["tool_output"] == item["output"] {
                        block["tool_output"] = Value::String(token);
                    }
                }
            }
            if let Some(position) = item.get("position").and_then(Value::as_u64) {
                if let Some(id) = string_field(&item, "id") {
                    positions.entry(id).or_insert(position);
                }
                self.assistant
                    .record_item_positions(&mut positions, position);
            }
        }
        self.emit_assistant(true);
        for message in &mut self.messages[message_start..] {
            if let Some(position) = string_field(message, "id").and_then(|id| positions.get(&id)) {
                message["position"] = json!(position);
            }
            if let Some(items) = message
                .get_mut("runtimeItems")
                .and_then(Value::as_array_mut)
            {
                for item in items {
                    if let Some(position) =
                        string_field(item, "id").and_then(|id| positions.get(&id))
                    {
                        item["position"] = json!(position);
                    }
                }
            }
        }
        for item in &mut self.normalized_items {
            if let Some(position) = string_field(item, "id").and_then(|id| positions.get(&id)) {
                item["position"] = json!(position);
            }
        }
        Ok(self.normalized_items)
    }

    fn project_item(&mut self, item: &Value) {
        match item_type(item).as_str() {
            "usermessage" => self.project_user_message(item),
            "reasoning" => push_reasoning_block(
                &mut self.assistant.blocks,
                item,
                self.created_at,
                self.options,
            ),
            "plan" => self.assistant.blocks.push(plan_block(
                item,
                self.created_at,
                self.assistant_status,
                self.options,
            )),
            "functioncall" | "customtoolcall" | "dynamictoolcall" | "mcptoolcall" | "mcpcall"
            | "toolsearchcall" | "websearchcall" | "websearch" | "imagegeneration"
            | "imageview" | "sleep" | "localshellcall" | "shellcall" => {
                self.push_workbench_block(item)
            }
            "mcpelicitation" | "userinputrequest" => {
                self.assistant
                    .blocks
                    .push(super::codex_user_input::interaction_block(
                        item,
                        self.assistant_status != "streaming",
                    ))
            }
            "collabagenttoolcall" => self.project_collab_agent_tool_call(item),
            "subagentactivity" => self.project_subagent_activity(item),
            "commandexecution"
            | "functioncalloutput"
            | "customtoolcalloutput"
            | "toolsearchoutput"
            | "execcommandend"
            | "mcptoolcallend" => {
                merge_tool_output(&mut self.assistant, item, self.created_at, self.options)
            }
            "filechange" => {
                if !self.options.materialize_artifacts {
                    return;
                }
                let summary = file_changes_from_file_change_item(
                    item,
                    &self.artifact_turn_id(item),
                    self.device_id,
                    self.workspace_path,
                    self.options.persist_patch_artifacts,
                );
                self.project_file_change(item, summary);
            }
            "patchapplyend" => {
                if !self.options.materialize_artifacts {
                    return;
                }
                let summary = file_changes_from_patch_apply_end(
                    item,
                    &self.artifact_turn_id(item),
                    self.device_id,
                    self.workspace_path,
                    self.options.persist_patch_artifacts,
                );
                self.project_file_change(item, summary);
            }
            item_type if is_codex_context_compaction_item_type(item_type) => {
                let mut block =
                    context_compaction_block(item, item_timestamp(item).unwrap_or(self.created_at));
                if block["status"] == "pending" && self.assistant_status != "streaming" {
                    block["status"] = json!("error");
                }
                self.assistant.blocks.push(block);
            }
            "agentmessage" | "agentmessageevent"
                if !self.project_subagent_message(item)
                    && !self.project_async_request_user_input(item) =>
            {
                self.project_assistant_message(item);
            }
            "agentmessage" | "agentmessageevent" => {}
            "message" => self.project_role_message(item),
            _ if is_default_tool_output_item(item) => {
                merge_tool_output(&mut self.assistant, item, self.created_at, self.options)
            }
            _ if is_default_tool_item(item) => self.push_workbench_block(item),
            _ => {}
        }
    }

    fn project_role_message(&mut self, item: &Value) {
        match string_field(item, "role")
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "user" => self.project_user_message(item),
            "assistant" => self.project_assistant_message(item),
            _ => {}
        }
    }

    fn project_user_message(&mut self, item: &Value) {
        if is_internal_turn_abort_message(item) {
            return;
        }
        let context_compaction_before_prompt = self.assistant_segment_index == 0
            && self.assistant.has_only_context_compaction_output();
        let is_guidance = self.assistant_segment_index > 0
            || (self.assistant.has_non_file_output() && !context_compaction_before_prompt);
        if !context_compaction_before_prompt {
            self.emit_assistant(false);
        }
        let pushed_user = push_user_message_once(
            self.messages,
            item,
            self.created_at,
            &self.subtask_id,
            self.assistant_status,
            &mut self.seen_user_messages,
        );
        if pushed_user {
            if let Some(message) = self.messages.last_mut() {
                if is_guidance {
                    message["runtimeGuidance"] = json!(true);
                }
                if self.options.include_turns {
                    self.normalized_items.push(json!({
                        "id": item_id(item, "user"), "type": "user_message", "message": message,
                    }));
                }
            }
        }
        if is_guidance && pushed_user {
            self.assistant.blocks.push(guidance_block(
                item,
                item_timestamp(item).unwrap_or(self.created_at),
            ));
        }
    }

    fn project_assistant_message(&mut self, item: &Value) {
        collect_assistant_message(
            item,
            self.created_at,
            self.assistant_status,
            self.fold_commentary,
            self.assistant_status == "streaming"
                || self
                    .unphased_progress_item_ids
                    .contains(&item_id(item, "assistant-text")),
            &mut self.assistant,
            self.options,
        );
        if let Some(file_changes) = file_changes(item) {
            self.merge_file_changes(file_changes);
        }
    }

    /// Codex records a non-blocking clarifying question as an `AgentMessage` that
    /// carries `questions`, so history must restore the interactive card instead of
    /// folding the question into the assistant's final text.
    fn project_async_request_user_input(&mut self, item: &Value) -> bool {
        let Some(questions) = item.get("questions").and_then(Value::as_array) else {
            return false;
        };
        let item_id = item_id(item, "request-user-input");
        let Some(mut render_payload) = async_question_render_payload(item_id.as_str(), questions)
        else {
            return false;
        };
        render_payload["interactionScope"] = json!(self.turn_id);
        let timestamp = item_timestamp(item);
        let mut block = json!({
            "id": format!("request-user-input-{item_id}"),
            "subtaskId": self.subtask_id,
            "type": "tool",
            "tool_use_id": item_id,
            "tool_name": "request_user_input",
            "status": "pending",
            "timestamp": timestamp.unwrap_or(self.created_at),
            "render_payload": render_payload,
        });
        if timestamp.is_none() {
            tool_projection::restore_question_time(&mut block, item);
        }
        self.assistant.blocks.push(block);
        true
    }

    fn project_file_change(&mut self, item: &Value, summary: Option<Value>) {
        let Some(summary) = summary else {
            return;
        };
        if self.fold_commentary {
            self.assistant
                .blocks
                .push(file_changes_block(item, &summary, self.created_at));
        }
        self.merge_file_changes(summary);
    }

    fn artifact_turn_id(&self, item: &Value) -> String {
        if !self.options.immutable_artifacts || !self.options.persist_patch_artifacts {
            return self.turn_id.clone();
        }
        let bytes = serde_json::to_vec(item).expect("JSON values always serialize");
        format!("{}-{:x}", self.turn_id, Sha256::digest(bytes))
    }

    fn push_workbench_block(&mut self, item: &Value) {
        if !self.options.materialize_artifacts
            && matches!(item_type(item).as_str(), "filechange" | "patchapplyend")
        {
            return;
        }
        if let Some(block) = workbench_block_from_codex_item(
            item,
            &self.turn_id,
            self.device_id,
            self.workspace_path,
            self.created_at,
            self.options,
        ) {
            self.assistant.blocks.push(block);
        }
    }

    fn project_collab_agent_tool_call(&mut self, item: &Value) {
        let tool = string_field(item, "tool").unwrap_or_default();
        let agent_ids = collab_agent_ids(item);
        if tool.eq_ignore_ascii_case("spawnAgent") {
            for agent_id in agent_ids {
                self.assistant.blocks.push(collab_subagent_block(
                    item,
                    &self.subtask_id,
                    &agent_id,
                    self.created_at,
                ));
            }
            return;
        }
        if !tool.eq_ignore_ascii_case("wait") {
            self.push_workbench_block(item);
            return;
        }
        for agent_id in agent_ids {
            let status = collab_agent_block_status(item, &agent_id);
            if let Some(block) = self.assistant.blocks.iter_mut().rev().find(|block| {
                block.get("type").and_then(Value::as_str) == Some("subagent")
                    && block
                        .get("agent_thread_id")
                        .and_then(Value::as_str)
                        .is_some_and(|value| value == agent_id)
            }) {
                if let Some(object) = block.as_object_mut() {
                    object.insert("status".to_owned(), Value::String(status.to_owned()));
                    object.insert(
                        "agent_status".to_owned(),
                        Value::String(subagent_agent_status(status).to_owned()),
                    );
                }
            }
        }
    }

    fn project_subagent_activity(&mut self, item: &Value) {
        let Some(agent_id) =
            string_field(item, "agentThreadId").or_else(|| string_field(item, "agent_thread_id"))
        else {
            return;
        };
        let agent_path =
            string_field(item, "agentPath").or_else(|| string_field(item, "agent_path"));
        let title = agent_path
            .as_deref()
            .and_then(|path| path.rsplit('/').find(|segment| !segment.is_empty()))
            .map(ToOwned::to_owned);
        let status = subagent_activity_status(item);
        if let Some(block) = self.assistant.blocks.iter_mut().rev().find(|block| {
            block.get("type").and_then(Value::as_str) == Some("subagent")
                && block
                    .get("agent_thread_id")
                    .and_then(Value::as_str)
                    .is_some_and(|value| value == agent_id)
        }) {
            if let Some(object) = block.as_object_mut() {
                if let Some(agent_path) = agent_path {
                    object.insert("agent_path".to_owned(), Value::String(agent_path));
                }
                if let Some(title) = title {
                    object.insert("title".to_owned(), Value::String(title));
                }
                object.insert("status".to_owned(), Value::String(status.to_owned()));
                object.insert(
                    "agent_status".to_owned(),
                    Value::String(subagent_agent_status(status).to_owned()),
                );
            }
            return;
        }

        let mut block = collab_subagent_block(item, &self.subtask_id, &agent_id, self.created_at);
        if let Some(object) = block.as_object_mut() {
            object.insert("status".to_owned(), Value::String(status.to_owned()));
            object.insert(
                "agent_status".to_owned(),
                Value::String(subagent_agent_status(status).to_owned()),
            );
            if let Some(agent_path) = agent_path {
                object.insert("agent_path".to_owned(), Value::String(agent_path));
            }
            if let Some(title) = title {
                object.insert("title".to_owned(), Value::String(title));
            }
        }
        self.assistant.blocks.push(block);
    }

    fn project_subagent_message(&mut self, item: &Value) -> bool {
        let Some(author) = string_field(item, "author") else {
            return false;
        };
        let Some(content) = extract_text(item).and_then(subagent_message_payload) else {
            return false;
        };
        let Some(block) = self.assistant.blocks.iter_mut().rev().find(|block| {
            block.get("type").and_then(Value::as_str) == Some("subagent")
                && block
                    .get("agent_path")
                    .and_then(Value::as_str)
                    .is_some_and(|agent_path| agent_path == author)
        }) else {
            return false;
        };
        let Some(object) = block.as_object_mut() else {
            return false;
        };
        object.insert("output".to_owned(), Value::String(content.clone()));
        let block_id = string_field(&Value::Object(object.clone()), "id").unwrap_or_else(|| {
            format!(
                "subagent-{}",
                author
                    .rsplit('/')
                    .find(|segment| !segment.is_empty())
                    .unwrap_or("agent")
            )
        });
        let children = object
            .entry("children".to_owned())
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Some(children) = children.as_array_mut() {
            children.push(json!({
                "id": string_field(item, "id").unwrap_or_else(|| format!("{block_id}-message")),
                "type": "text",
                "parent_tool_use_id": block_id,
                "content": content,
                "status": "done",
                "timestamp": item_timestamp(item).unwrap_or(self.created_at),
                "subtask_id": self.subtask_id,
            }));
        }
        true
    }

    fn merge_file_changes(&mut self, next: Value) {
        self.assistant.file_changes = merge_file_changes(self.assistant.file_changes.take(), next);
    }

    fn emit_assistant(&mut self, final_segment: bool) {
        if let Some(statuses) = self.child_terminal_statuses {
            for block in &mut self.assistant.blocks {
                if block["type"] == "subagent" && block["status"] == "streaming" {
                    if let Some(status) = block["agent_thread_id"]
                        .as_str()
                        .and_then(|id| statuses.get(id))
                        .and_then(Value::as_str)
                    {
                        block["agent_status"] = json!(subagent_agent_status(status));
                        block["status"] = json!(status);
                    }
                }
            }
        }
        let items = push_accumulated_assistant(
            self.messages,
            &mut self.assistant_segment_index,
            AssistantEmitContext {
                turn_id: &self.turn_id,
                subtask_id: &self.subtask_id,
                created_at: self.created_at,
                completed_at: self.completed_at,
                status: self.assistant_status,
                error: self.assistant_error.as_deref(),
            },
            &mut self.assistant,
            final_segment,
            self.options,
        );
        self.normalized_items.extend(items);
    }
}

fn reserve_message_ids(messages: &mut [Value], message_ids: &mut HashSet<String>) {
    for (message_index, message) in messages.iter_mut().enumerate() {
        ensure_unique_id(message, message_ids, &format!("message-{message_index}"));
        let message_id =
            string_field(message, "id").unwrap_or_else(|| format!("message-{message_index}"));

        let Some(blocks) = message.get_mut("blocks").and_then(Value::as_array_mut) else {
            continue;
        };
        let mut block_ids = HashSet::new();
        for (block_index, block) in blocks.iter_mut().enumerate() {
            ensure_unique_id(
                block,
                &mut block_ids,
                &format!("{message_id}-block-{block_index}"),
            );
        }
    }
}

fn ensure_unique_id(value: &mut Value, used: &mut HashSet<String>, fallback: &str) {
    let base = string_field(value, "id").unwrap_or_else(|| fallback.to_owned());
    let unique = unique_id(base, used);
    if let Some(object) = value.as_object_mut() {
        object.insert("id".to_owned(), Value::String(unique));
    }
}

fn unique_id(base: String, used: &mut HashSet<String>) -> String {
    if used.insert(base.clone()) {
        return base;
    }

    let mut suffix = 2;
    loop {
        let candidate = format!("{base}-{suffix}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

pub(crate) fn workbench_block_from_notification(
    params: &Value,
    turn_id: &str,
    device_id: &str,
    workspace_path: &str,
    status: Option<&str>,
) -> Option<Value> {
    let item = notification_item(params);
    let mut block = workbench_block_from_codex_item(
        &item,
        turn_id,
        device_id,
        workspace_path,
        now_ms(),
        TranscriptBuildOptions::truncated(),
    )?;
    if let Some(status) = status {
        if let Some(object) = block.as_object_mut() {
            object.insert("status".to_owned(), Value::String(status.to_owned()));
        }
    }
    Some(block)
}

pub(crate) fn completed_workbench_block_from_notification(
    params: &Value,
    turn_id: &str,
    device_id: &str,
    workspace_path: &str,
) -> Option<Value> {
    let block =
        workbench_block_from_notification(params, turn_id, device_id, workspace_path, None)?;
    if is_completed_workbench_block(&block) {
        Some(block)
    } else {
        None
    }
}

fn is_completed_workbench_block(block: &Value) -> bool {
    if block
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|block_type| block_type == "file_changes")
    {
        return true;
    }
    block
        .get("tool_name")
        .and_then(Value::as_str)
        .is_some_and(|tool_name| tool_name == "context_compaction")
}

pub(crate) fn file_changes_block_from_patch_updated(
    params: &Value,
    turn_id: &str,
    device_id: &str,
    workspace_path: &str,
    status: &str,
) -> Option<Value> {
    let summary = file_changes_from_patch_updated(params, turn_id, device_id, workspace_path)?;
    let item = patch_updated_item(params);
    let mut block = file_changes_block(&item, &summary, now_ms());
    if let Some(object) = block.as_object_mut() {
        object.insert("status".to_owned(), Value::String(status.to_owned()));
    }
    Some(block)
}

pub(crate) fn file_changes_update_from_patch_updated(
    params: &Value,
    turn_id: &str,
    device_id: &str,
    workspace_path: &str,
    status: &str,
) -> Option<(String, Value)> {
    let summary = file_changes_from_patch_updated(params, turn_id, device_id, workspace_path)?;
    let block_id = format!("file-changes-{}", patch_updated_item_id(params));
    Some((
        block_id,
        json!({
            "file_changes": summary,
            "status": status,
        }),
    ))
}

pub(crate) fn workbench_block_from_codex_item(
    item: &Value,
    turn_id: &str,
    device_id: &str,
    workspace_path: &str,
    fallback_timestamp: i64,
    options: TranscriptBuildOptions,
) -> Option<Value> {
    let item_type = item_type(item);
    if item_type == "filechange" {
        return file_changes_from_file_change_item(
            item,
            turn_id,
            device_id,
            workspace_path,
            options.persist_patch_artifacts,
        )
        .map(|summary| file_changes_block(item, &summary, fallback_timestamp));
    }
    if item_type == "patchapplyend" {
        return file_changes_from_patch_apply_end(
            item,
            turn_id,
            device_id,
            workspace_path,
            options.persist_patch_artifacts,
        )
        .map(|summary| file_changes_block(item, &summary, fallback_timestamp));
    }
    if is_codex_context_compaction_item_type(&item_type) {
        return Some(context_compaction_block(
            item,
            item_timestamp(item).unwrap_or(fallback_timestamp),
        ));
    }
    if is_likely_codex_tool_item_type(&item_type) || is_default_tool_item(item) {
        let mut block = tool_block(item, fallback_timestamp, options);
        if block["render_payload"]["delivery"] == "async" {
            block["render_payload"]["interactionScope"] = json!(turn_id);
        }
        if let Some(object) = block
            .as_object_mut()
            .filter(|_| options.materialize_artifacts)
        {
            insert_image_generation_render_payload(
                object,
                item,
                ImageGenerationRenderContext {
                    device_id,
                    workspace_path,
                },
            );
        }
        return Some(block);
    }
    None
}

pub(crate) fn tool_update_from_notification(params: &Value) -> Option<(String, Value)> {
    let item = notification_item(params);
    let item_type = item_type(&item);
    if !is_likely_codex_tool_item_type(&item_type)
        && !is_likely_codex_tool_output_item_type(&item_type)
    {
        return None;
    }
    let status = tool_status(&item);
    let status =
        if matches!(item_type.as_str(), "websearch" | "websearchcall") && status == "pending" {
            "done".to_owned()
        } else {
            status
        };
    let mut updates = json!({
        "status": status,
    });
    if let Some(object) = updates.as_object_mut() {
        insert_command_execution_payload(object, &item);
        if let Some(completed_at) = item_completed_at(&item) {
            object.insert("completedAt".to_owned(), json!(completed_at));
        }
        if let Some(duration_ms) =
            integer_field(&item, "durationMs").or_else(|| integer_field(&item, "duration_ms"))
        {
            object.insert("durationMs".to_owned(), json!(duration_ms.max(0)));
        }
        if item_type != "imagegeneration" {
            insert_tool_output_fields(object, &item, TranscriptBuildOptions::truncated());
        }
    }
    if let Some(input) = command_input_from_output(&item) {
        if let Some(object) = updates.as_object_mut() {
            object.insert("tool_input".to_owned(), input);
        }
    }
    if matches!(item_type.as_str(), "websearch" | "websearchcall") {
        if let Some(object) = updates.as_object_mut() {
            object.insert("tool_input".to_owned(), tool_input(&item));
        }
    }
    Some((tool_call_id(&item), updates))
}

pub(crate) fn notification_item(params: &Value) -> Value {
    let mut item = transcript_item(params.get("item").unwrap_or(params));
    let Some(object) = item.as_object_mut() else {
        return item;
    };
    if !object.contains_key("createdAt") && !object.contains_key("created_at") {
        if let Some(started_at) = params
            .get("startedAtMs")
            .or_else(|| params.get("started_at_ms"))
            .cloned()
        {
            object.insert("createdAt".to_owned(), started_at);
        }
    }
    if !object.contains_key("completedAt") && !object.contains_key("completed_at") {
        if let Some(completed_at) = params
            .get("completedAtMs")
            .or_else(|| params.get("completed_at_ms"))
            .cloned()
        {
            object.insert("completedAt".to_owned(), completed_at);
        }
    }
    item
}

fn transcript_item(item: &Value) -> Value {
    let Some(payload) = codex_wrapped_item_payload(item) else {
        return item.clone();
    };
    if let Some(completed_item) = completed_event_item(item, payload) {
        return completed_item;
    }
    let Some(payload_object) = payload.as_object() else {
        return item.clone();
    };

    let mut object = payload_object.clone();
    for key in ["id", "timestamp", "createdAt", "created_at"] {
        if !object.contains_key(key) {
            if let Some(value) = item.get(key).cloned() {
                object.insert(key.to_owned(), value);
            }
        }
    }
    Value::Object(object)
}

fn completed_event_item(item: &Value, payload: &Value) -> Option<Value> {
    if item_type(item) != "eventmsg" || item_type(payload) != "itemcompleted" {
        return None;
    }
    let nested_item = payload.get("item")?;
    let mut object = nested_item.as_object()?.clone();
    copy_missing_fields(
        &mut object,
        item,
        &[
            "timestamp",
            "createdAt",
            "created_at",
            "threadId",
            "thread_id",
        ],
    );
    copy_missing_fields(
        &mut object,
        payload,
        &[
            "threadId",
            "thread_id",
            "turnId",
            "turn_id",
            "agentPath",
            "agent_path",
        ],
    );
    if !object.contains_key("createdAt") && !object.contains_key("created_at") {
        if let Some(started_at) = payload
            .get("started_at_ms")
            .or_else(|| payload.get("startedAtMs"))
            .or_else(|| payload.get("completed_at_ms"))
            .or_else(|| payload.get("completedAtMs"))
            .cloned()
        {
            object.insert("createdAt".to_owned(), started_at);
        }
    }
    if !object.contains_key("completedAt") && !object.contains_key("completed_at") {
        if let Some(completed_at) = payload
            .get("completed_at_ms")
            .or_else(|| payload.get("completedAtMs"))
            .cloned()
        {
            object.insert("completedAt".to_owned(), completed_at);
        }
    }
    Some(Value::Object(object))
}

fn copy_missing_fields(object: &mut Map<String, Value>, source: &Value, keys: &[&str]) {
    for key in keys {
        if !object.contains_key(*key) {
            if let Some(value) = source.get(*key).cloned() {
                object.insert((*key).to_owned(), value);
            }
        }
    }
}

fn is_root_transcript_item(item: &Value) -> bool {
    if item_type(item) == "subagentactivity" {
        return true;
    }
    transcript_agent_path(item)
        .or_else(|| codex_wrapped_item_payload(item).and_then(transcript_agent_path))
        .is_none_or(|agent_path| agent_path == "/root")
}

fn transcript_agent_path(value: &Value) -> Option<String> {
    string_field(value, "agent_path").or_else(|| string_field(value, "agentPath"))
}

fn is_root_thread_transcript_item(item: &Value, root_thread_id: Option<&str>) -> bool {
    let Some(root_thread_id) = root_thread_id else {
        return true;
    };
    transcript_thread_id(item)
        .or_else(|| codex_wrapped_item_payload(item).and_then(transcript_thread_id))
        .is_none_or(|thread_id| thread_id == root_thread_id)
}

fn transcript_thread_id(value: &Value) -> Option<String> {
    string_field(value, "threadId").or_else(|| string_field(value, "thread_id"))
}

fn transcript_item_with_stable_id(item: &Value, turn_id: &str, item_index: usize) -> Value {
    let mut normalized = transcript_item(item);
    if string_field(&normalized, "id").is_some() {
        return normalized;
    }

    if let Some(object) = normalized.as_object_mut() {
        object.insert(
            "id".to_owned(),
            Value::String(format!("{turn_id}:item:{}", item_index + 1)),
        );
    }
    normalized
}

fn canonical_turn_items(turn: &Value, turn_id: &str, root_thread_id: Option<&str>) -> Vec<Value> {
    let mut items = Vec::new();
    let mut item_positions = HashMap::new();
    for (item_index, raw_item) in turn
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
    {
        if !is_root_transcript_item(raw_item)
            || !is_root_thread_transcript_item(raw_item, root_thread_id)
        {
            continue;
        }
        let item = transcript_item_with_stable_id(raw_item, turn_id, item_index);
        let id = item_id(&item, "item");
        if let Some(position) = item_positions.get(&id).copied() {
            items[position] = item;
        } else {
            item_positions.insert(id, items.len());
            items.push(item);
        }
    }
    items
}

fn stable_indexed_id(item: &Value, prefix: &str, index: usize) -> String {
    string_field(item, "id").unwrap_or_else(|| format!("{prefix}-{}", index + 1))
}

fn turn_started_at(turn: &Value) -> i64 {
    timestamp_ms_field(turn, "startedAt")
        .or_else(|| timestamp_ms_field(turn, "started_at"))
        .or_else(|| timestamp_ms_field(turn, "createdAt"))
        .or_else(|| timestamp_ms_field(turn, "created_at"))
        .unwrap_or_else(now_ms)
}

fn turn_completed_at(turn: &Value, started_at: i64) -> Option<i64> {
    timestamp_ms_field(turn, "completedAt")
        .or_else(|| timestamp_ms_field(turn, "completed_at"))
        .or_else(|| timestamp_ms_field(turn, "endedAt"))
        .or_else(|| timestamp_ms_field(turn, "ended_at"))
        .or_else(|| timestamp_ms_field(turn, "stoppedAt"))
        .or_else(|| timestamp_ms_field(turn, "stopped_at"))
        .or_else(|| timestamp_ms_field(turn, "cancelledAt"))
        .or_else(|| timestamp_ms_field(turn, "cancelled_at"))
        .or_else(|| timestamp_ms_field(turn, "interruptedAt"))
        .or_else(|| timestamp_ms_field(turn, "interrupted_at"))
        .or_else(|| timestamp_ms_field(turn, "updatedAt"))
        .or_else(|| timestamp_ms_field(turn, "updated_at"))
        .or_else(|| {
            integer_field(turn, "durationMs")
                .or_else(|| integer_field(turn, "duration_ms"))
                .map(|duration| started_at.saturating_add(duration))
        })
        .filter(|completed_at| *completed_at >= started_at)
}

fn turn_subtask_id(turn: &Value, turn_id: &str) -> String {
    id_field(turn, "subtaskId")
        .or_else(|| id_field(turn, "subtask_id"))
        .unwrap_or_else(|| turn_id.to_owned())
}

fn turn_should_fold_commentary(turn: &Value) -> bool {
    if turn_has_final_assistant_message(turn) || turn_running(turn) {
        return true;
    }
    // Interrupted turns with process output should keep commentary inside the
    // collapsible process area. If commentary is the only assistant output,
    // surface it directly like Codex app does.
    turn_interrupted(turn) && turn_has_substantive_process(turn)
}

fn unphased_progress_item_ids(items: &[Value], interrupted: bool) -> HashSet<String> {
    let mut progress_ids = HashSet::new();
    let mut segment_start = 0;
    let mut user_count = 0;
    for segment_end in 0..=items.len() {
        if segment_end < items.len() && !is_user_message(&items[segment_end]) {
            continue;
        }
        let segment = &items[segment_start..segment_end];
        let guidance = user_count > 1;
        let latest_reply = segment.iter().rposition(is_final_assistant_message);
        let process_end = if interrupted {
            segment.len()
        } else if guidance {
            latest_reply.unwrap_or(0)
        } else {
            0
        };
        for item in &segment[..process_end] {
            if is_final_assistant_message(item) && assistant_message_phase_name(item).is_none() {
                progress_ids.insert(item_id(item, "assistant-text"));
            }
        }
        if segment_end < items.len() {
            user_count += 1;
            segment_start = segment_end + 1;
        }
    }
    progress_ids
}

fn is_user_message(item: &Value) -> bool {
    let kind = item_type(item);
    kind == "usermessage"
        || (kind == "message"
            && string_field(item, "role").is_some_and(|role| role.eq_ignore_ascii_case("user")))
}

fn turn_has_substantive_process(turn: &Value) -> bool {
    turn.get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|raw_item| is_substantive_process_item(&transcript_item(raw_item)))
}

fn is_substantive_process_item(item: &Value) -> bool {
    let kind = item_type(item);
    is_substantive_process_item_type(&kind)
        || is_default_tool_item(item)
        || (kind == "message"
            && !string_field(item, "role")
                .unwrap_or_default()
                .eq_ignore_ascii_case("user"))
}

fn is_substantive_process_item_type(item_type: &str) -> bool {
    is_codex_tool_item_type(item_type)
        || is_codex_tool_output_item_type(item_type)
        || is_likely_codex_tool_item_type(item_type)
        || matches!(
            item_type,
            "reasoning" | "plan" | "filechange" | "patchapplyend"
        )
        || is_codex_context_compaction_item_type(item_type)
}

fn collab_agent_ids(item: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    for key in ["receiverThreadIds", "receiver_thread_ids"] {
        if let Some(values) = item.get(key).and_then(Value::as_array) {
            for id in values.iter().filter_map(Value::as_str) {
                if !id.trim().is_empty() && !ids.iter().any(|existing| existing == id) {
                    ids.push(id.to_owned());
                }
            }
        }
    }
    for key in ["agentsStates", "agents_states"] {
        if let Some(states) = item.get(key).and_then(Value::as_object) {
            for id in states.keys() {
                if !id.trim().is_empty() && !ids.iter().any(|existing| existing == id) {
                    ids.push(id.to_owned());
                }
            }
        }
    }
    ids
}

fn collab_agent_block_status(item: &Value, agent_id: &str) -> &'static str {
    let state = item
        .get("agentsStates")
        .or_else(|| item.get("agents_states"))
        .and_then(Value::as_object)
        .and_then(|states| states.get(agent_id));
    let status = state
        .and_then(|state| string_field(state, "status"))
        .unwrap_or_default()
        .to_ascii_lowercase();
    if matches!(
        status.as_str(),
        "failed" | "error" | "interrupted" | "cancelled" | "canceled"
    ) {
        "error"
    } else if matches!(status.as_str(), "completed" | "complete" | "done") {
        "done"
    } else {
        "streaming"
    }
}

fn subagent_activity_status(item: &Value) -> &'static str {
    let kind = string_field(item, "kind")
        .unwrap_or_default()
        .replace('_', "")
        .to_ascii_lowercase();
    if matches!(
        kind.as_str(),
        "interrupted" | "cancelled" | "canceled" | "failed" | "error"
    ) {
        "error"
    } else if matches!(kind.as_str(), "completed" | "complete" | "done") {
        "done"
    } else {
        "streaming"
    }
}

fn subagent_agent_status(status: &str) -> &'static str {
    if status == "done" {
        "done"
    } else if status == "error" {
        "interrupted"
    } else {
        "running"
    }
}

fn subagent_message_payload(content: String) -> Option<String> {
    let payload = content
        .split_once("Payload:\n")
        .map(|(_, payload)| payload)
        .unwrap_or(&content)
        .trim();
    (!payload.is_empty()).then(|| payload.to_owned())
}

fn collab_subagent_block(
    item: &Value,
    subtask_id: &str,
    agent_id: &str,
    fallback_timestamp: i64,
) -> Value {
    let status = collab_agent_block_status(item, agent_id);
    json!({
        "id": format!("subagent-{agent_id}"),
        "type": "subagent",
        "tool_use_id": format!("subagent-{agent_id}"),
        "tool_name": "spawnAgent",
        "agent_id": agent_id,
        "agent_thread_id": agent_id,
        "agent_status": subagent_agent_status(status),
        "description": string_field(item, "prompt"),
        "status": status,
        "timestamp": item_timestamp(item).unwrap_or(fallback_timestamp),
        "subtask_id": subtask_id,
        "children": [],
    })
}

fn is_default_tool_item(item: &Value) -> bool {
    let item_type = item_type(item);
    !matches!(
        item_type.as_str(),
        "" | "message"
            | "usermessage"
            | "agentmessage"
            | "agentmessageevent"
            | "plan"
            | "reasoning"
            | "filechange"
            | "patchapplyend"
    ) && !is_codex_context_compaction_item_type(&item_type)
        && (is_likely_codex_tool_item_type(&item_type)
            || string_field(item, "call_id").is_some()
            || string_field(item, "callId").is_some())
}

fn is_default_tool_output_item(item: &Value) -> bool {
    let item_type = item_type(item);
    is_default_tool_item(item)
        && (is_likely_codex_tool_output_item_type(&item_type)
            || item.get("output").is_some()
            || item.get("result").is_some()
            || item.get("aggregatedOutput").is_some()
            || item.get("aggregated_output").is_some()
            || item.get("stdout").is_some()
            || item.get("stderr").is_some())
}

fn turn_interrupted(turn: &Value) -> bool {
    turn_status(turn).is_some_and(|status| {
        matches!(
            status.as_str(),
            "interrupted" | "cancelled" | "canceled" | "aborted"
        )
    })
}

fn turn_running(turn: &Value) -> bool {
    turn_status(turn).is_some_and(|status| {
        matches!(
            status.as_str(),
            "running" | "inprogress" | "active" | "busy" | "pending"
        )
    })
}

fn turn_failed(turn: &Value) -> bool {
    turn_status(turn).is_some_and(|status| {
        matches!(
            status.as_str(),
            "failed" | "failure" | "error" | "systemerror"
        )
    })
}

pub(super) fn turn_assistant_status(turn: &Value) -> &'static str {
    if turn_running(turn) {
        "streaming"
    } else if turn_interrupted(turn) {
        "cancelled"
    } else if turn_failed(turn) {
        "failed"
    } else {
        "done"
    }
}

fn turn_error_message(turn: &Value) -> Option<String> {
    let error = turn.get("error")?;
    error
        .as_str()
        .map(str::to_owned)
        .or_else(|| string_field(error, "message"))
}

fn turn_status(turn: &Value) -> Option<String> {
    string_field(turn, "status").map(normalized_phase_or_status)
}

fn turn_has_final_assistant_message(turn: &Value) -> bool {
    turn.get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|item| is_final_assistant_message(&transcript_item(item)))
}

fn is_final_assistant_message(item: &Value) -> bool {
    match item_type(item).as_str() {
        "agentmessage" | "agentmessageevent" => assistant_message_phase_name(item)
            .map(|phase| !matches!(phase.as_str(), "analysis" | "commentary"))
            .unwrap_or(true),
        "message" => {
            let is_assistant = string_field(item, "role")
                .unwrap_or_default()
                .eq_ignore_ascii_case("assistant");
            is_assistant
                && assistant_message_phase_name(item)
                    .map(|phase| !matches!(phase.as_str(), "analysis" | "commentary"))
                    .unwrap_or(true)
        }
        _ => false,
    }
}

#[path = "transcript/message_projection.rs"]
mod message_projection;

use message_projection::{
    assistant_message_phase_name, collect_assistant_message, file_changes_block, guidance_block,
    is_internal_turn_abort_message, item_completed_at, item_timestamp, normalized_phase_or_status,
    plan_block, push_accumulated_assistant, push_reasoning_block, push_user_message_once,
    AssistantEmitContext, AssistantTurnAccumulation,
};
pub(crate) use message_projection::{
    normalized_user_request_content, visible_user_request_content,
};

#[path = "transcript/tool_projection.rs"]
mod tool_projection;

use tool_projection::{
    command_input_from_output, insert_command_execution_payload, insert_tool_output_fields,
    limit_content_field, merge_tool_output, tool_block, tool_call_id, tool_input, tool_status,
};

#[path = "transcript/image_generation.rs"]
mod image_generation;

use image_generation::{insert_image_generation_render_payload, ImageGenerationRenderContext};

#[path = "transcript/file_change_projection.rs"]
mod file_change_projection;

pub(crate) use file_change_projection::codex_file_change_content;

use file_change_projection::{
    file_changes, file_changes_from_file_change_item, file_changes_from_patch_apply_end,
    file_changes_from_patch_updated, merge_file_changes, patch_updated_item, patch_updated_item_id,
};

fn context_compaction_block(item: &Value, timestamp: i64) -> Value {
    let block_id = item_id(item, "context_compaction");
    json!({
        "id": block_id,
        "type": "tool",
        "tool_use_id": block_id,
        "tool_name": "context_compaction",
        // Provider history contains completed compactions; live cache items carry lifecycle status.
        "status": string_field(item, "status").unwrap_or_else(|| "done".to_owned()),
        "timestamp": timestamp,
    })
}

fn memory_citation(item: &Value) -> Option<Value> {
    item.get("memoryCitation")
        .or_else(|| item.get("memory_citation"))
        .filter(|value| value.is_object())
        .cloned()
}

#[cfg(test)]
#[path = "transcript/tests.rs"]
mod tests;
