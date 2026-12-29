// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Focused contracts for the media-understanding tool body.

use super::*;

fn config() -> Map<String, Value> {
    let mut config = Map::new();
    config.insert("api_key".into(), json!("${WECODE_USER_API_KEY}"));
    config.insert("base_url".into(), json!("https://copilot.example"));
    config.insert("model_id".into(), json!("vision-model"));
    config.insert("model".into(), json!("claude"));
    config.insert("max_output_tokens".into(), json!(2048));
    config.insert(
        "default_headers".into(),
        json!({
            "wecode-source": "agent",
            "wecode-user": "alice",
            "wecode-session-id": "42",
        }),
    );
    config
}

fn url_media() -> ResolvedMedia {
    ResolvedMedia {
        media_type: "image".into(),
        source: MEDIA_URL_SOURCE,
        media_url: "https://cdn.example/pic.jpg".into(),
        image_base64: String::new(),
        mime_type: String::new(),
    }
}

#[test]
fn payload_is_compact_and_keeps_the_source_field_order() {
    let payload = build_payload(
        &config(),
        &url_media(),
        "what is visible?",
        "describe only visible text",
        &Map::new(),
    );
    // httpx's `json=` encoder: compact separators, non-ASCII preserved.
    assert_eq!(
        serde_json::to_string(&payload).unwrap(),
        "{\"model\":\"vision-model\",\"max_tokens\":2048,\"system\":\"You are a media \
         understanding service. Follow the user's question and analysis instruction as the \
         primary task. Use any media modalities that the configured model can understand. If \
         background context is provided, use it only when relevant and do not present \
         unsupported guesses as facts. \",\"messages\":[{\"role\":\"user\",\"content\":\
         [{\"type\":\"image\",\"source\":{\"type\":\"url\",\"url\":\
         \"https://cdn.example/pic.jpg\"}},{\"type\":\"text\",\"text\":\"User question:\\nwhat \
         is visible?\\n\\nAnalysis instruction:\\ndescribe only visible text\\n\\nReturn a \
         concise natural-language answer.\"}]}]}"
    );
}

#[test]
fn success_result_is_python_json_with_literal_non_ascii() {
    let result = json!({
        "status": "success",
        "answer": "图 片",
        "model": "vision-model",
        "source": "media_url",
    });
    assert_eq!(
        crate::json_compat::python_json_value_no_ascii(&result),
        r#"{"status": "success", "answer": "图 片", "model": "vision-model", "source": "media_url"}"#
    );
}

#[test]
fn media_source_selection_requires_exactly_one_input() {
    let mut arguments = Map::new();
    arguments.insert("media_url".into(), json!("https://cdn.example/pic.jpg"));
    let only_url = UnderstandArgs::from_arguments(&arguments);
    assert_eq!(only_url.sources(), vec!["media_url"]);

    arguments.insert("context_id".into(), json!(7));
    let both = UnderstandArgs::from_arguments(&arguments);
    assert_eq!(both.sources(), vec!["context_id", "media_url"]);

    let empty = UnderstandArgs::from_arguments(&Map::new());
    assert!(empty.sources().is_empty());
    assert_eq!(empty.media_type, "video");
}

#[test]
fn http_url_validation_matches_the_source() {
    assert!(is_http_url("https://cdn.example/pic.jpg"));
    assert!(is_http_url("http://host/x"));
    assert!(!is_http_url("ftp://host/x"));
    assert!(!is_http_url("https://"));
    assert!(!is_http_url("pic.jpg"));
}

#[test]
fn model_kind_statement_inlines_the_source_predicates() {
    let statement = model_kind_statement(255323);
    assert!(statement.contains("WHERE kinds.id = 255323"));
    assert!(statement.contains("kinds.kind = 'Model'"));
    assert!(statement.contains("kinds.user_id = 0"));
    assert!(statement.contains("kinds.is_active = true"));
    assert!(statement.ends_with("LIMIT 1"));
}

#[test]
fn team_placeholders_resolve_empty_and_identity_headers_drop() {
    let mut config = config();
    config.insert(
        "default_headers".into(),
        json!({
            "wecode-user": "${task_data.user.name}",
            "wecode-session-id": "${task_data.task_id}",
            "wecode-wegent-agent-name": "${task_data.team.name}",
        }),
    );
    let identity = TaskTokenIdentity {
        user_id: 1003,
        task_id: 4242,
        subtask_id: 5,
        user_name: "alice".into(),
        expire_at: 0,
        project_group_execution: false,
    };
    process_model_config_placeholders(&mut config, &identity);
    let headers = config["default_headers"].as_object().unwrap();
    assert_eq!(headers["wecode-user"], json!("alice"));
    assert_eq!(headers["wecode-session-id"], json!("4242"));
    assert!(!headers.contains_key("wecode-wegent-agent-name"));
}

#[tokio::test]
async fn model_read_timeout_returns_a_structured_tool_error() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut model_config = config();
    model_config.insert(
        "base_url".into(),
        json!(format!("http://{}", listener.local_addr().unwrap())),
    );
    model_config.insert("api_key".into(), json!("test"));
    model_config.insert("timeout".into(), json!(0.1));
    let prepared = PreparedMedia {
        model_config,
        resolved: url_media(),
        question: "test".into(),
        instruction: String::new(),
        context: Map::new(),
    };
    let error = call_model(&prepared).await.unwrap_err();
    assert_eq!(error.result()["error_code"], "internal_error");
    assert_eq!(error.result()["error_message"], "");
}

#[test]
fn model_limits_use_secondary_fields_when_primary_is_unset_or_zero() {
    let mut config = config();
    config.insert("max_tokens".into(), Value::Null);
    config.insert("timeout".into(), json!(0));
    config.insert("timeout_seconds".into(), json!(" 2.5 "));
    assert_eq!(resolve_max_tokens(&config), 2048);
    assert_eq!(
        model_request_timeout(&config),
        std::time::Duration::from_millis(2500)
    );
    config.insert("max_tokens".into(), json!(1024));
    config.insert("timeout".into(), json!(5));
    assert_eq!(resolve_max_tokens(&config), 1024);
    assert_eq!(
        model_request_timeout(&config),
        std::time::Duration::from_secs(5)
    );
}
