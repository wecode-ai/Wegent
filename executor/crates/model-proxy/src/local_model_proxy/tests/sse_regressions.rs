use super::*;

fn multiline_frame(event: &Value, ending: &str) -> String {
    let data = serde_json::to_string_pretty(event)
        .unwrap()
        .lines()
        .map(|line| format!("data: {line}{ending}"))
        .collect::<String>();
    format!("{data}{ending}")
}

fn parsed_events(output: &str) -> Vec<Value> {
    output
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .split("\n\n")
        .filter_map(|block| {
            let data = block
                .lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .map(|line| line.strip_prefix(' ').unwrap_or(line))
                .collect::<Vec<_>>()
                .join("\n");
            if data.is_empty() || data == "[DONE]" {
                return None;
            }
            Some(
                serde_json::from_str(&data)
                    .expect("each rewritten SSE event must contain valid JSON"),
            )
        })
        .collect()
}

async fn branch_output(branch: &str, input: &str, chunk_size: usize) -> String {
    let chunks = input
        .as_bytes()
        .chunks(chunk_size)
        .map(|chunk| Ok::<_, std::io::Error>(Bytes::copy_from_slice(chunk)))
        .collect::<Vec<_>>();
    let stream = futures_util::stream::iter(chunks);
    let output: std::pin::Pin<Box<dyn Stream<Item = Result<Bytes, std::io::Error>> + Send>> =
        match branch {
            "native" => Box::pin(normalize_responses_stream(stream, HashSet::new())),
            "bridge" => {
                let (_, context) = chat::responses_to_responses(
                    &json!({"tools":[{"type":"custom","name":"exec"}]}),
                    true,
                    false,
                    false,
                )
                .unwrap();
                Box::pin(chat::responses_sse_to_responses(stream, context))
            }
            "passthrough" => Box::pin(passthrough_stream::guard(stream)),
            "chat" => Box::pin(chat::chat_sse_to_responses(
                stream,
                chat::ToolContext::default(),
            )),
            "anthropic" => Box::pin(anthropic::anthropic_sse_to_responses(
                stream,
                chat::ToolContext::default(),
            )),
            _ => panic!("unknown branch"),
        };
    let bytes = output
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .flat_map(|chunk| chunk.unwrap())
        .collect::<Vec<_>>();
    String::from_utf8(bytes).unwrap()
}

#[test]
fn sse_regression_framing_consumes_the_earliest_event_with_mixed_line_endings() {
    for (first, second) in [("\n", "\r\n"), ("\r\n", "\n")] {
        let mut input = format!("data: 1{first}{first}data: 2{second}{second}");
        assert_eq!(take_sse_block(&mut input).as_deref(), Some("data: 1"));
        assert_eq!(take_sse_block(&mut input).as_deref(), Some("data: 2"));
        assert!(input.is_empty());
    }
}

#[tokio::test]
async fn sse_regression_multiline_custom_tool_rewrite_keeps_one_valid_payload() {
    let script = "text('中文')";
    let call = json!({"id":"fc_exec","type":"function_call","call_id":"call_exec",
        "name":"exec","arguments":json!({"input":script}).to_string()});
    let input = [
        json!({"type":"response.output_item.done","item":call}),
        json!({"type":"response.completed","response":{"status":"completed","output":[call]}}),
    ]
    .iter()
    .map(|event| multiline_frame(event, "\n"))
    .collect::<String>();
    let output = branch_output("bridge", &input, 7).await;
    let events = parsed_events(&output);
    assert_eq!(events[0]["item"]["type"], "custom_tool_call");
    assert_eq!(events[0]["item"]["input"], script);
    assert_eq!(events[1]["response"]["output"][0], events[0]["item"]);
}

#[test]
fn sse_regression_terminal_detection_uses_json_type() {
    for terminal in [
        "response.completed",
        "response.failed",
        "response.incomplete",
    ] {
        assert!(!is_responses_terminal_event(&format!(
            "event: {terminal}\ndata: {{\"type\":\"response.output_text.delta\",\"delta\":\"continue\"}}")));
        assert!(!is_responses_terminal_event(&format!(
            "event: {terminal}\ndata: invalid"
        )));
        assert!(is_responses_terminal_event(&format!(
            "event: message\ndata: {{\"type\":\"{terminal}\"}}"
        )));
    }
}

#[tokio::test]
async fn responses_reject_invalid_completed_calls_before_forwarding_them() {
    let placeholder = json!({
        "type":"function_call","id":"fc_valid","name":"","call_id":"","arguments":""
    });
    let valid = json!({
        "type":"function_call","id":"fc_valid","name":"lookup","call_id":"call_valid",
        "arguments":"{}"
    });
    for branch in ["native", "bridge"] {
        for invalid in [
            json!({"type":"function_call","id":"fc_fragment","name":"","call_id":"",
                "arguments":"}"}),
            json!({"type":"function_call","id":"fc_fragment","name":"lookup","call_id":" ",
                "arguments":"{}"}),
        ] {
            for emit_item_done in [true, false] {
                let mut events = vec![
                    json!({"type":"response.output_item.added","item":placeholder}),
                    json!({"type":"response.output_item.done","item":valid}),
                ];
                if emit_item_done {
                    events.push(json!({"type":"response.output_item.done","item":invalid}));
                }
                events.push(json!({"type":"response.completed","response":{"output":[invalid]}}));
                let input = events
                    .iter()
                    .map(|event| multiline_frame(event, "\r\n"))
                    .collect::<String>();
                let output = branch_output(branch, &input, 7).await;
                let events = parsed_events(&output);
                assert_eq!(events.len(), 3, "{branch}: {output}");
                assert_eq!(events[0]["type"], "response.output_item.added");
                assert_eq!(events[1]["item"], valid);
                assert_eq!(events[2]["type"], "response.failed");
                assert_eq!(events[2]["response"]["error"]["type"], "upstream_error");
                assert!(!output.contains("fc_fragment"));
            }
        }
    }
}

#[tokio::test]
async fn sse_regression_false_terminal_headers_do_not_drop_later_chunks() {
    let first = "event: response.completed\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"continue\"}\n\n";
    let last =
        "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n";
    for branch in ["native", "bridge"] {
        let output = branch_output(branch, &format!("{first}{last}"), first.len()).await;
        assert!(
            parsed_events(&output)
                .iter()
                .any(|event| event["type"] == "response.completed"),
            "{branch}"
        );
    }
    let output = branch_output("passthrough", first, first.len()).await;
    assert!(output.starts_with(first));
    assert_eq!(
        parsed_events(&output).last().unwrap()["type"],
        "response.failed"
    );
}

async fn assert_branch_handles_multiline_and_mixed_framing(branch: &str) {
    let events = match branch {
        "chat" => vec![
            json!({"id":"chatcmpl_1","choices":[{"index":0,"delta":{"content":"中文"}}]}),
            json!({"id":"chatcmpl_1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
        ],
        "anthropic" => vec![
            json!({"type":"message_start","message":{"id":"msg_1","model":"test","usage":{"input_tokens":1}}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"中文"}}),
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
            json!({"type":"message_stop"}),
        ],
        _ => vec![
            json!({"type":"response.output_text.delta","delta":"中文"}),
            json!({"type":"response.completed","response":{"status":"completed","output":[],
                "usage":{"input_tokens_details":{},"output_tokens_details":{}}}}),
        ],
    };
    for endings in [["\n", "\r\n"], ["\r\n", "\n"], ["\r", "\r"]] {
        let input = events
            .iter()
            .enumerate()
            .map(|(index, event)| multiline_frame(event, endings[index % 2]))
            .collect::<String>();
        for chunk_size in [1, input.len()] {
            let output = branch_output(branch, &input, chunk_size).await;
            let parsed = parsed_events(&output);
            assert!(
                parsed
                    .iter()
                    .any(|event| event["type"] == "response.output_text.delta"
                        && event["delta"] == "中文"),
                "{branch}: {output}"
            );
            assert_eq!(
                parsed.last().unwrap()["type"],
                "response.completed",
                "{branch}"
            );
            if branch == "native" {
                assert_eq!(
                    parsed.last().unwrap()["response"]["usage"]["input_tokens_details"]
                        ["cached_tokens"],
                    0
                );
            }
            if branch == "passthrough" {
                assert_eq!(output, input);
            }
        }
    }
}

#[tokio::test]
async fn sse_regression_anthropic_flushes_a_final_cr_terminated_event() {
    let events = [
        json!({"type":"message_start","message":{"id":"msg_cr","model":"test"}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"中文"}}),
    ];
    let input = events
        .iter()
        .map(|event| multiline_frame(event, "\r"))
        .collect::<String>();
    let output = branch_output("anthropic", &input, 1).await;
    assert!(parsed_events(&output)
        .iter()
        .any(|event| event["type"] == "response.output_text.delta" && event["delta"] == "中文"));
}

async fn assert_no_upstream_poll_after_eof(branch: &str) {
    let events = if branch == "chat" {
        vec![json!({"choices":[{"index":0,"delta":{"content":"中文"},"finish_reason":"stop"}]})]
    } else {
        vec![
            json!({"type":"message_start","message":{"id":"msg_eof","model":"test"}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"中文"}}),
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
        ]
    };
    let input = events
        .iter()
        .map(|event| multiline_frame(event, "\n"))
        .collect::<String>();
    let mut chunk = Some(Bytes::from(input.trim_end().to_owned()));
    let mut ended = false;
    let source = futures_util::stream::poll_fn(move |_| {
        assert!(!ended, "The adapter polled the upstream again after EOF");
        let value = chunk.take().map(Ok::<_, std::io::Error>);
        ended = value.is_none();
        std::task::Poll::Ready(value)
    });
    let stream: Pin<Box<dyn Stream<Item = Result<Bytes, std::io::Error>> + Send>> =
        if branch == "chat" {
            Box::pin(chat::chat_sse_to_responses(
                source,
                chat::ToolContext::default(),
            ))
        } else {
            Box::pin(anthropic::anthropic_sse_to_responses(
                source,
                chat::ToolContext::default(),
            ))
        };
    let bytes = stream
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .flat_map(|chunk| chunk.unwrap())
        .collect::<Vec<_>>();
    let output = String::from_utf8(bytes).unwrap();
    let values = parsed_events(&output);
    assert!(values
        .iter()
        .any(|event| event["type"] == "response.output_text.delta" && event["delta"] == "中文"));
    assert_eq!(values.last().unwrap()["type"], "response.completed");
}

#[tokio::test]
async fn sse_regression_chat_does_not_poll_a_non_fused_source_after_eof() {
    assert_no_upstream_poll_after_eof("chat").await;
}

#[tokio::test]
async fn sse_regression_anthropic_does_not_poll_a_non_fused_source_after_eof() {
    assert_no_upstream_poll_after_eof("anthropic").await;
}

#[tokio::test]
async fn sse_regression_native_multiline_and_mixed_framing() {
    assert_branch_handles_multiline_and_mixed_framing("native").await;
}

#[tokio::test]
async fn sse_regression_bridge_multiline_and_mixed_framing() {
    assert_branch_handles_multiline_and_mixed_framing("bridge").await;
}

#[tokio::test]
async fn sse_regression_passthrough_multiline_and_mixed_framing() {
    assert_branch_handles_multiline_and_mixed_framing("passthrough").await;
}

#[tokio::test]
async fn sse_regression_chat_multiline_and_mixed_framing() {
    assert_branch_handles_multiline_and_mixed_framing("chat").await;
}

#[tokio::test]
async fn sse_regression_anthropic_multiline_and_mixed_framing() {
    assert_branch_handles_multiline_and_mixed_framing("anthropic").await;
}

#[tokio::test]
async fn sse_regression_history_records_multiline_events_across_utf8_chunks() {
    let history = Arc::new(history::CodexToolHistory::default());
    let input = multiline_frame(
        &json!({"type":"response.completed","response":{
            "id":"resp_history","output":[{"type":"function_call","call_id":"call_history",
                "name":"read","arguments":r#"{"path":"中文"}"#}]
        }}),
        "\r\n",
    );
    let chunks = input
        .bytes()
        .map(|byte| Ok::<_, std::io::Error>(Bytes::from(vec![byte])))
        .collect::<Vec<_>>();
    let output =
        history::record_responses_stream(futures_util::stream::iter(chunks), history.clone())
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .flat_map(|chunk| chunk.unwrap())
            .collect::<Vec<_>>();
    assert_eq!(output, input.as_bytes());
    let mut request = json!({"previous_response_id":"resp_history","input":[
        {"type":"function_call_output","call_id":"call_history","output":"ok"}
    ]});
    assert_eq!(history.enrich_request(&mut request).await, 1);
    assert_eq!(request["input"][0]["arguments"], r#"{"path":"中文"}"#);
}

#[tokio::test]
async fn sse_regression_harness_preserves_utf8_and_multiline_crlf_events() {
    for (format, events) in [
        (
            "openai-responses",
            vec![
                json!({"type":"response.reasoning_summary_text.delta","output_index":2,"delta":"plan"}),
                json!({"type":"response.output_text.delta","output_index":3,"delta":"中文"}),
                json!({"type":"response.output_item.done","output_index":3}),
                json!({"type":"response.output_item.done","output_index":2}),
                json!({"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}),
            ],
        ),
        (
            "openai-chat-completions",
            vec![
                json!({"choices":[{"delta":{"reasoning_content":"plan","content":"中文"}}]}),
                json!({"choices":[{"delta":{},"finish_reason":"stop"}]}),
            ],
        ),
    ] {
        let input = events
            .iter()
            .map(|event| multiline_frame(event, "\r\n"))
            .collect::<String>();
        let chunks = input
            .bytes()
            .map(|byte| Ok::<_, std::io::Error>(Bytes::from(vec![byte])))
            .collect::<Vec<_>>();
        let output = harness_protocol::adapt_upstream_sse(
            format.to_owned(),
            futures_util::stream::iter(chunks),
        )
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .map(|chunk| String::from_utf8(chunk.unwrap().to_vec()).unwrap())
        .collect::<String>();
        let events = parsed_events(&output);
        let blocks = events
            .iter()
            .filter(|event| {
                event["type"]
                    .as_str()
                    .unwrap()
                    .starts_with("content_block_")
            })
            .collect::<Vec<_>>();
        assert_eq!(blocks.len(), 6, "{format}: {output}");
        for (index, (field, text)) in [("thinking", "plan"), ("text", "中文")]
            .into_iter()
            .enumerate()
        {
            let [start, delta, stop] = &blocks[index * 3..index * 3 + 3] else {
                unreachable!()
            };
            assert_eq!(start["content_block"]["type"], field);
            assert_eq!(delta["delta"]["type"], format!("{field}_delta"));
            assert_eq!(delta["delta"][field], text);
            assert_eq!(stop["type"], "content_block_stop");
            for event in [start, delta, stop] {
                assert_eq!(event["index"], index);
            }
        }
    }
}
