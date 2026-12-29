// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::time::{sleep, Duration};

use crate::agents::CodexAppServerClient;
use crate::codex_phase::{codex_phase_is_final, codex_phase_name};
use crate::local::app_ipc::AppIpcError;

use super::transcript::normalized_user_request_content;
use super::util::{extract_text, item_type, string_field};

const CODEX_ITEM_PAGE_SIZE: usize = 100;
const CODEX_NAVIGATION_CURSOR_PREFIX: &str = "wework-codex-navigation:";
const CODEX_NAVIGATION_MAX_PAGES: usize = 10;
const CODEX_TRANSCRIPT_STARTUP_RETRY_ATTEMPTS: usize = 50;
const CODEX_TRANSCRIPT_STARTUP_RETRY_DELAY: Duration = Duration::from_millis(100);

#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) enum CodexTranscriptDirection {
    Ascending,
    Descending,
}

impl CodexTranscriptDirection {
    fn as_str(self) -> &'static str {
        match self {
            Self::Ascending => "asc",
            Self::Descending => "desc",
        }
    }
}

pub(crate) struct CodexTranscriptRequest<'a> {
    pub thread_id: &'a str,
    pub cursor: Option<&'a str>,
    pub limit: usize,
    pub direction: CodexTranscriptDirection,
    pub full_content: bool,
    pub bounded_items: bool,
    pub prefer_rollout_history: bool,
    pub include_context_usage: bool,
}

pub(crate) struct CodexTranscriptPage {
    pub thread: Value,
    pub before_cursor: Option<String>,
    pub after_cursor: Option<String>,
}

#[derive(Debug)]
pub(crate) struct CodexTranscriptError(pub(crate) AppIpcError);

impl From<String> for CodexTranscriptError {
    fn from(message: String) -> Self {
        Self(AppIpcError::new("codex_error", message))
    }
}

impl From<&str> for CodexTranscriptError {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

impl From<AppIpcError> for CodexTranscriptError {
    fn from(error: AppIpcError) -> Self {
        Self(error)
    }
}

impl std::fmt::Display for CodexTranscriptError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.message.fmt(formatter)
    }
}

#[derive(Clone)]
pub(crate) struct CodexTranscriptNavigationTurn {
    pub turn_id: String,
    pub cursor: Option<String>,
    pub user_message_id: Option<String>,
    pub prompt_preview: String,
    pub response_preview: String,
}

#[derive(Clone)]
pub(crate) struct CodexTranscriptNavigation {
    pub turns: Vec<CodexTranscriptNavigationTurn>,
    pub complete: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CodexNavigationCursor {
    page_backwards_cursor: String,
    descending_offset: usize,
}

pub(crate) fn codex_error_is_archived_thread(error: &str, thread_id: &str) -> bool {
    let error = error.to_ascii_lowercase();
    let thread = thread_id.to_ascii_lowercase();
    error.contains("is archived") && (thread.is_empty() || error.contains(&thread))
}

fn is_rollout_cursor(cursor: &str) -> bool {
    super::codex_rollout_page::is_cursor(cursor) || cursor.starts_with(ROLLOUT_CURSOR_PREFIX)
}

async fn try_load_rollout_transcript(
    thread: &Value,
    request: &CodexTranscriptRequest<'_>,
    require_complete: bool,
) -> Result<Option<CodexTranscriptPage>, CodexTranscriptError> {
    let has_item_cursor = request
        .cursor
        .is_some_and(super::codex_rollout_page::is_cursor);
    if has_item_cursor
        || (request.bounded_items && !request.full_content && request.cursor.is_none())
    {
        if let Some(page) = super::codex_rollout_page::load(
            thread.clone(),
            request.cursor.map(ToOwned::to_owned),
            request.direction,
            require_complete,
        )
        .await?
        {
            return Ok(Some(page));
        }
        if has_item_cursor {
            return Ok(None);
        }
    }
    load_rollout_transcript_page(thread, request).await
}

pub(crate) async fn load_codex_transcript(
    client: &CodexAppServerClient,
    request: CodexTranscriptRequest<'_>,
) -> Result<CodexTranscriptPage, CodexTranscriptError> {
    let thread = transcript_metadata(client, request.thread_id).await?;
    load_from_metadata(client, request, thread, None).await
}

pub(super) async fn transcript_metadata(
    client: &CodexAppServerClient,
    thread_id: &str,
) -> Result<Value, CodexTranscriptError> {
    let mut response = read_codex_thread_metadata(client, thread_id).await?;
    let mut thread = response["thread"].take();
    let object = thread
        .as_object_mut()
        .ok_or("thread/read returned a non-object thread")?;
    object.remove("turns");
    Ok(thread)
}

pub(super) fn history_next_cursor(page: &Value, exporting: bool) -> Result<Option<String>, String> {
    if !exporting {
        return Ok(string_field(page, "nextCursor"));
    }
    match page.get("nextCursor") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(cursor)) if !cursor.trim().is_empty() => Ok(Some(cursor.clone())),
        _ => Err("Invalid Codex history cursor".into()),
    }
}

pub(super) async fn load_from_metadata(
    client: &CodexAppServerClient,
    request: CodexTranscriptRequest<'_>,
    mut thread: Value,
    timeline_metadata: Option<&mut Option<super::codex_timeline::ExportMetadata>>,
) -> Result<CodexTranscriptPage, CodexTranscriptError> {
    if let Some(cursor) = request
        .cursor
        .map(super::codex_legacy_search::parse_legacy_context_cursor)
        .transpose()?
        .flatten()
    {
        return super::codex_legacy_search::load_legacy_context_page(
            thread,
            cursor,
            request.direction,
            request.limit,
        )
        .await
        .map_err(Into::into);
    }
    if let Some(cursor) = request
        .cursor
        .map(super::codex_transcript_search::parse_context_cursor)
        .transpose()?
        .flatten()
    {
        if cursor.is_history_start()
            && request.direction == CodexTranscriptDirection::Ascending
            && thread["historyMode"] == "legacy"
        {
            return super::codex_legacy_search::load_legacy_transcript_page(
                thread,
                None,
                request.direction,
                request.limit,
            )
            .await
            .map_err(Into::into);
        }
        return super::codex_transcript_search::load_context_page(
            client,
            thread,
            cursor,
            request.direction,
        )
        .await
        .map_err(Into::into);
    }
    if let Some(cursor) = request
        .cursor
        .map(super::codex_legacy_search::parse_legacy_search_cursor)
        .transpose()?
        .flatten()
    {
        return super::codex_legacy_search::load_legacy_search_match(thread, cursor)
            .await
            .map_err(Into::into);
    }
    if let Some(cursor) = request
        .cursor
        .map(super::codex_transcript_search::parse_search_cursor)
        .transpose()?
        .flatten()
    {
        return super::codex_transcript_search::load_search_match(client, thread, cursor)
            .await
            .map_err(Into::into);
    }
    if (!request.full_content && request.bounded_items && thread["historyMode"] == "legacy")
        || request
            .cursor
            .is_some_and(super::codex_legacy_search::is_legacy_page_cursor)
    {
        return super::codex_legacy_search::load_legacy_transcript_page(
            thread,
            request.cursor,
            request.direction,
            request.limit,
        )
        .await
        .map_err(Into::into);
    }
    let require_complete = timeline_metadata.is_some();
    let has_rollout_cursor = request.cursor.is_some_and(is_rollout_cursor);
    if request.prefer_rollout_history || has_rollout_cursor {
        if let Some(page) = try_load_rollout_transcript(&thread, &request, require_complete).await?
        {
            return Ok(page);
        }
        if has_rollout_cursor {
            return Err("Invalid or unavailable canonical rollout history for cursor".into());
        }
    } else if thread_uses_paginated_history(&thread) {
        if request.direction != CodexTranscriptDirection::Descending {
            return Err("Native timeline history only supports backwards pagination".into());
        }
        match super::codex_timeline::load_timeline_snapshot(
            client,
            thread.clone(),
            request.thread_id,
            request.cursor,
            request.limit,
            request.full_content,
            request.bounded_items,
            timeline_metadata,
        )
        .await
        {
            Ok(page) => return Ok(page),
            Err(error) if codex_error_is_archived_thread(&error.0.message, request.thread_id) => {
                if let Some(page) =
                    try_load_rollout_transcript(&thread, &request, require_complete).await?
                {
                    return Ok(page);
                }
            }
            Err(error) => return Err(error),
        }
    }
    let navigation_cursor = request
        .cursor
        .map(parse_navigation_cursor)
        .transpose()?
        .flatten();
    let resolved_navigation_cursor = if let Some(cursor) = navigation_cursor.as_ref() {
        if request.direction != CodexTranscriptDirection::Descending {
            return Err("Codex navigation cursors only support descending pagination".into());
        }
        Some(resolve_navigation_cursor(client, request.thread_id, cursor).await?)
    } else {
        None
    };
    let request_cursor = resolved_navigation_cursor.as_deref().or(request.cursor);
    let mut cursor = request_cursor.map(ToOwned::to_owned);
    let mut turns = Vec::new();
    let mut backwards_cursor = None;
    let mut seen_cursors = HashSet::new();
    if let Some(cursor) = cursor.as_ref() {
        seen_cursors.insert(cursor.clone());
    }

    loop {
        let mut page = load_turn_page(
            client,
            request.thread_id,
            cursor.as_deref(),
            request.limit,
            request.direction,
            false,
        )
        .await?;
        if backwards_cursor.is_none() {
            backwards_cursor = string_field(&page, "backwardsCursor");
        }
        let page_turns = page
            .get_mut("data")
            .and_then(Value::as_array_mut)
            .ok_or("thread/turns/list returned no data")?;
        turns.append(page_turns);

        let next_cursor = history_next_cursor(&page, require_complete)?;
        if !request.full_content || next_cursor.is_none() {
            if request.direction == CodexTranscriptDirection::Descending {
                turns.reverse();
            }
            thread["turns"] = Value::Array(turns);
            let (before_cursor, after_cursor) =
                if request.direction == CodexTranscriptDirection::Descending {
                    (next_cursor, backwards_cursor)
                } else {
                    (backwards_cursor, next_cursor)
                };
            return Ok(CodexTranscriptPage {
                thread,
                before_cursor,
                after_cursor,
            });
        }
        let next_cursor = next_cursor.expect("checked above");
        if !seen_cursors.insert(next_cursor.clone()) {
            return Err("thread/turns/list returned a repeated cursor".into());
        }
        cursor = Some(next_cursor);
    }
}

pub(crate) async fn read_codex_thread_metadata(
    client: &CodexAppServerClient,
    thread_id: &str,
) -> Result<Value, String> {
    for attempt in 0..CODEX_TRANSCRIPT_STARTUP_RETRY_ATTEMPTS {
        match client
            .request(
                "thread/read",
                json!({"threadId": thread_id, "includeTurns": false}),
            )
            .await
        {
            Ok(response) => {
                if attempt > 0 {
                    eprintln!(
                        "Codex rollout metadata recovered after transcript startup retry: \
                         thread_id={thread_id} attempts={attempt}"
                    );
                }
                return Ok(response);
            }
            Err(error)
                if codex_thread_metadata_is_pending(&error)
                    && attempt + 1 < CODEX_TRANSCRIPT_STARTUP_RETRY_ATTEMPTS =>
            {
                eprintln!(
                    "Codex rollout metadata is not ready; retrying transcript startup: \
                     thread_id={thread_id} attempt={}",
                    attempt + 1
                );
                sleep(CODEX_TRANSCRIPT_STARTUP_RETRY_DELAY).await;
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("Codex thread metadata retry loop always returns")
}

fn codex_thread_metadata_is_pending(error: &str) -> bool {
    let normalized = error.to_ascii_lowercase();
    normalized.contains("failed to read session metadata")
        && normalized.contains("rollout")
        && normalized.contains("is empty")
}

async fn try_load_rollout_navigation(
    thread: &Value,
) -> Result<Option<CodexTranscriptNavigation>, String> {
    let Some(path) = string_field(thread, "path") else {
        return Ok(None);
    };
    let Some(rollout) = read_rollout_transcript(path, false)
        .await
        .map_err(|error| error.to_string())?
    else {
        return Ok(None);
    };
    let turns = rollout.turns;
    let mut navigation_turns = Vec::with_capacity(turns.len());
    for (index, turn) in turns.into_iter().enumerate() {
        let turn_id = string_field(&turn, "id")
            .ok_or_else(|| "canonical Codex rollout returned a turn without id".to_owned())?;
        navigation_turns.push(navigation_turn(
            &turn,
            turn_id,
            Some(rollout_cursor(index + 1)),
        ));
    }
    Ok(Some(CodexTranscriptNavigation {
        turns: navigation_turns,
        complete: true,
    }))
}

pub(crate) async fn load_codex_transcript_navigation(
    client: &CodexAppServerClient,
    thread: &Value,
    thread_id: &str,
    prefer_rollout_history: bool,
) -> Result<CodexTranscriptNavigation, String> {
    if prefer_rollout_history {
        if let Some(navigation) = try_load_rollout_navigation(thread).await? {
            return Ok(navigation);
        }
    }

    let mut cursor = None;
    let mut turns = Vec::new();
    let mut seen_cursors = HashSet::new();
    for _ in 0..CODEX_NAVIGATION_MAX_PAGES {
        let page = match request_codex_turn_page(
            client,
            json!({
                "threadId": thread_id,
                "cursor": cursor,
                "limit": CODEX_ITEM_PAGE_SIZE,
                "sortDirection": "desc",
                "itemsView": "summary",
            }),
        )
        .await
        {
            Ok(page) => page,
            Err(error) if cursor.is_none() && codex_error_is_archived_thread(&error, thread_id) => {
                if let Some(navigation) = try_load_rollout_navigation(thread).await? {
                    return Ok(navigation);
                }
                return Err(error);
            }
            Err(error) => return Err(error),
        };
        let page_backwards_cursor = string_field(&page, "backwardsCursor");
        let page_turns = page
            .get("data")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for (descending_offset, turn) in page_turns.into_iter().enumerate() {
            let turn_id = string_field(&turn, "id").ok_or_else(|| {
                "thread/turns/list returned a navigation turn without id".to_owned()
            })?;
            let cursor = if thread_uses_paginated_history(thread) {
                Some(super::codex_timeline::turn_cursor(&turn_id))
            } else {
                page_backwards_cursor
                    .as_ref()
                    .map(|page_cursor| navigation_cursor(page_cursor, descending_offset))
            };
            turns.push(navigation_turn(&turn, turn_id, cursor));
        }
        let Some(next_cursor) = string_field(&page, "nextCursor") else {
            turns.reverse();
            return Ok(CodexTranscriptNavigation {
                turns,
                complete: true,
            });
        };
        if !seen_cursors.insert(next_cursor.clone()) {
            return Err("thread/turns/list returned a repeated navigation cursor".to_owned());
        }
        cursor = Some(next_cursor);
    }
    Ok(CodexTranscriptNavigation {
        turns: Vec::new(),
        complete: false,
    })
}

fn navigation_turn(
    turn: &Value,
    turn_id: String,
    cursor: Option<String>,
) -> CodexTranscriptNavigationTurn {
    let items = turn.get("items").and_then(Value::as_array);
    let preview = |kind: &str| {
        items
            .into_iter()
            .flatten()
            .find(|item| item_type(item) == kind)
            .and_then(extract_text)
            .unwrap_or_default()
    };
    let user_message_id = items
        .into_iter()
        .flatten()
        .find(|item| item_type(item) == "usermessage")
        .and_then(|item| {
            string_field(item, "clientId")
                .or_else(|| string_field(item, "client_id"))
                .or_else(|| string_field(item, "id"))
        });
    let response = items
        .into_iter()
        .flatten()
        .find(|item| {
            item_type(item) == "agentmessage"
                && codex_phase_is_final(codex_phase_name(item).as_deref())
        })
        .and_then(extract_text)
        .or_else(|| {
            let response = preview("agentmessage");
            (!response.is_empty()).then_some(response)
        })
        .or_else(|| {
            turn.get("error")
                .and_then(|error| string_field(error, "message"))
        })
        .unwrap_or_default();
    CodexTranscriptNavigationTurn {
        turn_id,
        cursor,
        user_message_id,
        prompt_preview: normalized_user_request_content(&preview("usermessage")),
        response_preview: response,
    }
}

fn navigation_cursor(page_backwards_cursor: &str, descending_offset: usize) -> String {
    serde_json::to_string(&CodexNavigationCursor {
        page_backwards_cursor: page_backwards_cursor.to_owned(),
        descending_offset,
    })
    .map(|encoded| format!("{CODEX_NAVIGATION_CURSOR_PREFIX}{encoded}"))
    .expect("Codex navigation cursor should always serialize")
}

fn parse_navigation_cursor(cursor: &str) -> Result<Option<CodexNavigationCursor>, String> {
    let Some(encoded) = cursor.strip_prefix(CODEX_NAVIGATION_CURSOR_PREFIX) else {
        return Ok(None);
    };
    serde_json::from_str(encoded)
        .map(Some)
        .map_err(|error| format!("invalid Codex navigation cursor: {error}"))
}

async fn resolve_navigation_cursor(
    client: &CodexAppServerClient,
    thread_id: &str,
    cursor: &CodexNavigationCursor,
) -> Result<String, String> {
    if cursor.descending_offset == 0 {
        return Ok(cursor.page_backwards_cursor.clone());
    }
    let page = request_codex_turn_page(
        client,
        json!({
            "threadId": thread_id,
            "cursor": cursor.page_backwards_cursor,
            "limit": cursor.descending_offset,
            "sortDirection": "desc",
            "itemsView": "notLoaded",
        }),
    )
    .await?;
    string_field(&page, "nextCursor")
        .ok_or_else(|| "Codex navigation cursor did not resolve to the requested turn".to_owned())
}

const ROLLOUT_CURSOR_PREFIX: &str = "wework-rollout:";

async fn load_rollout_transcript_page(
    metadata: &Value,
    request: &CodexTranscriptRequest<'_>,
) -> Result<Option<CodexTranscriptPage>, CodexTranscriptError> {
    if request
        .cursor
        .is_some_and(|cursor| !cursor.starts_with(ROLLOUT_CURSOR_PREFIX))
    {
        return Ok(None);
    }
    let Some(path) = string_field(metadata, "path") else {
        return Ok(None);
    };
    let collect_usage = request.include_context_usage
        && super::codex_rollout::thread_context_usage(metadata).is_none();
    let Some(RolloutTranscript {
        mut turns,
        context_usage,
    }) = read_rollout_transcript(path, collect_usage).await?
    else {
        return Ok(None);
    };
    let mut thread = metadata.clone();
    if request.include_context_usage {
        thread["rolloutContextIndexed"] = json!(true);
        if let Some(usage) = context_usage {
            thread["tokenUsage"] = usage;
        }
    }
    if request.full_content {
        thread["turns"] = Value::Array(turns);
        return Ok(Some(CodexTranscriptPage {
            thread,
            before_cursor: None,
            after_cursor: None,
        }));
    }

    let turn_count = turns.len();
    let cursor = request
        .cursor
        .map(parse_rollout_cursor)
        .transpose()?
        .unwrap_or(match request.direction {
            CodexTranscriptDirection::Ascending => 0,
            CodexTranscriptDirection::Descending => turn_count,
        })
        .min(turn_count);
    let (start, end) = match request.direction {
        CodexTranscriptDirection::Ascending => {
            (cursor, cursor.saturating_add(request.limit).min(turn_count))
        }
        CodexTranscriptDirection::Descending => (cursor.saturating_sub(request.limit), cursor),
    };
    let page_turns = turns.drain(start..end).collect();
    let before_cursor = (start > 0).then(|| rollout_cursor(start));
    let after_cursor = (end < turn_count).then(|| rollout_cursor(end));
    thread["turns"] = Value::Array(page_turns);
    Ok(Some(CodexTranscriptPage {
        thread,
        before_cursor,
        after_cursor,
    }))
}

#[derive(Debug)]
struct RolloutTranscript {
    turns: Vec<Value>,
    context_usage: Option<Value>,
}

async fn read_rollout_transcript(
    path: String,
    collect_usage: bool,
) -> Result<Option<RolloutTranscript>, CodexTranscriptError> {
    super::transcript_work::run(move |cancellation| {
        let file = match std::fs::File::open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(AppIpcError::new(
                    "codex_error",
                    format!("failed to read canonical Codex rollout {path}: {error}"),
                ));
            }
        };
        rollout_turns_reader(BufReader::new(file), collect_usage, &|| {
            cancellation.check()
        })
        .map(Some)
    })
    .await
    .map_err(Into::into)
}

#[cfg(test)]
fn rollout_turns(text: &str) -> Result<Vec<Value>, String> {
    rollout_turns_reader(std::io::Cursor::new(text), false, &|| Ok(()))
        .map(|rollout| rollout.turns)
        .map_err(|error| error.message)
}

fn rollout_turns_reader(
    mut reader: impl BufRead,
    collect_usage: bool,
    checkpoint: &dyn Fn() -> Result<(), AppIpcError>,
) -> Result<RolloutTranscript, AppIpcError> {
    let mut turns = Vec::<Value>::new();
    let mut context_usage = None;
    let mut turn_indexes = HashMap::<String, usize>::new();
    let mut line = String::new();
    loop {
        checkpoint()?;
        line.clear();
        if reader.read_line(&mut line).map_err(|error| {
            AppIpcError::new(
                "codex_error",
                format!("failed to read Codex rollout: {error}"),
            )
        })? == 0
        {
            break;
        }
        if line.trim().is_empty() {
            continue;
        }
        let mut value: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(error)
                if !line.ends_with('\n')
                    && error.classify() == serde_json::error::Category::Eof =>
            {
                break;
            }
            Err(error) => {
                return Err(AppIpcError::new(
                    "codex_error",
                    format!("canonical Codex rollout is invalid JSONL: {error}"),
                ));
            }
        };
        if collect_usage {
            if let Some(usage) = super::codex_rollout::record_context_usage(&value) {
                context_usage = Some(usage);
            }
        }
        if value["type"].as_str().map(str::trim) != Some("event_msg") {
            continue;
        }
        let Some(payload) = value.get_mut("payload") else {
            continue;
        };
        let event_type = string_field(payload, "type").unwrap_or_default();
        let Some(turn_id) =
            string_field(payload, "turn_id").or_else(|| string_field(payload, "turnId"))
        else {
            continue;
        };
        let turn_index = *turn_indexes.entry(turn_id.clone()).or_insert_with(|| {
            turns.push(json!({
                "id": turn_id,
                "items": [],
                "itemsView": "full",
                "status": "inProgress",
            }));
            turns.len() - 1
        });
        let turn = &mut turns[turn_index];
        match event_type.as_str() {
            "task_started" | "turn_started" => {
                if let Some(started_at) = payload.get("started_at").and_then(Value::as_i64) {
                    turn["startedAt"] = json!(started_at.saturating_mul(1_000));
                }
            }
            "item_completed" => {
                if let Some(item) = payload.get_mut("item").map(Value::take) {
                    turn["items"]
                        .as_array_mut()
                        .expect("rollout turn items must be an array")
                        .push(item);
                }
            }
            "task_complete" | "turn_complete" => {
                turn["status"] = Value::String("completed".to_owned());
                if let Some(completed_at) = payload.get("completed_at").and_then(Value::as_i64) {
                    turn["completedAt"] = json!(completed_at.saturating_mul(1_000));
                }
                if let Some(duration_ms) = payload.get("duration_ms").and_then(Value::as_i64) {
                    turn["durationMs"] = json!(duration_ms);
                }
            }
            "turn_aborted" => {
                turn["status"] = Value::String("interrupted".to_owned());
            }
            _ => {}
        }
    }
    turns.retain(|turn| {
        turn.get("items")
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty())
    });
    Ok(RolloutTranscript {
        turns,
        context_usage,
    })
}

fn parse_rollout_cursor(cursor: &str) -> Result<usize, String> {
    cursor
        .strip_prefix(ROLLOUT_CURSOR_PREFIX)
        .and_then(|value| value.parse::<usize>().ok())
        .ok_or_else(|| "invalid canonical rollout cursor".to_owned())
}

fn rollout_cursor(index: usize) -> String {
    format!("{ROLLOUT_CURSOR_PREFIX}{index}")
}

async fn load_turn_page(
    client: &CodexAppServerClient,
    thread_id: &str,
    cursor: Option<&str>,
    limit: usize,
    direction: CodexTranscriptDirection,
    paginated_history: bool,
) -> Result<Value, String> {
    request_codex_turn_page(
        client,
        json!({
            "threadId": thread_id,
            "cursor": cursor,
            "limit": limit,
            "sortDirection": direction.as_str(),
            "itemsView": turn_items_view(paginated_history),
        }),
    )
    .await
}

pub(super) async fn request_codex_turn_page(
    client: &CodexAppServerClient,
    params: Value,
) -> Result<Value, String> {
    request_codex_history_page(|| client.request("thread/turns/list", params.clone())).await
}

pub(super) async fn request_codex_history_page<F>(request: impl Fn() -> F) -> Result<Value, String>
where
    F: std::future::Future<Output = Result<Value, String>>,
{
    for attempt in 0..CODEX_TRANSCRIPT_STARTUP_RETRY_ATTEMPTS {
        match request().await {
            Ok(response) => return Ok(response),
            Err(error)
                if codex_turn_history_is_pending(&error)
                    && attempt + 1 < CODEX_TRANSCRIPT_STARTUP_RETRY_ATTEMPTS =>
            {
                sleep(CODEX_TRANSCRIPT_STARTUP_RETRY_DELAY).await;
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("Codex turn history retry loop always returns")
}

fn codex_turn_history_is_pending(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains("list_turns is not supported yet")
        || error == "thread/timeline/list is not supported yet"
}

pub(super) fn thread_uses_paginated_history(thread: &Value) -> bool {
    string_field(thread, "historyMode").as_deref() == Some("paginated")
}

fn turn_items_view(paginated_history: bool) -> &'static str {
    if paginated_history {
        "notLoaded"
    } else {
        "full"
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        codex_thread_metadata_is_pending, codex_turn_history_is_pending, history_next_cursor,
        load_rollout_transcript_page, rollout_turns, CodexTranscriptDirection,
        CodexTranscriptRequest,
    };

    #[test]
    fn full_rollout_reads_stop_at_record_checkpoints_and_preserve_runtime_error_codes() {
        let record = json!({"type":"event_msg","payload":{
            "type":"item_completed","turn_id":"turn-1",
            "item":{"id":"item-1","type":"agentMessage","text":"complete"}
        }});
        let records = format!("{record}\n{record}\n");
        let checkpoints = std::cell::Cell::new(0);
        let error = super::rollout_turns_reader(std::io::Cursor::new(records), false, &|| {
            checkpoints.set(checkpoints.get() + 1);
            if checkpoints.get() == 2 {
                Err(super::AppIpcError::new("request_cancelled", "cancelled"))
            } else {
                Ok(())
            }
        })
        .unwrap_err();

        let error = super::CodexTranscriptError::from(error);
        assert_eq!(error.0.code, "request_cancelled");
        assert_eq!(checkpoints.get(), 2);
    }

    #[test]
    fn export_distinguishes_invalid_cursor_from_the_last_page() {
        for value in [json!(42), json!(" "), json!([])] {
            assert!(history_next_cursor(&json!({"nextCursor":value}), true).is_err());
        }
        assert_eq!(
            history_next_cursor(&json!({"nextCursor":null}), true).unwrap(),
            None
        );
        assert_eq!(
            history_next_cursor(&json!({"nextCursor":"opaque"}), true)
                .unwrap()
                .as_deref(),
            Some("opaque")
        );
    }

    #[test]
    fn retries_only_transient_codex_transcript_startup_errors() {
        assert!(codex_thread_metadata_is_pending(
            "failed to read thread: thread-store internal error: failed to read session metadata \
             /tmp/rollout.jsonl: rollout at /tmp/rollout.jsonl is empty"
        ));
        assert!(!codex_thread_metadata_is_pending(
            "failed to read thread: thread not found"
        ));
        assert!(!codex_thread_metadata_is_pending(
            "failed to read session metadata /tmp/rollout.jsonl: permission denied"
        ));
        assert!(codex_turn_history_is_pending(
            "list_turns is not supported yet"
        ));
        assert!(!codex_turn_history_is_pending(
            "thread/turns/list returned a repeated cursor"
        ));
    }

    #[test]
    fn navigation_previews_itemless_turn_failure() {
        let turn = json!({
            "items": [],
            "status": "failed",
            "error": {"message": "Request failed before producing items"},
        });
        let entry = super::navigation_turn(&turn, "failed-turn".into(), Some("cursor".into()));
        assert_eq!(entry.user_message_id, None);
        assert_eq!(entry.prompt_preview, "");
        assert_eq!(
            entry.response_preview,
            "Request failed before producing items"
        );
        assert_eq!(entry.cursor.as_deref(), Some("cursor"));
    }

    #[test]
    fn navigation_prefers_final_response_and_preserves_original_user_identity() {
        let turn = json!({"items": [
            {"id":"user-native", "clientId":"user-client", "type":"userMessage", "text":"Original request"},
            {"type":"agentMessage", "phase":"commentary", "text":"Working"},
            {"type":"userMessage", "id":"guidance", "text":"Continue"},
            {"type":"agentMessage", "phase":"final_answer", "text":"Finished"},
            {"type":"agentMessage", "phase":"commentary", "text":"Later commentary"}
        ]});
        let entry = super::navigation_turn(&turn, "turn-1".into(), None);
        assert_eq!(entry.user_message_id.as_deref(), Some("user-client"));
        assert_eq!(entry.prompt_preview, "Original request");
        assert_eq!(entry.response_preview, "Finished");
    }

    #[test]
    fn ignores_only_an_unterminated_partial_final_rollout_record() {
        let complete = json!({
            "type": "event_msg",
            "payload": {
                "type": "item_completed",
                "turn_id": "turn-1",
                "item": {"id": "user-1", "type": "UserMessage"},
            },
        })
        .to_string();
        let turns = rollout_turns(&format!("{complete}\n{{\"type\":\"event_msg\""))
            .expect("partial final writes should not hide completed records");

        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0]["id"], "turn-1");
        assert!(rollout_turns(&format!(
            "{complete}\n{{\"type\":\"event_msg\"\n{complete}\n"
        ))
        .is_err());
        assert!(rollout_turns(&format!("{complete}\nnot-json")).is_err());
    }

    #[tokio::test]
    async fn rollout_page_carries_the_latest_valid_context_usage_with_its_turns() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let usage = |total| {
            json!({
                "type": "token_count",
                "info": {
                    "total_token_usage": {"total_tokens": total},
                    "last_token_usage": {"total_tokens": 2},
                    "model_context_window": 200
                }
            })
        };
        let records = [
            usage(10),
            json!({"type":"event_msg","payload":{
                "type":"item_completed","turn_id":"turn-1",
                "item":{"id":"user-1","type":"userMessage"}
            }}),
            json!({"type":"response_item","payload":usage(20)}),
            json!({"type":"event_msg","payload":{"type":"token_count","info":null}}),
        ];
        std::fs::write(file.path(), records.map(|line| line.to_string()).join("\n")).unwrap();
        let metadata = json!({"path":file.path()});
        let request = CodexTranscriptRequest {
            thread_id: "thread-1",
            cursor: None,
            limit: 1,
            direction: CodexTranscriptDirection::Descending,
            full_content: true,
            bounded_items: false,
            prefer_rollout_history: true,
            include_context_usage: true,
        };
        let page = load_rollout_transcript_page(&metadata, &request)
            .await
            .unwrap()
            .unwrap();
        drop(file);

        assert_eq!(page.thread["turns"][0]["items"][0]["id"], "user-1");
        let usage = super::super::codex_rollout::rollout_context_usage(&page.thread).unwrap();
        assert_eq!(usage["total"]["totalTokens"], 20);
    }
}
