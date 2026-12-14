// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Focused contracts for the stateless model runtime: the chat-shell request
//! body, the SSE/JSON text extraction, the pydantic timestamp, and the request
//! schema.

use chrono::{TimeZone as _, Utc};
use serde_json::json;

use super::chat_shell::{self, Completion};
use super::handler::pydantic_utc_datetime;
use super::request;

fn build(input: &serde_json::Value) -> serde_json::Value {
    let metadata = json!({"source": "wework-supervisor"});
    let model_config = json!({"model_id": "sample-model"});
    let request = Completion {
        model: "sample-model",
        input,
        instructions: Some(&json!("instructions")),
        model_config: Some(&model_config),
        metadata: Some(&metadata),
        tools: None,
    };
    chat_shell::build_body(&request, false)
}

#[test]
fn the_chat_shell_body_matches_the_source_keyword_arguments() {
    let body = build(&json!("hello"));
    let keys: Vec<&str> = body
        .as_object()
        .expect("object body")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        vec![
            "input",
            "instructions",
            "model",
            "stream",
            "tools",
            "metadata",
            "model_config",
        ]
    );
    assert_eq!(body["input"], json!([{"role": "user", "content": "hello"}]));
    assert_eq!(body["instructions"], json!("instructions"));
    assert_eq!(body["model"], json!("sample-model"));
    assert_eq!(body["stream"], json!(false));
    assert_eq!(body["tools"], json!(null));
    assert_eq!(
        body["metadata"],
        json!({"history_limit": 0, "stateless": true, "source": "wework-supervisor"})
    );
    assert_eq!(body["model_config"], json!({"model_id": "sample-model"}));
}

#[test]
fn metadata_flags_always_win_over_caller_values() {
    let metadata = json!({"stateless": false, "history_limit": 9, "source": "x"});
    let request = Completion {
        model: "m",
        input: &json!("hi"),
        instructions: None,
        model_config: None,
        metadata: Some(&metadata),
        tools: None,
    };
    let body = chat_shell::build_body(&request, true);
    assert_eq!(
        body["metadata"],
        json!({"history_limit": 0, "stateless": true, "source": "x"})
    );
    assert_eq!(body["stream"], json!(true));
    assert_eq!(body["model_config"], json!({}));
    assert_eq!(body["instructions"], json!(null));
}

#[test]
fn sse_deltas_are_joined_and_preferred_over_the_completed_text() {
    let blob = concat!(
        "event: response.created\n",
        "data: {\"type\": \"response.created\"}\n\n",
        ": ping - 2026-11-29T15:18:47.661405+00:00\n\n",
        "event: response.output_text.delta\n",
        "data: {\"type\": \"response.output_text.delta\", \"delta\": \"{\\\"a\\\":\"}\n\n",
        "event: response.output_text.delta\n",
        "data: {\"type\": \"response.output_text.delta\", \"delta\": \"1}\"}\n\n",
        "event: response.completed\n",
        "data: {\"type\": \"response.completed\", \"response\": {\"output\": [{\"content\": [{\"type\": \"output_text\", \"text\": \"WRONG\"}]}]}}\n\n",
    );
    assert_eq!(
        chat_shell::extract_response_text(blob.as_bytes()),
        "{\"a\":1}"
    );
}

#[test]
fn a_json_object_prefers_output_text_then_joins_the_output_array() {
    let object = json!({"output_text": " hello ", "model": "m"});
    assert_eq!(
        chat_shell::extract_response_text(object.to_string().as_bytes()),
        "hello"
    );
    let object = json!({
        "output": [
            {"content": [{"type": "output_text", "text": "first"}]},
            {"content": [{"type": "output_text", "text": "second"}]},
        ]
    });
    assert_eq!(
        chat_shell::extract_response_text(object.to_string().as_bytes()),
        "first\nsecond"
    );
}

#[test]
fn pydantic_datetimes_keep_six_microsecond_digits() {
    let with_micros = Utc.with_ymd_and_hms(2026, 11, 29, 15, 19, 7).unwrap()
        + chrono::Duration::microseconds(905_991);
    assert_eq!(
        pydantic_utc_datetime(with_micros),
        "2026-11-29T15:19:07.905991Z"
    );
    let without = Utc.with_ymd_and_hms(2026, 11, 29, 15, 19, 7).unwrap();
    assert_eq!(pydantic_utc_datetime(without), "2026-11-29T15:19:07Z");
}

#[test]
fn the_request_schema_reads_the_model_config_alias_and_reference() {
    let body = json!({
        "model": "deepseek-flash",
        "model_ref": {
            "name": "deepseek-flash",
            "type": "public",
            "namespace": "default",
            "resource_user_id": 0,
        },
        "instructions": "inspect",
        "input": "text",
        "stream": false,
        "metadata": {"source": "wework-supervisor"},
    });
    let parsed = request::parse(body).expect("valid request");
    let reference = parsed.model_ref.expect("model reference");
    assert_eq!(reference.name, "deepseek-flash");
    assert_eq!(reference.model_type, "public");
    assert_eq!(reference.namespace, "default");
    assert_eq!(reference.resource_user_id, 0);
    assert_eq!(parsed.model, "deepseek-flash");
    assert!(!parsed.stream);
}

#[test]
fn a_missing_model_is_a_validation_error() {
    let error = request::parse(json!({"input": "text"}))
        .err()
        .expect("rejected");
    assert_eq!(
        error.status(),
        brz_http_server::StatusCode::UNPROCESSABLE_ENTITY
    );
}

#[test]
fn the_model_runtime_route_is_deferred() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
    let config = crate::load_routes_config(&path).expect("route config loads");
    let table = crate::RouteTable::compile(config).expect("route table compiles");
    assert!(!table.matches(&http::Method::POST, "/api/model-runtime/responses"));
}
