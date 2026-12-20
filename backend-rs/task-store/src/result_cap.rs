// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Bound the encoded size of a subtask result while prioritizing reply text.
use serde_json::{Map, Value};
use wegent_python_compat::py_json::{python_char_size, python_dumps_size, python_string_body_size};

pub const SUBTASK_RESULT_MAX_BYTES: usize = 32 * 1024 * 1024;

// Failure classifications are short codes, but a caller can supply an arbitrary string.
const MAX_ERROR_TYPE_BYTES: usize = 128;

const BLOCK_FIELDS: [(&str, &str); 3] = [
    ("tool", "tool_output"),
    ("thinking", "content"),
    ("tool", "tool_input"),
];

fn drop_entry(object: &mut Map<String, Value>, key: &str) -> usize {
    object.shift_remove(key).map_or(0, |value| {
        // Quotes, colon-space, and (unless it was the last entry) comma-space.
        4 + 2 * usize::from(!object.is_empty())
            + python_string_body_size(key)
            + python_dumps_size(&value)
    })
}

fn is_text(block: &Value) -> bool {
    matches!(
        block.get("type").and_then(Value::as_str),
        Some("text" | "output_text")
    )
}

// Match terminal text collection: even empty string content wins over the text alias.
fn reply_text_key(block: &Value) -> &'static str {
    if block.get("content").is_some_and(Value::is_string) {
        "content"
    } else {
        "text"
    }
}

fn keep_text_blocks(blocks: &mut Vec<Value>) -> usize {
    let separators = |len: usize| 2 * len.saturating_sub(1);
    let before = separators(blocks.len());
    let mut removed = 0;
    blocks.retain(|block| {
        if is_text(block) {
            true
        } else {
            removed += python_dumps_size(block);
            false
        }
    });
    removed + before - separators(blocks.len())
}

fn is_reply_field(key: &str, value: &Value) -> bool {
    match key {
        "value" | "blocks" => true,
        "error_type" => value
            .as_str()
            .is_some_and(|code| code.len() <= MAX_ERROR_TYPE_BYTES),
        _ => false,
    }
}

fn retain_reply_fields(result: &mut Map<String, Value>) {
    result.retain(|key, value| is_reply_field(key, value));
    if let Some(blocks) = result.get_mut("blocks") {
        if let Some(blocks) = blocks.as_array_mut() {
            blocks.retain(is_text);
        } else {
            result.shift_remove("blocks");
        }
    }
}

/// Plain output chunks contain no information beyond their text. Match the
/// stored reply in order without allocating another copy of it.
fn output_chunks_match_reply<'a>(blocks: impl Iterator<Item = &'a Value>, reply: &str) -> bool {
    if reply.is_empty() {
        return false;
    }
    let mut streamed = Some(reply);
    let mut block_only = Some(reply);
    let mut need_separator = false;
    let mut count = 0;
    for block in blocks {
        let key = reply_text_key(block);
        if block.get("type").and_then(Value::as_str) != Some("output_text")
            || !block
                .as_object()
                .is_some_and(|object| object.keys().all(|field| field == "type" || field == key))
        {
            return false;
        }
        let Some(text) = block.get(key).and_then(Value::as_str) else {
            return false;
        };
        streamed = streamed.and_then(|rest| rest.strip_prefix(text));
        // The terminal collector also renders block-only output as trimmed
        // paragraphs separated by newlines, omitting empty paragraphs.
        let paragraph = text.trim();
        if !paragraph.is_empty() {
            block_only = block_only.and_then(|rest| {
                let rest = if need_separator {
                    rest.strip_prefix('\n')?
                } else {
                    rest
                };
                rest.strip_prefix(paragraph)
            });
            need_separator = true;
        }
        if streamed.is_none() && block_only.is_none() {
            return false;
        }
        count += 1;
    }
    count > 1 && (streamed == Some("") || block_only == Some(""))
}

/// Reduce a rejected write to reply text and its failure classification, if any.
/// Copy only the retained payload; rejected tool results can be very large.
pub fn compact_reply_for_retry(result: &Map<String, Value>) -> Map<String, Value> {
    let reply = result.get("value").and_then(Value::as_str);
    result
        .iter()
        .filter_map(|(key, value)| {
            let value = match key.as_str() {
                "blocks" => {
                    let blocks = value.as_array()?.iter().filter(|block| is_text(block));
                    let mut candidates = blocks.clone();
                    let duplicate_single = if let (Some(reply), Some(block), None) =
                        (reply, candidates.next(), candidates.next())
                        && !reply.is_empty()
                    {
                        block.as_object()?.keys().all(|key| {
                            matches!(key.as_str(), "type" | "id" | "status" | "content" | "text")
                        }) && block.get(reply_text_key(block)).and_then(Value::as_str)
                            == Some(reply)
                    } else {
                        false
                    };
                    if duplicate_single
                        || reply
                            .is_some_and(|reply| output_chunks_match_reply(blocks.clone(), reply))
                    {
                        // The history readers fall back to value without blocks.
                        return None;
                    }
                    Value::Array(blocks.cloned().collect())
                }
                _ if is_reply_field(key, value) => value.clone(),
                _ => return None,
            };
            Some((key.clone(), value))
        })
        .collect()
}

/// Cap an object result by its actual `python_dumps` size. `max_bytes` must
/// leave room for an empty object; non-object payloads are not stored as results.
pub fn cap_result_size(result: Value, max_bytes: usize) -> Value {
    cap_result_size_with_reduction(result, max_bytes).0
}

/// Also report whether the original object exceeded the cap.
pub fn cap_result_size_with_reduction(mut result: Value, max_bytes: usize) -> (Value, bool) {
    assert!(max_bytes >= 2);
    if !result.is_object() {
        return (result, false);
    }
    let mut size = python_dumps_size(&result);
    if size <= max_bytes {
        return (result, false);
    }
    let object = result.as_object_mut().expect("object result");
    if let Some(Value::Array(blocks)) = object.get_mut("blocks") {
        for (kind, field) in BLOCK_FIELDS {
            for block in blocks.iter_mut().filter_map(Value::as_object_mut) {
                if block.get("type").and_then(Value::as_str) == Some(kind) {
                    size -= drop_entry(block, field);
                }
            }
            if size <= max_bytes {
                return (result, true);
            }
        }
    }
    size -= drop_entry(object, "thinking");
    if size > max_bytes
        && let Some(Value::Array(blocks)) = object.get_mut("blocks")
    {
        size -= keep_text_blocks(blocks);
    }
    if size > max_bytes {
        fit_reply(&mut result, size, max_bytes);
    }
    (result, true)
}

fn reply_texts(result: &mut Value) -> Vec<&mut String> {
    let mut texts = Vec::new();
    for (key, field) in result.as_object_mut().expect("object result") {
        match (key.as_str(), field) {
            ("value", Value::String(text)) => texts.push(text),
            ("blocks", Value::Array(blocks)) => {
                for block in blocks.iter_mut().filter(|block| is_text(block)) {
                    let key = reply_text_key(block);
                    if let Some(Value::String(text)) = block.get_mut(key) {
                        texts.push(text);
                    }
                }
            }
            _ => {}
        }
    }
    texts
}

fn reply_bytes(result: &mut Value) -> usize {
    reply_texts(result)
        .into_iter()
        .map(|text| python_string_body_size(text))
        .sum()
}

fn fit_reply(result: &mut Value, mut size: usize, max_bytes: usize) {
    // Don't discard metadata if shortening the reply is enough.
    if size - reply_bytes(result) > max_bytes {
        retain_reply_fields(result.as_object_mut().expect("object result"));
        size = python_dumps_size(result);
        for field in ["blocks", "error_type", "value"] {
            if size - reply_bytes(result) <= max_bytes {
                break;
            }
            // Even the empty structure is too large. Prefer the canonical reply.
            size -= drop_entry(result.as_object_mut().expect("object result"), field);
        }
    }
    if size <= max_bytes {
        return;
    }
    let mut texts: Vec<_> = reply_texts(result)
        .into_iter()
        .map(|text| (text.chars().count(), text))
        .collect();
    texts.sort_by_key(|(chars, _)| std::cmp::Reverse(*chars));
    for (chars, text) in texts {
        if size <= max_bytes {
            break;
        }
        size -= cut_middle(text, chars, size - max_bytes);
    }
}

fn marker(chars: usize) -> String {
    format!("\n\n[... {chars} characters truncated to fit the storage limit ...]\n\n")
}

/// Expand the cut from the middle at UTF-8 boundaries, measuring the escaped
/// bytes freed. Return the net bytes saved after accounting for the marker.
fn cut_middle(text: &mut String, chars: usize, overflow: usize) -> usize {
    let needed = overflow + python_string_body_size(&marker(chars));
    let middle = text
        .char_indices()
        .nth(chars / 2)
        .map_or(text.len(), |(i, _)| i);
    let (mut start, mut end) = (middle, middle);
    let mut left = text[..middle].char_indices().rev();
    let mut right = text[middle..].char_indices();
    let (mut freed, mut removed) = (0, 0_usize);
    while freed < needed {
        let ch = if (removed.is_multiple_of(2) && start > 0) || end == text.len() {
            let Some((offset, ch)) = left.next() else {
                // The whole field is too short to free enough bytes and keep a marker.
                text.clear();
                return freed;
            };
            start = offset;
            ch
        } else {
            let (offset, ch) = right.next().expect("remaining suffix");
            end = middle + offset + ch.len_utf8();
            ch
        };
        freed += python_char_size(ch);
        removed += 1;
    }
    let marker = marker(removed);
    text.replace_range(start..end, &marker);
    freed - python_string_body_size(&marker)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use wegent_python_compat::py_json::python_dumps;

    #[test]
    fn sheds_fields_in_order_and_stops_as_soon_as_the_result_fits() {
        let payload = "x".repeat(100);
        let input = json!({"value": "reply", "blocks": [
            {"type": "tool", "tool_input": payload, "tool_output": payload},
            {"type": "thinking", "content": payload},
            {"type": "text", "content": "answer"}
        ], "thinking": [payload], "sources": ["reference"]});
        let mut expected = input.clone();
        for stage in 0..=5 {
            match stage {
                1 => {
                    expected["blocks"][0]
                        .as_object_mut()
                        .unwrap()
                        .shift_remove("tool_output");
                }
                2 => {
                    expected["blocks"][1]
                        .as_object_mut()
                        .unwrap()
                        .shift_remove("content");
                }
                3 => {
                    expected["blocks"][0]
                        .as_object_mut()
                        .unwrap()
                        .shift_remove("tool_input");
                }
                4 => {
                    expected.as_object_mut().unwrap().shift_remove("thinking");
                }
                5 => {
                    expected["blocks"].as_array_mut().unwrap().drain(..2);
                }
                _ => {}
            }
            let limit = python_dumps(&expected).len();
            assert_eq!(
                cap_result_size(input.clone(), limit),
                expected,
                "stage {stage}"
            );
        }
    }

    #[test]
    fn truncates_the_longest_text_at_utf8_boundaries_using_the_encoded_budget() {
        for fragment in ["中", "\"\\\n😀中\0"] {
            let reply = format!("头{}尾", fragment.repeat(1000));
            for key in ["value", "content"] {
                let mut input = json!({"value": "short", "blocks": [{"type": "text", "content": "short"}], "sources": ["reference"]});
                let text_path = if key == "value" {
                    "/value"
                } else {
                    "/blocks/0/content"
                };
                *input.pointer_mut(text_path).unwrap() = json!(reply);
                let capped = cap_result_size(input, 2000);
                let encoded = python_dumps(&capped);
                assert!((1980..=2000).contains(&encoded.len()));
                assert_eq!(serde_json::from_str::<Value>(&encoded).unwrap(), capped);
                let text = capped.pointer(text_path).unwrap().as_str().unwrap();
                assert!(text.starts_with('头') && text.ends_with('尾'));
                assert!(text.contains("truncated to fit the storage limit"));
                assert_eq!(capped["sources"], json!(["reference"]));
            }
        }
    }

    #[test]
    fn preserves_and_truncates_supported_block_text() {
        let reply = format!("start{}end", "中".repeat(100));
        for (kind, field) in [("output_text", "content"), ("text", "text")] {
            let mut block = json!({"type": kind});
            block[field] = json!(reply);
            let result = cap_result_size(
                json!({
                    "value": "short",
                    "blocks": [{"type": "tool", "id": "t"}, block],
                }),
                200,
            );
            assert!(python_dumps(&result).len() <= 200);
            assert_eq!(result["value"], "short");
            let blocks = result["blocks"].as_array().unwrap();
            assert_eq!(blocks.len(), 1);
            assert_eq!(blocks[0]["type"], kind);
            let text = blocks[0][field].as_str().unwrap();
            assert!(text.starts_with("start") && text.ends_with("end"));
            assert!(text.contains("truncated to fit the storage limit"));
        }
    }

    #[test]
    fn size_retry_removes_only_a_proven_duplicate_reply() {
        let reply = "first second".repeat(100);
        let result = json!({
            "value": reply,
            "blocks": [
                {"type": "output_text", "text": reply},
                {"type": "thinking", "content": "irrelevant"}
            ],
            "error_type": "generic_error",
        });
        let small_packet = reply.len() + 100;
        assert!(python_dumps(&result).len() > small_packet);
        let result = Value::Object(compact_reply_for_retry(result.as_object().unwrap()));
        assert!(python_dumps(&result).len() <= small_packet);
        assert_eq!(
            result,
            json!({"value": reply, "error_type": "generic_error"})
        );

        for value in [Value::Null, json!("alternate answer")] {
            let blocks = json!([
                {"type": "text", "content": "", "text": "alternate answer"},
                {"type": "output_text", "text": reply},
            ]);
            let result = json!({"value": value, "blocks": blocks});
            let result = Value::Object(compact_reply_for_retry(result.as_object().unwrap()));
            assert_eq!(result, json!({"value": value, "blocks": blocks}));
        }

        let result = json!({
            "value": "stale",
            "blocks": [{"type": "text", "content": "", "text": "stale"}],
        });
        let result = Value::Object(compact_reply_for_retry(result.as_object().unwrap()));
        assert_eq!(result["blocks"][0]["content"], "");

        let result = json!({
            "value": "firstsecond",
            "blocks": [
                {"type": "text", "content": "first"},
                {"type": "text", "content": "second"},
            ],
        });
        assert_eq!(
            Value::Object(compact_reply_for_retry(result.as_object().unwrap())),
            result,
        );
    }

    #[test]
    fn size_retry_fits_duplicate_output_chunks_without_losing_the_reply() {
        let first = "start中".repeat(100);
        let last = "\nend🙂".repeat(100);
        let reply = format!("{first}{last}");
        let mut input = json!({
            "value": reply,
            "blocks": [
                {"type": "output_text", "text": first},
                {"type": "output_text", "content": last}
            ]
        });
        let compact = json!({"value": reply});
        let packet_budget = python_dumps(&compact).len();
        assert!(python_dumps(&input).len() > packet_budget);
        let reduced = Value::Object(compact_reply_for_retry(input.as_object().unwrap()));
        assert!(python_dumps(&reduced).len() <= packet_budget);
        assert_eq!(reduced, compact);

        input["blocks"][0]["id"] = json!("first-output");
        assert_eq!(
            Value::Object(compact_reply_for_retry(input.as_object().unwrap())),
            input,
        );
        input["blocks"][0]
            .as_object_mut()
            .unwrap()
            .shift_remove("id");
        input["blocks"][1]["content"] = json!("a different reply");
        assert_eq!(
            Value::Object(compact_reply_for_retry(input.as_object().unwrap())),
            input,
        );
    }

    #[test]
    fn size_retry_preserves_the_block_only_paragraph_reply() {
        let first = "首段".repeat(100);
        let last = "last paragraph".repeat(100);
        let reply = format!("{first}\n{last}");
        let input = json!({
            "value": reply,
            "blocks": [
                {"type": "output_text", "text": format!(" {first}\t")},
                {"type": "output_text", "text": "  \n"},
                {"type": "output_text", "content": format!("\n{last} ")}
            ]
        });
        let compact = json!({"value": reply});
        let packet_budget = python_dumps(&compact).len();
        assert!(python_dumps(&input).len() > packet_budget);
        let reduced = Value::Object(compact_reply_for_retry(input.as_object().unwrap()));
        assert!(python_dumps(&reduced).len() <= packet_budget);
        assert_eq!(reduced, compact);
    }

    #[test]
    fn prefers_reply_over_metadata_and_honors_the_limit_even_for_large_block_structure() {
        let input = json!({"value": "reply", "sources": ["s".repeat(1000)]});
        assert_eq!(cap_result_size(input, 30), json!({"value": "reply"}));
        let blocks = vec![json!({"type": "text", "content": "short"}); 100];
        let input = json!({"value": "reply", "blocks": blocks});
        assert_eq!(cap_result_size(input, 30), json!({"value": "reply"}));
        let input = json!({"value": "reply", "blocks": blocks});
        let capped = cap_result_size(input, 3600);
        assert!(python_dumps(&capped).len() <= 3600);
        assert_eq!(capped["blocks"].as_array().unwrap().len(), 100);
    }
}
