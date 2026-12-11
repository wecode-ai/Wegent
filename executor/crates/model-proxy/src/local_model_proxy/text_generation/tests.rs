use super::*;
use crate::local_model_proxy::upstream_from_model_config;
use axum::{
    body::Body,
    http::{StatusCode, Uri},
    response::Response,
    routing::post,
    Json, Router,
};

struct ModelRequest {
    headers: HeaderMap,
    uri: Uri,
    body: Value,
}

async fn test_provider(
    format: &str,
    status: StatusCode,
    chunks: Vec<Vec<u8>>,
) -> (
    LocalModelProxyUpstream,
    tokio::sync::mpsc::UnboundedReceiver<ModelRequest>,
) {
    let (requests, rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().fallback(post(
        move |uri: Uri, headers: HeaderMap, Json(body): Json<Value>| {
            let requests = requests.clone();
            let chunks = chunks.clone();
            async move {
                let _ = requests.send(ModelRequest { headers, uri, body });
                let body = Body::from_stream(futures_util::stream::iter(
                    chunks.into_iter().map(Ok::<_, std::io::Error>),
                ));
                Response::builder()
                    .status(status)
                    .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
                    .body(body)
                    .unwrap()
            }
        },
    ));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let upstream = upstream_from_model_config(&json!({
        "base_url": format!("{url}/v1"),
        "model_id": "credential-model",
        "upstream_api_format": format,
        "api_key": "redact-provider-key",
    }))
    .unwrap()
    .unwrap();
    (upstream, rx)
}

fn frame(event: Value) -> Vec<u8> {
    format!("data: {event}\r\n\r\n").into_bytes()
}

fn messages_frames(text: &str, stop: &str, stopped: bool) -> Vec<Vec<u8>> {
    let mut frames = vec![
        frame(json!({"type":"message_start", "message":{"stop_reason":null}})),
        frame(
            json!({"type":"content_block_start", "index":0, "content_block":{"type":"text", "text":""}}),
        ),
        frame(
            json!({"type":"content_block_delta", "index":0, "delta":{"type":"text_delta", "text":text}}),
        ),
        frame(json!({"type":"content_block_stop", "index":0})),
        frame(json!({"type":"message_delta", "delta":{"stop_reason":stop}})),
    ];
    if stopped {
        frames.push(frame(json!({"type":"message_stop"})));
    }
    frames
}

#[tokio::test]
async fn streams_anthropic_structured_output_with_the_native_messages_request() {
    let schema = json!({"type":"object", "properties":{"message":{"type":"string"}}, "required":["message"], "additionalProperties":false});
    let output = r#"{"message":"fix: preserve model output"}"#;
    let (mut upstream, mut requests) = test_provider(
        "anthropic-messages",
        StatusCode::OK,
        messages_frames(output, "end_turn", true),
    )
    .await;
    upstream.max_output_tokens = Some(512);
    let mut deltas = Vec::new();
    let result = generate_text(
        &upstream,
        &json!("Describe the change"),
        "One commit subject",
        Some(&schema),
        Duration::from_secs(3),
        |delta| deltas.push(delta.to_owned()),
    )
    .await;
    assert_eq!(result.as_deref(), Ok(output));
    assert_eq!(deltas, [output]);
    let request = requests.try_recv().unwrap();
    assert_eq!(request.uri.path(), "/v1/messages");
    assert_eq!(request.headers["x-api-key"], "redact-provider-key");
    assert_eq!(request.headers["anthropic-version"], "2023-06-01");
    assert_eq!(request.headers[header::ACCEPT], "text/event-stream");
    assert_eq!(
        request.body,
        json!({
            "model":"credential-model", "max_tokens":512, "stream":true, "system":"One commit subject",
            "messages":[{"role":"user", "content":[{"type":"text", "text":"Describe the change"}]}],
            "output_config":{"format":{"type":"json_schema", "schema":schema}}
        })
    );
}

#[tokio::test]
async fn validates_original_nested_schema_and_requires_message_stop() {
    let schema = json!({"type":"object", "properties":{"events":{"type":"array", "items":{"anyOf":[
        {"type":"object", "properties":{"type":{"enum":["participant_responsibility"]}, "text":{"type":"string", "minLength":1}}, "required":["type", "text"], "additionalProperties":false},
        {"type":"object", "properties":{"type":{"enum":["group"]}}, "required":["type"], "additionalProperties":false}
    ]}}}, "required":["events"], "additionalProperties":false});
    let valid = r#"{"events":[{"type":"participant_responsibility","text":"星"}]}"#;
    let invalid = r#"{"events":[{"type":"participant_responsibility","text":""}]}"#;
    for (output, stop, stopped, expected) in [
        (valid, "end_turn", false, TextGenerationError::Incomplete),
        (valid, "max_tokens", true, TextGenerationError::Incomplete),
        (valid, "pause_turn", true, TextGenerationError::Incomplete),
        (valid, "refusal", true, TextGenerationError::Refused),
        (
            invalid,
            "end_turn",
            true,
            TextGenerationError::InvalidOutput,
        ),
    ] {
        let (upstream, mut requests) = test_provider(
            "anthropic-messages",
            StatusCode::OK,
            messages_frames(output, stop, stopped),
        )
        .await;
        let result = generate_text(
            &upstream,
            &json!("Assign work"),
            "",
            Some(&schema),
            Duration::from_secs(3),
            |_| {},
        )
        .await;
        assert_eq!(result, Err(expected));
        let request = requests.try_recv().unwrap().body;
        let wire = &request["output_config"]["format"]["schema"];
        let text_path = "/properties/events/items/anyOf/0/properties/text";
        assert_eq!(wire.pointer(text_path), Some(&json!({"type":"string"})));
        assert_eq!(
            schema.pointer(text_path),
            Some(&json!({"type":"string", "minLength":1}))
        );
    }
}

#[tokio::test]
async fn streams_strict_json_over_both_openai_protocols() {
    let schema = json!({"type":"object", "properties":{"name":{"type":"string"}}, "required":["name"], "additionalProperties":false});
    let prefixes = ["{\"name\":", "\"星\"}"];
    for (format, chunks) in [
        (
            "openai-responses",
            vec![
                frame(json!({"type":"response.output_text.delta", "delta":prefixes[0]})),
                frame(json!({"type":"response.output_text.delta", "delta":prefixes[1]})),
                frame(
                    json!({"type":"response.completed", "response":{"status":"completed", "output":[{"type":"message", "content":[{"type":"output_text", "text":prefixes.concat()}]}]}}),
                ),
            ],
        ),
        (
            "openai-chat-completions",
            vec![
                frame(json!({"choices":[{"delta":{"content":prefixes[0]}, "finish_reason":null}]})),
                frame(
                    json!({"choices":[{"delta":{"content":prefixes[1]}, "finish_reason":"stop"}]}),
                ),
            ],
        ),
    ] {
        let mut bytes = chunks.concat();
        let split = bytes
            .windows("星".len())
            .position(|part| part == "星".as_bytes())
            .unwrap()
            + 1;
        let rest = bytes.split_off(split);
        let (upstream, mut requests) =
            test_provider(format, StatusCode::OK, vec![bytes, rest]).await;
        let mut deltas = Vec::new();
        let outcome = generate_text(
            &upstream,
            &json!("assign work"),
            "one group",
            Some(&schema),
            Duration::from_secs(3),
            |delta| deltas.push(delta.to_owned()),
        )
        .await;
        assert_eq!(outcome, Ok(prefixes.concat()));
        assert_eq!(deltas, prefixes);
        let request = requests.try_recv().unwrap().body;
        assert_eq!(request["model"], "credential-model");
        assert_eq!(request["stream"], true);
        let wire_schema = if format == "openai-responses" {
            assert_eq!(request["instructions"], "one group");
            assert_eq!(request["input"][0]["content"], "assign work");
            assert_eq!(request["tools"], json!([]));
            assert_eq!(request["text"]["format"]["type"], "json_schema");
            &request["text"]["format"]
        } else {
            assert_eq!(request["messages"][0]["content"], "one group");
            assert_eq!(request["messages"][1]["content"], "assign work");
            assert!(request.get("tools").is_none());
            assert_eq!(request["response_format"]["type"], "json_schema");
            &request["response_format"]["json_schema"]
        };
        assert_eq!(wire_schema["strict"], true);
        assert_eq!(wire_schema["schema"], schema);
    }
}

#[tokio::test]
async fn rejects_output_without_a_successful_terminal_event() {
    let cases = [
        (
            "openai-responses",
            vec![frame(
                json!({"type":"response.output_text.delta", "delta":"{}"}),
            )],
            TextGenerationError::Incomplete,
        ),
        (
            "openai-responses",
            vec![frame(
                json!({"type":"response.completed", "response":{"status":"completed", "output":[{"type":"message", "content":[{"type":"refusal", "refusal":"private upstream detail"}]}]}}),
            )],
            TextGenerationError::Refused,
        ),
        (
            "openai-chat-completions",
            vec![frame(
                json!({"choices":[{"delta":{"content":"{}"}, "finish_reason":"length"}]}),
            )],
            TextGenerationError::Incomplete,
        ),
        (
            "openai-chat-completions",
            vec![frame(
                json!({"choices":[{"delta":{"refusal":"private upstream detail"}, "finish_reason":"stop"}]}),
            )],
            TextGenerationError::Refused,
        ),
        (
            "openai-chat-completions",
            vec![frame(
                json!({"choices":[{"delta":{"content":"truncated{"}, "finish_reason":"stop"}]}),
            )],
            TextGenerationError::InvalidOutput,
        ),
    ];
    for (format, chunks, expected) in cases {
        let (upstream, _) = test_provider(format, StatusCode::OK, chunks).await;
        let outcome = generate_text(
            &upstream,
            &json!("assign work"),
            "",
            Some(&json!({"type":"object"})),
            Duration::from_secs(3),
            |_| {},
        )
        .await;
        assert_eq!(outcome, Err(expected));
    }
}

#[tokio::test]
async fn does_not_echo_upstream_errors_or_use_an_unsupported_protocol() {
    let (upstream, _) = test_provider(
        "openai-responses",
        StatusCode::UNAUTHORIZED,
        vec![b"redact-provider-key".to_vec()],
    )
    .await;
    let error = generate_text(
        &upstream,
        &json!("content"),
        "",
        None,
        Duration::from_secs(3),
        |_| {},
    )
    .await
    .unwrap_err();
    assert_eq!(error, TextGenerationError::Rejected(401));
    assert!(!error.to_string().contains("redact-provider-key"));

    let (upstream, mut requests) =
        test_provider("unsupported-format", StatusCode::OK, vec![]).await;
    let outcome = generate_text(
        &upstream,
        &json!("content"),
        "",
        None,
        Duration::from_secs(3),
        |_| {},
    )
    .await;
    assert_eq!(outcome, Err(TextGenerationError::UnsupportedFormat));
    assert!(requests.try_recv().is_err());
}
