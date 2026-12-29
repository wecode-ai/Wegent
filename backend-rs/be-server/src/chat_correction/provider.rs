// SPDX-License-Identifier: Apache-2.0
//! Model evaluation and submit_evaluation_result extraction.
use super::*;
use crate::llm_proxy::model_config::{ModelConfig, Protocol};
use brz_redis::RedisService;

fn audit(body: &CorrectionRequest, history: &[Value]) -> String {
    let mut text = String::new();
    if !history.is_empty() {
        let recent = serde_json::to_string_pretty(&history[history.len().saturating_sub(10)..])
            .expect("history JSON");
        text.push_str(&format!("--- CONVERSATION HISTORY ---\n{recent}\n\n"));
    }
    text.push_str(&format!("--- CURRENT TURN TO EVALUATE ---\nUser Question: {}\nAI Response: {}\n\n\nINSTRUCTIONS: Please perform the impartial audit now. Use search tools if facts need verification.",body.original_question,body.original_answer));
    text
}

pub(super) async fn evaluate(
    socketio_redis: Option<&RedisService>,
    http: brz_http::RequestHttp<'_>,
    body: &CorrectionRequest,
    config: &ModelConfig,
    protocol: Protocol,
    max_tokens: u64,
    history: &[Value],
) -> Value {
    let now = chrono::Local::now();
    let reminder = format!(
        "<system-reminder><CurrentTime>{}</CurrentTime></system-reminder>",
        now.format("%Y-%m-%d %H:%M")
    );
    let tool: Value =
        serde_json::from_str(include_str!("evaluation.json")).expect("evaluation schema");
    let payload = json!({
        "max_tokens": max_tokens,
        "messages": [{"role":"user", "content":[
            {"type":"text","text":audit(body,history)},
            {"type":"text","text":reminder},
        ]}],
        "model":config.model_id,
        "stream":true,
        "system":include_str!("prompt.txt"),
        "tools":[tool]
    });
    let base = config.base_url.trim_end_matches('/');
    let (url, mut payload) = match protocol {
        Protocol::AnthropicMessages => (format!("{base}/v1/messages"), payload),
        Protocol::OpenAiChatCompletions => (
            format!("{base}/chat/completions"),
            openai::request(&payload, false),
        ),
        Protocol::OpenAiResponses => (format!("{base}/responses"), openai::request(&payload, true)),
    };
    if body.enable_web_search {
        search::enable(&mut payload, protocol);
    }
    let mut last_evaluation = None;
    let response = async {
        for _ in 0..12 {
            let request = http
                .request(brz_http::Method::POST, &url)
                .ok()?
                .header("accept", "application/json");
            let mut request = if protocol == Protocol::AnthropicMessages {
                request
                    .header("anthropic-version", "2023-06-01")
                    .header("x-api-key", &config.api_key)
            } else {
                request.header("authorization", format!("Bearer {}", config.api_key))
            };
            for (name, value) in &config.default_headers {
                request = request.header(name, value);
            }
            let response = request.json(&payload).send().await.ok()?;
            if !response.status().is_success() {
                return None;
            }
            let bytes = response.bytes().await.ok()?;
            let text = std::str::from_utf8(&bytes).ok()?;
            let reply = if protocol == Protocol::AnthropicMessages {
                let blocks = anthropic::content(text);
                if let Some(tool) = anthropic::evaluation(&blocks) {
                    notify_submission(body, socketio_redis).await;
                    last_evaluation = tool.get("input").filter(|v| v.is_object()).cloned();
                    if anthropic::acknowledge(&mut payload, blocks) {
                        continue;
                    }
                    return last_evaluation.take();
                }
                if !body.enable_web_search || !blocks.iter().any(|b| b["name"] == "web_search") {
                    return last_evaluation.take();
                }
                json!({"content":blocks})
            } else {
                if let Some((result, true)) = openai::submission(text) {
                    notify_submission(body, socketio_redis).await;
                    return result;
                }
                if !body.enable_web_search {
                    return None;
                }
                serde_json::from_str(text).ok()?
            };
            search::follow_up(socketio_redis, &http, body, protocol, &mut payload, &reply).await?;
        }
        None
    }
    .await;
    format_result(response.unwrap_or_else(
        || json!({"summary":"Unable to evaluate response due to an internal error.","is_pass":true}),
    ))
}

async fn notify_submission(body: &CorrectionRequest, socketio_redis: Option<&RedisService>) {
    body.emit(
        socketio_redis,
        "correction:progress",
        json!({"stage":"generating_improvement","tool_name":"submit_evaluation_result"}),
    )
    .await;
}

fn format_result(args: Value) -> Value {
    let score = |name: &str| {
        let v = &args["scores"][name];
        v.as_i64()
            .or_else(|| v.as_str()?.parse().ok())
            .unwrap_or(5)
            .clamp(1, 10)
    };
    let corrections = args["issues"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|i| {
            json!({
                "issue": i["description"].as_str().unwrap_or_default(),
                "category": i["category"].as_str().unwrap_or("other"),
                "suggestion": i["suggestion"].as_str().unwrap_or_default()
            })
        })
        .collect::<Vec<_>>();
    let pass = args["is_pass"].as_bool().unwrap_or_else(|| {
        corrections.is_empty()
            && matches!(
                args["meta"]["evaluation_status"].as_str(),
                Some("perfect" | "acceptable")
            )
    });
    json!({
        "scores": {
            "accuracy":score("accuracy"),
            "logic":score("logic"),
            "completeness":score("completeness")
        },
        "corrections":corrections,
        "summary":args["summary"].as_str().unwrap_or_default(),
        "improved_answer":args["improved_answer"].as_str().unwrap_or_default(),
        "is_correct":pass
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn streamed_evaluation() {
        let s = r#"data: {"type":"content_block_start","content_block":{"name":"submit_evaluation_result"}}
data: {"type":"content_block_delta","delta":{"partial_json":"{\"is_pass\":"}}
data: {"type":"content_block_delta","delta":{"partial_json":"true}"}}
data: {"type":"content_block_stop"}"#;
        let blocks = anthropic::content(s);
        let result = anthropic::evaluation(&blocks)
            .unwrap()
            .get("input")
            .cloned();
        assert_eq!(format_result(result.unwrap())["is_correct"], true);

        assert!(anthropic::evaluation(&anthropic::content("data: {}")).is_none());
        assert!(anthropic::evaluation(&anthropic::content(r#"{"content":[]}"#)).is_none());
        // The tool start is observed even when the submitted input is invalid.
        let broken = r#"data: {"type":"content_block_start","content_block":{"name":"submit_evaluation_result"}}
data: {"type":"content_block_delta","delta":{"partial_json":"{"}}
data: {"type":"content_block_stop"}"#;
        let blocks = anthropic::content(broken);
        assert!(anthropic::evaluation(&blocks).unwrap()["input"].is_null());
    }
    #[test]
    fn score_bounds_and_issues() {
        let result = format_result(
            json!({"scores":{"accuracy":0,"logic":22},"issues":[{"description":"gap"}]}),
        );
        assert_eq!(
            result["scores"],
            json!({"accuracy":1,"logic":10,"completeness":5})
        );
        assert_eq!(result["corrections"][0]["issue"], "gap");
        assert_eq!(result["is_correct"], false);
    }
}
