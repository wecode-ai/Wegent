// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Normalize Chat Completions and Responses tool calls to a correction result.
use serde_json::{Value, json};
use std::collections::BTreeMap;

const SUBMIT: &str = "submit_evaluation_result";

pub(super) fn request(payload: &Value, responses: bool) -> Value {
    let schema = &payload["tools"][0];
    let mut function = json!({"name":SUBMIT,"parameters":schema["input_schema"]});
    if let Some(description) = schema.get("description") {
        function["description"] = description.clone();
    }
    let mut request = json!({"model":payload["model"],"stream":true});
    if responses {
        function["type"] = json!("function");
        request["tools"] = json!([function]);
        request["instructions"] = payload["system"].clone();
        request["input"] = json!([{"role":"user","content":payload["messages"][0]["content"].as_array().into_iter().flatten().map(|block|json!({"type":"input_text","text":block["text"]})).collect::<Vec<_>>()}]);
        request["max_output_tokens"] = payload["max_tokens"].clone();
    } else {
        request["tools"] = json!([{"type":"function","function":function}]);
        request["messages"] =
            json!([{"role":"system","content":payload["system"]},payload["messages"][0]]);
        request["max_tokens"] = payload["max_tokens"].clone();
    }
    request
}

#[derive(Default)]
struct Call {
    name: String,
    arguments: String,
}

pub(super) fn submission(text: &str) -> Option<(Option<Value>, bool)> {
    let mut calls = BTreeMap::<u64, Call>::new();
    let mut consume = |chunk: Value| {
        let choice = &chunk["choices"][0];
        let message = choice.get("delta").unwrap_or(&choice["message"]);
        if let Some(items) = message["tool_calls"].as_array() {
            for (i, item) in items.iter().enumerate() {
                let call = calls
                    .entry(item["index"].as_u64().unwrap_or(i as u64))
                    .or_default();
                let function = &item["function"];
                call.name
                    .push_str(function["name"].as_str().unwrap_or_default());
                call.arguments
                    .push_str(function["arguments"].as_str().unwrap_or_default());
            }
        }
        let index = chunk["output_index"].as_u64().unwrap_or_default();
        if chunk["type"] == "response.function_call_arguments.delta" {
            calls
                .entry(index)
                .or_default()
                .arguments
                .push_str(chunk["delta"].as_str().unwrap_or_default());
        }
        let output = chunk.get("response").unwrap_or(&chunk);
        for (i, item) in output["output"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .map(|(i, item)| (i as u64, item))
            .chain(chunk.get("item").map(|item| (index, item)))
        {
            if item["type"] == "function_call" {
                let call = calls.entry(i).or_default();
                call.name = item["name"].as_str().unwrap_or_default().into();
                if let Some(args) = item["arguments"].as_str().filter(|s| !s.is_empty()) {
                    call.arguments = args.into();
                }
            }
        }
    };
    if let Ok(body) = serde_json::from_str(text) {
        consume(body);
    } else {
        for line in text.lines().filter_map(|s| s.strip_prefix("data:")) {
            if let Ok(event) = serde_json::from_str(line) {
                consume(event);
            }
        }
    }
    let call = calls.values().rev().find(|call| call.name == SUBMIT)?;
    Some((serde_json::from_str(&call.arguments).ok(), true))
}

#[test]
fn completions_join_only_the_submitted_arguments() {
    let text = format!(
        "data: {}\ndata: {}\ndata: [DONE]",
        json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":SUBMIT,"arguments":"{"}},{"index":1,"function":{"name":"other","arguments":"wrong"}}]}}]}),
        json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]}}]})
    );
    assert_eq!(submission(&text), Some((Some(json!({})), true)));
}

#[test]
fn responses_final_and_streamed_calls_agree() {
    let item = json!({"type":"function_call","name":SUBMIT,"arguments":"{}"});
    let text = json!({"output":[item]}).to_string();
    assert_eq!(submission(&text), Some((Some(json!({})), true)));
    assert_eq!(
        submission(&format!(
            "data: {}",
            json!({"type":"response.output_item.done","item":item})
        )),
        submission(&text)
    );
    assert_eq!(submission("{}"), None);
}
