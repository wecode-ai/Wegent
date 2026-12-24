// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Persist the sender's notification address and advance an optional developer
//! binding session, committing existing subscription settings before notifying the UI.

use anyhow::{Result, ensure};
use brz_mysql::{MysqlService, MysqlTransaction};
use brz_redis::{Redis, RedisService};
use serde_json::{Value, json};
use wegent_channel_streaming::dingtalk_chatbot::{ChatbotMessage, ResolvedChatbotMessage};
use wegent_python_compat::json_compat::python_truthy;
use wegent_subscriptions::{
    BindingConfirmation, ConfirmedBinding, confirm_developer_binding, invalidate_kind_cache,
};

use super::super::conversation::primary_value;
use crate::transaction_outcome::{self, Completion};

const PREFIX: &str = "subscription:binding:pending:";
const READ_PENDING: &str = r#"
if redis.call("get",KEYS[1]) ~= KEYS[2] then return nil end
return redis.call("get",KEYS[2])
"#;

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
    let Some(prepared) = prepare_pending(redis, user, source, &index).await? else {
        return Ok(());
    };
    let completion = transaction_outcome::run(
        mysql,
        async |tx| {
            let owner: Option<i64> = tx
                .fetch_optional("SELECT id FROM users WHERE id=? FOR UPDATE", (user,))
                .await?;
            if owner.is_none() {
                return Ok(Completion::Rollback(None));
            }
            let current: Option<String> = redis
                .eval(
                    READ_PENDING,
                    [index.as_str(), prepared.key.as_str()],
                    [] as [&str; 0],
                )
                .await?;
            let Some(current) = current else {
                return Ok(Completion::Rollback(None));
            };
            let pending = if current == prepared.raw {
                prepared
            } else {
                // A private message can advance the same attempt while the
                // group message waits for the user lock.
                let Some(current) = parse_pending(user, source, &prepared.key, &current)?
                    .filter(|current| current.session_id == prepared.session_id)
                else {
                    return Ok(Completion::Rollback(None));
                };
                current
            };
            let confirmed = if let Some(subscription_id) = pending.subscription_id {
                let Some(binding) = confirm_developer_binding(
                    tx,
                    BindingConfirmation {
                        subscription_id,
                        user_id: user,
                        channel_id: channel,
                        session_id: &pending.session_id,
                        group: pending
                            .update
                            .group_info
                            .then_some((conversation, pending.group_name.as_str())),
                        completed: pending.update.payload["completed"] == true,
                    },
                )
                .await?
                else {
                    return Ok(Completion::Rollback(None));
                };
                Some(binding)
            } else {
                None
            };
            // Draft and partial confirmations have no subscription write to
            // commit. Advance Redis while the user lock still serializes them.
            let persisted = confirmed
                .as_ref()
                .is_some_and(|result| result.cache_identity.is_some());
            if !persisted && !update_pending(redis, &index, &pending).await? {
                return Ok(Completion::Rollback(None));
            }
            Ok(Completion::Commit(Some((pending, confirmed))))
        },
        || anyhow::anyhow!("DingTalk binding transaction failed"),
    )
    .await?;
    let Some((pending, confirmed)) = completion else {
        return Ok(());
    };
    publish_completion(redis, &index, user, pending, confirmed).await;
    Ok(())
}

struct PendingBinding {
    key: String,
    raw: String,
    next: String,
    session_id: String,
    subscription_id: Option<i64>,
    group_name: String,
    update: Update,
}

async fn prepare_pending(
    redis: &RedisService,
    user: i64,
    source: &ChatbotMessage,
    index: &str,
) -> Result<Option<PendingBinding>> {
    let Some(key) = primary_value(redis, index).await? else {
        return Ok(None);
    };
    let key = std::str::from_utf8(key.as_ref())?;
    let channel = source.channel_id();
    if key != format!("{PREFIX}{user}:{channel}") {
        return Ok(None);
    }
    let Some(initial) = primary_value(redis, key).await? else {
        let _: i64 = redis.eval(UPDATE_PENDING, [index, key], ("", "")).await?;
        return Ok(None);
    };
    parse_pending(user, source, key, std::str::from_utf8(initial.as_ref())?)
}

fn parse_pending(
    user: i64,
    source: &ChatbotMessage,
    key: &str,
    raw: &str,
) -> Result<Option<PendingBinding>> {
    let channel = source.channel_id();
    let mut pending: Value = serde_json::from_str(raw)?;
    ensure!(pending["user_id"] == user, "Unexpected binding owner");
    if binding_id(&pending["channel_id"]) != Some(channel) {
        return Ok(None);
    }
    let Some(session) = pending["session_id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
    else {
        return Ok(None);
    };
    let conversation = source.conversation_id().unwrap_or_default();
    let Some(mut update) = advance(&mut pending, channel, source.is_group(), conversation) else {
        return Ok(None);
    };
    let completed = update.payload["completed"] == true;
    let next = if completed {
        String::new()
    } else {
        pending.to_string()
    };
    update.payload["session_id"] = json!(session);
    let subscription_id = update.payload["subscription_id"]
        .as_i64()
        .filter(|id| *id > 0);
    ensure!(
        pending["subscription_id"].is_null() || subscription_id.is_some(),
        "Invalid binding subscription"
    );
    Ok(Some(PendingBinding {
        key: key.to_owned(),
        raw: raw.to_owned(),
        next,
        update,
        session_id: session,
        subscription_id,
        group_name: source
            .conversation_title()
            .filter(|s| !s.is_empty())
            .unwrap_or("Group Chat")
            .to_owned(),
    }))
}

async fn publish_completion(
    redis: &RedisService,
    index: &str,
    user: i64,
    mut pending: PendingBinding,
    confirmed: Option<ConfirmedBinding>,
) {
    if let Some((id, (namespace, name))) = pending.subscription_id.zip(
        confirmed
            .as_ref()
            .and_then(|result| result.cache_identity.as_ref()),
    ) {
        invalidate_kind_cache(Some(redis), "Subscription", id, user, namespace, name).await;
        if let Err(error) = update_pending(redis, index, &pending).await {
            tracing::warn!(%error, "Could not clean up committed DingTalk binding");
        }
    }
    let mut group = pending.update.group_info.then(|| {
        json!({
            "channel_id": pending.update.payload["channel_id"],
            "group_name": pending.group_name,
            "group_conversation_id": pending.update.payload["conversation_id"],
            "session_id": pending.session_id,
        })
    });
    if let Some(confirmed) = confirmed {
        let snapshot = confirmed.snapshot.into_payload();
        if let Some(group) = group.as_mut().and_then(Value::as_object_mut) {
            group.insert("subscription_id".into(), json!(pending.subscription_id));
            group.extend(snapshot.clone());
        }
        if let Some(payload) = pending.update.payload.as_object_mut() {
            payload.extend(snapshot);
        }
    }
    if let Some(payload) = group {
        emit(redis, user, "subscription:group_info_received", payload).await;
    }
    emit(
        redis,
        user,
        "subscription:group_binding_updated",
        pending.update.payload,
    )
    .await;
}

async fn update_pending(
    redis: &RedisService,
    index: &str,
    pending: &PendingBinding,
) -> Result<bool> {
    let applied: i64 = redis
        .eval(
            UPDATE_PENDING,
            [index, pending.key.as_str()],
            (pending.raw.as_str(), pending.next.as_str()),
        )
        .await?;
    Ok(applied == 1)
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

fn binding_id(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| value.as_str()?.parse().ok())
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
    if let Some(subscription) = binding_id(&pending["subscription_id"]) {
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
