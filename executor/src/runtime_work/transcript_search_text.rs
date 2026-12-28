// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{HashMap, HashSet},
    sync::OnceLock,
};

use regex::Regex;
use serde_json::{json, Value};

use super::{
    transcript::{search_transcript_messages, visible_user_request_content},
    transcript_search_annotations::assistant_annotation_ranges,
    transcript_search_projection::{MappedSource, SearchRegion},
    util::{item_type, string_field},
};

const STAND_IN_ACTIVITY: &str = "stand_in_activity";

pub(super) fn is_host_activity_prompt(value: &Value) -> bool {
    value["source"]["source"] == STAND_IN_ACTIVITY
        || value["clientUserMessageId"]
            .as_str()
            .or_else(|| value["client_user_message_id"].as_str())
            .or_else(|| value["id"].as_str())
            .is_some_and(|id| id.starts_with("runtime-retry-continuation-auth-"))
}

#[derive(Default)]
pub(super) struct AsyncReplySearchProjection {
    pending: Vec<(String, Vec<String>)>,
    replies: HashMap<String, (String, Vec<String>)>,
}

impl AsyncReplySearchProjection {
    pub(super) fn reply_source(&self, item_id: &str) -> Option<&str> {
        self.replies.get(item_id).map(|reply| reply.0.as_str())
    }

    pub(super) fn reply_questions(&self, item_id: &str) -> Option<&[String]> {
        self.replies.get(item_id).map(|reply| reply.1.as_slice())
    }

    /// Match chat-core's next nonempty user reply, with the last valid question group winning.
    pub(super) fn message_text(&mut self, message: &Value, source: &str) -> Option<String> {
        if message["role"] == "assistant" {
            let questions = async_question_prompts(message);
            if !questions.is_empty() {
                self.pending.push((source.to_owned(), questions));
            }
            return None;
        }
        if message["role"] != "user" || is_host_activity_prompt(message) {
            return None;
        }
        let content =
            visible_comment_request_content(message["content"].as_str().unwrap_or_default());
        if content.trim().is_empty() {
            return Some(ordinary_user_search_text(content));
        }
        let groups = std::mem::take(&mut self.pending);
        for (source, questions) in groups.into_iter().rev() {
            let answers = if questions.len() == 1 {
                vec![content.trim()]
            } else {
                content
                    .lines()
                    .map(str::trim)
                    .filter(|line| !line.is_empty())
                    .collect()
            };
            if questions.len() != answers.len() {
                continue;
            }
            let text = questions
                .iter()
                .zip(answers)
                .map(|(question, answer)| format!("{question}\n{answer}"))
                .collect::<Vec<_>>()
                .join("\n");
            if let Some(id) = message["id"].as_str() {
                self.replies.insert(id.to_owned(), (source, questions));
            }
            return Some(text);
        }
        Some(ordinary_user_search_text(content))
    }
}

fn ordinary_user_search_text(content: &str) -> String {
    let content = visible_user_request_content(content);
    // UserMessage normalizes plan confirmations only outside async reply rows.
    let content = if content
        .trim_start()
        .starts_with("PLEASE IMPLEMENT THIS PLAN:")
    {
        "是的，执行此计划"
    } else {
        content
    };
    markdown_search_text(content)
}

fn user_search_region(id: &str, raw: &str, visible: &str) -> SearchRegion {
    let content = visible_comment_request_content(raw);
    let request = visible_user_request_content(content);
    let mut source = MappedSource::new(id, raw);
    if ordinary_user_search_text(content) != visible {
        let start = content.as_ptr() as usize - raw.as_ptr() as usize;
        source.remove([start + content.len()..raw.len(), 0..start]);
        return source.reply_region(id, visible);
    }
    let start = request.as_ptr() as usize - raw.as_ptr() as usize;
    source.remove([start + request.len()..raw.len(), 0..start]);
    if request
        .trim_start()
        .starts_with("PLEASE IMPLEMENT THIS PLAN:")
    {
        source.projected_plain_region(id, visible)
    } else {
        source.markdown_region(id)
    }
}

/// Match chat-core's parseCodeCommentContexts before associating async answers.
fn visible_comment_request_content(content: &str) -> &str {
    const INSTRUCTION: &str = "The user attached the following comments. Treat browser_annotation items as comments on parts of the visible web page, and code_selection items as comments on selected code.";
    static CONTEXT: OnceLock<Regex> = OnceLock::new();
    let Some(block) = CONTEXT
        .get_or_init(|| {
            Regex::new(r"(?s)<workspace_comment_context>.*?</workspace_comment_context>\s*$")
                .expect("valid comment context regex")
        })
        .find(content)
    else {
        return content;
    };
    let inner = block.as_str();
    if !inner.contains(INSTRUCTION) {
        return content;
    }
    let Some((start, end)) = inner.find('[').zip(inner.rfind(']')) else {
        return content;
    };
    if end <= start {
        return content;
    }
    let Ok(Value::Array(comments)) = serde_json::from_str(&inner[start..=end]) else {
        return content;
    };
    if !comments.iter().any(valid_comment_context) {
        return content;
    }
    content[..block.start()].trim()
}

fn valid_comment_context(comment: &Value) -> bool {
    comment["commentNumber"].is_number()
        && matches!(
            comment["source"].as_str(),
            Some("browser_annotation" | "code_selection")
        )
        && [
            "location",
            "filePath",
            "fileName",
            "selectedText",
            "userComment",
        ]
        .iter()
        .all(|field| comment[field].is_string())
}

fn async_question_prompts(message: &Value) -> Vec<String> {
    message["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|block| {
            let payload = block
                .get("renderPayload")
                .or_else(|| block.get("render_payload"));
            payload
                .filter(|payload| {
                    block["type"] == "tool"
                        && payload["kind"] == "request_user_input"
                        && payload["delivery"] == "async"
                })
                .and_then(|payload| payload["questions"].as_array())
                .into_iter()
                .flatten()
                .enumerate()
                .map(|(index, question)| {
                    question["question"]
                        .as_str()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .or_else(|| {
                            question["id"]
                                .as_str()
                                .map(str::trim)
                                .filter(|value| !value.is_empty())
                        })
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("question_{}", index + 1))
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

#[derive(Clone, Default)]
pub(super) struct SearchUserPresentations {
    pub restored: HashMap<String, String>,
    pub activity_clients: HashSet<String>,
    pub activity_turns: HashSet<String>,
    pub hidden_clients: HashSet<String>,
    pub hidden_turn_prompts: HashSet<String>,
}

/// Index the same item projection that transcript hydration sends to the renderer.
#[cfg(test)]
pub(super) fn codex_turn_search_regions(
    turn: &Value,
    presentations: &SearchUserPresentations,
    root_thread_id: Option<&str>,
    projection: &mut AsyncReplySearchProjection,
) -> Vec<SearchRegion> {
    codex_turn_search_regions_with_mode(turn, presentations, root_thread_id, projection, false)
}

pub(super) fn codex_turn_search_regions_with_mode(
    turn: &Value,
    presentations: &SearchUserPresentations,
    root_thread_id: Option<&str>,
    projection: &mut AsyncReplySearchProjection,
    outcome_only: bool,
) -> Vec<SearchRegion> {
    let mut turn = turn.clone();
    restore_search_user_content(&mut turn, &presentations.restored);
    let mut messages = search_transcript_messages(&json!({"id": root_thread_id, "turns": [turn]}));
    // Only a single native prompt can inherit presentation metadata by turn.
    let turn_id = turn["id"].as_str().unwrap_or_default();
    let hidden = presentations.hidden_turn_prompts.contains(turn_id);
    let activity = presentations.activity_turns.contains(turn_id);
    let single_prompt = (hidden || activity)
        && messages
            .iter()
            .filter(|message| message["role"] == "user")
            .take(2)
            .count()
            == 1;
    messages.retain_mut(|message| {
        if message["role"] != "user" {
            return true;
        }
        let client_id =
            string_field(message, "clientUserMessageId").or_else(|| string_field(message, "id"));
        if (hidden && single_prompt)
            || client_id
                .as_ref()
                .is_some_and(|id| presentations.hidden_clients.contains(id))
        {
            return false;
        }
        if message["clientUserMessageId"]
            .as_str()
            .map_or(activity && single_prompt, |id| {
                presentations.activity_clients.contains(id)
            })
        {
            message["source"] = json!({"source":STAND_IN_ACTIVITY});
            return true;
        }
        if let Some(content) = client_id.and_then(|id| presentations.restored.get(&id)) {
            // Empty UI bodies must also override provider-injected attachment text.
            message["content"] = json!(content);
        }
        true
    });
    projection.replies.clear();
    let source = turn["id"].as_str().unwrap_or_default();
    let user_texts = messages
        .iter()
        .filter_map(|message| {
            let text = projection.message_text(message, source)?;
            Some((message["id"].as_str()?.to_owned(), text))
        })
        .collect::<HashMap<_, _>>();
    let mut items = Vec::new();
    for message in &messages {
        if message["role"] == "user" {
            items.push(json!({"id": message["id"], "type": "user_message", "message": message}));
        } else if let Some(runtime_items) = message["runtimeItems"].as_array() {
            items.extend(runtime_items.iter().cloned());
        }
    }
    let terminal = messages.last().unwrap_or(&Value::Null);
    let status = terminal
        .get("runtimeStatus")
        .or_else(|| terminal.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("done");
    let error = terminal.get("error").and_then(Value::as_str);
    canonical_turn_search_regions_with_mode(
        &json!({"items":items, "status":status, "error":error}),
        &user_texts,
        outcome_only,
    )
}

/// Cache and provider adapters share the renderer's user-delimited segments.
#[cfg(test)]
pub(super) fn canonical_turn_search_regions(
    turn: &Value,
    user_texts: &HashMap<String, String>,
) -> Vec<SearchRegion> {
    canonical_turn_search_regions_with_mode(turn, user_texts, false)
}

pub(super) fn canonical_turn_search_regions_with_mode(
    turn: &Value,
    user_texts: &HashMap<String, String>,
    outcome_only: bool,
) -> Vec<SearchRegion> {
    let Some(items) = turn["items"].as_array() else {
        return Vec::new();
    };
    let status = turn
        .get("runtimeStatus")
        .filter(|value| !value.is_null())
        .or_else(|| turn.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("done");
    let error = turn.get("error").and_then(Value::as_str);
    let mut regions = Vec::new();
    let mut start = 0;
    for (index, item) in items.iter().enumerate() {
        if item["type"] != "user_message" {
            continue;
        }
        regions.extend(segment_search_regions(
            &items[start..index],
            "done",
            None,
            outcome_only,
        ));
        // Hidden notifications still separate the surrounding assistant replies.
        start = index + 1;
        if is_host_activity_prompt(&item["message"]) {
            continue;
        }
        if let Some(id) = item["id"].as_str() {
            let raw = item["message"]["content"].as_str().unwrap_or_default();
            let text = user_texts
                .get(id)
                .cloned()
                .unwrap_or_else(|| ordinary_user_search_text(raw));
            regions.push(user_search_region(id, raw, &text));
        }
    }
    regions.extend(segment_search_regions(
        &items[start..],
        status,
        error,
        outcome_only,
    ));
    regions
}

fn segment_search_regions(
    items: &[Value],
    status: &str,
    error: Option<&str>,
    outcome_only: bool,
) -> Vec<SearchRegion> {
    if outcome_only {
        projected_outcome_segment_search_regions(items, status, error)
    } else {
        projected_segment_search_regions(items, status, error)
    }
}

enum OutcomeItem<'a> {
    Text { id: &'a str, source: MappedSource },
    Block,
}

fn is_kept_outcome_block(block: &Value) -> bool {
    if block["type"] != "tool" {
        return false;
    }
    let Some(payload) = block
        .get("renderPayload")
        .or_else(|| block.get("render_payload"))
    else {
        return false;
    };
    let kind = payload["kind"].as_str();
    kind == Some("request_user_input")
        || (kind == Some("image_generation") && block["status"] == "done")
}

/// Match conversationOutcomePresentation.ts: keep assistant_text items and the first
/// pre-reply text block as independent bubbles, dropping later commentary blocks.
fn projected_outcome_segment_search_regions(
    items: &[Value],
    status: &str,
    error: Option<&str>,
) -> Vec<SearchRegion> {
    let mut has_reply = false;
    let mut outcome_items = Vec::new();
    for item in items {
        if item["type"] == "assistant_text" {
            let Some(id) = item["id"].as_str() else {
                continue;
            };
            let content = item["content"].as_str().unwrap_or_default();
            let mut source = MappedSource::new(id, content);
            remove_codex_ui_directives(&mut source);
            if !source.text().trim().is_empty() {
                has_reply = true;
                outcome_items.push(OutcomeItem::Text { id, source });
            }
            continue;
        }
        if item["type"] != "block" {
            continue;
        }
        let block = &item["block"];
        if is_kept_outcome_block(block) {
            outcome_items.push(OutcomeItem::Block);
            continue;
        }
        if has_reply || block["type"] != "text" {
            continue;
        }
        let Some(id) = item["id"].as_str() else {
            continue;
        };
        let content = block["content"].as_str().unwrap_or_default();
        if !content.trim().is_empty() {
            has_reply = true;
            outcome_items.push(OutcomeItem::Text {
                id,
                source: MappedSource::new(id, content),
            });
        }
    }
    let outcome_len = outcome_items.len();
    let mut regions = Vec::new();
    for (index, item) in outcome_items.into_iter().enumerate() {
        let OutcomeItem::Text { id, mut source } = item else {
            continue;
        };
        let (item_status, item_error) = if index + 1 < outcome_len {
            ("done", None)
        } else {
            (status, error)
        };
        // Both outcome kinds render as assistant prose: drop plugin workspace
        // markers and annotations, but only assistant_text items remove Codex
        // UI directives before outcome selection (matching the client).
        if is_hidden_assistant_content(source.text(), item_status, item_error) {
            continue;
        }
        remove_plugin_workspace_results(&mut source);
        if source.text().trim().is_empty() {
            continue;
        }
        remove_assistant_annotations(&mut source);
        regions.push(source.markdown_region(id));
    }
    regions
}

#[cfg(test)]
pub(super) fn codex_turn_search_sources(
    turn: &Value,
    presentations: &SearchUserPresentations,
    root_thread_id: Option<&str>,
    projection: &mut AsyncReplySearchProjection,
) -> Vec<(String, String)> {
    codex_turn_search_regions(turn, presentations, root_thread_id, projection)
        .into_iter()
        .map(|region| (region.id, region.text))
        .collect()
}

fn restore_search_user_content(turn: &mut Value, content_by_id: &HashMap<String, String>) {
    for item in turn["items"].as_array_mut().into_iter().flatten() {
        let is_user = item_type(item) == "usermessage"
            || (item_type(item) == "message" && item["role"] == "user");
        if !is_user {
            continue;
        }
        let client_id = string_field(item, "clientId")
            .or_else(|| string_field(item, "client_id"))
            .or_else(|| string_field(item, "id"));
        if let Some(content) = client_id.and_then(|id| content_by_id.get(&id)) {
            // Restore before projection so an empty provider prompt is not dropped.
            item["text"] = json!(content);
        }
    }
}

fn projected_segment_search_regions(
    items: &[Value],
    status: &str,
    error: Option<&str>,
) -> Vec<SearchRegion> {
    let final_items: Vec<_> = items
        .iter()
        .filter(|item| item["type"] == "assistant_text")
        .collect();
    let content = final_items
        .iter()
        .map(|item| strip_codex_ui_directives(item["content"].as_str().unwrap_or_default()))
        .collect::<Vec<_>>()
        .join("\n\n");
    let visible = visible_assistant_content(&content, status, error);
    let display_items: Vec<_> = items
        .iter()
        .filter(|item| {
            if item["type"] == "assistant_text" {
                return !item["content"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .is_empty();
            }
            let block = &item["block"];
            let text = block["content"].as_str().unwrap_or_default().trim();
            item["type"] == "block"
                && block["type"] != "thinking"
                && (block["type"] != "text" || (!text.is_empty() && text != visible.trim()))
        })
        .collect();
    let ordered_content = display_items
        .iter()
        .filter(|item| item["type"] == "assistant_text")
        .map(|item| {
            strip_plugin_workspace_results(&strip_codex_ui_directives(
                item["content"].as_str().unwrap_or_default(),
            ))
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    let interleaved = !visible.trim().is_empty()
        && ordered_content == visible
        && display_items.iter().enumerate().any(|(index, item)| {
            item["type"] == "assistant_text"
                && display_items[index + 1..]
                    .iter()
                    .any(|later| later["type"] == "block")
        });
    let mut regions = Vec::new();
    let mut pending: Option<(String, MappedSource)> = None;
    let mut final_source = MappedSource::default();
    for (index, item) in final_items.iter().enumerate() {
        let id = item["id"].as_str().unwrap_or_default();
        let mut source = MappedSource::new(id, item["content"].as_str().unwrap_or_default());
        remove_codex_ui_directives(&mut source);
        final_source.append(source, if index == 0 { "" } else { "\n\n" });
    }
    remove_plugin_workspace_results(&mut final_source);
    remove_assistant_annotations(&mut final_source);
    for item in display_items {
        let Some(id) = item["id"].as_str() else {
            continue;
        };
        if item["type"] == "assistant_text" {
            if visible.is_empty() {
                continue;
            }
            if !interleaved {
                continue;
            }
            let mut source = MappedSource::new(id, item["content"].as_str().unwrap_or_default());
            remove_codex_ui_directives(&mut source);
            remove_plugin_workspace_results(&mut source);
            if let Some((_, content)) = &mut pending {
                content.append(source, "\n\n");
            } else {
                pending = Some((id.to_owned(), source));
            }
            continue;
        }
        if let Some((id, mut content)) = pending.take() {
            remove_assistant_annotations(&mut content);
            regions.push(content.markdown_region(&id));
        }
        let block = &item["block"];
        if block["type"] == "text" {
            regions.push(
                assistant_mapped_source(id, block["content"].as_str().unwrap_or_default(), false)
                    .markdown_region(id),
            );
        }
    }
    if let Some((id, mut content)) = pending {
        remove_assistant_annotations(&mut content);
        regions.push(content.markdown_region(&id));
    }
    if !interleaved && !visible.is_empty() {
        if let Some(id) = final_items
            .iter()
            .find(|item| {
                !item["content"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .is_empty()
            })
            .and_then(|item| item["id"].as_str())
        {
            regions.push(final_source.markdown_region(id));
        }
    }
    regions
}

/// Parse each complete renderer region once, including cross-item references/fences.
pub(super) fn markdown_search_text(content: &str) -> String {
    MappedSource::new("", content).markdown_region("").text
}

pub(super) fn assistant_mapped_source(id: &str, content: &str, directives: bool) -> MappedSource {
    let mut source = MappedSource::new(id, content);
    if directives {
        remove_codex_ui_directives(&mut source);
        remove_plugin_workspace_results(&mut source);
    }
    remove_assistant_annotations(&mut source);
    source
}

fn strip_plugin_workspace_results(content: &str) -> String {
    let mut source = MappedSource::new("", content);
    remove_plugin_workspace_results(&mut source);
    source.text().to_owned()
}

fn is_hidden_assistant_content(content: &str, status: &str, error: Option<&str>) -> bool {
    if status.eq_ignore_ascii_case("cancelled")
        && matches!(
            content.trim().to_ascii_lowercase().as_str(),
            "interrupted" | "cancelled" | "canceled" | "aborted"
        )
    {
        return true;
    }
    if status.eq_ignore_ascii_case("failed") {
        if let Some(error) = error.filter(|error| !error.is_empty()) {
            static RAW_FAILED_CONTENT: OnceLock<Regex> = OnceLock::new();
            let pattern = RAW_FAILED_CONTENT.get_or_init(|| {
                Regex::new(concat!(
                    r#"(?i)^api error:|^task failed|^error:|"error"\s*:|"error_(type|code)"\s*:|"#,
                    r"(?-u:\b)(status|type)\s*:\s*failed(?-u:\b)",
                ))
                .expect("valid failed assistant content pattern")
            });
            let trimmed = content.trim();
            if !trimmed.is_empty() && (trimmed == error.trim() || pattern.is_match(trimmed)) {
                return true;
            }
        }
    }
    false
}

// Match assistantMessagePresentation.ts after runtime transcript normalization.
pub(super) fn visible_assistant_content(
    content: &str,
    status: &str,
    error: Option<&str>,
) -> String {
    if is_hidden_assistant_content(content, status, error) {
        return String::new();
    }
    strip_plugin_workspace_results(content)
}

fn remove_assistant_annotations(source: &mut MappedSource) {
    source.remove(assistant_annotation_ranges(source.text()));
}

// Keep this projection aligned with chat-core/codex-directives.ts.
pub(super) fn strip_codex_ui_directives(content: &str) -> String {
    let mut source = MappedSource::new("", content);
    remove_codex_ui_directives(&mut source);
    source.text().to_owned()
}

fn remove_codex_ui_directives(source: &mut MappedSource) {
    static DIRECTIVES: OnceLock<Regex> = OnceLock::new();
    static EMPTY_LINES: OnceLock<Regex> = OnceLock::new();
    let directives = DIRECTIVES.get_or_init(|| {
        Regex::new(concat!(
            r"^\s*::(?::)?(?:archive-thread|automation-citation|code-comment|created-thread|",
            r"github-details|git-commit|git-create-branch|git-create-pr|git-push|git-stage|",
            r"inbox-item|pr-auto-fix-progress)(?:(?-u:\b)|\{).*",
        ))
        .expect("valid Codex UI directive pattern")
    });
    let mut fenced = false;
    let mut offset = 0;
    let mut removals = Vec::new();
    for line in source.text().split('\n') {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            fenced = !fenced;
        } else if !fenced && directives.is_match(line) {
            removals.push(offset..offset + line.len());
        }
        offset += line.len() + 1;
    }
    if removals.is_empty() {
        return;
    }
    source.remove(removals);
    source.remove(
        EMPTY_LINES
            .get_or_init(|| Regex::new(r"\n{3,}").expect("valid empty line pattern"))
            .find_iter(source.text())
            .map(|found| found.start() + 2..found.end())
            .collect::<Vec<_>>(),
    );
    source.trim(false);
}

fn remove_plugin_workspace_results(source: &mut MappedSource) {
    let mut offset = 0;
    let mut removals = Vec::new();
    for line in source.text().split_inclusive('\n') {
        if is_plugin_workspace_result_line(line.trim_end_matches(['\r', '\n'])) {
            removals.push(offset..offset + line.len());
        } else if line.ends_with("\r\n") {
            removals.push(offset + line.len() - 2..offset + line.len() - 1);
        }
        offset += line.len();
    }
    source.remove(removals);
    source.trim(true);
}

// Invalid model-authored markers stay visible, matching plugin-workspace-result.ts.
fn is_plugin_workspace_result_line(line: &str) -> bool {
    let Some((_, payload)) = line.split_once("[WEGENT_PLUGIN_RESULT]") else {
        return false;
    };
    let Ok(result) = serde_json::from_str::<Value>(payload.trim()) else {
        return false;
    };
    let has_string_fields = [
        "taskId",
        "name",
        "displayName",
        "description",
        "version",
        "logo",
    ]
    .iter()
    .all(|key| result.get(key).is_some_and(Value::is_string));
    result.get("schemaVersion").and_then(Value::as_f64) == Some(1.0)
        && has_string_fields
        && result
            .get("relativePath")
            .and_then(Value::as_str)
            .is_some_and(is_safe_relative_path)
        && result
            .get("sha256")
            .and_then(Value::as_str)
            .is_some_and(|hash| {
                hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        && result
            .get("listingType")
            .and_then(Value::as_str)
            .is_some_and(|kind| matches!(kind, "plugin" | "skill"))
        && result
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|status| matches!(status, "ready" | "published" | "pending_review"))
}

fn is_safe_relative_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with(['/', '\\'])
        && !path.ends_with(['/', '\\'])
        && !path
            .split(['/', '\\'])
            .any(|part| matches!(part, "." | ".."))
}

#[cfg(test)]
#[path = "transcript_search_text/async_reply_tests.rs"]
mod async_reply_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interleaved_region_protects_annotations_in_cross_item_reference_links() {
        let marker = "\u{e200}cite\u{e202}literal\u{e201}";
        let regions = codex_turn_search_regions(
            &json!({
                "id":"reference-turn", "status":"completed", "items":[
                    {"id":"label", "type":"agentMessage", "phase":"final_answer",
                     "text":format!("[CORE_LINK {marker}][ref]")},
                    {"id":"definition", "type":"agentMessage", "phase":"final_answer",
                     "text":"[ref]: https://example.invalid/reference"},
                    {"id":"tool", "type":"commandExecution", "command":"echo done"},
                ],
            }),
            &Default::default(),
            None,
            &mut Default::default(),
        );
        assert_eq!(regions.len(), 1);
        assert_eq!(regions[0].id, "label");
        assert_eq!(regions[0].text, format!("CORE_LINK {marker}"));
        assert!(regions[0]
            .sources
            .iter()
            .all(|span| span.item_id == "label"));
    }

    #[test]
    fn projected_search_restores_empty_user_prompts_before_projection() {
        let sources = codex_turn_search_sources(
            &json!({"id":"turn", "status":"completed", "items":[{
                "id":"provider-user", "clientId":"client-user", "type":"userMessage", "content":[],
            }]}),
            &SearchUserPresentations {
                restored: HashMap::from([("client-user".into(), "restored **needle**".into())]),
                ..Default::default()
            },
            None,
            &mut Default::default(),
        );
        assert_eq!(
            sources,
            vec![("provider-user".into(), "restored needle".into())]
        );
    }

    #[test]
    fn rendered_markdown_preserves_block_and_inline_text_boundaries() {
        assert_eq!(
            markdown_search_text("**one** &amp; `two`\n\n- [x] three\n- ~~four~~"),
            "one & two\nthree\nfour"
        );
        assert_eq!(
            markdown_search_text("| a | b |\n| - | - |\n| c | d |"),
            "a\nb\nc\nd"
        );
    }
}
