// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::transcript_search_projection::search_ranges;
use crate::runtime_work::transcript_search_text::canonical_turn_search_regions_with_mode;

pub(super) fn search_cached_transcript_with_mode(
    messages: &[Value],
    query: &str,
    limit: usize,
    outcome_only: bool,
) -> Value {
    let (matches, total) =
        search_messages_with_cursor(messages, query, limit, outcome_only, |_, id| {
            format!("{CACHED_SEARCH_CURSOR_PREFIX}{}", json!(id))
        });
    let capped = total > matches.len();
    transcript_search_response(matches, total, capped)
}

pub(super) fn search_messages_with_cursor(
    messages: &[Value],
    query: &str,
    limit: usize,
    outcome_only: bool,
    cursor: impl Fn(usize, &str) -> String,
) -> (Vec<Value>, usize) {
    if query.trim().is_empty() {
        return (Vec::new(), 0);
    }
    let (projection, mut user_texts) = cached_async_reply_search_projection(messages);
    let mut normalized = std::borrow::Cow::Borrowed(messages);
    let mut sources = HashMap::<String, HashMap<String, usize>>::new();
    for (index, message) in messages.iter().enumerate() {
        let Some(id) = string_field(message, "id") else {
            continue;
        };
        let turn = transcript_message_turn_id(message).unwrap_or_else(|| {
            let id = format!("cached-search-message-{index}");
            let message = &mut normalized.to_mut()[index];
            message["turnId"] = json!(id);
            message.as_object_mut().unwrap().remove("runtimeStatus");
            id
        });
        // A new native session can reuse item IDs from an earlier turn.
        let source_by_item = sources.entry(turn).or_default();
        if let Some(assistant) = string_field(message, "assistantItemId") {
            source_by_item.insert(assistant, index);
        }
        source_by_item.insert(id.clone(), index);
        if let Some(alias) = string_field(message, "clientUserMessageId")
            .or_else(|| string_field(message, "client_user_message_id"))
        {
            source_by_item.insert(alias.clone(), index);
            if let Some(text) = user_texts.get(&id).cloned() {
                user_texts.insert(alias, text);
            }
        }
        for item in message["runtimeItems"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(message["blocks"].as_array().into_iter().flatten())
        {
            if let Some(item_id) = string_field(item, "id") {
                source_by_item.insert(item_id, index);
            }
        }
    }
    let mut matches = Vec::new();
    let mut total = 0;
    for turn in transcript_canonical_turns(&normalized, TranscriptTurnItemSource::CachedMessages) {
        let Some(source_by_item) = turn["id"].as_str().and_then(|id| sources.get(id)) else {
            continue;
        };
        for region in canonical_turn_search_regions_with_mode(&turn, &user_texts, outcome_only) {
            let Some(&source_index) = source_by_item.get(&region.id) else {
                continue;
            };
            let message = &messages[source_index];
            let Some(message_id) = string_field(message, "id") else {
                continue;
            };
            let ranges = search_ranges(&region.text, query);
            total += ranges.len();
            for (occurrence, range) in ranges
                .into_iter()
                .take(limit.saturating_sub(matches.len()))
                .enumerate()
            {
                let mut item = json!({
                    "itemId": region.id, "regionId": region.id, "range":range,
                    "occurrence": occurrence,
                    "cursor": cursor(source_index, &message_id),
                });
                if let Some(turn_id) = transcript_message_turn_id(message) {
                    item["turnId"] = json!(turn_id);
                }
                if message["role"] == "user" {
                    item["messageId"] = json!(region.id);
                    if let Some(questions) = projection.reply_questions(&message_id) {
                        item["replyQuestions"] = json!(questions);
                    }
                }
                matches.push(item);
            }
        }
    }
    (matches, total)
}
