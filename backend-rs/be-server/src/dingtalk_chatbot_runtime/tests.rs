// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::json;

use super::*;

mod model_recovery;
mod subscription_binding;

#[test]
fn native_policy_accepts_sdk_and_custom_cards_and_honors_disabled_cards() {
    let mut config = json!({"chat_card":{"template_id":"test","follow_up_enabled":false}});
    assert!(
        !template_policy(&config)
            .unwrap()
            .unwrap()
            .follow_up_enabled()
    );
    config["use_ai_card"] = false.into();
    assert!(template_policy(&config).unwrap().is_none());
    config["use_ai_card"] = true.into();
    config["chat_card"]["follow_up_enabled"] = true.into();
    assert!(
        template_policy(&config)
            .unwrap()
            .unwrap()
            .follow_up_enabled()
    );
    config["chat_card"] = serde_json::Value::Null;
    assert!(template_policy(&config).unwrap().is_none());
}

#[tokio::test]
#[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
async fn inbox_clients_use_independent_redis_connections() -> Result<()> {
    use brz_redis::{Redis, cmd};

    async fn connection_id(service: &RedisService) -> Result<i64> {
        let mut command = cmd("CLIENT");
        command.arg_encoded("ID")?;
        Ok(service.command(command).await?)
    }

    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    assert!(address.ip().is_loopback());
    let config = RedisConfig::from_urls(&format!("redis://{address}"), None)?;
    let shared = crate::startup::redis::shared(&config).await?;
    let first_channel = crate::startup::redis::shared(&config).await?;
    let second_channel = crate::startup::redis::shared(&config).await?;
    let (app_id, first_id, second_id) = tokio::try_join!(
        connection_id(&shared),
        connection_id(&first_channel),
        connection_id(&second_channel),
    )?;
    assert_ne!(app_id, first_id);
    assert_ne!(app_id, second_id);
    assert_ne!(first_id, second_id);
    Ok(())
}
