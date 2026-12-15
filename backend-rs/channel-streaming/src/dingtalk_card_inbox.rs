// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Durable DingTalk card receipt storage shared with the Python channel worker.

use std::ops::AsyncFnOnce;
use std::time::Duration;

use anyhow::{Result, ensure};
use brz_redis::{Redis, RedisBytes, RedisService, SetExpiration, SetOptions, cmd};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use wegent_backend_persistence::redis_lock::{RELEASE_SCRIPT, lock_token};

pub(crate) const CARD_BINDING_TTL_SECONDS: u64 = 7 * 24 * 60 * 60;
const DELIVERY_FIELD_PREFIX: &str = "__wegent_native_delivery:";
const CLAIM_SECONDS: u64 = 90;
const SUBMISSION_TIMEOUT: Duration = Duration::from_secs(60);

const ENQUEUE: &str = "
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('SET', KEYS[1], 'pending')
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
return 1
";

const SETTLE: &str = "
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
redis.call('HDEL', KEYS[2], ARGV[1])
return 1
";

/// Python stores legacy numeric tasks and runtime task names in the same field.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CardTaskId {
    Legacy(i64),
    Runtime(String),
}

/// A conversation binding obtained from the server-owned card address.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct CardBinding {
    pub channel_id: i64,
    pub user_id: i64,
    pub task_id: CardTaskId,
    pub subtask_id: i64,
    pub incoming_data: Map<String, Value>,
    pub config: Map<String, Value>,
    pub runtime_task: Option<Map<String, Value>>,
    #[serde(default)]
    pub ready: bool,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CardActionState {
    #[default]
    Pending,
    Running,
    Completed,
    Failed,
    Uncertain,
}

/// The durable wire document in `dingtalk:card_inbox:<channel_id>`.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct CardActionRecord {
    pub binding: CardBinding,
    pub track_id: String,
    pub event_id: String,
    pub text: String,
    pub image_urls: Vec<String>,
    pub actor_staff_id: Option<String>,
    #[serde(default)]
    pub state: CardActionState,
}

/// A receipt read from the channel's server-owned durable inbox.
pub struct StoredCardAction(CardActionRecord);

impl StoredCardAction {
    #[must_use]
    pub fn record(&self) -> &CardActionRecord {
        &self.0
    }
}

/// A single channel's durable card actions. Use the primary Redis service for
/// these workflow reads so a worker can recover a receipt it just claimed.
pub struct CardActionInbox {
    redis: RedisService,
    channel_id: i64,
    pending_key: String,
}

impl CardActionInbox {
    #[must_use]
    pub fn new(redis: RedisService, channel_id: i64) -> Self {
        Self {
            redis,
            channel_id,
            pending_key: format!("dingtalk:card_inbox:{channel_id}"),
        }
    }

    #[must_use]
    pub fn channel_id(&self) -> i64 {
        self.channel_id
    }

    /// Read the server-owned conversation address in the callback's own channel.
    pub async fn load_binding(&self, track_id: &str) -> Result<Option<CardBinding>> {
        ensure!(
            !track_id.is_empty() && track_id.chars().count() <= 256,
            "invalid DingTalk card track ID"
        );
        let key = binding_key(self.channel_id, track_id);
        let mut command = cmd("GET");
        command.arg_encoded(key)?;
        let raw: Option<RedisBytes> = self.redis.command(command).await?;
        let Some(raw) = raw else { return Ok(None) };
        let binding: CardBinding = serde_json::from_slice(&raw)?;
        ensure!(
            binding.channel_id == self.channel_id,
            "DingTalk card binding channel mismatch"
        );
        Ok(Some(binding))
    }

    /// Persist a new receipt and its recovery record before the callback ACK.
    pub async fn enqueue(&self, record: &CardActionRecord) -> Result<bool> {
        self.check_record(record)?;
        ensure!(
            record.state == CardActionState::Pending,
            "new card action must be pending"
        );
        let receipt = self.receipt_key(&record.event_id);
        let body = serde_json::to_string(record)?;
        let inserted: i64 = self
            .redis
            .eval(
                ENQUEUE,
                [receipt.as_str(), self.pending_key.as_str()],
                [record.event_id.as_str(), &body],
            )
            .await?;
        Ok(inserted == 1)
    }

    /// Scan all pages and decode only event IDs. Recovery loads the claimed
    /// action separately because its state may have changed since the scan.
    pub async fn outstanding(&self) -> Result<Vec<String>> {
        let mut events = Vec::new();
        let mut cursor = 0_u64;
        loop {
            let mut command = cmd("HSCAN");
            command
                .arg_encoded(self.pending_key.as_str())?
                .arg_encoded(cursor)?;
            let (next, entries): (u64, Vec<RedisBytes>) = self.redis.command(command).await?;
            let (pairs, remainder) = entries.as_chunks::<2>();
            ensure!(
                remainder.is_empty(),
                "invalid DingTalk card inbox scan reply"
            );
            for [event_id, _] in pairs {
                events.push(std::str::from_utf8(event_id)?.to_owned());
            }
            if next == 0 {
                return Ok(events);
            }
            cursor = next;
        }
    }

    /// Index the row before committing its MySQL transaction. The existing
    /// inbox scan discovers native deliveries and callback receipts together.
    pub async fn index_native_delivery(&self, id: i64) -> Result<()> {
        ensure!(id > 0, "Invalid DingTalk delivery ID");
        self.redis
            .hset(self.pending_key.as_str(), native_delivery_field(id), "1")
            .await?;
        Ok(())
    }

    pub async fn remove_native_delivery(&self, id: i64) -> Result<()> {
        ensure!(id > 0, "Invalid DingTalk delivery ID");
        let mut command = cmd("HDEL");
        command
            .arg_encoded(self.pending_key.as_str())?
            .arg_encoded(native_delivery_field(id))?;
        let _: i64 = self.redis.command(command).await?;
        Ok(())
    }

    pub async fn load(&self, event_id: &str) -> Result<Option<CardActionRecord>> {
        let mut command = cmd("HGET");
        command
            .arg_encoded(self.pending_key.as_str())?
            .arg_encoded(event_id)?;
        let packed: Option<RedisBytes> = self.redis.command(command).await?;
        let Some(packed) = packed else {
            return Ok(None);
        };
        let record: CardActionRecord = serde_json::from_slice(&packed)?;
        self.check_record(&record)?;
        ensure!(
            record.event_id == event_id,
            "card action receipt event mismatch"
        );
        Ok(Some(record))
    }

    pub async fn load_for_worker(&self, event_id: &str) -> Result<Option<StoredCardAction>> {
        Ok(self.load(event_id).await?.map(StoredCardAction))
    }

    pub async fn save(&self, record: &CardActionRecord) -> Result<()> {
        self.check_record(record)?;
        let body = serde_json::to_string(record)?;
        self.redis
            .hset(self.pending_key.as_str(), record.event_id.as_str(), body)
            .await?;
        Ok(())
    }

    /// Remove a submitted, failed, or uncertain action and keep a seven-day dedup receipt.
    pub async fn settle(&self, record: &CardActionRecord) -> Result<()> {
        self.check_record(record)?;
        ensure!(
            matches!(
                record.state,
                CardActionState::Completed | CardActionState::Failed | CardActionState::Uncertain
            ),
            "unfinished card action cannot be settled"
        );
        let receipt = self.receipt_key(&record.event_id);
        let body =
            wegent_python_compat::json_compat::python_json_value(&json!({"state": record.state}));
        let _: i64 = self
            .redis
            .eval(
                SETTLE,
                [receipt.as_str(), self.pending_key.as_str()],
                (
                    record.event_id.as_str(),
                    body.as_str(),
                    CARD_BINDING_TTL_SECONDS,
                ),
            )
            .await?;
        Ok(())
    }

    /// Acquire the recoverable submission lease without waiting. Do not hold
    /// this lease across model execution, which has its own durable claims.
    pub async fn with_claim<T>(
        &self,
        event_id: &str,
        submit: impl AsyncFnOnce() -> Result<T>,
    ) -> Result<Option<T>> {
        ensure!(!event_id.is_empty(), "card action is missing its event ID");
        let key = format!("{}:lock", self.receipt_key(event_id));
        let token = lock_token();
        let options = SetOptions::default()
            .with_expiration(SetExpiration::Milliseconds(CLAIM_SECONDS * 1_000))
            .if_absent();
        let mut claim = CardClaim {
            redis: self.redis.clone(),
            key,
            token,
            armed: true,
        };
        if !self
            .redis
            .set_with(claim.key.as_str(), claim.token.as_str(), options)
            .await?
        {
            claim.armed = false;
            return Ok(None);
        }
        let outcome = tokio::time::timeout(SUBMISSION_TIMEOUT, submit())
            .await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("DingTalk card submission timed out")));
        let release = claim.release().await;
        outcome.and_then(|value| release.map(|()| Some(value)))
    }

    fn receipt_key(&self, event_id: &str) -> String {
        format!("dingtalk:card_receipt:{}:{event_id}", self.channel_id)
    }

    fn check_record(&self, record: &CardActionRecord) -> Result<()> {
        ensure!(
            record.binding.channel_id == self.channel_id,
            "card action belongs to another channel"
        );
        ensure!(
            !record.event_id.is_empty() && !record.event_id.starts_with(DELIVERY_FIELD_PREFIX),
            "Invalid DingTalk card action event ID"
        );
        Ok(())
    }
}

pub(crate) fn native_delivery_field(id: i64) -> String {
    format!("{DELIVERY_FIELD_PREFIX}{id}")
}

/// Distinguish native recovery IDs from authenticated card event IDs.
pub fn native_delivery_id(field: &str) -> Result<Option<i64>> {
    let Some(suffix) = field.strip_prefix(DELIVERY_FIELD_PREFIX) else {
        return Ok(None);
    };
    let id: i64 = suffix.parse()?;
    ensure!(
        id > 0 && suffix == id.to_string(),
        "Invalid DingTalk delivery field"
    );
    Ok(Some(id))
}

pub(crate) fn binding_key(channel_id: i64, track_id: &str) -> String {
    format!("dingtalk:chat_card:{channel_id}:{track_id}")
}

struct CardClaim {
    redis: RedisService,
    key: String,
    token: String,
    armed: bool,
}

impl CardClaim {
    async fn release(&mut self) -> Result<()> {
        release_claim(&self.redis, &self.key, &self.token).await?;
        self.armed = false;
        Ok(())
    }
}

impl Drop for CardClaim {
    fn drop(&mut self) {
        if self.armed
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let redis = self.redis.clone();
            let key = std::mem::take(&mut self.key);
            let token = std::mem::take(&mut self.token);
            handle.spawn(async move {
                if release_claim(&redis, &key, &token).await.is_err() {
                    tracing::warn!("DingTalk card submission lease will expire in Redis");
                }
            });
        }
    }
}

async fn release_claim(redis: &RedisService, key: &str, token: &str) -> Result<()> {
    let _: i64 = redis.eval(RELEASE_SCRIPT, [key], [token]).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_inbox_records_keep_legacy_and_runtime_task_addresses() {
        let mut source = json!({
            "binding": {
                "channel_id": 2,
                "user_id": 4,
                "task_id": 81,
                "subtask_id": 9,
                "incoming_data": {"conversationId": "conversation"},
                "config": {"template_id": "template", "follow_up_enabled": true},
                "runtime_task": null,
                "ready": true,
            },
            "track_id": "card",
            "event_id": "event",
            "text": "再追问",
            "image_urls": [],
            "actor_staff_id": null,
            "state": "running",
        });
        let legacy: CardActionRecord = serde_json::from_value(source.clone()).unwrap();
        assert!(legacy.binding.task_id == CardTaskId::Legacy(81));
        assert_eq!(serde_json::to_value(legacy).unwrap(), source);

        source["binding"]["task_id"] = json!("runtime-task");
        source["binding"]["runtime_task"] = json!({"deviceId": "device"});
        let runtime: CardActionRecord = serde_json::from_value(source.clone()).unwrap();
        assert!(runtime.binding.task_id == CardTaskId::Runtime("runtime-task".into()));
        assert_eq!(serde_json::to_value(runtime).unwrap(), source);
    }
}
