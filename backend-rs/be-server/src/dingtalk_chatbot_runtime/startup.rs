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

use super::{CardStaffMapper, NativeDingTalkChat};
use crate::config::{DatabaseConfig, RedisConfig, optional_env_or_dotenv};
use crate::{AppState, BoxError, connect_mysql};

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
    let redis = state
        .redis
        .clone()
        .context("DingTalk Stream requires Redis for card recovery")?;
    let primary_mysql = connect_mysql(&DatabaseConfig::from_env()?.mysql_url())?;
    let redis_config = RedisConfig::from_env()?;
    let mapper = build_mapper(redis)?;
    let executor_url = optional_env_or_dotenv("EXECUTOR_MANAGER_URL")
        .unwrap_or_else(|| "http://localhost:8001".to_owned());
    let streams = NativeDingTalkChat::start_enabled(
        state,
        primary_mysql,
        &redis_config,
        mapper,
        brz_http::Client::builder().connect_timeout(STREAM_TIMEOUT),
        brz_http::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()?,
        executor_url,
    )
    .await?;
    let result = serve.await;
    streams.shutdown().await;
    result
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
