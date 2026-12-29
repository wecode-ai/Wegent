// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A poll is one durable continuation; normal waiting never spends retries.

use super::{Poll, VideoArtifact, VideoResult, VideoStatus, card, store};
use crate::VideoJobs;
use anyhow::{Result, bail};
use brz_mysql::Json;
use brz_redis::Redis;
use brz_schedule::{Completion, JobContext};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

pub async fn run(
    state: &Arc<VideoJobs>,
    context: &JobContext,
    mut poll: Poll,
) -> Result<Completion> {
    if let Some(token) = poll.scheduled_token.take() {
        super::schedule::release(state, poll.subtask_id, &token).await;
    }
    if context.cancellation.is_cancelled() {
        return continuation(&poll);
    }
    let result = wegent_job_runtime::with_delivery_lock(
        &state.background_jobs,
        context,
        &format!("wegent:lock:video:poll:{}", poll.subtask_id),
        Duration::from_secs(300),
        || async { run_locked(state, &mut poll).await },
    )
    .await;
    finish_attempt(context, &poll, result)
}

fn finish_attempt(
    context: &JobContext,
    poll: &Poll,
    result: Result<Option<Completion>>,
) -> Result<Completion> {
    match result {
        Ok(Some(result)) => Ok(result),
        Ok(None) => continuation(poll),
        // The watchdog interrupts provider work during an ordinary worker stop.
        // Preserve the durable polling cursor without spending failure retries.
        Err(_) if context.cancellation.is_cancelled() => continuation(poll),
        Err(error) => Err(error),
    }
}

async fn run_locked(state: &Arc<VideoJobs>, poll: &mut Poll) -> Result<Completion> {
    if !store::claim(state, poll).await? {
        return Ok(Completion::Success(json!({"status":"stale"})));
    }
    match poll_claimed(state, poll).await {
        Ok(completion) => Ok(completion),
        Err(error) => {
            tracing::warn!(%error, subtask_id = poll.subtask_id, "Video poll failed after claim");
            // Only asynchronous cards retry unexpected errors. The old payload
            // is stale after claim, so use the cursor of the current attempt.
            if retry_card(poll) {
                continuation(poll)
            } else {
                fail_provider(state, poll).await
            }
        }
    }
}

fn retry_card(poll: &Poll) -> bool {
    poll.card_context.is_some() && poll.poll_count < super::maximum()
}

async fn poll_claimed(state: &Arc<VideoJobs>, poll: &mut Poll) -> Result<Completion> {
    let redis = state
        .redis
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("video polling requires Redis"))?;
    let cancelled: Option<String> = redis
        .get(format!("chat:cancel:{}", poll.subtask_id))
        .await?;
    if cancelled.as_deref() == Some("true") {
        return terminal(
            state,
            poll,
            "CANCELLED",
            Some("Video generation cancelled"),
            None,
        )
        .await;
    }
    if poll.card_context.is_some() {
        return poll_card(state, poll).await;
    }
    if poll.model_config["base_url"]
        .as_str()
        .is_none_or(|url| url.trim().is_empty())
    {
        return terminal(
            state,
            poll,
            "FAILED",
            Some("Video provider configuration is unavailable"),
            None,
        )
        .await;
    }
    if poll.provider_protocol != "seedance" {
        return fail_provider(state, poll).await;
    }
    if poll.result_pending {
        if !store::save(state, poll, None, poll.last_progress, None, None).await? {
            return Ok(Completion::Success(json!({"status":"stale"})));
        }
        return complete_video(state, poll).await;
    }
    let data = match request(poll).await {
        Ok(data) => data,
        Err(error) => return provider_request_failed(state, poll, error).await,
    };
    poll_provider(state, poll, &data).await
}

fn provider_failure_budget_spent(poll: &Poll) -> bool {
    poll.provider_failures >= super::maximum_provider_failures()
}

/// The completed status response resets the status-failure streak and moves the
/// durable poll into its result-fetch phase, which retries with the wider
/// result timeout instead of polling status again.
fn begin_result_fetch(poll: &mut Poll) {
    poll.result_pending = true;
    poll.provider_failures = 0;
}

/// A provider request failure reduced to a fixed description and a retryable
/// flag. Provider response bodies are never included, so logging or returning
/// the error cannot leak provider-supplied content.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ProviderRequestError {
    message: String,
    retryable: bool,
}

impl ProviderRequestError {
    fn transient(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: true,
        }
    }

    fn permanent(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
        }
    }
}

impl std::fmt::Display for ProviderRequestError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

fn provider_http_error(status: brz_http::StatusCode) -> ProviderRequestError {
    let message = format!("Video provider returned HTTP {}", status.as_u16());
    if matches!(status.as_u16(), 408 | 425 | 429) || status.is_server_error() {
        ProviderRequestError::transient(message)
    } else {
        ProviderRequestError::permanent(message)
    }
}

fn provider_transport_error(error: brz_http::Error) -> ProviderRequestError {
    if error.is_timeout() {
        ProviderRequestError::transient("Video provider request timed out")
    } else if error.is_connect() {
        ProviderRequestError::transient("Video provider connection failed")
    } else if error.is_request() || error.is_body() || error.is_decode() {
        ProviderRequestError::transient("Video provider request was interrupted")
    } else {
        ProviderRequestError::permanent("Video provider request could not be created")
    }
}

fn provider_body_error(error: anyhow::Error) -> ProviderRequestError {
    if error
        .downcast_ref::<wegent_network_policy::public_download::ResponseTooLarge>()
        .is_some()
    {
        ProviderRequestError::permanent("Video provider response exceeded the size limit")
    } else {
        ProviderRequestError::transient("Video provider response was interrupted")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProviderFailureAction {
    Retry,
    Timeout,
    Fail,
}

fn provider_failure_action(poll: &Poll, error: &ProviderRequestError) -> ProviderFailureAction {
    if !error.retryable {
        return ProviderFailureAction::Fail;
    }
    if poll.poll_count >= super::maximum() {
        return ProviderFailureAction::Timeout;
    }
    if provider_failure_budget_spent(poll) {
        return ProviderFailureAction::Fail;
    }
    ProviderFailureAction::Retry
}

async fn provider_request_failed(
    state: &Arc<VideoJobs>,
    poll: &mut Poll,
    error: ProviderRequestError,
) -> Result<Completion> {
    if error.retryable {
        poll.provider_failures = poll.provider_failures.saturating_add(1);
    }
    log_provider_request_failure(poll, &error);
    match provider_failure_action(poll, &error) {
        ProviderFailureAction::Retry => continuation(poll),
        ProviderFailureAction::Timeout => {
            terminal(
                state,
                poll,
                "FAILED",
                Some("Video generation timed out"),
                None,
            )
            .await
        }
        ProviderFailureAction::Fail => fail_provider(state, poll).await,
    }
}

fn log_provider_request_failure(poll: &Poll, error: &ProviderRequestError) {
    tracing::warn!(
        reason = %error,
        retryable = error.retryable,
        subtask_id = poll.subtask_id,
        job_id = %poll.job_id,
        failures = poll.provider_failures,
        "Video provider request failed"
    );
}

async fn fail_provider(state: &Arc<VideoJobs>, poll: &Poll) -> Result<Completion> {
    terminal(
        state,
        poll,
        "FAILED",
        Some("Video provider request failed"),
        None,
    )
    .await
}

fn continuation(poll: &Poll) -> Result<Completion> {
    Ok(Completion::ContinueAt {
        run_at_ms: brz_schedule::now_ms() + super::interval() * 1000,
        payload: Some(serde_json::to_value(poll)?),
    })
}

async fn poll_provider(
    state: &Arc<VideoJobs>,
    poll: &mut Poll,
    data: &Value,
) -> Result<Completion> {
    let status = state.video_extensions.parse_status(
        data,
        VideoStatus {
            progress: data["progress"].as_i64().unwrap_or(0),
            completed: data["status"] == "succeeded",
            failed: data["status"] == "failed",
            error: error_message(&data["error"]),
        },
    );
    poll.last_progress = estimate(status.progress, poll.poll_count, poll.last_progress);
    if !store::save(state, poll, None, poll.last_progress, None, None).await? {
        return Ok(Completion::Success(json!({"status":"stale"})));
    }
    if status.completed {
        begin_result_fetch(poll);
        return complete_video(state, poll).await;
    }
    if status.failed {
        return terminal(
            state,
            poll,
            "FAILED",
            Some(status.error.as_deref().unwrap_or("Video generation failed")),
            None,
        )
        .await;
    }
    poll.provider_failures = 0;
    emit_chunk(state, poll, "streaming", true).await?;
    if poll.poll_count >= super::maximum() {
        return terminal(
            state,
            poll,
            "FAILED",
            Some("Video generation timed out"),
            None,
        )
        .await;
    }
    continuation(poll)
}

fn provider_status_url(base: &str, job_id: &str) -> Result<url::Url> {
    let base = base.trim_end_matches('/');
    let mut url = url::Url::parse(&format!("{base}/contents/generations/tasks"))?;
    url.path_segments_mut()
        .map_err(|_| anyhow::anyhow!("Invalid video provider URL"))?
        .push(job_id);
    Ok(url)
}

async fn request(poll: &Poll) -> std::result::Result<Value, ProviderRequestError> {
    request_with_timeout(poll, Duration::from_secs(10)).await
}

/// The finished-result fetch gets the source's wider 30s budget: the provider
/// can take 11-29 seconds to return fresh signed URLs.
async fn request_result(poll: &Poll) -> std::result::Result<Value, ProviderRequestError> {
    request_with_timeout(poll, Duration::from_secs(30)).await
}

async fn request_with_timeout(
    poll: &Poll,
    timeout: Duration,
) -> std::result::Result<Value, ProviderRequestError> {
    let url = provider_status_url(
        poll.model_config["base_url"].as_str().unwrap_or(""),
        &poll.job_id,
    )
    .map_err(|_| ProviderRequestError::permanent("Video provider configuration is invalid"))?;
    let http = brz_http::Client::builder()
        .connect_timeout(timeout)
        .read_timeout(timeout)
        .configure(|b| b.redirect(brz_http::reqwest::redirect::Policy::none()))
        .build()
        .map_err(|_| ProviderRequestError::permanent("Video provider client is invalid"))?;
    let mut request = http
        .get(url)
        .map_err(|_| ProviderRequestError::permanent("Video provider URL is invalid"))?
        .bearer_auth(poll.model_config["api_key"].as_str().unwrap_or(""))
        .header("Content-Type", "application/json");
    if let Some(headers) = poll.model_config["default_headers"].as_object() {
        for (key, value) in headers {
            if let Some(value) = value.as_str() {
                request = request.header(key, value);
            }
        }
    }
    let response = request
        .send()
        .await
        .map_err(provider_transport_error)?
        .into_reqwest();
    let status = response.status();
    if !status.is_success() {
        // Never read or surface the provider's error body: it can contain
        // sensitive request details and would leak into logs or user errors.
        return Err(provider_http_error(status));
    }
    let bytes = wegent_network_policy::public_download::bounded_body(response, 10 * 1024 * 1024)
        .await
        .map_err(provider_body_error)?;
    serde_json::from_slice(&bytes)
        .map_err(|_| ProviderRequestError::permanent("Video provider returned an invalid response"))
}

fn error_message(value: &Value) -> Option<String> {
    if value.is_null() {
        None
    } else {
        Some(
            value
                .as_str()
                .or_else(|| value["message"].as_str())
                .map(str::to_owned)
                .unwrap_or_else(|| value.to_string()),
        )
    }
}

fn estimate(provider: i64, count: u32, last: i64) -> i64 {
    let next = if provider > 0 {
        provider.min(99)
    } else {
        5 + (94.0 * (f64::from(count) * super::interval() as f64 / 600.0).min(1.0)) as i64
    };
    next.max(last).min(99)
}

async fn complete_video(state: &Arc<VideoJobs>, poll: &mut Poll) -> Result<Completion> {
    let mut progress = poll.clone();
    progress.last_progress = 99;
    emit_chunk(state, &progress, "streaming", true).await?;
    // The provider can return fresh signed URLs when the finished result is fetched.
    // Retry transient failures on the next poll; the saved cursor still admits it.
    let data = match request_result(poll).await {
        Ok(data) => data,
        Err(error) => return provider_request_failed(state, poll, error).await,
    };
    poll.provider_failures = 0;
    let result = state.video_extensions.parse_result(
        &data,
        VideoResult {
            video_url: data
                .pointer("/content/video_url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .into(),
            thumbnail: None,
            duration: data["duration"].as_f64(),
            metadata: Default::default(),
        },
    );
    emit_chunk(state, &progress, "streaming", true).await?;
    let artifact = match state
        .video_extensions
        .prepare_artifact(&result, poll.user_id, poll.task_id, poll.subtask_id)
        .await
    {
        Ok(Some(artifact)) => artifact,
        Ok(None) => match upload(state, poll, &result).await {
            Ok(artifact) => artifact,
            Err(_) => return fail_provider(state, poll).await,
        },
        Err(_) => return fail_provider(state, poll).await,
    };
    let timestamp = chrono::Utc::now().timestamp_millis();
    let mut block = json!({"id":poll.video_block_id,"type":"video","status":"done","is_placeholder":false,"video_url":artifact.video_url,"video_thumbnail":artifact.thumbnail,"video_duration":artifact.duration,"video_attachment_id":artifact.attachment_id,"video_progress":100,"timestamp":timestamp});
    for (key, value) in artifact.block_metadata {
        block[key] = value;
    }
    let result =
        json!({"value":"Video generation completed","image":artifact.thumbnail,"blocks":[block]});
    if store::save_video_completion(state, poll, &result).await? {
        let mut websocket = result.clone();
        websocket["blocks"][0]["video_url"] = artifact.websocket_video_url.into();
        emit(
            state,
            poll,
            "chat:done",
            json!({"type":"done","message_id":poll.message_id,"offset":0,"result":websocket}),
        )
        .await;
    }
    Ok(Completion::Success(
        json!({"status":"completed","job_id":poll.job_id}),
    ))
}

async fn upload(
    state: &Arc<VideoJobs>,
    poll: &Poll,
    result: &VideoResult,
) -> Result<VideoArtifact> {
    let http = brz_http::Client::builder()
        .connect_timeout(Duration::from_secs(120))
        .read_timeout(Duration::from_secs(120))
        .configure(|b| b.redirect(brz_http::reqwest::redirect::Policy::none()))
        .build()?;
    let response = http.as_reqwest().get(&result.video_url).send().await?;
    if !response.status().is_success() {
        bail!("Generated video could not be downloaded")
    }
    let bytes =
        wegent_network_policy::public_download::bounded_body(response, 100 * 1024 * 1024).await?;
    let attachment_id = wegent_attachments::upload::upload_attachment_context(
        state.upload_services(),
        poll.user_id,
        &format!("video_{}_{}.mp4", poll.task_id, poll.subtask_id),
        &bytes,
        poll.subtask_id,
        None,
    )
    .await?;
    state.mysql.execute("UPDATE subtask_contexts SET type_data=JSON_SET(COALESCE(type_data,JSON_OBJECT()),'$.video_metadata',CAST(? AS JSON)),updated_at=NOW() WHERE id=? AND user_id=? AND subtask_id=?",(Json(json!({"thumbnail":result.thumbnail,"duration":result.duration})),attachment_id,poll.user_id,poll.subtask_id)).await?;
    let video_url = format!("/api/attachments/{attachment_id}/download");
    Ok(VideoArtifact {
        websocket_video_url: video_url.clone(),
        video_url,
        attachment_id,
        thumbnail: result.thumbnail.clone(),
        duration: result.duration,
        block_metadata: Default::default(),
    })
}

async fn poll_card(state: &Arc<VideoJobs>, poll: &mut Poll) -> Result<Completion> {
    let context = poll.card_context.as_ref().expect("card context");
    let snapshot = match card::fetch(state, context["query_url"].as_str().unwrap_or("")).await {
        Ok(snapshot) => snapshot,
        Err(_) if poll.poll_count < super::maximum() => return continuation(poll),
        Err(_) => {
            return terminal(
                state,
                poll,
                "FAILED",
                Some("Card workflow status request failed"),
                None,
            )
            .await;
        }
    };
    // Terminal writes must persist this snapshot's progress, just as waiting
    // snapshots do, rather than the previous continuation's progress.
    poll.last_progress = snapshot.progress;
    let block = card::block(&poll.video_block_id, context, &snapshot);
    if snapshot.status == "failed" {
        return terminal(
            state,
            poll,
            "FAILED",
            Some(
                snapshot
                    .error
                    .as_deref()
                    .unwrap_or("Video generation failed"),
            ),
            Some(block),
        )
        .await;
    }
    if snapshot.status == "completed" {
        return terminal(state, poll, "COMPLETED", None, Some(block)).await;
    }
    if store::save(state, poll, None, snapshot.progress, Some(&block), None).await? {
        emit_card(state, poll, &block).await?;
    }
    if poll.poll_count >= super::maximum() {
        return terminal(
            state,
            poll,
            "FAILED",
            Some("Video generation timed out"),
            None,
        )
        .await;
    }
    let mut next = poll.clone();
    next.last_progress = snapshot.progress;
    continuation(&next)
}

async fn terminal(
    state: &Arc<VideoJobs>,
    poll: &Poll,
    status: &str,
    error: Option<&str>,
    block: Option<Value>,
) -> Result<Completion> {
    let block = block.or_else(|| {
        poll.card_context.as_ref().map(|context| {
            card::block(
                &poll.video_block_id,
                context,
                &card::Snapshot {
                    status: "failed".into(),
                    progress: poll.last_progress,
                    progress_text: String::new(),
                    card: json!({}),
                    error: error.map(str::to_owned),
                },
            )
        })
    });
    if store::save(
        state,
        poll,
        Some(status),
        poll.last_progress,
        block.as_ref(),
        error,
    )
    .await?
    {
        if let Some(block) = &block {
            emit_card(state, poll, block).await?;
        } else {
            emit_chunk(
                state,
                poll,
                if status == "CANCELLED" {
                    "cancelled"
                } else {
                    "error"
                },
                status == "CANCELLED",
            )
            .await?;
        }
        let (event, kind) = match status {
            "COMPLETED" => ("chat:done", "done"),
            "CANCELLED" => ("chat:cancelled", "cancelled"),
            _ => ("chat:error", "error"),
        };
        let mut payload = json!({"type":kind,"message_id":poll.message_id});
        if status == "COMPLETED" {
            payload["offset"] = 0.into();
            payload["result"] = json!({"value":"","blocks":[block]});
        } else if status == "FAILED" {
            payload["error"] = error.unwrap_or("Video generation failed").into();
        }
        emit(state, poll, event, payload).await;
    }
    Ok(Completion::Success(
        json!({"status":status.to_lowercase(),"job_id":poll.job_id}),
    ))
}

pub fn video_block(id: &str, progress: i64, status: &str, placeholder: bool) -> Value {
    video_block_at(
        id,
        progress,
        status,
        placeholder,
        chrono::Utc::now().timestamp_millis(),
    )
}
fn video_block_at(
    id: &str,
    progress: i64,
    status: &str,
    placeholder: bool,
    timestamp: i64,
) -> Value {
    json!({"id":id,"type":"video","status":status,"is_placeholder":placeholder,"video_url":"","video_thumbnail":null,"video_duration":null,"video_attachment_id":null,"video_progress":progress,"content":"","timestamp":timestamp})
}
async fn emit_chunk(state: &VideoJobs, poll: &Poll, status: &str, placeholder: bool) -> Result<()> {
    let timestamp = chrono::Utc::now().timestamp_millis();
    emit(state,poll,"chat:chunk",json!({"type":"chunk","message_id":poll.message_id,"content":"","offset":0,"result":{"blocks":[video_block_at(&poll.video_block_id,poll.last_progress,status,placeholder,timestamp)]}})).await;
    Ok(())
}
async fn emit_card(state: &VideoJobs, poll: &Poll, block: &Value) -> Result<()> {
    let mut payload = block.clone();
    payload["block_id"] = block["id"].clone();
    if let Some(map) = payload.as_object_mut() {
        for key in ["id", "type", "timestamp"] {
            map.shift_remove(key);
        }
    }
    emit(state, poll, "chat:block_updated", payload).await;
    Ok(())
}
async fn emit(state: &VideoJobs, poll: &Poll, event: &str, mut payload: Value) {
    payload["task_id"] = poll.task_id.into();
    payload["subtask_id"] = poll.subtask_id.into();
    let payload = wegent_task_views::task_detail_api::assembly::sanitize_client_payload(payload);
    let message = wegent_socket_events::socketio_emit::emit_message(
        event,
        &json!([payload]).to_string(),
        "/chat",
        &format!("task:{}", poll.task_id),
    );
    let Some(redis) = state.redis.as_ref() else {
        // Python swallows event transport failures so they cannot undo a durable
        // progress or terminal write.
        tracing::warn!(
            event,
            subtask_id = poll.subtask_id,
            "Video event emission skipped: Redis is unavailable"
        );
        return;
    };
    if let Err(error) = redis.publish("socketio", message).await {
        tracing::warn!(%error, event, subtask_id = poll.subtask_id, "Video event emission failed");
    }
}

#[cfg(test)]
#[path = "poll_tests.rs"]
mod tests;
