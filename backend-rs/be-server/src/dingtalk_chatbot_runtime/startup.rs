// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Run the Stream inventory for the lifetime of the gateway.

use std::sync::Arc;
use std::time::Duration;

use super::{
    ChannelResources, RunningNativeDingTalkChat, StaffMapper, StreamGateway, lifecycle::Inventory,
};
use crate::config::{DatabaseConfig, RedisConfig, optional_env_or_dotenv};
use crate::{AppState, Application, BoxError, connect_mysql};
use anyhow::{Context, Result, bail};
use brz_redis::RedisService;
use wegent_channel_streaming::messager_config::active_dingtalk_streams;

const STREAM_TIMEOUT: Duration = Duration::from_secs(10);

impl AppState {
    /// Share the deployment's existing request and dispatch resources.
    pub fn dingtalk_resources(&self) -> Arc<ChannelResources> {
        Arc::new(ChannelResources {
            runtime: self.runtime_resources(),
            dispatch: self.dispatch_resources().clone(),
            decision_http: self.decision_http.clone(),
            onboarding: self.onboarding_resources(),
        })
    }
}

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
pub async fn serve_with_dingtalk<F>(
    application: Application,
    build_mapper: fn(RedisService) -> Result<StaffMapper>,
    serve: impl FnOnce(Application) -> F,
) -> Result<(), BoxError>
where
    F: Future<Output = Result<(), BoxError>>,
{
    let streams = prepare_streams(&application.state, build_mapper).await?;
    let result = serve(application).await;
    if let Some(streams) = streams {
        streams.shutdown().await;
    }
    result
}

async fn prepare_streams(
    state: &AppState,
    build_mapper: fn(RedisService) -> Result<StaffMapper>,
) -> Result<Option<RunningNativeDingTalkChat>, BoxError> {
    if !enabled(optional_env_or_dotenv("WEGENT_DINGTALK_STREAM_ENABLED").as_deref())? {
        return Ok(None);
    }
    // Channel-only dependencies must not keep the HTTP gateway from serving.
    match start_streams(state, build_mapper).await {
        Ok(Some(streams)) => {
            let _ = state.dingtalk_channels.set(streams.status());
            Ok(Some(streams))
        }
        Ok(None) => Ok(None),
        Err(error) => {
            tracing::warn!(%error, "DingTalk Stream unavailable; gateway continues without it");
            Ok(None)
        }
    }
}

/// Start the Stream inventory, or return `None` when no channel is enabled.
async fn start_streams(
    state: &AppState,
    build_mapper: fn(RedisService) -> Result<StaffMapper>,
) -> Result<Option<RunningNativeDingTalkChat>> {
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
    let mapper = build_mapper(redis.clone())?;
    let stream_http = brz_http::Client::builder().connect_timeout(STREAM_TIMEOUT);
    let executor_http = brz_http::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()?;
    let executor_url = optional_env_or_dotenv("EXECUTOR_MANAGER_URL")
        .unwrap_or_else(|| "http://localhost:8001".to_owned());
    let inventory = Inventory {
        state: state.dingtalk_resources(),
        primary_mysql,
        redis_config,
        redis,
        gateway: Arc::new(StreamGateway::new(stream_http)?),
        mapper,
        executor_http,
        executor_url,
    };
    Ok(Some(inventory.start(channels).await))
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
