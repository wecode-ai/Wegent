// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Persist the sender's notification address and advance an optional developer
//! binding session, committing existing subscription settings before notifying the UI.

use anyhow::{Result, ensure};
use brz_mysql::{MysqlService, MysqlTransaction};
use brz_redis::{Redis, RedisService, SetExpiration, SetOptions};
use serde_json::{Value, json};
use wegent_channel_streaming::dingtalk_chatbot::{ChatbotMessage, ResolvedChatbotMessage};
use wegent_python_compat::json_compat::python_truthy;
use wegent_subscriptions::{
    BindingConfirmation, ConfirmedBinding, binding_log_id, confirm_developer_binding,
    invalidate_kind_cache, pending_binding_index, pending_binding_key, pending_binding_start_keys,
};

use super::super::conversation::primary_value;
use crate::transaction_outcome::{self, Completion};

const READ_PENDING: &str = r#"
local function session_id(raw)
  if not raw or raw == "" then return "" end
  local ok, data = pcall(cjson.decode,raw)
  if not ok or type(data) ~= "table" or type(data.session_id) ~= "string" then return "" end
  return data.session_id
end
local index = redis.call("get",KEYS[1])
if not index then return nil end
-- Only the current and displaced targets must wait for the start to settle.
local undo = redis.call("get",KEYS[4])
local lease = undo and redis.call("get",KEYS[5])
if lease then
  local saved = cjson.decode(undo)
  if (not saved[4] or saved[4] == lease) and (index == KEYS[2] or saved[1][1] == KEYS[2]) then
    -- Attribute first delivery to the session visible before this start.
    -- An empty marker means neither the old nor the candidate owned it.
    if not redis.call("get",KEYS[3]) then
      local previous
      if saved[1][1] == KEYS[2] then
        if index == KEYS[2] then previous = saved[2][1]
        else previous = redis.call("get",KEYS[2]) end
      end
      redis.call("setex",KEYS[3],600,session_id(previous))
    end
    return redis.error_reply("Subscription binding start is still settling")
  end
end
if index ~= KEYS[2] then return nil end
local pending = redis.call("get",KEYS[2])
if not pending then return nil end
local session = ARGV[1]
if session == "" then
  session = session_id(pending)
  if session == "" then return pending end
end
local attempt = redis.call("get",KEYS[3])
if attempt and attempt ~= session then return nil end
if not attempt then redis.call("setex",KEYS[3],600,session) end
return pending
"#;

// An inbound message must not clear a newer binding started while we were
// reading the pending payload. Leave integer IDs as bytes throughout.
const UPDATE_PENDING: &str = r#"
local index = redis.call("get",KEYS[1])
if not index then return 0 end
-- An in-flight start may still roll back to this committed confirmation.
local undo = redis.call("get",KEYS[3])
local lease = undo and redis.call("get",KEYS[4])
if lease then
  local saved = cjson.decode(undo)
  if (not saved[4] or saved[4] == lease) and (index == KEYS[2] or saved[1][1] == KEYS[2]) then
    return redis.error_reply("Subscription binding start is still settling")
  end
end
if index ~= KEYS[2] then return 0 end
local current = redis.call("get",KEYS[2])
if not current then redis.call("del",KEYS[1]); return 2 end
if current ~= ARGV[1] then return 0 end
-- Publish before mutating the pending state so a delivery failure can retry.
if ARGV[3] ~= "" and redis.call("publish","socketio",ARGV[3]) == 0 then return -1 end
if redis.call("publish","socketio",ARGV[4]) == 0 then return -1 end
if ARGV[2] == "" then
  return 10 + redis.call("del",KEYS[1],KEYS[2])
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
    let index = pending_binding_index(user);
    // Pin the attempt before an address error can ask DingTalk to redeliver.
    let prepared = prepare_delivery(redis, user, source, &index).await;
    if let Err(error) = record_address(mysql, user, source).await {
        if matches!(prepared, Ok(None)) {
            fence_unbound_delivery(redis, message).await;
        }
        return Err(error);
    }
    let Some((mut prepared, delivery)) = prepared? else {
        return Ok(());
    };
    // A private confirmation can advance the same attempt once before the
    // group confirmation. Never reprocess against a replacement generation.
    for _ in 0..2 {
        let session = prepared.session_id.clone();
        let Some((pending, confirmed)) =
            confirm_pending(mysql, redis, user, source, &index, &delivery, prepared).await?
        else {
            return Ok(());
        };
        if publish_completion(redis, &index, user, pending, confirmed).await? {
            return Ok(());
        }
        let Some(current) = prepare_pending(redis, user, source, &index)
            .await?
            .filter(|current| current.session_id == session)
        else {
            return Ok(());
        };
        prepared = current;
    }
    anyhow::bail!("DingTalk binding changed while publishing")
}

async fn prepare_delivery(
    redis: &RedisService,
    user: i64,
    source: &ChatbotMessage,
    index: &str,
) -> Result<Option<(PendingBinding, String)>> {
    let key = pending_binding_key(user, source.channel_id());
    let delivery = delivery_key(user, source);
    let [undo, lease] = pending_binding_start_keys(index);
    let raw: Option<String> = redis
        .eval(
            READ_PENDING,
            [
                index,
                key.as_str(),
                delivery.as_str(),
                undo.as_str(),
                lease.as_str(),
            ],
            [""],
        )
        .await?;
    let Some(raw) = raw else {
        return Ok(None);
    };
    Ok(parse_pending(user, source, &key, &raw)?.map(|pending| (pending, delivery)))
}

fn delivery_key(user: i64, source: &ChatbotMessage) -> String {
    let message_id = source.message_id();
    let id = message_id
        .as_deref()
        .unwrap_or_else(|| source.stream_message_id());
    let channel = source.channel_id();
    format!("subscription:binding:delivery:{user}:{channel}:{id}")
}

pub(crate) async fn fence_unbound_delivery(redis: &RedisService, message: &ResolvedChatbotMessage) {
    let delivery = delivery_key(message.user_id(), message.message());
    let options = SetOptions::default()
        .with_expiration(SetExpiration::Seconds(600))
        .if_absent();
    if let Err(error) = redis.set_with(delivery.as_str(), "", options).await {
        tracing::warn!(%error, "Could not fence DingTalk delivery without a binding");
    }
}

async fn record_address(mysql: &MysqlService, user: i64, source: &ChatbotMessage) -> Result<()> {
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

    Ok(())
}

async fn confirm_pending(
    mysql: &MysqlService,
    redis: &RedisService,
    user: i64,
    source: &ChatbotMessage,
    index: &str,
    delivery: &str,
    prepared: PendingBinding,
) -> Result<Option<(PendingBinding, Option<ConfirmedBinding>)>> {
    let channel = source.channel_id();
    let conversation = source.conversation_id().unwrap_or_default();
    let [undo, lease] = pending_binding_start_keys(index);
    transaction_outcome::run(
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
                    [
                        index,
                        prepared.key.as_str(),
                        delivery,
                        undo.as_str(),
                        lease.as_str(),
                    ],
                    [prepared.session_id.as_str()],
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
            Ok(Completion::Commit(Some((pending, confirmed))))
        },
        || anyhow::anyhow!("DingTalk binding transaction failed"),
    )
    .await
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
    if key != pending_binding_key(user, channel) {
        return Ok(None);
    }
    let Some(initial) = primary_value(redis, key).await? else {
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
) -> Result<bool> {
    if let Some((id, (namespace, name))) = pending.subscription_id.zip(
        confirmed
            .as_ref()
            .and_then(|result| result.cache_identity.as_ref()),
    ) {
        invalidate_kind_cache(Some(redis), "Subscription", id, user, namespace, name).await;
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
            if let Some(group_name) = confirmed.group_name {
                group.insert("group_name".into(), json!(group_name));
            }
            group.extend(snapshot.clone());
        }
        if let Some(payload) = pending.update.payload.as_object_mut() {
            payload.extend(snapshot);
        }
    }
    let group_event = group.map_or_else(String::new, |payload| {
        event_message(user, "subscription:group_info_received", payload)
    });
    let channel_id = binding_id(&pending.update.payload["channel_id"]);
    let update_event = event_message(
        user,
        "subscription:group_binding_updated",
        pending.update.payload,
    );
    let [undo, lease] = pending_binding_start_keys(index);
    let applied: i64 = redis
        .eval(
            UPDATE_PENDING,
            [index, pending.key.as_str(), undo.as_str(), lease.as_str()],
            (
                pending.raw.as_str(),
                pending.next.as_str(),
                group_event,
                update_event,
            ),
        )
        .await?;
    ensure!(
        applied >= 0,
        "DingTalk binding confirmation has no Socket.IO subscriber"
    );
    let cleared = (10..=12).contains(&applied);
    if cleared || applied == 2 {
        tracing::info!(
            user_id = user,
            channel_id = ?channel_id,
            subscription_id = ?pending.subscription_id,
            binding_attempt = binding_log_id(&pending.session_id),
            redis_outcome = if cleared { "cleared" } else { "stale_index_deleted" },
            deleted_keys = if cleared { applied - 10 } else { 1 },
            "DingTalk binding Redis update finished"
        );
    }
    Ok(applied == 1 || cleared)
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

fn event_message(user: i64, event: &str, payload: Value) -> String {
    json!({"method":"emit","event":event,"data":[payload],"namespace":"/chat","room":format!("user:{user}")}).to_string()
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
