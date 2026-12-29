// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Provider job creation persists its recovery identity before queue handoff.

#[path = "create_intent.rs"]
mod intent;
#[path = "create_media.rs"]
mod media;
pub use media::normalize_prompt;
mod tool;
pub use tool::{VideoInput, start_tool};
#[path = "create_research.rs"]
mod research;
#[path = "create_seedance.rs"]
mod seedance;

use super::{Poll, poll, store};
use crate::{FinishExecution, VideoJobs};
use anyhow::{Context, Result, bail};
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use brz_redis::Redis;
use serde_json::{Value, json};
use wegent_protocol::dispatch::ExecutionRequest;

pub async fn dispatch(
    state: &VideoJobs,
    request: &ExecutionRequest,
    completion: &dyn FinishExecution,
) -> Result<()> {
    let result = if request.model_config["modelType"] == "video" {
        video(state, request, completion).await
    } else if request.model_config["protocol"] == "gemini-deep-research" {
        research::execute(state, request, completion).await
    } else {
        bail!("No polling agent is configured for this model")
    };
    if let Err(error) = &result {
        if request.model_config["modelType"] == "video" {
            #[derive(FromMysqlRow)]
            struct Current {
                result: Option<Json<Value>>,
            }
            let tables = state.task_store.table_templates();
            let current: Option<Current> = state
                .mysql
                .route(wegent_backend_persistence::task_routing::ByTaskId(
                    request.task_id as u64,
                ))
                .fetch_optional(
                    format!(
                        "SELECT result FROM {} WHERE id=? AND task_id=? AND user_id=?",
                        tables.subtasks
                    ),
                    (request.subtask_id, request.task_id, request.user_id),
                )
                .await?;
            if let Some(id) = current
                .as_ref()
                .and_then(|row| row.result.as_ref())
                .and_then(|result| result.0["video_job"]["video_block_id"].as_str())
            {
                emit(state,request,"chat:chunk",json!({"type":"chunk","content":"","offset":0,"result":{"blocks":[poll::video_block(id,0,"error",false)]}})).await?;
            }
        }
        if completion
            .finish(
                request.task_id,
                request.subtask_id,
                "FAILED",
                None,
                Some(&error.to_string()),
            )
            .await?
        {
            emit(
                state,
                request,
                "chat:error",
                json!({"type":"error","error":error.to_string()}),
            )
            .await?;
        }
    }
    result
}

async fn video(
    state: &VideoJobs,
    request: &ExecutionRequest,
    completion: &dyn FinishExecution,
) -> Result<()> {
    let user = request.user["id"]
        .as_i64()
        .filter(|id| *id != 0)
        .unwrap_or(request.user_id);
    if user == 0 {
        bail!("Video generation requires an authenticated user")
    }
    let block_id = format!(
        "video-{}",
        &wegent_identity::wework_auth_tokens::uuid4_hex().expect("system randomness")[..8]
    );
    let mut poll = Poll {
        subtask_id: request.subtask_id,
        task_id: request.task_id,
        user_id: user,
        job_id: String::new(),
        provider_protocol: request.model_config["protocol"]
            .as_str()
            .filter(|v| !v.is_empty())
            .unwrap_or("seedance")
            .into(),
        video_block_id: block_id,
        model_config: request.model_config.clone(),
        message_id: request.message_id,
        intent_result: None,
        poll_count: 0,
        last_progress: 0,
        provider_failures: 0,
        result_pending: false,
        card_context: None,
        request_id: Some(request.request_id.clone()),
        scheduled_token: None,
    };
    if !persist(state, &poll, "creating").await? {
        return Ok(());
    }
    emit(
        state,
        request,
        "chat:start",
        json!({"type":"start","shell_type":"Chat"}),
    )
    .await?;
    emit_placeholder(state, request, &poll).await?;
    let (mut prompt, mut images) = media::prompt_and_images(request);
    let uploaded = media::uploaded(state, request, user).await?;
    media::merge_images(&mut images, uploaded.images);
    let mut mode = media::image_mode(&request.model_config, &images);
    if images.is_empty()
        && uploaded.videos.is_empty()
        && uploaded.audios.is_empty()
        && request.task_id != 0
    {
        poll.last_progress = 2;
        emit_placeholder(state, request, &poll).await?;
        let analyzed = intent::analyze(state, request, &prompt).await?;
        prompt = analyzed.prompt;
        images = analyzed
            .image
            .into_iter()
            .map(|url| json!({"url":url}))
            .collect();
        mode = analyzed.mode;
    }
    media::validate(
        &request.model_config,
        &images,
        &uploaded.videos,
        &uploaded.audios,
    )?;
    images = match state
        .video_extensions
        .stage_images(images.clone(), user)
        .await?
    {
        Some(images) => images,
        None => media::direct_stage(state, images)?,
    };
    if cancelled(state, request).await? {
        completion
            .finish(request.task_id, request.subtask_id, "CANCELLED", None, None)
            .await?;
        return Ok(());
    }
    poll.last_progress = 5;
    emit_placeholder(state, request, &poll).await?;
    poll.job_id = seedance::create(
        state,
        &request.model_config,
        &prompt,
        mode.as_deref(),
        images,
        &uploaded.videos,
        &uploaded.audios,
    )
    .await?;
    if !persist(state, &poll, "polling").await? {
        return Ok(());
    }
    enqueue(state, &poll).await
}

async fn enqueue(state: &VideoJobs, poll: &Poll) -> Result<()> {
    if state.background_jobs.is_enabled(super::POLL) {
        state
            .background_jobs
            .submit(
                super::POLL,
                poll,
                Some(chrono::Utc::now() + chrono::Duration::seconds(super::interval())),
                Some(format!("video_poll_{}:{}", poll.subtask_id, poll.job_id)),
            )
            .await?;
    } else {
        let payload = legacy_celery_payload(poll)?;
        let kwargs = payload.as_object().expect("serialized poll");
        let task_id = format!("video_poll_{}", poll.subtask_id);
        let queue = wegent_backend_config::env_or_dotenv("CELERY_TASK_DEFAULT_QUEUE")
            .unwrap_or_else(|| "wegent_online".into());
        state
            .celery
            .dispatch(&wegent_celery::CeleryTask {
                task_name: super::POLL,
                queue: &queue,
                task_id: &task_id,
                kwargs,
                expires_at: None,
            })
            .await?;
    }
    Ok(())
}

/// The pinned Legacy worker's `poll_video_job` does not accept the Rust-only
/// retry/phase fields, so strip them from Celery kwargs while Rust continuations
/// keep serializing the full Poll.
fn legacy_celery_payload(poll: &Poll) -> Result<Value> {
    let mut payload = serde_json::to_value(poll)?;
    if let Some(kwargs) = payload.as_object_mut() {
        kwargs.remove("provider_failures");
        kwargs.remove("result_pending");
    }
    Ok(payload)
}

async fn persist(state: &VideoJobs, poll: &Poll, status: &str) -> Result<bool> {
    #[derive(FromMysqlRow)]
    struct Row {
        status: String,
        result: Option<Json<Value>>,
    }
    let tables = state.task_store.table_templates();
    let mysql = state
        .mysql
        .route(wegent_backend_persistence::task_routing::ByTaskId(
            poll.task_id as u64,
        ));
    Ok(mysql.with_transaction(async|tx|{
        let row:Option<Row>=tx.fetch_optional(format!("SELECT s.status,s.result FROM {} s JOIN {} t ON t.id=s.task_id WHERE s.id=? AND s.task_id=? AND t.user_id=? AND t.is_active=1 AND s.role='ASSISTANT' FOR UPDATE",tables.subtasks,tables.tasks),(poll.subtask_id,poll.task_id,poll.user_id)).await?;
        let Some(row)=row else{return Ok(false)};if row.status!="RUNNING"{return Ok(false)}
        let current = row.result.map(|value| value.0).unwrap_or(json!({}));
        if status == "creating" && current["video_job"]["status"] == "polling" {
            return Ok(false);
        }
        let mut tracking=store::tracking(poll,status,poll.last_progress);
        tracking["model_name"]=poll.model_config["model_name"].clone();tracking["model_namespace"]=poll.model_config["model_namespace"].clone();
        tracking["model_owner_id"]=poll.model_config["model_owner_id"].clone();
        if status=="polling"{tracking["started_at"]=json!(chrono::Utc::now().to_rfc3339());}
        let result=store::merge(current,&tracking,None);
        tx.execute(format!("UPDATE {} SET result=?,updated_at=NOW() WHERE id=?",tables.subtasks),(Json(result),poll.subtask_id)).await?;Ok(true)
    }).await?)
}

async fn emit_placeholder(
    state: &VideoJobs,
    request: &ExecutionRequest,
    poll: &Poll,
) -> Result<()> {
    emit(state,request,"chat:chunk",json!({"type":"chunk","content":"","offset":0,"result":{"blocks":[poll::video_block(&poll.video_block_id,poll.last_progress,"streaming",true)]}})).await
}

pub(super) async fn emit(
    state: &VideoJobs,
    request: &ExecutionRequest,
    event: &str,
    mut value: Value,
) -> Result<()> {
    value["task_id"] = json!(request.task_id);
    value["subtask_id"] = json!(request.subtask_id);
    value["message_id"] = json!(request.message_id);
    let value = wegent_task_views::task_detail_api::assembly::sanitize_client_payload(value);
    let message = wegent_socket_events::socketio_emit::emit_message(
        event,
        &json!([value]).to_string(),
        "/chat",
        &format!("task:{}", request.task_id),
    );
    state
        .redis
        .as_ref()
        .context("Polling execution requires Redis")?
        .publish("socketio", message)
        .await?;
    Ok(())
}

pub(super) async fn cancelled(state: &VideoJobs, request: &ExecutionRequest) -> Result<bool> {
    let flag: Option<String> = state
        .redis
        .as_ref()
        .context("Polling execution requires Redis")?
        .get(format!("chat:cancel:{}", request.subtask_id))
        .await?;
    Ok(flag.as_deref() == Some("true"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_celery_payload_omits_rust_only_poll_fields() {
        let poll: Poll = serde_json::from_value(json!({
            "subtask_id":42,"task_id":7,"user_id":3,"job_id":"generation-1",
            "provider_protocol":"seedance","video_block_id":"block-1",
            "model_config":{},"message_id":null,"poll_count":8,"last_progress":60,
            "provider_failures":2,"result_pending":true,
            "intent_result":{"generation_mode_id":"text_to_video"}
        }))
        .unwrap();

        let payload = legacy_celery_payload(&poll).unwrap();
        assert!(payload.get("provider_failures").is_none());
        assert!(payload.get("result_pending").is_none());
        assert_eq!(payload["job_id"], "generation-1");

        let rust_payload = serde_json::to_value(&poll).unwrap();
        assert_eq!(rust_payload["provider_failures"], 2);
        assert_eq!(rust_payload["result_pending"], true);
    }
}
