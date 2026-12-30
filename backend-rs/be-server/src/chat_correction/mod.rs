// SPDX-License-Identifier: Apache-2.0
//! Evaluate an assistant response, publish correction progress and persist the audit.
mod anthropic;
mod openai;
mod provider;
mod search;
mod store;

use crate::permissions::EntityResolvers;
use crate::socketio_emit::{SOCKETIO_CHANNEL, emit_message};
use crate::task_store::TaskStore;
use crate::{auth::SessionUser, http_compat::FastApiError};
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_redis::Redis;
use brz_redis::RedisService;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_python_compat::json_compat::python_json_value;

#[derive(serde::Deserialize)]
struct CorrectionRequest {
    task_id: i64,
    message_id: i64,
    original_question: String,
    original_answer: String,
    correction_model_id: String,
    #[serde(default)]
    force_retry: bool,
    #[serde(default)]
    #[serde(alias = "enableWebSearch")]
    enable_web_search: bool,
    #[serde(alias = "searchEngine")]
    search_engine: Option<String>,
}

/// `correction_service` chunk width for the `summary` field.
const SUMMARY_CHUNK_CHARS: usize = 20;
/// `correction_service` chunk width for the `improved_answer` field.
const IMPROVED_ANSWER_CHUNK_CHARS: usize = 30;
/// The source's per-chunk typing pause (`asyncio.sleep(0.02)`).
const CHUNK_DELAY: std::time::Duration = std::time::Duration::from_millis(20);

impl CorrectionRequest {
    async fn emit(&self, socketio_redis: Option<&RedisService>, event: &str, extra: Value) {
        let Some(redis) = socketio_redis else {
            return;
        };
        let mut data = json!({"task_id":self.task_id,"subtask_id":self.message_id});
        data.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let message = emit_message(
            event,
            &python_json_value(&json!([data])),
            "/chat",
            &format!("task:{}", self.task_id),
        );
        if redis.publish(SOCKETIO_CHANNEL, message).await.is_err() {
            tracing::warn!(event, "Correction notification failed");
        }
    }

    /// `evaluate_response_with_progress`'s result streaming: `summary` in
    /// 20-code-point chunks, then `improved_answer` in 30-code-point chunks,
    /// each as `correction:chunk` with its code-point offset and a short
    /// typing pause.
    async fn emit_result_chunks(&self, socketio_redis: Option<&RedisService>, result: &Value) {
        for (field, width) in [
            ("summary", SUMMARY_CHUNK_CHARS),
            ("improved_answer", IMPROVED_ANSWER_CHUNK_CHARS),
        ] {
            let Some(text) = result[field].as_str().filter(|text| !text.is_empty()) else {
                continue;
            };
            for (offset, content) in chunks(text, width) {
                self.emit(
                    socketio_redis,
                    "correction:chunk",
                    json!({"field":field,"content":content,"offset":offset}),
                )
                .await;
                tokio::time::sleep(CHUNK_DELAY).await;
            }
        }
    }
}

/// Python slice offsets for one field: code points in `width`-sized windows
/// with the start index as the offset.
fn chunks(text: &str, width: usize) -> Vec<(usize, String)> {
    let points: Vec<char> = text.chars().collect();
    points
        .chunks(width)
        .enumerate()
        .map(|(index, point)| (index * width, point.iter().collect()))
        .collect()
}

fn cached(id: i64, c: &Value) -> Value {
    json!({"message_id":id,"scores":c.get("scores").cloned().unwrap_or(json!({})),
 "corrections":c.get("corrections").cloned().unwrap_or(json!([])),
 "summary":c["summary"].as_str().unwrap_or_default(),"improved_answer":c["improved_answer"].as_str().unwrap_or_default(),
 "is_correct":c["is_correct"].as_bool().unwrap_or(false),"applied":c["applied"].as_bool().unwrap_or(false)})
}

#[brz_http_server::post("/api/chat/correct")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn correct(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    #[auth] user: SessionUser,
    body: CorrectionRequest,
) -> Result<Value, FastApiError> {
    let uid = i64::from(user.id);
    let message = store::load(mysql, task_store, &body, uid).await?;
    if !body.force_retry
        && message.result["correction"]
            .as_object()
            .is_some_and(|c| !c.is_empty())
    {
        return Ok(cached(body.message_id, &message.result["correction"]));
    }
    let model = wegent_execution_preparation::resolution::resolve_session_model(
        mysql,
        resolvers,
        redis.as_ref(),
        uid,
        &user.user_name,
        &body.correction_model_id,
    )
    .await
    .map_err(|_| FastApiError::unhandled())?
    .ok_or_else(|| {
        FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!("Correction model '{}' not found", body.correction_model_id),
        )
    })?;
    let spec = &model.json.0["spec"];
    let config = crate::llm_proxy::model_config::extract_and_process_model_config(
        spec,
        uid,
        &user.user_name,
    )?;
    let history = message.history(mysql, body.task_id).await?;
    let protocol = crate::llm_proxy::model_config::resolve_llm_proxy_protocol(
        &body.correction_model_id,
        &config,
    )?;
    let max_tokens = spec["modelConfig"]["max_output_tokens"]
        .as_u64()
        .unwrap_or(4096);
    body.emit(
        socketio_redis.as_ref(),
        "correction:start",
        json!({"correction_model":body.correction_model_id}),
    )
    .await;
    body.emit(
        socketio_redis.as_ref(),
        "correction:progress",
        json!({"stage":"evaluating","tool_name":null}),
    )
    .await;
    let mut result = provider::evaluate(
        socketio_redis.as_ref(),
        http,
        &body,
        &config,
        protocol,
        max_tokens,
        &history,
    )
    .await;
    body.emit_result_chunks(socketio_redis.as_ref(), &result)
        .await;
    message
        .save(mysql, &body, &config.model_id, &result)
        .await?;
    body.emit(
        socketio_redis.as_ref(),
        "correction:done",
        json!({"result":result}),
    )
    .await;
    result["message_id"] = json!(body.message_id);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunk_stream_matches_the_source_slices() {
        // `summary` windows of 20 code points, offsets are window starts.
        let plan = chunks("0123456789012345678901234", SUMMARY_CHUNK_CHARS);
        assert_eq!(
            plan,
            vec![
                (0, "01234567890123456789".to_string()),
                (20, "01234".to_string())
            ]
        );
        // `improved_answer` uses 30-code-point windows.
        let plan = chunks(&"x".repeat(65), IMPROVED_ANSWER_CHUNK_CHARS);
        assert_eq!(
            plan.into_iter()
                .map(|(o, c)| (o, c.len()))
                .collect::<Vec<_>>(),
            vec![(0, 30), (30, 30), (60, 5)]
        );
        // Python slices code points, not UTF-8 bytes.
        let plan = chunks("中文文本内容", 2);
        assert_eq!(
            plan,
            vec![
                (0, "中文".to_string()),
                (2, "文本".to_string()),
                (4, "内容".to_string())
            ]
        );
        assert!(chunks("", 20).is_empty());
    }
}
