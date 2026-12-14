// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Persist the sender's notification address and advance an optional developer
//! binding session. A group notification sends the group identity to the UI;
//! it never edits a subscription on the user's behalf.

use anyhow::{Result, ensure};
use brz_mysql::{MysqlService, MysqlTransaction};
use brz_redis::{Redis, RedisService};
use serde_json::{Value, json};
use wegent_channel_streaming::dingtalk_chatbot::ResolvedChatbotMessage;
use wegent_python_compat::json_compat::python_truthy;

use super::super::conversation::primary_value;

const PREFIX: &str = "subscription:binding:pending:";

// An inbound message must not clear a newer binding started while we were
// reading the pending payload. Leave integer IDs as bytes throughout.
const UPDATE_PENDING: &str = r#"
if redis.call("get",KEYS[1]) ~= KEYS[2] then return 0 end
local current = redis.call("get",KEYS[2])
if not current then redis.call("del",KEYS[1]); return 0 end
if current ~= ARGV[1] then return 0 end
if ARGV[2] == "" then
  redis.call("del",KEYS[1],KEYS[2])
else
  redis.call("setex",KEYS[2],600,ARGV[2])
  redis.call("setex",KEYS[1],600,KEYS[2])
end
return 1
"#;

pub(crate) async fn bind(
    mysql: &MysqlService,
    redis: &RedisService,
    message: &ResolvedChatbotMessage,
) -> Result<()> {
    let user = message.user_id();
    let source = message.message();
    let channel = source.channel_id();
    let conversation = source.conversation_id().unwrap_or_default();
    let address = json!({
    "channel_type":"dingtalk",
    "sender_id":source.sender_id().unwrap_or_default(),
    "sender_staff_id":source.sender_staff_id(),
    "last_conversation_id":conversation,
    "last_active_at":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Micros,false)
    });
    // Serialize concurrent writes to different channel keys without losing other preferences.
    mysql
        .with_transaction(async |tx| {
            let row: Option<String> = tx
                .fetch_optional(
                    "SELECT preferences FROM users WHERE id=? FOR UPDATE",
                    (user,),
                )
                .await?;
            if let Some(raw) = row {
                let updated = preferences(&raw, channel, address);
                tx.execute(
                    "UPDATE users SET preferences=?, updated_at=now() WHERE id=?",
                    (updated, user),
                )
                .await?;
            }
            Ok(())
        })
        .await?;

    let index = format!("{PREFIX}index:{user}");
    let Some(key) = primary_value(redis, &index).await? else {
        return Ok(());
    };
    let key = std::str::from_utf8(key.as_ref())?;
    ensure!(
        key.starts_with(&format!("{PREFIX}{user}:")),
        "Unexpected binding index"
    );
    let initial = primary_value(redis, key).await?;
    let raw = initial
        .as_ref()
        .map(|v| std::str::from_utf8(v.as_ref()))
        .transpose()?
        .unwrap_or_default();
    let mut pending: Value = if raw.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(raw)?
    };
    let mut update = None;
    let mut next = String::new();
    if !pending.is_null() {
        ensure!(pending["user_id"] == user, "Unexpected binding owner");
        let Some(change) = advance(&mut pending, channel, source.is_group(), conversation) else {
            return Ok(());
        };
        if change.payload["completed"] != true {
            next = pending.to_string()
        }
        update = Some(change);
    }
    let applied: i64 = redis
        .eval(UPDATE_PENDING, [index.as_str(), key], (raw, next.as_str()))
        .await?;
    if applied != 1 {
        return Ok(());
    }
    if let Some(update) = update {
        if update.group_info {
            let name = source
                .conversation_title()
                .filter(|s| !s.is_empty())
                .unwrap_or("Group Chat");
            emit(redis,user,"subscription:group_info_received",json!({"channel_id":channel,"group_name":name,"group_conversation_id":conversation})).await;
        }
        emit(
            redis,
            user,
            "subscription:group_binding_updated",
            update.payload,
        )
        .await;
    }
    Ok(())
}

fn preferences(raw: &str, channel: i64, address: Value) -> String {
    let mut settings = serde_json::from_str::<Value>(raw)
        .ok()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if !settings["im_channels"].is_object() {
        settings["im_channels"] = json!({});
    }
    settings["im_channels"][channel.to_string()] = address;
    settings.to_string()
}

struct Update {
    group_info: bool,
    payload: Value,
}

fn advance(pending: &mut Value, channel: i64, group: bool, conversation: &str) -> Option<Update> {
    let private_requested = python_truthy(&pending["bind_private"]);
    let group_requested = python_truthy(&pending["bind_group"]);
    let was_private = python_truthy(&pending["private_bound"]);
    let was_group = python_truthy(&pending["group_bound"]);
    // Python also records the sender's private address on a group message.
    let private = was_private || private_requested;
    let group_info = group_requested && !was_group && group && !conversation.is_empty();
    if private == was_private && !group_info {
        return None;
    }
    let group_bound = was_group || group_info;
    pending["private_bound"] = json!(private);
    pending["group_bound"] = json!(group_bound);
    let completed = (!private_requested || private) && (!group_requested || group_bound);
    let mut payload = json!({
    "channel_id":channel,
    "conversation_id":group_bound.then_some(conversation),
    "private_bound":private,"group_bound":group_bound,
    "completed":completed,
    "status":if completed{"success"}else{"partial"}
    });
    if let Some(subscription) = pending["subscription_id"]
        .as_i64()
        .or_else(|| pending["subscription_id"].as_str()?.parse().ok())
    {
        payload["subscription_id"] = json!(subscription);
    }
    Some(Update {
        group_info,
        payload,
    })
}

async fn emit(redis: &RedisService, user: i64, event: &str, payload: Value) {
    let message = json!({"method":"emit","event":event,"data":[payload],"namespace":"/chat","room":format!("user:{user}")});
    if let Err(error) = redis.publish("socketio", message.to_string()).await {
        tracing::warn!(%error,event,"DingTalk subscription update could not be sent");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preferences_preserve_other_channels_and_account_settings() {
        let raw = preferences(
            r#"{"im_channels":{"2":{"channel_type":"telegram"}},"color":"blue"}"#,
            3,
            json!({"channel_type":"dingtalk"}),
        );
        let result: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(result["im_channels"]["2"]["channel_type"], "telegram");
        assert_eq!(result["im_channels"]["3"]["channel_type"], "dingtalk");
        assert_eq!(result["color"], "blue");
    }
    #[test]
    fn private_then_group_completes_once_and_keeps_subscription_id() {
        let mut pending = json!({"bind_private":true,"bind_group":true,"subscription_id":"9"});
        let first = advance(&mut pending, 2, false, "private").unwrap();
        assert!(!first.group_info);
        assert_eq!(first.payload["status"], "partial");
        assert!(first.payload["conversation_id"].is_null());
        assert!(advance(&mut pending, 2, false, "private").is_none());
        let second = advance(&mut pending, 2, true, "group").unwrap();
        assert!(second.group_info);
        assert_eq!(second.payload["status"], "success");
        assert_eq!(second.payload["subscription_id"], 9);
        assert_eq!(second.payload["conversation_id"], "group");
        assert!(advance(&mut pending, 2, true, "group").is_none());
    }
    #[test]
    fn first_group_message_also_binds_the_sender() {
        let mut pending = json!({"bind_private":true,"bind_group":true});
        let entry = advance(&mut pending, 2, true, "group").unwrap();
        assert!(entry.group_info);
        assert_eq!(entry.payload["private_bound"], true);
        assert_eq!(entry.payload["completed"], true);
        assert!(entry.payload.get("subscription_id").is_none());
    }
}
