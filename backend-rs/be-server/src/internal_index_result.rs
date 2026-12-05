// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::sync::Arc;

use brz_http_server::StatusCode;
use brz_redis::Redis as _;
use serde_json::{Value, json};
use wegent_knowledge_jobs::index_result::{Request, ResultBody, Summary};

use crate::http_compat::FastApiError;
use crate::internal_auth::InternalService;
use crate::state::AppState;

static SUMMARY_BROKER: tokio::sync::OnceCell<brz_redis::RedisService> =
    tokio::sync::OnceCell::const_new();

#[brz_http_server::post("/api/internal/rag/index-result")]
async fn index_result(
    #[inject(state)] state: &Arc<AppState>,
    #[auth] _service: InternalService,
    body: Value,
) -> Result<Value, FastApiError> {
    let request = decode(body)?;
    let success = matches!(request.result, ResultBody::Success { .. });
    let outcome = wegent_knowledge_jobs::index_result::apply(
        &state.mysql,
        request.knowledge_base_id,
        request.document_id,
        request.generation,
        request.result,
    )
    .await
    .map_err(|error| {
        tracing::warn!(document_id = request.document_id, %error, "index result update failed");
        FastApiError::internal()
    })?;
    match outcome {
        "missing" => {
            return Err(FastApiError::detail(
                StatusCode::NOT_FOUND,
                "index_document_missing",
            ));
        }
        "superseded" => {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "index_attempt_superseded",
            ));
        }
        _ => {}
    }
    if let Some(redis) = &state.redis
        && let Err(error) = redis
            .del(&format!(
                "knowledge:index:heartbeat:{}:{}",
                request.document_id, request.generation
            ))
            .await
    {
        tracing::warn!(document_id = request.document_id, %error, "index heartbeat cleanup failed");
    }
    if outcome == "applied"
        && success
        && let Some(summary) = request.summary
        && let Err(error) = schedule_summary(
            state,
            request.knowledge_base_id,
            request.document_id,
            summary,
        )
        .await
    {
        tracing::warn!(document_id = request.document_id, %error, "document summary dispatch failed");
    }
    Ok(json!({"status": outcome}))
}

fn decode(body: Value) -> Result<Request, FastApiError> {
    let invalid = || FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid index result");
    let request: Request = serde_json::from_value(body).map_err(|_| invalid())?;
    if request.knowledge_base_id <= 0
        || request.document_id <= 0
        || request.generation < 0
        || request
            .summary
            .as_ref()
            .is_some_and(|summary| summary.user_id <= 0)
    {
        return Err(invalid());
    }
    Ok(request)
}

async fn schedule_summary(
    state: &AppState,
    kb_id: i64,
    doc_id: i64,
    summary: Summary,
) -> anyhow::Result<()> {
    if wegent_backend_config::env_or_dotenv("SUMMARY_ENABLED").is_some_and(|value| {
        !matches!(
            value.to_ascii_lowercase().as_str(),
            "1" | "yes" | "true" | "on"
        )
    }) {
        return Ok(());
    }
    let Some(kb) = wegent_knowledge::knowledge_documents_content::access::knowledge_base_record(
        &state.mysql,
        kb_id,
    )
    .await?
    else {
        return Ok(());
    };
    if kb
        .kinds_json
        .to_value()
        .pointer("/spec/summaryEnabled")
        .and_then(Value::as_bool)
        != Some(true)
    {
        return Ok(());
    }
    const TASK: &str = "app.tasks.knowledge_tasks.generate_document_summary";
    let kwargs =
        json!({"document_id":doc_id,"user_id":summary.user_id,"user_name":summary.user_name});
    if state.background_jobs.is_enabled(TASK) {
        state
            .background_jobs
            .submit(TASK, &kwargs, None, None)
            .await?;
    } else if let Some(redis) = summary_publisher(state).await? {
        let task_id = wegent_job_runtime::client::random_id()?;
        let queue = wegent_backend_config::env_or_dotenv("CELERY_TASK_DEFAULT_QUEUE")
            .unwrap_or_else(|| "wegent_online".into());
        state
            .celery
            .dispatch(
                redis,
                &crate::celery_broker::CeleryTask {
                    task_name: TASK,
                    queue: &queue,
                    task_id: &task_id,
                    kwargs: kwargs
                        .as_object()
                        .expect("document summary arguments are an object"),
                    expires_at: None,
                },
            )
            .await?;
    }
    Ok(())
}

async fn summary_publisher(state: &AppState) -> anyhow::Result<Option<&brz_redis::RedisService>> {
    let broker_url =
        wegent_backend_config::env_or_dotenv("CELERY_BROKER_URL").filter(|url| !url.is_empty());
    let redis_url = wegent_backend_config::env_or_dotenv("REDIS_URL");
    let Some(broker_url) = broker_url.filter(|url| Some(url) != redis_url.as_ref()) else {
        return Ok(state.redis.as_ref());
    };
    let broker = SUMMARY_BROKER
        .get_or_try_init(|| async {
            let config = wegent_backend_config::RedisConfig::from_urls(&broker_url, None)?;
            crate::startup::redis::shared(&config)
                .await
                .map_err(|_| anyhow::anyhow!("Could not connect to the Celery broker"))
        })
        .await?;
    Ok(Some(broker))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn callback_is_registered_and_cut_over() {
        const PATH: &str = "/api/internal/rag/index-result";
        const POST: u16 = 1 << 5;
        assert!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .any(|route| route.path == PATH && route.methods & POST != 0)
        );
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table =
            crate::RouteTable::compile(crate::hybrid::load_routes_config(&path).unwrap()).unwrap();
        assert!(table.matches(&http::Method::POST, PATH));
        assert!(!table.matches(&http::Method::GET, PATH));
    }

    #[test]
    fn callback_requires_valid_identity_and_known_result() {
        let mut body = json!({"knowledge_base_id":1,"document_id":2,"generation":3,
                              "result":{"status":"success","indexed_count":1}});
        assert!(decode(body.clone()).is_ok());
        body["generation"] = (-1).into();
        assert!(decode(body.clone()).is_err());
        body["generation"] = 3.into();
        body["result"]["status"] = "pending".into();
        assert!(decode(body).is_err());
    }
}
