// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{ApiError, ApiResult, Deserialize, Serialize, StatusCode};
use crate::permissions::EntityResolvers;
use crate::responses::dispatch::DispatchResources;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde_json::Value;
use std::sync::Arc;
use wegent_execution_preparation::model_config::{extract_model_config, process_user_model_config};
use wegent_models::{aggregation::list_available_model_resources_for_user, models::UnifiedQuery};
use wegent_responses_streaming::sse_protocol::Failure;

#[derive(Deserialize)]
struct ModelList {
    user_id: i32,
    user_name: String,
    namespace: String,
    category: String,
}

#[derive(Serialize)]
struct ModelRef {
    name: String,
    namespace: String,
    #[serde(rename = "type")]
    model_type: &'static str,
}

#[brz_http_server::post("/uds/models/list", group = ipc, access = public)]
async fn model_list(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    input: ModelList,
) -> ApiResult<Vec<ModelRef>> {
    let personal = input.namespace == "default";
    let query = UnifiedQuery {
        shell_type: None,
        include_config: false,
        scope: if personal { "personal" } else { "group" }.into(),
        group_name: (!personal).then_some(input.namespace),
        model_category_type: Some(input.category),
        client_origin: None,
    };
    let models = list_available_model_resources_for_user(
        mysql,
        redis.as_ref(),
        resolvers,
        input.user_id,
        &input.user_name,
        &query,
    )
    .await
    .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "model list unavailable"))?;
    Ok(models
        .into_iter()
        .map(|(model, _)| ModelRef {
            name: model.name,
            namespace: model.namespace,
            model_type: model.model_type,
        })
        .collect())
}

#[derive(Deserialize)]
struct ConfigRequest {
    user_id: i64,
    user_name: String,
    model_spec: Value,
}

#[brz_http_server::post("/uds/models/config", group = ipc, access = public)]
async fn model_config(input: ConfigRequest) -> ApiResult<Value> {
    config_for_user(input)
}

fn config_for_user(input: ConfigRequest) -> ApiResult<Value> {
    let mut config = extract_model_config(&input.model_spec)
        .map_err(|_| ApiError::bad_request("model configuration unavailable"))?;
    if let Some(custom) = input
        .model_spec
        .pointer("/modelConfig/env/custom_headers")
        .and_then(Value::as_object)
        && let Some(headers) = config
            .get_mut("default_headers")
            .and_then(Value::as_object_mut)
    {
        headers.extend(custom.clone());
    }
    process_user_model_config(&mut config, input.user_id, &input.user_name);
    Ok(Value::Object(config))
}

#[derive(Deserialize)]
struct SummaryRequest {
    user_id: i64,
    document_id: Option<i64>,
    knowledge_base_id: i64,
    system_prompt: String,
    user_message: String,
    model_config: Value,
}

#[derive(Serialize)]
struct SummaryResponse {
    task_id: i64,
    subtask_id: i64,
    raw_content: String,
    parsed_content: Option<Value>,
}

#[brz_http_server::post("/uds/models/summary", group = ipc, access = public)]
async fn summary(
    #[inject(dispatch)] state: &Arc<DispatchResources>,
    input: SummaryRequest,
) -> ApiResult<SummaryResponse> {
    use crate::background_jobs::execution::{BackgroundChat, execute};
    let (summary_type, title) = match input.document_id {
        Some(id) => ("document", format!("Document Summary - {id}")),
        None => (
            "knowledge_base",
            format!("Knowledge Base Summary - {}", input.knowledge_base_id),
        ),
    };
    let result = execute(
        state,
        BackgroundChat {
            user_id: input.user_id,
            title: &title,
            task_type: "summary",
            summary_type,
            document_id: input.document_id,
            knowledge_base_id: Some(input.knowledge_base_id),
            system_prompt: &input.system_prompt,
            prompt: &input.user_message,
            model_config: input.model_config,
        },
    )
    .await
    .map_err(summary_error)?;
    Ok(SummaryResponse {
        task_id: result.task_id,
        subtask_id: result.subtask_id,
        raw_content: result.content,
        parsed_content: result.parsed,
    })
}

fn summary_error(error: anyhow::Error) -> ApiError {
    match error
        .downcast_ref::<Failure>()
        .and_then(|failure| failure.error_code)
    {
        Some("timeout_error") => {
            ApiError::new(StatusCode::GATEWAY_TIMEOUT, "summary stream timed out")
        }
        _ => ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "summary execution failed",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn summary_timeout_uses_transport_classification_only() {
        use brz_http_server::{EphemeralBytesArena, IntoHttpError};
        let arena = EphemeralBytesArena::new(128);
        let timeout = Failure::classified("private detail".into(), "timeout_error");
        let response = summary_error(timeout.into()).into_http_error(&arena);
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        let network = Failure::network("timeout_error".into());
        let response = summary_error(network.into()).into_http_error(&arena);
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[test]
    fn user_only_placeholders_and_custom_headers() {
        let request = ConfigRequest {
            user_id: 42,
            user_name: "alice".into(),
            model_spec: serde_json::json!({
                "modelConfig":{"DEFAULT_HEADERS":{"X":"old","wegent-agent-name":"${task_data.team.name}"},
                    "env":{"api_key":"sk-${user.id}","custom_headers":{"X":"${task_data.user.name}"}}}
            }),
        };
        let Ok(config) = config_for_user(request) else {
            panic!("config failed")
        };
        assert_eq!(config["api_key"], "sk-42");
        assert_eq!(config["default_headers"], serde_json::json!({"X":"alice"}));
    }
}
