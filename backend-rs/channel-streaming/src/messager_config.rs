// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Read system-owned Messager CRDs and decrypt their persisted channel configuration.

use anyhow::{Context, Result, bail};
use brz_mysql::{FromMysqlRow, Json, MysqlService, MysqlTransaction};
use futures_util::TryStreamExt;
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

use crate::dingtalk_card::CardCredentials;

/// Credentials for a currently enabled DingTalk Stream provider.
pub struct ConfiguredDingTalkChannel {
    pub id: i64,
    pub credentials: CardCredentials,
}

const ACTIVE_MESSAGERS: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
    kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
    kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
    kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
    kinds.updated_at AS kinds_updated_at FROM kinds \
    WHERE kinds.kind = 'Messager' AND kinds.user_id = 0 AND kinds.is_active = true";

#[derive(FromMysqlRow)]
struct ChannelRow {
    kinds_id: i64,
    kinds_json: Json<Value>,
}

/// Inventory the enabled channels managed separately from DingTalk Stream.
/// Read one spec at a time without loading provider credentials.
pub async fn enabled_non_dingtalk_count(mysql: &MysqlService) -> Result<usize> {
    transaction_outcome::run(
        mysql,
        async |transaction| {
            let channels = transaction.fetch::<_, _, ChannelRow>(ACTIVE_MESSAGERS, ());
            let mut channels = std::pin::pin!(channels);
            let mut count = 0;
            while let Some(channel) = channels.try_next().await? {
                let spec = &channel.kinds_json.0["spec"];
                if messager_enabled(spec) && !dingtalk_channel(spec) {
                    count += 1;
                }
            }
            Ok(Completion::Rollback(count))
        },
        || anyhow::anyhow!("Messager inventory transaction failed"),
    )
    .await
}

/// Load the enabled DingTalk providers from the primary Messager database.
/// A misconfigured provider does not prevent other channels from starting.
pub async fn active_dingtalk_streams(
    mysql: &MysqlService,
) -> Result<Vec<ConfiguredDingTalkChannel>> {
    let channels: Vec<ChannelRow> = transaction_outcome::run(
        mysql,
        async |transaction| {
            let rows = transaction.fetch_all(ACTIVE_MESSAGERS, ()).await?;
            Ok(Completion::Rollback(rows))
        },
        || anyhow::anyhow!("DingTalk Messager inventory transaction failed"),
    )
    .await?;
    Ok(channels
        .into_iter()
        .filter_map(|channel| match dingtalk_stream(channel.kinds_id, &channel.kinds_json.0["spec"]) {
            Ok(channel) => channel,
            Err(error) => {
                tracing::warn!(channel_id = channel.kinds_id, %error, "DingTalk Stream configuration is unavailable");
                None
            }
        })
        .collect())
}

fn dingtalk_stream(id: i64, spec: &Value) -> Result<Option<ConfiguredDingTalkChannel>> {
    if !messager_enabled(spec) || !dingtalk_channel(spec) {
        return Ok(None);
    }
    let config = decrypt_channel_config(spec)?;
    let (client_id, client_secret) =
        dingtalk_credentials(&config).context("Missing DingTalk channel credentials")?;
    Ok(Some(ConfiguredDingTalkChannel {
        id,
        credentials: CardCredentials {
            client_id: client_id.to_owned(),
            client_secret: client_secret.to_owned(),
        },
    }))
}

#[derive(FromMysqlRow)]
struct Channel {
    json: Json<Value>,
}

/// Load the active Messager CRD spec a channel id refers to.
pub async fn active_channel_spec(mysql: &MysqlService, channel_id: i64) -> Result<Value> {
    read_active_channel_spec(mysql, channel_id)
        .await?
        .context("Channel not found")
}

async fn read_active_channel_spec(mysql: &MysqlService, channel_id: i64) -> Result<Option<Value>> {
    let channel: Option<Channel> = mysql.fetch_optional("SELECT json FROM kinds WHERE id=? AND kind='Messager' AND user_id=0 AND is_active=true",(channel_id,)).await?;
    Ok(channel.map(|channel| channel.json.0["spec"].clone()))
}

/// Distinguish an unavailable channel from a failed database read.
pub async fn enabled_dingtalk_channel_spec(
    mysql: &MysqlService,
    channel_id: i64,
) -> Result<Option<Value>> {
    Ok(read_active_channel_spec(mysql, channel_id)
        .await?
        .filter(|spec| dingtalk_channel(spec) && messager_enabled(spec)))
}

/// Decrypt the sensitive fields of a Messager channel's `spec.config`.
pub fn decrypt_channel_config(spec: &Value) -> Result<Value> {
    let mut config = spec["config"].as_object().cloned().unwrap_or_default();
    for (key, value) in &mut config {
        let lower = key.to_lowercase();
        if [
            "client_secret",
            "secret",
            "token",
            "access_token",
            "app_secret",
            "encrypt_key",
            "encoding_aes_key",
            "bot_token",
        ]
        .iter()
        .any(|part| lower.contains(part))
            && let Some(encrypted) = value.as_str().filter(|value| !value.is_empty())
        {
            *value = json!(
                wegent_identity::sensitive_data::decrypt_sensitive_data(encrypted)
                    .map_err(|_| anyhow::anyhow!("Channel credential decryption failed"))?
            );
        }
    }
    Ok(Value::Object(config))
}

/// Load a DingTalk channel's config after validating the Messager metadata.
///
/// `IMChannelAdapter` treats a missing `channelType` as `dingtalk` and a
/// missing `isEnabled` as enabled; the card transport must not borrow another
/// channel type's credential or drive a disabled channel.
pub async fn active_dingtalk_channel_config(
    mysql: &MysqlService,
    channel_id: i64,
) -> Result<Value> {
    decrypt_channel_config(&active_dingtalk_channel_spec(mysql, channel_id).await?)
}

/// Read channel mapping and routing settings without loading credentials.
pub async fn active_dingtalk_channel_spec(mysql: &MysqlService, channel_id: i64) -> Result<Value> {
    let spec = active_channel_spec(mysql, channel_id).await?;
    if !dingtalk_channel(&spec) {
        bail!("Channel {channel_id} is not a DingTalk channel");
    }
    if !messager_enabled(&spec) {
        bail!("DingTalk channel {channel_id} is disabled");
    }
    Ok(spec)
}

fn dingtalk_channel(spec: &Value) -> bool {
    spec.get("channelType")
        .is_none_or(|value| value == "dingtalk")
}

/// `IMChannelAdapter.is_enabled`: `spec.get("isEnabled", True)`.
pub fn messager_enabled(spec: &Value) -> bool {
    match spec.get("isEnabled") {
        None => true,
        Some(Value::Null) => false,
        Some(Value::Bool(enabled)) => *enabled,
        Some(Value::Number(enabled)) => enabled.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(enabled)) => !enabled.is_empty(),
        Some(Value::Array(enabled)) => !enabled.is_empty(),
        Some(Value::Object(enabled)) => !enabled.is_empty(),
    }
}

/// The DingTalk `client_id` / `client secret` pair used for the OpenAPI
/// token exchange (`DingTalkChannelProvider._is_configured`).
pub fn dingtalk_credentials(config: &Value) -> Option<(&str, &str)> {
    Some((
        config_value(config, &["client_id", "clientId"])?,
        config_value(config, &["client_secret", "clientSecret"])?,
    ))
}

pub fn config_value<'a>(config: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| config[*key].as_str().filter(|value| !value.is_empty()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as MysqlValue};
    use wegent_identity::sensitive_data::{encrypt_sensitive_data, use_test_key};

    #[tokio::test]
    async fn stream_inventory_uses_active_system_messagers_and_existing_secret_format() {
        use_test_key();
        let secret = encrypt_sensitive_data("offline-secret").unwrap();
        let base = json!({"config": {"client_id": "offline-app", "client_secret": secret}});
        let specs = [
            base.clone(),
            json!({"channelType": "telegram", "config": base["config"]}),
            json!({"channelType": null, "config": base["config"]}),
            json!({"channelType": "telegram", "isEnabled": false}),
            json!({"isEnabled": false, "config": base["config"]}),
            json!({"channelType": "dingtalk"}),
        ];
        let mysql = MysqlRows::start_results(move |sql| {
            assert!(sql.contains(
                "kinds.kind = 'Messager' AND kinds.user_id = 0 AND kinds.is_active = true"
            ));
            assert!(sql.contains("kinds.json AS kinds_json"));
            let rows: Vec<_> = specs
                .iter()
                .enumerate()
                .map(|(index, spec)| {
                    vec![
                        ("kinds_id", MysqlValue::I64(19 + index as i64)),
                        (
                            "kinds_json",
                            MysqlValue::Text(json!({"spec": spec}).to_string()),
                        ),
                    ]
                })
                .collect();
            (rows[0].clone(), rows)
        })
        .await;
        assert_eq!(enabled_non_dingtalk_count(&mysql.mysql).await.unwrap(), 2);
        assert_eq!(mysql.queries().len(), 1);
        let [channel] = active_dingtalk_streams(&mysql.mysql)
            .await
            .unwrap()
            .try_into()
            .ok()
            .unwrap();
        assert_eq!(channel.id, 19);
        assert_eq!(channel.credentials.client_id, "offline-app");
        assert_eq!(channel.credentials.client_secret, "offline-secret");
    }
}
