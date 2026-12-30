// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

// Codex owns historical text/order; Executor owns live commands, answers and approval evidence.
pub(super) fn runtime_transcript_overlay_turns(
    link: &RuntimeTaskLink,
    native_turns: &[Value],
    assistant_messages: &[Value],
) -> Vec<Value> {
    let mut messages = runtime_transcript_overlay_messages(link, native_turns);
    messages.extend(assistant_messages.iter().cloned());
    remove_superseded_transcript_turns(&mut messages, &link.runtime_handle);
    let mut turns = transcript_canonical_turns(&messages, TranscriptTurnItemSource::CachedMessages);
    if !assistant_messages.is_empty() {
        let mut overlays = turns
            .into_iter()
            .filter_map(|turn| Some((turn["id"].as_str()?.to_owned(), turn)))
            .collect::<std::collections::HashMap<_, _>>();
        turns = native_turns
            .iter()
            .filter_map(|native| {
                let id = native["id"].as_str()?;
                Some(
                    overlays
                        .remove(id)
                        .unwrap_or_else(|| json!({"id":id,"items":[],"orderOnly":true})),
                )
            })
            .collect();
        // Synthetic messages are ordered below by their anchor and persistent sequence.
        turns.extend(overlays.into_values());
    }
    append_external_assistant_turns(turns, assistant_messages)
}

fn append_external_assistant_turns(
    mut turns: Vec<Value>,
    assistant_messages: &[Value],
) -> Vec<Value> {
    if assistant_messages.is_empty() {
        return turns;
    }
    let synthetic_ids = assistant_messages
        .iter()
        .filter_map(|message| message["turnId"].as_str())
        .collect::<std::collections::HashSet<_>>();
    let mut synthetic_turns = turns
        .iter()
        .filter(|turn| {
            turn["id"]
                .as_str()
                .is_some_and(|id| synthetic_ids.contains(id))
        })
        .filter_map(|turn| Some((turn["id"].as_str()?.to_owned(), turn.clone())))
        .collect::<std::collections::HashMap<_, _>>();
    turns.retain(|turn| {
        turn["id"]
            .as_str()
            .is_none_or(|id| !synthetic_ids.contains(id))
    });
    let base_ids = turns
        .iter()
        .filter_map(|turn| turn["id"].as_str())
        .map(str::to_owned)
        .collect::<std::collections::HashSet<_>>();
    let mut by_anchor = std::collections::HashMap::<String, Vec<Value>>::new();
    for message in assistant_messages {
        let Some(turn_id) = message["turnId"].as_str() else {
            continue;
        };
        let Some(turn) = synthetic_turns.remove(turn_id) else {
            continue;
        };
        let anchor = message["anchorTurnId"]
            .as_str()
            .unwrap_or("assistant-head")
            .to_owned();
        by_anchor.entry(anchor).or_default().push(turn);
    }
    let mut ordered = by_anchor.remove("assistant-head").unwrap_or_default();
    for turn in turns {
        let turn_id = turn["id"].as_str().map(str::to_owned);
        ordered.push(turn);
        if let Some(synthetics) = turn_id.and_then(|id| by_anchor.remove(&id)) {
            ordered.extend(synthetics);
        }
    }
    let mut remaining = by_anchor.into_iter().collect::<Vec<_>>();
    remaining.sort_by(|left, right| left.0.cmp(&right.0));
    for (anchor, synthetics) in remaining {
        if !base_ids.contains(&anchor) {
            ordered.push(json!({"id":anchor,"items":[],"orderOnly":true}));
        }
        ordered.extend(synthetics);
    }
    ordered
}
fn runtime_transcript_overlay_messages(
    link: &RuntimeTaskLink,
    native_turns: &[Value],
) -> Vec<Value> {
    let page_turns = native_turns
        .iter()
        .filter_map(|turn| turn["id"].as_str())
        .collect::<std::collections::HashSet<_>>();
    let native_items = native_turns
        .iter()
        .flat_map(|turn| {
            turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(move |item| Some(((turn["id"].as_str()?, item["id"].as_str()?), item)))
        })
        .collect::<std::collections::HashMap<_, _>>();
    completed_transcript_messages(link)
        .into_iter()
        .filter_map(|mut message| {
            let source = message["runtimeItems"].as_array()?;
            let turn_id = message["turnId"].as_str().unwrap_or_default();
            let is_page_overlay = |item: &Value| {
                page_turns.contains(turn_id)
                    && (is_runtime_user_interaction(item, turn_id)
                        || (item["type"] == "block"
                            && item["block"]["tool_name"] == "auto_approval_review"))
            };
            if message["role"] != "assistant"
                || !source
                    .iter()
                    .any(|item| is_running_runtime_command(item) || is_page_overlay(item))
            {
                return None;
            }
            let items = source
                .iter()
                .filter_map(|item| {
                    let native = item["id"]
                        .as_str()
                        .and_then(|id| native_items.get(&(turn_id, id)))
                        .copied();
                    if is_page_overlay(item)
                        || (is_running_runtime_command(item)
                            && !native.is_some_and(|native| {
                                matches!(
                                    native.pointer("/block/status").and_then(Value::as_str),
                                    Some("done" | "error")
                                )
                            }))
                    {
                        let mut runtime = item.clone();
                        if let Some(position) = native.and_then(|item| item.get("position")) {
                            runtime["position"] = position.clone();
                        }
                        Some(runtime)
                    } else {
                        // Use current native values only. These identities witness the command's
                        // observed neighbors without replaying historical cached text into a page.
                        native.cloned()
                    }
                })
                .collect::<Vec<_>>();
            message["runtimeItems"] = json!(items);
            Some(message)
        })
        .collect()
}

pub(super) fn is_running_runtime_command(item: &Value) -> bool {
    item["type"] == "block"
        && item
            .pointer("/block/render_payload/kind")
            .and_then(Value::as_str)
            == Some("command_execution")
        && item
            .pointer("/block/render_payload/status")
            .and_then(Value::as_str)
            == Some("inProgress")
        && !matches!(
            item.pointer("/block/status").and_then(Value::as_str),
            Some("done" | "error")
        )
}

pub(super) fn is_runtime_user_interaction(item: &Value, turn_id: &str) -> bool {
    let payload = &item["block"]["render_payload"];
    item["type"] == "block"
        && payload["kind"] == "request_user_input"
        && payload.get("interactionStatus").is_some()
        && payload["interactionScope"] == turn_id
}
