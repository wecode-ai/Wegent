// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Bound the encoded size of a subtask result while prioritizing reply text.
use serde_json::{Map, Value};
use wegent_python_compat::py_json::{python_char_size, python_dumps_size, python_string_body_size};

pub const SUBTASK_RESULT_MAX_BYTES: usize = 32 * 1024 * 1024;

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
    block.get("type").and_then(Value::as_str) == Some("text")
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

/// Keep only the reply fields for a retry after a database size rejection.
pub fn retain_reply_only(result: &mut Map<String, Value>) {
    result.retain(|key, _| matches!(key.as_str(), "value" | "blocks"));
    if let Some(blocks) = result.get_mut("blocks") {
        if let Some(blocks) = blocks.as_array_mut() {
            blocks.retain(is_text);
        } else {
            result.shift_remove("blocks");
        }
    }
}

/// Cap an object result by its actual `python_dumps` size. `max_bytes` must
/// leave room for an empty object; non-object payloads are not stored as results.
pub fn cap_result_size(mut result: Value, max_bytes: usize) -> Value {
    assert!(max_bytes >= 2);
    if !result.is_object() {
        return result;
    }
    let mut size = python_dumps_size(&result);
    if size <= max_bytes {
        return result;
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
                return result;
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
    result
}

fn reply_texts(result: &mut Value) -> Vec<&mut String> {
    let mut texts = Vec::new();
    for (key, field) in result.as_object_mut().expect("object result") {
        match (key.as_str(), field) {
            ("value", Value::String(text)) => texts.push(text),
            ("blocks", Value::Array(blocks)) => {
                for block in blocks.iter_mut().filter(|block| is_text(block)) {
                    if let Some(Value::String(text)) = block.get_mut("content") {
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
        retain_reply_only(result.as_object_mut().expect("object result"));
        size = python_dumps_size(result);
        for field in ["blocks", "value"] {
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
