// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{Poll, VideoJobs, enqueue, media, persist, seedance};
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};

#[derive(serde::Deserialize)]
pub struct VideoInput {
    pub prompt: String,
    ratio: Option<String>,
    duration: Option<String>,
    reference_images: Option<Vec<media::Reference>>,
    reference_videos: Option<Vec<media::Reference>>,
    reference_audios: Option<Vec<media::Reference>>,
}

fn overrides(config: &mut Value, input: &VideoInput) -> Result<()> {
    if !config.is_object()
        || !(config["videoConfig"].is_null() || config["videoConfig"].is_object())
    {
        bail!("Invalid video model configuration");
    }
    if let Some(ratio) = input
        .ratio
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        config["videoConfig"]["ratio"] = json!(ratio);
    }
    if let Some(duration) = input
        .duration
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let seconds = duration
            .strip_suffix(['s', 'S'])
            .unwrap_or(duration)
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
            .context("duration must be a number of seconds")?;
        config["videoConfig"]["duration"] = json!(seconds as i64);
    }
    Ok(())
}

/// The MCP caller already owns a running turn. Do not emit chat:start or
/// infer a new intent from the conversation when a tool provides its own prompt.
pub async fn start_tool(
    state: &VideoJobs,
    user: i64,
    task_id: i64,
    subtask_id: i64,
    mut config: Value,
    input: VideoInput,
    completion: &dyn crate::FinishExecution,
) -> Result<Value> {
    overrides(&mut config, &input)?;
    let images = media::references(
        state,
        user,
        "image",
        input.reference_images.unwrap_or_default(),
    )
    .await?;
    let videos = media::references(
        state,
        user,
        "video",
        input.reference_videos.unwrap_or_default(),
    )
    .await?;
    let audios = media::references(
        state,
        user,
        "audio",
        input.reference_audios.unwrap_or_default(),
    )
    .await?;
    media::validate(&config, &images, &videos, &audios)?;
    let mode = media::image_mode(&config, &images);
    let images = match state
        .video_extensions
        .stage_images(images.clone(), user)
        .await?
    {
        Some(v) => v,
        None => media::direct_stage(state, images)?,
    };
    let job_id = seedance::create(
        state,
        &config,
        &input.prompt,
        mode.as_deref(),
        images,
        &videos,
        &audios,
    )
    .await?;
    let poll = Poll {
        subtask_id,
        task_id,
        user_id: user,
        job_id,
        provider_protocol: config["protocol"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("seedance")
            .to_owned(),
        video_block_id: format!(
            "video-{}",
            &wegent_identity::wework_auth_tokens::uuid4_hex()
                .map_err(|_| anyhow::anyhow!("system randomness unavailable"))?[..8]
        ),
        model_config: config,
        message_id: None,
        intent_result: None,
        poll_count: 0,
        last_progress: 5,
        provider_failures: 0,
        result_pending: false,
        card_context: None,
        request_id: None,
        scheduled_token: None,
    };
    match persist(state, &poll, "polling").await {
        Ok(true) => (),
        Ok(false) => bail!("Video subtask is no longer running"),
        Err(e) => {
            let error = format!("Failed to persist video job {}: {e}", poll.job_id);
            completion
                .finish(task_id, subtask_id, "FAILED", None, Some(&error))
                .await?;
            bail!(error)
        }
    }
    if let Err(e) = enqueue(state, &poll).await {
        let error = format!("Failed to dispatch video job {}: {e}", poll.job_id);
        crate::store::save(state, &poll, Some("FAILED"), 5, None, Some(&error)).await?;
        bail!(error)
    }
    Ok(
        json!({"status":"polling","job_id":poll.job_id,"video_block_id":poll.video_block_id,"provider":poll.provider_protocol,"message":"Video generation started.","persisted":true}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn options_preserve_existing_settings() {
        let mut config = json!({"videoConfig":{"resolution":"720p"}});
        let input=serde_json::from_value(json!({"prompt":"p","duration":" 4.8S ","ratio":" 16:9 ","reference_images":[42,"https://example.com/image"]})).unwrap();
        overrides(&mut config, &input).unwrap();
        assert_eq!(
            config["videoConfig"],
            json!({"duration":4,"ratio":"16:9","resolution":"720p"})
        );
        let bad = serde_json::from_value(json!({"prompt":"p","duration":"invalid"})).unwrap();
        assert!(overrides(&mut config, &bad).is_err());
    }
}
