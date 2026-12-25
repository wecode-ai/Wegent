// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Create, deliver and register configurable DingTalk reply cards.

use std::collections::BTreeSet;

use anyhow::{Context, Result, anyhow, ensure};
use brz_redis::{Redis, RedisService};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use wegent_python_compat::json_compat::python_json_value;

use crate::dingtalk_card_inbox::{
    CARD_BINDING_TTL_SECONDS, CardActionRecord, CardBinding, CardTaskId, binding_key,
};
use crate::dingtalk_chatbot::ResolvedChatbotMessage;

use super::{CARD_REQUEST_TIMEOUT, CardAuthorization, DingTalkCardTransport, random_hex_32};

mod follow_up;
pub use follow_up::accept_card_follow_up;

const AUTO_LAYOUT: &str = "sys_full_json_obj";
const CALLBACK_TTL: u64 = 3600;
const REGISTER: &str = "
local previous = redis.call('get', KEYS[1])
if previous and previous ~= ARGV[1] then return 0 end
for i = 2, #KEYS do
    local stored = redis.call('get', KEYS[i])
    if stored and stored ~= ARGV[i] then return 0 end
end
for i = 2, #KEYS do
    redis.call('set', KEYS[i], ARGV[i], 'EX', ARGV[#KEYS + 1], 'NX')
end
redis.call('set', KEYS[1], ARGV[1], 'EX', ARGV[#KEYS + 2], 'NX')
return 1
";

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TemplateCardConfig {
    template_id: String,
    #[serde(default = "default_content")]
    content_key: String,
    #[serde(default = "default_follow_up")]
    follow_up_enabled: bool,
    #[serde(default = "default_action")]
    pub(super) follow_up_action: String,
    #[serde(default = "default_follow_up_text")]
    pub(super) follow_up_text_key: String,
    #[serde(default = "default_follow_up_images")]
    follow_up_images_key: String,
    follow_up_status_key: Option<String>,
    #[serde(default)]
    initial_data: serde_json::Map<String, Value>,
}

fn default_content() -> String {
    "content".to_owned()
}
fn default_follow_up() -> bool {
    true
}
fn default_action() -> String {
    "follow_up".to_owned()
}
fn default_follow_up_text() -> String {
    "followUpText".to_owned()
}
fn default_follow_up_images() -> String {
    "followUpImages".to_owned()
}

impl TemplateCardConfig {
    /// The active Messager's `chat_card` block. Source selects its SDK card
    /// when the block is absent.
    pub fn parse(value: Value) -> Result<Self> {
        let mut config: Self =
            serde_json::from_value(value).map_err(|_| anyhow!("Invalid DingTalk card settings"))?;
        for field in [
            &mut config.template_id,
            &mut config.content_key,
            &mut config.follow_up_action,
            &mut config.follow_up_text_key,
            &mut config.follow_up_images_key,
        ]
        .into_iter()
        .chain(config.follow_up_status_key.as_mut())
        {
            *field = field.trim().to_owned();
            ensure!(
                !field.is_empty() && field.chars().count() <= 128,
                "Invalid DingTalk card field"
            );
        }
        ensure!(
            !matches!(config.content_key.as_str(), "flowStatus" | AUTO_LAYOUT)
                && config.follow_up_text_key != config.follow_up_images_key
                && config.follow_up_status_key.as_deref().is_none_or(|key| {
                    ![
                        "flowStatus",
                        AUTO_LAYOUT,
                        &config.content_key,
                        &config.follow_up_text_key,
                        &config.follow_up_images_key,
                    ]
                    .contains(&key)
                })
                && config.initial_data.values().all(Value::is_string),
            "Invalid DingTalk card parameter bindings"
        );
        Ok(config)
    }

    /// A persisted creation attempt can reuse the track ID through registration.
    pub fn new_track_id() -> String {
        format!("wegent-chat-{}", random_hex_32())
    }

    pub fn follow_up_enabled(&self) -> bool {
        self.follow_up_enabled
    }

    fn create_body(&self, track: &str) -> Value {
        let mut params = Map::new();
        params.insert(
            AUTO_LAYOUT.to_owned(),
            json!("{\"config\":{\"autoLayout\":true}}"),
        );
        params.extend(self.initial_data.clone());
        if let Some(status) = &self.follow_up_status_key {
            params.insert(status.clone(), json!("idle"));
        }
        params.insert(self.content_key.clone(), json!(""));
        params.insert("flowStatus".to_owned(), json!("1"));
        json!({
            "cardTemplateId": self.template_id,
            "outTrackId": track,
            "cardData": {"cardParamMap": params},
            "callbackType": "STREAM",
            "imGroupOpenSpaceModel": {"supportForward": false},
            "imRobotOpenSpaceModel": {"supportForward": false},
        })
    }
}

impl<A: CardAuthorization> DingTalkCardTransport<A> {
    pub async fn update_follow_up_status(
        &self,
        record: &CardActionRecord,
        status: &str,
    ) -> Result<()> {
        let config = TemplateCardConfig::parse(Value::Object(record.binding.config.clone()))?;
        let Some(key) = config.follow_up_status_key else {
            return Ok(());
        };
        ensure!(
            matches!(status, "sending" | "sent" | "failed"),
            "Invalid DingTalk follow-up status"
        );
        self.request(
            "PUT",
            "instances",
            &json!({
                "outTrackId":record.track_id, "cardData":{"cardParamMap":{(key):status}},
                "cardUpdateOptions":{"updateCardDataByKey":true},
            }),
            record.binding.channel_id,
        )
        .await
        .map_err(anyhow::Error::msg)?;
        Ok(())
    }

    /// Create and deliver once for the authenticated message. An uncertain
    /// POST outcome must be reconciled before issuing another delivery.
    pub async fn deliver_template_card(
        &self,
        message: &ResolvedChatbotMessage,
        config: TemplateCardConfig,
        out_track_id: &str,
    ) -> Result<DeliveredTemplateCard> {
        let delivery = TemplateCardDelivery::from_message(message, config, out_track_id)?;
        self.deliver_prepared_card(&delivery, None).await
    }

    /// Hand off the persisted address produced for an authenticated message.
    pub async fn deliver_prepared_card(
        &self,
        delivery: &TemplateCardDelivery,
        expected_client_id: Option<&str>,
    ) -> Result<DeliveredTemplateCard> {
        let TemplateCardDelivery {
            channel_id,
            user_id,
            address,
            out_track_id,
            config,
        } = delivery;
        let channel = tokio::time::timeout(CARD_REQUEST_TIMEOUT, self.channel_config(*channel_id))
            .await
            .map_err(|_| anyhow!("DingTalk card credentials deadline exceeded"))?
            .map_err(anyhow::Error::msg)?;
        ensure!(
            expected_client_id.is_none_or(|expected| expected == channel.client_id),
            "DingTalk card credential changed since preparation"
        );
        let address = Value::Object(address.clone());
        let body = delivery_body(&address, &channel.client_id, out_track_id)?;
        let creation = config.as_ref().map_or_else(
            || super::builtin::create_body(out_track_id),
            |config| config.create_body(out_track_id),
        );
        self.template_post("instances", &creation, &channel, config.is_some())
            .await?;
        let response = self
            .template_post("instances/deliver", &body, &channel, config.is_some())
            .await?;
        Ok(DeliveredTemplateCard {
            channel_id: *channel_id,
            user_id: *user_id,
            address: registration_address(&address, config.is_none()),
            out_track_id: out_track_id.clone(),
            config: config.clone(),
            carriers: successful_carriers(&response, &address),
        })
    }

    async fn template_post(
        &self,
        path: &str,
        body: &Value,
        channel: &super::CardChannelConfig,
        require_success: bool,
    ) -> Result<Value> {
        tokio::time::timeout(
            CARD_REQUEST_TIMEOUT,
            self.request_for_channel("POST", path, body, channel, require_success),
        )
        .await
        .map_err(|_| anyhow!("DingTalk card {path}: request deadline exceeded"))?
        .map_err(anyhow::Error::msg)
    }
}

/// Persist only the server-authorized delivery identity for a committed turn.
#[derive(Serialize, Deserialize)]
pub struct TemplateCardDelivery {
    channel_id: i64,
    user_id: i64,
    address: Map<String, Value>,
    out_track_id: String,
    config: Option<TemplateCardConfig>,
}

impl TemplateCardDelivery {
    /// Recover only the exact card left pending by an interrupted terminal
    /// notification. The normal writer lease and terminal marker guard replays.
    pub async fn recover_failed_card(
        &self,
        redis: &RedisService,
        transport: &impl super::CardStream,
        task_id: i64,
        subtask_id: i64,
        message: &str,
    ) -> Result<()> {
        let key = format!("channel:task_callback:dingtalk:{task_id}");
        let Some(raw) = redis.get::<_, brz_redis::RedisBytes>(&key).await? else {
            return Ok(());
        };
        let Some(info) = crate::channel::parse_callback_document(&raw) else {
            return Ok(());
        };
        if info["card_subtask_id"] == subtask_id
            && info["channel_id"] == self.channel_id
            && info["card_instance_id"] == self.out_track_id
            && info["delivered"] == false
        {
            crate::dingtalk_stream::finish(
                redis,
                transport,
                &task_id.to_string(),
                &info,
                "FAILED",
                None,
                Some(message),
            )
            .await;
        }
        Ok(())
    }

    /// Store a text-only reply address without a session webhook or card binding.
    pub async fn register_text(
        &self,
        redis: &RedisService,
        key: &str,
        subtask_id: i64,
    ) -> Result<()> {
        ensure!(
            !key.is_empty() && self.config.is_none(),
            "Invalid DingTalk text delivery"
        );
        let info = python_json_value(&json!({
            "channel_type":"dingtalk","channel_id":self.channel_id,"text_only":true,
            "incoming_message_data":self.address,"card_instance_id":self.out_track_id,
            "card_subtask_id":subtask_id,"delivered":false,
        }));
        let result: i64 = redis
            .eval(
                REGISTER,
                [format!("channel:task_callback:dingtalk:{key}")],
                [
                    python_json_value(&json!(info)),
                    CARD_BINDING_TTL_SECONDS.to_string(),
                    CALLBACK_TTL.to_string(),
                ],
            )
            .await?;
        ensure!(result == 1, "Conflicting DingTalk text delivery");
        Ok(())
    }

    /// Prepare the next card for the actor authorized by the durable receipt.
    pub fn from_group_follow_up(record: &CardActionRecord, user_id: i64) -> Result<Self> {
        let mut address = reply_address(&Value::Object(record.binding.incoming_data.clone()));
        ensure!(
            matches!(
                address.get("conversationType").and_then(Value::as_str),
                Some("1" | "2")
            ),
            "Expected a DingTalk conversation"
        );
        let staff = record
            .actor_staff_id
            .as_deref()
            .context("Missing DingTalk follow-up staff")?;
        address.insert("senderStaffId".into(), json!(staff));
        address.insert("msgId".into(), json!(record.event_id));
        let out_track_id = TemplateCardConfig::new_track_id();
        delivery_body(&Value::Object(address.clone()), "", &out_track_id)?;
        Ok(Self {
            channel_id: record.binding.channel_id,
            user_id,
            address,
            out_track_id,
            config: Some(TemplateCardConfig::parse(Value::Object(
                record.binding.config.clone(),
            ))?),
        })
    }

    pub fn from_message(
        message: &ResolvedChatbotMessage,
        config: TemplateCardConfig,
        out_track_id: &str,
    ) -> Result<Self> {
        ensure!(
            out_track_id.strip_prefix("wegent-chat-").is_some_and(|id| {
                id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
            }),
            "Invalid DingTalk card tracking ID"
        );
        Self::prepare(message, Some(config), out_track_id)
    }

    pub fn from_builtin_message(message: &ResolvedChatbotMessage) -> Result<Self> {
        Self::prepare(message, None, &random_hex_32())
    }

    fn prepare(
        message: &ResolvedChatbotMessage,
        config: Option<TemplateCardConfig>,
        out_track_id: &str,
    ) -> Result<Self> {
        let source = message.message();
        let data = source.callback_data();
        let mut address = reply_address(data);
        if let Some(host) = data.get("hostingContext").filter(|host| !host.is_null()) {
            let host_id = host["userId"]
                .as_str()
                .context("Invalid DingTalk hosting address")?;
            address.insert(
                "hostingContext".to_owned(),
                json!({"userId":host_id, "nick":host["nick"].as_str()}),
            );
        }
        delivery_body(&Value::Object(address.clone()), "", out_track_id)?;
        Ok(Self {
            channel_id: source.channel_id(),
            user_id: message.user_id(),
            address,
            out_track_id: out_track_id.to_owned(),
            config,
        })
    }

    pub fn belongs_to(&self, channel_id: i64, user_id: i64) -> bool {
        self.channel_id == channel_id && self.user_id == user_id
    }
}

fn delivery_body(address: &Value, robot_code: &str, track: &str) -> Result<Value> {
    let (space, model_key, mut model, recipient) = if address["conversationType"] == "2" {
        (
            "IM_GROUP",
            "imGroupOpenDeliverModel",
            json!({"robotCode":robot_code}),
            address["conversationId"].as_str(),
        )
    } else {
        (
            "IM_ROBOT",
            "imRobotOpenDeliverModel",
            json!({"spaceType":"IM_ROBOT"}),
            address["senderStaffId"].as_str(),
        )
    };
    let recipient = recipient
        .filter(|id| !id.trim().is_empty())
        .context("DingTalk card has no recipient")?;
    if let Some(host) = address.get("hostingContext").filter(|host| !host.is_null()) {
        let user_id = host["userId"]
            .as_str()
            .filter(|user| !user.is_empty())
            .context("Invalid DingTalk hosting address")?;
        model["extension"] =
            json!({"hostingRepliedContext":python_json_value(&json!({"userId":user_id}))});
    }
    let mut body = json!({
        "outTrackId":track,
        "userIdType":1,
        "openSpaceId":format!("dtv1.card//{space}.{recipient}"),
    });
    body[model_key] = model;
    Ok(body)
}

fn reply_address(address: &Value) -> Map<String, Value> {
    [
        "senderId",
        "senderStaffId",
        "senderCorpId",
        "senderNick",
        "conversationId",
        "conversationType",
        "chatbotCorpId",
        "chatbotUserId",
        "msgId",
    ]
    .into_iter()
    .filter_map(|key| Some((key.to_owned(), address.get(key)?.clone())))
    .collect()
}

fn registration_address(address: &Value, builtin: bool) -> Map<String, Value> {
    let mut data = reply_address(address);
    if builtin
        && let Some(nick) = address
            .pointer("/hostingContext/nick")
            .and_then(Value::as_str)
    {
        data.insert("hostingContext".to_owned(), json!({"nick":nick}));
    }
    data
}

fn successful_carriers(response: &Value, address: &Value) -> BTreeSet<String> {
    response["result"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["success"] == true)
        .filter(|row| {
            address["conversationType"] != "2"
                || (row["spaceType"] == "IM_GROUP" && row["spaceId"] == address["conversationId"])
        })
        .filter_map(|row| {
            row["carrierId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
        })
        .collect()
}

/// Delivery evidence needed for retryable registration without another POST.
#[derive(Serialize, Deserialize)]
pub struct DeliveredTemplateCard {
    channel_id: i64,
    user_id: i64,
    address: Map<String, Value>,
    out_track_id: String,
    config: Option<TemplateCardConfig>,
    carriers: BTreeSet<String>,
}

impl DeliveredTemplateCard {
    pub fn out_track_id(&self) -> &str {
        &self.out_track_id
    }

    /// Write the dispatch acknowledgement to the same card as later turns.
    pub async fn show_initial(
        &self,
        redis: &RedisService,
        transport: &impl super::CardStream,
        task_id: i64,
        content: &str,
    ) -> bool {
        let info = json!({
            "channel_id":self.channel_id,
            "card_instance_id": self.out_track_id,
            "builtin_card": self.config.is_none(),
            "chat_card": self.config,
            "incoming_message_data":self.address,
        });
        crate::dingtalk_stream::display::show_initial(
            redis,
            transport,
            &task_id.to_string(),
            &info,
            content,
        )
        .await
    }

    pub fn confirms(&self, prepared: &TemplateCardDelivery) -> bool {
        self.channel_id == prepared.channel_id
            && self.user_id == prepared.user_id
            && self.out_track_id == prepared.out_track_id
            && self.config.is_some() == prepared.config.is_some()
    }

    /// Register the reply in the keys consumed by the production callback
    /// writer. The binding keeps only trusted delivery and identity fields.
    pub async fn register(
        &self,
        redis: &RedisService,
        task_id: i64,
        subtask_id: i64,
    ) -> Result<()> {
        ensure!(
            task_id > 0 && subtask_id > 0,
            "Invalid DingTalk task callback address"
        );
        self.register_address(redis, CardTaskId::Legacy(task_id), subtask_id, None)
            .await
    }

    /// Runtime callbacks use a separate, turn-scoped address. Only the server
    /// may supply the task to resume when a card action arrives.
    pub async fn register_runtime(
        &self,
        redis: &RedisService,
        task_key: &str,
        runtime_task: Map<String, Value>,
    ) -> Result<()> {
        ensure!(
            task_key.starts_with("runtime:")
                && runtime_task
                    .get("deviceId")
                    .or_else(|| runtime_task.get("device_id"))
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.is_empty())
                && runtime_task
                    .get("localTaskId")
                    .or_else(|| runtime_task.get("taskId"))
                    .or_else(|| runtime_task.get("local_task_id"))
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.is_empty()),
            "Invalid DingTalk runtime callback address"
        );
        self.register_address(
            redis,
            CardTaskId::Runtime(task_key.to_owned()),
            0,
            Some(runtime_task),
        )
        .await
    }

    async fn register_address(
        &self,
        redis: &RedisService,
        task_id: CardTaskId,
        subtask_id: i64,
        runtime_task: Option<Map<String, Value>>,
    ) -> Result<()> {
        let key = match &task_id {
            CardTaskId::Legacy(id) => id.to_string(),
            CardTaskId::Runtime(id) => id.clone(),
        };
        let conversation = self
            .address
            .get("conversationId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let config = serde_json::to_value(&self.config)?;
        let callback = python_json_value(&json!({
            "channel_type":"dingtalk", "channel_id":self.channel_id, "conversation_id":conversation,
            "webhook_url":null, "incoming_message_data":self.address, "card_instance_id":self.out_track_id,
            "chat_card":config, "card_subtask_id":subtask_id, "delivered":false,
            "builtin_card":self.config.is_none(),
        }));
        let mut keys = vec![format!("channel:task_callback:dingtalk:{key}")];
        let mut args = vec![python_json_value(&json!(callback))];
        if self
            .config
            .as_ref()
            .is_some_and(TemplateCardConfig::follow_up_enabled)
        {
            let binding = CardBinding {
                channel_id: self.channel_id,
                user_id: self.user_id,
                task_id,
                subtask_id,
                incoming_data: self
                    .address
                    .iter()
                    .filter(|(key, _)| *key != "msgId")
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect(),
                config: config.as_object().unwrap().clone(),
                runtime_task,
                ready: false,
            };
            keys.push(binding_key(self.channel_id, &self.out_track_id));
            args.push(serde_json::to_string(&binding)?);
            for carrier in &self.carriers {
                let packed = python_json_value(&json!([conversation, carrier]));
                let digest = Sha256::digest(packed.as_bytes());
                keys.push(format!(
                    "dingtalk:card_quote:{}:{digest:x}",
                    self.channel_id
                ));
                args.push(python_json_value(&json!(self.out_track_id)));
            }
        }
        args.push(CARD_BINDING_TTL_SECONDS.to_string());
        args.push(CALLBACK_TTL.to_string());
        let result: i64 = redis.eval(REGISTER, keys, args).await?;
        ensure!(
            result == 1,
            "DingTalk callback address conflicts with a registered round"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests;
