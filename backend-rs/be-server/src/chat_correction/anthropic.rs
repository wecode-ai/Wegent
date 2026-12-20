// SPDX-License-Identifier: Apache-2.0
//! Reassemble Anthropic assistant content so a tool result can continue the conversation.
use serde_json::{Value, json};

pub(super) fn content(text: &str) -> Vec<Value> {
    if let Ok(message) = serde_json::from_str::<Value>(text) {
        return message["content"].as_array().cloned().unwrap_or_default();
    }
    let mut blocks = Vec::new();
    let mut active = None;
    let mut input = String::new();
    for data in text.lines().filter_map(|l| l.strip_prefix("data:")) {
        let Ok(mut event) = serde_json::from_str::<Value>(data) else {
            continue;
        };
        match event["type"].as_str() {
            Some("content_block_start") => {
                active = Some(event["content_block"].take());
                input.clear();
            }
            Some("content_block_delta") => {
                let Some(block) = active.as_mut() else {
                    continue;
                };
                let delta = &event["delta"];
                if let Some(part) = delta["partial_json"].as_str() {
                    input.push_str(part);
                }
                for key in ["thinking", "signature", "text"] {
                    if let Some(part) = delta[key].as_str() {
                        if let Some(Value::String(s)) = block.get_mut(key) {
                            s.push_str(part);
                        } else if block.is_object() {
                            block[key] = json!(part);
                        }
                    }
                }
            }
            Some("content_block_stop") => {
                if let Some(mut block) = active.take() {
                    if !input.is_empty() && block.is_object() {
                        block["input"] = serde_json::from_str(&input).unwrap_or_default();
                    }
                    blocks.push(block);
                }
            }
            _ => {}
        }
    }
    blocks
}

pub(super) fn evaluation(blocks: &[Value]) -> Option<&Value> {
    blocks
        .iter()
        .rev()
        .find(|b| b["name"] == "submit_evaluation_result")
}

pub(super) fn acknowledge(payload: &mut Value, blocks: Vec<Value>) -> bool {
    let results:Vec<_>=blocks.iter().filter(|b|b["type"]=="tool_use" && b["name"]=="submit_evaluation_result" && b["input"].is_object() && b["id"].is_string()).map(|b|json!({"type":"tool_result","content":"Evaluation submitted successfully","tool_use_id":b["id"],"is_error":false})).collect();
    if results.is_empty() {
        return false;
    }
    let Some(history) = payload["messages"].as_array_mut() else {
        return false;
    };
    history.push(json!({"role":"assistant","content":blocks}));
    history.push(json!({"role":"user","content":results}));
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn streaming_thinking_and_tool_input_survive_round_trip() {
        let s = r#"data: {"type":"content_block_start","content_block":{"type":"thinking","thinking":""}}
data: {"type":"content_block_delta","delta":{"thinking":"first"}}
data: {"type":"content_block_delta","delta":{"thinking":" second"}}
data: {"type":"content_block_stop"}
data: {"type":"content_block_start","content_block":{"type":"tool_use","name":"submit_evaluation_result","id":"a"}}
data: {"type":"content_block_delta","delta":{"partial_json":"{\"score\":"}}
data: {"type":"content_block_delta","delta":{"partial_json":"5}"}}
data: {"type":"content_block_stop"}"#;
        let mut payload = json!({"messages":[]});
        assert!(acknowledge(&mut payload, content(s)));
        assert_eq!(
            payload["messages"][0]["content"][0]["thinking"],
            "first second"
        );
        assert_eq!(payload["messages"][0]["content"][1]["input"]["score"], 5);
        assert_eq!(payload["messages"][1]["content"][0]["tool_use_id"], "a");
        assert!(!acknowledge(
            &mut payload,
            content(r#"{"content":[{"type":"text","text":"done"}]}"#)
        ));
    }
}
