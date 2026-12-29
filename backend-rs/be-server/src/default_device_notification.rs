// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Best-effort IM delivery after a user's default execution target changes.
use crate::{auth::UserRow, user_reader::USER_BY_ID_QUERY};
use brz_http::Client;
use brz_mysql::MysqlService;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use wegent_channel_streaming::messager_config::{
    config_value, decrypt_channel_config, messager_enabled,
};
use wegent_python_compat::py_json::python_dumps_utf8;
use wegent_resource_store::owned_kind::{KIND_COLUMNS, OwnedKindRow};

#[derive(Deserialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Channel {
    Dingtalk,
    Telegram,
}

#[derive(Deserialize)]
struct Binding {
    channel_type: Channel,
    sender_id: String,
    // Invalid optional IMChannelBinding fields invalidate only this entry.
    #[serde(rename = "sender_staff_id")]
    _staff: Option<String>,
    #[serde(rename = "last_conversation_id")]
    _conversation: Option<String>,
    #[serde(rename = "last_active_at")]
    _active: Option<String>,
}

fn bindings(preferences: &str) -> Vec<(i64, Binding)> {
    let Ok(mut doc) = serde_json::from_str::<Value>(preferences) else {
        return Vec::new();
    };
    let Some(Value::Object(channels)) = doc.get_mut("im_channels").map(Value::take) else {
        return Vec::new();
    };
    channels
        .into_iter()
        .filter_map(|(key, data)| {
            Some((key.trim().parse().ok()?, serde_json::from_value(data).ok()?))
        })
        .collect()
}

fn message(cloud: bool, name: Option<&str>) -> String {
    if cloud {
        "✅ 默认执行目标已切换为**公共模式**\n\n现在通过 IM 发送的消息将在云端执行".into()
    } else {
        let name = name.filter(|v| !v.is_empty()).unwrap_or("未知设备");
        format!("✅ 默认执行目标已切换为设备 **{name}**\n\n现在通过 IM 发送的消息将在该设备上执行")
    }
}

pub(crate) async fn notify(
    mysql: &MysqlService,
    running: &std::sync::OnceLock<crate::dingtalk_chatbot_runtime::ChannelStatus>,
    user_id: i32,
    cloud: bool,
    device_name: Option<&str>,
) {
    let user: Option<UserRow> = match mysql
        .fetch_optional(USER_BY_ID_QUERY.replacen('?', &user_id.to_string(), 1), ())
        .await
    {
        Ok(row) => row,
        Err(_) => {
            tracing::warn!("Default device notification binding lookup failed");
            return;
        }
    };
    let Some(user) = user else { return };
    let channels = bindings(&user.preferences);
    if channels.is_empty() {
        return;
    }
    let text = message(cloud, device_name);
    let Ok(client) = Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .configure(|b| b.redirect(brz_http::reqwest::redirect::Policy::none()))
        .build()
    else {
        return;
    };
    for (channel_id, binding) in channels {
        if !matches!(binding.channel_type, Channel::Dingtalk)
            || !running
                .get()
                .is_some_and(|status| status.is_running(channel_id))
        {
            continue;
        }
        if deliver(mysql, &client, channel_id, &binding, &text)
            .await
            .is_none()
        {
            tracing::warn!(channel_id, "Default device notification skipped or failed");
        }
    }
}

fn enabled(spec: &Value, channel: Channel) -> bool {
    let kind = spec
        .get("channelType")
        .map_or(Some("dingtalk"), Value::as_str);
    messager_enabled(spec)
        && matches!(
            (channel, kind),
            (Channel::Dingtalk, Some("dingtalk")) | (Channel::Telegram, Some("telegram"))
        )
}

async fn deliver(
    mysql: &MysqlService,
    client: &Client,
    id: i64,
    binding: &Binding,
    text: &str,
) -> Option<()> {
    let sql = format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = {id} AND kinds.kind = 'Messager' AND kinds.is_active = true \n LIMIT 1"
    );
    let row: OwnedKindRow = mysql.fetch_optional(sql, ()).await.ok()??;
    let spec = &row.json.0["spec"];
    // Recheck eligibility in case the channel changed after the runtime lookup.
    if row.user_id != 0 || !enabled(spec, binding.channel_type) {
        return None;
    }
    let config = decrypt_channel_config(spec).ok()?;
    match binding.channel_type {
        Channel::Dingtalk => dingtalk(client, &config, &binding.sender_id, text).await,
        Channel::Telegram => {
            telegram(
                client,
                config_value(&config, &["botToken"])?,
                &binding.sender_id,
                text,
            )
            .await
        }
    }
}

fn ding_payload(id: &str, sender: &str, text: &str) -> Value {
    json!({"robotCode":id,"userIds":[sender],"msgKey":"sampleText",
        "msgParam":python_dumps_utf8(&json!({"content":text}))})
}

async fn dingtalk(client: &Client, config: &Value, sender: &str, text: &str) -> Option<()> {
    let id = config_value(config, &["clientId"])?;
    let secret = config_value(config, &["clientSecret"])?;
    // RobotSender requires only accessToken. Card transport additionally
    // requires expireIn, so it cannot be used for this one-shot exchange.
    let token = client
        .post("https://api.dingtalk.com/v1.0/oauth2/accessToken")
        .ok()?
        .timeout(Duration::from_secs(10))
        .json(&json!({"appKey":id,"appSecret":secret}))
        .send()
        .await
        .ok()?;
    if !token.status().is_success() {
        return None;
    }
    let token: Value = token.json().await.ok()?;
    if token.get("code").is_some() {
        return None;
    }
    let access = config_value(&token, &["accessToken"])?;
    let response = client
        .post("https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend")
        .ok()?
        .timeout(Duration::from_secs(30))
        .header("x-acs-dingtalk-access-token", access)
        .json(&ding_payload(id, sender, text))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let result: Value = response.json().await.ok()?;
    result.is_object().then_some(())
}

fn telegram_payload(sender: &str, text: &str) -> Value {
    // The preference binding supplies a string, even for numeric chat IDs.
    json!({"chat_id":sender,"text":text})
}

async fn telegram(client: &Client, token: &str, sender: &str, text: &str) -> Option<()> {
    let endpoint = client
        .endpoint_named(
            format!("https://api.telegram.org/bot{token}/sendMessage"),
            "telegram.sendMessage",
        )
        .ok()?;
    let body = telegram_payload(sender, text);
    for attempt in 1..=3 {
        let response = endpoint
            .post()
            .timeout(Duration::from_secs(30))
            .json(&body)
            .send()
            .await;
        if let Ok(response) = response {
            if response.status().is_success() {
                let result: Value = response.json().await.ok()?;
                return (result["ok"] == true).then_some(());
            }
            if !response.status().is_server_error() {
                return None;
            }
        }
        if attempt < 3 {
            tokio::time::sleep(Duration::from_millis(500 * attempt)).await;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_invalid_entries_individually_in_preference_order() {
        let data = json!({"im_channels":{
            "9":{"channel_type":"telegram","sender_id":"001"},
            "4":{"channel_type":"telegram","sender_id":7},
            "3":{"channel_type":"dingtalk","sender_id":"bad","last_active_at":true},
            "2":{"channel_type":"other","sender_id":"unsupported"},
            "1":{"channel_type":"dingtalk","sender_id":"abc"}
        }});
        let entries = bindings(&data.to_string());
        assert_eq!(
            entries.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
            [9, 1]
        );
        assert_eq!(entries[0].1.sender_id, "001");
        assert!(bindings("bad json").is_empty());
        assert!(bindings("{}").is_empty());
    }

    #[test]
    fn sender_must_match_enabled_channel() {
        assert!(enabled(&json!({}), Channel::Dingtalk));
        assert!(!enabled(&json!({"isEnabled":false}), Channel::Dingtalk));
        assert!(!enabled(
            &json!({"channelType":"telegram"}),
            Channel::Dingtalk
        ));
        assert!(enabled(
            &json!({"channelType":"telegram"}),
            Channel::Telegram
        ));
    }

    #[test]
    fn exact_plain_text_and_provider_payloads() {
        assert_eq!(
            message(true, Some("ignored")),
            "✅ 默认执行目标已切换为**公共模式**\n\n现在通过 IM 发送的消息将在云端执行"
        );
        assert_eq!(message(false, None), message(false, Some("")));
        assert!(message(false, None).contains("**未知设备**"));
        let text = message(false, Some("office"));
        assert_eq!(
            text,
            "✅ 默认执行目标已切换为设备 **office**\n\n现在通过 IM 发送的消息将在该设备上执行"
        );
        assert_eq!(
            ding_payload("robot", "recipient", "中文\n\""),
            json!({
                "robotCode":"robot","userIds":["recipient"],"msgKey":"sampleText",
                "msgParam":"{\"content\": \"中文\\n\\\"\"}"
            })
        );
        assert_eq!(
            telegram_payload("001", &text),
            json!({"chat_id":"001","text":text})
        );
    }
}
