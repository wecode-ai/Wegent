// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Run the Stream inventory for the lifetime of the gateway.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use brz_redis::RedisService;
use wegent_channel_streaming::dingtalk_card_identity::{MappedStaff, VerifiedCardActor};
use wegent_channel_streaming::dingtalk_chatbot::{ChatbotMessage, ChatbotUserMapper};

use super::{CardStaffMapper, NativeDingTalkChat, RunningNativeDingTalkChat};
use crate::config::{DatabaseConfig, RedisConfig, optional_env_or_dotenv};
use crate::{AppState, BoxError, connect_mysql};
use wegent_channel_streaming::messager_config::active_dingtalk_streams;

/// Use the configured account or staff ID when no external directory is installed.
pub struct DefaultStaffMapper;

impl ChatbotUserMapper for DefaultStaffMapper {
    async fn map_staff(&self, _: &ChatbotMessage) -> Result<Option<MappedStaff>> {
        Ok(None)
    }
}

impl CardStaffMapper for DefaultStaffMapper {
    async fn map_card_staff(&self, _: &VerifiedCardActor<'_>) -> Result<Option<MappedStaff>> {
        Ok(None)
    }
}

const STREAM_TIMEOUT: Duration = Duration::from_secs(10);

fn enabled(value: Option<&str>) -> Result<bool> {
    match value.map(str::trim) {
        None | Some("") => Ok(true),
        Some(value) if value.eq_ignore_ascii_case("true") => Ok(true),
        Some(value) if value.eq_ignore_ascii_case("false") => Ok(false),
        Some(_) => bail!("WEGENT_DINGTALK_STREAM_ENABLED must be true or false"),
    }
}

/// Start configured channels before serving and drain them on either exit path.
/// Build the deployment's directory client only when Stream is enabled.
pub async fn serve_with_dingtalk<M>(
    state: Arc<AppState>,
    build_mapper: impl FnOnce(RedisService) -> Result<M>,
    serve: impl Future<Output = Result<(), BoxError>>,
) -> Result<(), BoxError>
where
    M: ChatbotUserMapper + CardStaffMapper + Send + 'static,
{
    if !enabled(optional_env_or_dotenv("WEGENT_DINGTALK_STREAM_ENABLED").as_deref())? {
        return serve.await;
    }
    // Channel-only dependencies must not keep the HTTP gateway from serving.
    // The source logs a warning and skips the channel worker instead.
    match start_streams::<M>(state.clone(), build_mapper).await {
        Ok(Some(streams)) => {
            let _ = state.dingtalk_channels.set(streams.status());
            let result = serve.await;
            streams.shutdown().await;
            result
        }
        Ok(None) => serve.await,
        Err(error) => {
            tracing::warn!(%error, "DingTalk Stream unavailable; gateway continues without it");
            serve.await
        }
    }
}

/// Start the Stream inventory, or return `None` when no channel is enabled.
async fn start_streams<M>(
    state: Arc<AppState>,
    build_mapper: impl FnOnce(RedisService) -> Result<M>,
) -> Result<Option<RunningNativeDingTalkChat>>
where
    M: ChatbotUserMapper + CardStaffMapper + Send + 'static,
{
    let primary_mysql = connect_mysql(&DatabaseConfig::from_env()?.mysql_url())?;
    let primary_mysql = state.task_store.with_task_routing(primary_mysql);
    let channels = active_dingtalk_streams(&primary_mysql)
        .await
        .context("DingTalk Stream inventory unavailable")?;
    if channels.is_empty() {
        return Ok(None);
    }
    // Only an enabled channel needs Redis for card recovery.
    let redis = state
        .redis
        .clone()
        .context("DingTalk Stream requires Redis for card recovery")?;
    let redis_config = RedisConfig::from_env()?;
    let mapper = build_mapper(redis)?;
    let stream_http = brz_http::Client::builder().connect_timeout(STREAM_TIMEOUT);
    let executor_http = brz_http::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()?;
    let executor_url = optional_env_or_dotenv("EXECUTOR_MANAGER_URL")
        .unwrap_or_else(|| "http://localhost:8001".to_owned());
    NativeDingTalkChat::start_enabled(
        state,
        primary_mysql,
        &redis_config,
        mapper,
        stream_http,
        executor_http,
        executor_url,
    )
    .await
    .map(Some)
}

#[cfg(test)]
mod tests {
    #[test]
    fn stream_is_opt_out_and_rejects_invalid_configuration() {
        assert!(super::enabled(None).unwrap());
        assert!(super::enabled(Some("true")).unwrap());
        assert!(!super::enabled(Some("false")).unwrap());
        assert!(super::enabled(Some("python")).is_err());
    }
}
