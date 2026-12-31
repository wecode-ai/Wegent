// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use brz_mysql::{MysqlTransaction, MysqlTransactionService};
use brz_redis::{Redis, RedisBytes, RedisService, SetExpiration, SetOptions};
use chrono::NaiveDateTime;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_backend_persistence::redis_lock::{RELEASE_SCRIPT, lock_token};
use wegent_channel_streaming::dingtalk_chatbot::ResolvedChatbotMessage;
use wegent_python_compat::json_compat::python_truthy;
use wegent_responses_api::continuation::{self, Continuation};
use wegent_runtime_work::private_session_key;
use wegent_task_store::{projection::task_column, task_store::TaskStore};

use crate::request_sql::RequestSql;

const CONVERSATION_TTL: u64 = 7 * 24 * 60 * 60;
const UPDATE_LEASE_TTL: u64 = 60;

// Compare the complete state bytes. Staging a receipt invalidates earlier
// writers even when the primary and the generation have not changed.
const READ_MAPPING: &str = "
local state = redis.call('get', KEYS[2])
if not state then
    state = ARGV[1]
    redis.call('set', KEYS[2], state, 'EX', ARGV[2])
else
    redis.call('expire', KEYS[2], ARGV[2])
end
return {state, redis.call('get', KEYS[1]) or ''}
";

// A newer primary supersedes a stale receipt. Never clear a concurrent reset
// or a replacement staged since the snapshot.
const DISCARD_STALE_RECEIPT: &str = "
if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end
if redis.call('get', KEYS[2]) ~= ARGV[2] then return 0 end
redis.call('set', KEYS[2], ARGV[3], 'EX', ARGV[4])
redis.call('del', KEYS[3])
return 1
";

const RESET_MAPPING: &str = "
redis.call('set', KEYS[2], ARGV[1], 'EX', ARGV[2])
if KEYS[4] then redis.call('set', KEYS[4], ARGV[3]) end
return redis.call('del', KEYS[1], KEYS[3])
";

const PUBLISH_MAPPING: &str = "
if redis.call('get', KEYS[2]) ~= ARGV[1] then return 0 end
local current = redis.call('get', KEYS[1])
if ARGV[6] ~= '' then
    if redis.call('get', KEYS[3]) ~= ARGV[6] then return 0 end
    if (current or '') ~= ARGV[2] then return 0 end
elseif current and current ~= ARGV[2] then return 0 end
redis.call('set', KEYS[1], ARGV[3], 'EX', ARGV[4])
if ARGV[5] ~= '' then
    redis.call('set', KEYS[2], ARGV[5], 'EX', ARGV[4])
    redis.call('del', KEYS[3])
else
    redis.call('expire', KEYS[2], ARGV[4])
end
if KEYS[4] then redis.call('set', KEYS[4], ARGV[3]) end
return 1
";

const STAGE_RECOVERY: &str = "
if redis.call('get', KEYS[3]) ~= ARGV[1] then return 0 end
if (redis.call('get', KEYS[1]) or '') ~= ARGV[2] then return 0 end
if redis.call('get', KEYS[2]) ~= ARGV[3] then return 0 end
redis.call('set', KEYS[2], ARGV[4], 'EX', ARGV[5])
return 1
";

fn fresh_state() -> String {
    json!({"generation": lock_token()}).to_string()
}

#[derive(serde::Deserialize)]
struct ConversationState {
    generation: String,
    previous_task_id: Option<String>,
    delivery_id: Option<String>,
}

impl ConversationState {
    fn receipt(&self) -> Result<Option<(i64, i64)>> {
        ensure!(!self.generation.is_empty(), "Missing DingTalk generation");
        match (&self.previous_task_id, &self.delivery_id) {
            (None, None) => Ok(None),
            (Some(old), Some(delivery)) => {
                let prior = old.parse::<i64>()?;
                let receipt = delivery.parse::<i64>()?;
                ensure!(prior > 0 && receipt > 0, "Invalid DingTalk recovery IDs");
                Ok(Some((prior, receipt)))
            }
            _ => bail!("Incomplete DingTalk recovery state"),
        }
    }
}

// A Python-locked session must finish its read/modify/write first. Compare the
// stored bytes to preserve concurrent updates and keep integer IDs out of Lua's
// floating-point JSON decoder.
const REMEMBER_SESSION: &str = "
if KEYS[4] then
    local fence = redis.call('get', KEYS[4])
    if (redis.call('get', KEYS[5]) or '') ~= ARGV[5] then return -1 end
    if fence ~= ARGV[6] then return -1 end
end
if redis.call('exists', KEYS[2]) ~= 0 then return 0 end
if (redis.call('get', KEYS[1]) or '') ~= ARGV[1] then return 0 end
redis.call('set', KEYS[1], ARGV[2])
redis.call('zadd', KEYS[3], ARGV[3], ARGV[4])
if KEYS[4] then redis.call('del', KEYS[4]) end
return 1
";

pub(super) struct Conversation<'a> {
    channel_id: i64,
    user_id: i64,
    conversation_id: Option<&'a str>,
    sender_id: &'a str,
    sender_staff_id: &'a str,
    sender_name: &'a str,
    is_group: bool,
}

enum SessionUpdate {
    Touch,
    Forget(String),
    Remember(i64),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Candidate {
    New,
    Cached(i64),
    Mirrored(i64),
    Pending(i64, i64),
}

pub(super) struct Snapshot {
    pub candidate: Candidate,
    state: String,
    generation: String,
    previous: String,
}

impl<'a> Conversation<'a> {
    pub(super) fn new(message: &'a ResolvedChatbotMessage) -> Self {
        let source = message.message();
        Self {
            channel_id: source.channel_id(),
            user_id: message.user_id(),
            conversation_id: source.conversation_id(),
            sender_id: source.sender_id().unwrap_or_default(),
            sender_staff_id: source.sender_staff_id().unwrap_or_default().trim(),
            sender_name: source.sender_nick().unwrap_or_default(),
            is_group: source.is_group(),
        }
    }

    pub(super) fn session_key(&self) -> Option<String> {
        if self.is_group {
            return None;
        }
        Some(session_key(
            self.channel_id,
            self.user_id,
            self.conversation_id?,
        ))
    }

    pub(super) async fn snapshot(&self, redis: &RedisService) -> Result<Snapshot> {
        let Some(id) = self.conversation_id else {
            return Ok(Snapshot {
                candidate: Candidate::New,
                state: String::new(),
                generation: String::new(),
                previous: String::new(),
            });
        };
        let key = self.conversation_key(id);
        let values: Vec<String> = redis
            .eval(
                READ_MAPPING,
                [&key, &format!("{key}:state")],
                (fresh_state(), CONVERSATION_TTL),
            )
            .await?;
        let [mut state, previous] = <[String; 2]>::try_from(values)
            .map_err(|_| anyhow::anyhow!("Invalid DingTalk mapping snapshot"))?;
        let mut parsed: ConversationState = serde_json::from_str(&state)?;
        let cached = if previous.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&previous)?
        };
        let candidate = if let Some((prior, receipt)) = parsed.receipt()? {
            if cached.is_null() || task_id(&cached) == Some(prior) {
                Candidate::Pending(prior, receipt)
            } else {
                let current = task_id(&cached).context("Invalid cached DingTalk task")?;
                let next = fresh_state();
                let cleared: i64 = redis
                    .eval(
                        DISCARD_STALE_RECEIPT,
                        [
                            &key,
                            &format!("{key}:state"),
                            &format!("{key}:recovery-lease"),
                        ],
                        (&previous, &state, &next, CONVERSATION_TTL),
                    )
                    .await?;
                ensure!(cleared == 1, "DingTalk recovery mapping changed");
                state = next;
                parsed = serde_json::from_str(&state)?;
                Candidate::Cached(current)
            }
        } else if !cached.is_null() {
            Candidate::Cached(task_id(&cached).context("Invalid cached DingTalk task")?)
        } else if let Some(session_key) = self.session_key()
            && !python_truthy(&cache_value(redis, &self.no_restore_key(id)).await?)
        {
            let session = self.load_session(redis, &session_key).await?;
            task_id(&session["chat_task_id"]).map_or(Candidate::New, Candidate::Mirrored)
        } else {
            Candidate::New
        };
        Ok(Snapshot {
            candidate,
            state,
            generation: parsed.generation,
            previous,
        })
    }

    pub(super) async fn remember(
        &self,
        redis: &RedisService,
        task_id: i64,
        now: NaiveDateTime,
        snapshot: &Snapshot,
        recovery: Option<&RecoveryLease>,
    ) -> Result<()> {
        let Some(conversation_id) = self.conversation_id else {
            return Ok(());
        };
        let key = self.conversation_key(conversation_id);
        let (state, previous, token) = if let Some(lease) = recovery {
            (
                lease.state.as_str(),
                lease.previous.as_str(),
                lease.token()?,
            )
        } else {
            ensure!(
                !matches!(snapshot.candidate, Candidate::Pending(..)),
                "Missing DingTalk recovery lease"
            );
            (snapshot.state.as_str(), snapshot.previous.as_str(), "")
        };
        let task = task_id.to_string();
        let next = if recovery.is_some() || previous != task {
            fresh_state()
        } else {
            String::new()
        };
        let keys = self.mapping_keys(&key, conversation_id);
        let saved: i64 = redis
            .eval(
                PUBLISH_MAPPING,
                keys,
                [
                    state,
                    previous,
                    &task,
                    &CONVERSATION_TTL.to_string(),
                    &next,
                    token,
                ],
            )
            .await?;
        if saved == 0 {
            tracing::warn!(
                task_id,
                "DingTalk conversation mapping publication was rejected"
            );
            return Ok(());
        }
        if let Some(session_key) = self.session_key() {
            self.save_session(
                redis,
                conversation_id,
                &session_key,
                SessionUpdate::Remember(task_id),
                now,
            )
            .await?;
        }
        Ok(())
    }

    /// Only stale-task recovery needs a lease. A second callback must re-read
    /// the current task after the first callback publishes its replacement.
    pub(super) async fn claim_recovery(
        &self,
        redis: &RedisService,
        snapshot: &Snapshot,
    ) -> Result<RecoveryLease> {
        let conversation = self
            .conversation_id
            .context("Missing DingTalk conversation")?;
        let key = self.conversation_key(conversation);
        let (prior, receipt) = match snapshot.candidate {
            Candidate::New => bail!("Missing DingTalk recovery task"),
            Candidate::Cached(id) | Candidate::Mirrored(id) => (id, None),
            Candidate::Pending(id, receipt) => (id, Some(receipt)),
        };
        let lease_key = format!("{key}:recovery-lease");
        let token = lock_token();
        let options = SetOptions::default()
            .with_expiration(SetExpiration::Seconds(UPDATE_LEASE_TTL))
            .if_absent();
        let mut lease = RecoveryLease {
            redis: redis.clone(),
            prior,
            receipt,
            key,
            state: snapshot.state.clone(),
            generation: snapshot.generation.clone(),
            ownership: Some((lease_key.clone(), token.clone())),
            previous: snapshot.previous.clone(),
        };
        if !redis.set_with(lease_key, token, options).await? {
            lease.ownership = None;
            bail!("DingTalk conversation recovery is in progress");
        }
        let current = self.snapshot(redis).await?;
        ensure!(
            current.state == snapshot.state
                && current.previous == snapshot.previous
                && current.candidate == snapshot.candidate,
            "DingTalk conversation changed during recovery"
        );
        Ok(lease)
    }

    async fn load_session(&self, redis: &RedisService, session_key: &str) -> Result<Value> {
        let session = cache_value(redis, &private_session_key(session_key)).await?;
        self.validate_session(&session, session_key)?;
        Ok(session)
    }

    fn validate_session(&self, session: &Value, session_key: &str) -> Result<()> {
        ensure!(
            session.is_null()
                || (session["session_key"] == session_key
                    && session["user_id"] == self.user_id
                    && session["channel_type"] == "dingtalk"
                    && session["channel_id"] == self.channel_id
                    && session["conversation_id"].as_str() == self.conversation_id),
            "DingTalk private session address mismatch"
        );
        Ok(())
    }

    pub(super) async fn touch(&self, redis: &RedisService) -> Result<()> {
        if let (Some(conversation), Some(key)) = (self.conversation_id, self.session_key()) {
            self.save_session(
                redis,
                conversation,
                &key,
                SessionUpdate::Touch,
                chrono::Local::now().naive_local(),
            )
            .await?;
        }
        Ok(())
    }

    pub(super) async fn forget(&self, redis: &RedisService) -> Result<()> {
        let Some(conversation) = self.conversation_id else {
            return Ok(());
        };
        let key = self.conversation_key(conversation);
        let token = serde_json::to_string(&lock_token())?;
        let _: i64 = redis
            .eval(
                RESET_MAPPING,
                self.mapping_keys(&key, conversation),
                (fresh_state(), CONVERSATION_TTL, &token),
            )
            .await?;
        if let Some(session) = self.session_key()
            && let Err(error) = self
                .save_session(
                    redis,
                    conversation,
                    &session,
                    SessionUpdate::Forget(token),
                    chrono::Local::now().naive_local(),
                )
                .await
        {
            tracing::warn!(%error, "Could not clear DingTalk private chat mirror");
        }
        Ok(())
    }

    async fn save_session(
        &self,
        redis: &RedisService,
        conversation_id: &str,
        session_key: &str,
        update: SessionUpdate,
        now: NaiveDateTime,
    ) -> Result<()> {
        let timestamp = now.format("%Y-%m-%dT%H:%M:%S%.6f").to_string();
        let key = private_session_key(session_key);
        let lock = format!("{key}:write-lock");
        let index = format!("channel:user_private_sessions:{}", self.user_id);
        let score = now
            .and_local_timezone(chrono::Local)
            .single()
            .map(|instant| instant.timestamp_micros())
            .unwrap_or_else(|| chrono::Utc::now().timestamp_micros()) as f64
            / 1_000_000.0;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            let raw = primary_value(redis, &key).await?;
            let mut previous = raw
                .as_ref()
                .map(|bytes| serde_json::from_slice(bytes.as_ref()))
                .transpose()?
                .unwrap_or(Value::Null);
            self.validate_session(&previous, session_key)?;
            if previous.is_null() {
                previous = json!({
                    "session_key": session_key,
                    "user_id": self.user_id,
                    "channel_type": "dingtalk",
                    "channel_id": self.channel_id,
                    "conversation_id": conversation_id,
                    "proactive_recipient_id": "",
                    "created_at": timestamp,
                    "chat_task_id": null,
                });
            }
            previous["sender_id"] = json!(self.sender_id);
            previous["display_name"] = json!(self.sender_name);
            if !self.sender_staff_id.is_empty() {
                previous["proactive_recipient_id"] = json!(self.sender_staff_id);
            }
            previous["last_seen_at"] = json!(timestamp);
            previous["updated_at"] = json!(timestamp);
            if let Some(fields) = previous.as_object_mut() {
                for key in [
                    "mode",
                    "state",
                    "active_task_id",
                    "active_runtime_task",
                    "pending_payload",
                    "state_expires_at",
                ] {
                    fields.remove(key);
                }
            }
            match update {
                SessionUpdate::Remember(id) => {
                    previous["chat_task_id"] = json!(id);
                }
                SessionUpdate::Forget(_) => previous["chat_task_id"] = Value::Null,
                SessionUpdate::Touch => {}
            }
            let prior = raw
                .as_ref()
                .map(|bytes| std::str::from_utf8(bytes.as_ref()))
                .transpose()?
                .unwrap_or_default();
            let body = previous.to_string();
            // A reset owns its token until the old mirror is cleared. A new
            // publication replaces that token with the exact decimal task ID.
            let mut keys = vec![key.as_str(), lock.as_str(), index.as_str()];
            let score = score.to_string();
            let mut args = vec![prior, body.as_str(), score.as_str(), session_key];
            let primary = self.conversation_key(conversation_id);
            let fence = self.no_restore_key(conversation_id);
            let task;
            match &update {
                SessionUpdate::Touch => {}
                SessionUpdate::Forget(token) => {
                    keys.extend([fence.as_str(), primary.as_str()]);
                    args.extend(["", token.as_str()]);
                }
                SessionUpdate::Remember(id) => {
                    task = id.to_string();
                    keys.extend([fence.as_str(), primary.as_str()]);
                    args.extend([task.as_str(), task.as_str()]);
                }
            }
            let saved: i64 = redis.eval(REMEMBER_SESSION, keys, args).await?;
            match saved {
                -1 | 1 => return Ok(()),
                0 if tokio::time::Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                _ => bail!("DingTalk private session address was not saved"),
            }
        }
    }

    fn mapping_keys(&self, key: &str, conversation: &str) -> Vec<String> {
        let mut keys = vec![
            key.to_owned(),
            format!("{key}:state"),
            format!("{key}:recovery-lease"),
        ];
        if !self.is_group {
            keys.push(self.no_restore_key(conversation));
        }
        keys
    }

    fn conversation_key(&self, conversation_id: &str) -> String {
        format!(
            "channel:conv_task:dingtalk:{conversation_id}:{}",
            self.user_id
        )
    }

    fn no_restore_key(&self, conversation_id: &str) -> String {
        format!(
            "channel:conv_task:no_restore:dingtalk:{conversation_id}:{}",
            self.user_id
        )
    }
}

pub(super) struct RecoveryLease {
    redis: RedisService,
    key: String,
    prior: i64,
    receipt: Option<i64>,
    generation: String,
    state: String,
    ownership: Option<(String, String)>,
    previous: String,
}

impl RecoveryLease {
    fn token(&self) -> Result<&str> {
        Ok(self
            .ownership
            .as_ref()
            .context("Inactive recovery lease")?
            .1
            .as_str())
    }

    // Stage before commit. A later holder verifies the receipt in MySQL,
    // including when the primary expired or the committing process stopped.
    pub(super) async fn stage(&mut self, delivery_id: i64) -> Result<()> {
        let (lock, token) = self.ownership.as_ref().context("Inactive recovery lease")?;
        let pending = json!({
            "generation": self.generation,
            "previous_task_id": self.prior.to_string(),
            "delivery_id": delivery_id.to_string(),
        })
        .to_string();
        let staged: i64 = tokio::time::timeout(
            Duration::from_secs(1),
            self.redis.eval(
                STAGE_RECOVERY,
                [&self.key, &format!("{}:state", self.key), lock],
                [
                    token.as_str(),
                    &self.previous,
                    &self.state,
                    &pending,
                    &CONVERSATION_TTL.to_string(),
                ],
            ),
        )
        .await
        .context("DingTalk recovery staging timed out")??;
        ensure!(
            staged == 1,
            "DingTalk recovery lost ownership before commit"
        );
        self.state = pending;
        Ok(())
    }

    pub(super) async fn committed_task(
        &self,
        tx: &mut MysqlTransactionService,
        conversation: &Conversation<'_>,
    ) -> Result<Option<i64>> {
        let Some(receipt) = self.receipt else {
            return Ok(None);
        };
        // A locking read waits for a previous writer. Settled receipts are
        // inactive but still prove that the replacement transaction committed.
        let row: Option<(i64,)> = tx
            .fetch_optional(
                "SELECT CAST(json->>'$.plan.task_id' AS SIGNED) FROM kinds WHERE id=? AND user_id=0
             AND kind='DingTalkDelivery' AND namespace='internal'
             AND json->>'$.plan.channel_id'=? AND json->>'$.plan.user_id'=?
             AND CAST(json->>'$.plan.card.address.conversationId' AS BINARY)=? FOR UPDATE",
                (
                    receipt,
                    conversation.channel_id.to_string(),
                    conversation.user_id.to_string(),
                    conversation
                        .conversation_id
                        .context("Missing conversation")?,
                ),
            )
            .await?;
        let Some((id,)) = row else {
            return Ok(None);
        };
        // A locking read can see a receipt newer than the task lookup's
        // repeatable-read snapshot. Retry with a fresh snapshot in that case.
        let visible: Option<(i64,)> = tx.fetch_optional(
            "SELECT id FROM kinds WHERE id=? AND user_id=0 AND kind='DingTalkDelivery' AND namespace='internal'",
            (receipt,),
        ).await?;
        ensure!(
            visible.is_some(),
            "DingTalk recovery committed during this transaction"
        );
        ensure!(id > 0, "Invalid DingTalk recovery task");
        Ok(Some(id))
    }

    pub(super) async fn release(mut self) {
        if let Some((key, token)) = &self.ownership {
            release_recovery(&self.redis, key, token).await;
        }
        self.ownership = None;
    }
}

impl Drop for RecoveryLease {
    fn drop(&mut self) {
        if let Some((key, token)) = self.ownership.take() {
            let redis = self.redis.clone();
            tokio::spawn(async move { release_recovery(&redis, &key, &token).await });
        }
    }
}

async fn release_recovery(redis: &RedisService, key: &str, token: &str) {
    if redis
        .eval::<_, _, _, i64>(RELEASE_SCRIPT, [key], [token])
        .await
        .is_err()
    {
        tracing::warn!("DingTalk conversation recovery lease release failed");
    }
}

pub(super) fn session_key(channel_id: i64, user_id: i64, conversation_id: &str) -> String {
    let identity = format!("dingtalk\0{channel_id}\0{conversation_id}\0{user_id}");
    format!("{:x}", Sha256::digest(identity.as_bytes()))
}

pub(super) fn pending_question(value: &Value, session_key: &str) -> bool {
    value.as_object().is_some_and(|entries| {
        entries.values().any(|entry| {
            entry["status"] == "pending"
                && python_truthy(&entry["deliveries"][session_key])
                && business_question(&entry["payload"])
        })
    })
}

pub(super) fn business_question(payload: &Value) -> bool {
    payload["kind"] == "request_user_input"
        && ![
            "approvalKind",
            "approval_kind",
            "elicitationId",
            "mode",
            "interactionKind",
            "interaction_kind",
        ]
        .iter()
        .any(|key| python_truthy(&payload[*key]))
        && ["interactionScope", "turnId"]
            .iter()
            .any(|key| python_truthy(&payload[*key]))
        && ["requestId", "request_id", "itemId", "item_id"]
            .iter()
            .any(|key| !payload[*key].is_null())
        && payload["questions"].as_array().is_some_and(|questions| {
            !questions.is_empty()
                && questions.iter().all(|question| {
                    python_truthy(&question["id"]) && python_truthy(&question["question"])
                })
        })
}

fn task_id(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|id| *id > 0)
}

/// Read the primary Redis connection. A replica can lag a mode switch or
/// the committed task address.
pub(super) async fn cache_value(redis: &RedisService, key: &str) -> Result<Value> {
    match primary_value(redis, key).await? {
        Some(bytes) => Ok(serde_json::from_slice(&bytes)?),
        None => Ok(Value::Null),
    }
}

pub(super) async fn primary_value(redis: &RedisService, key: &str) -> Result<Option<RedisBytes>> {
    let mut command = brz_redis::cmd("GET");
    command.arg_encoded(key)?;
    Ok(redis.command(command).await?)
}

pub(super) struct Resumed {
    pub continuation: Option<Continuation>,
    pub expired: bool,
    pub stale_mapping: Option<i64>,
}

pub(super) async fn resume(
    store: &dyn TaskStore,
    tx: &mut dyn RequestSql,
    candidate: Candidate,
    user_id: i64,
    timeout: Duration,
    now: NaiveDateTime,
    timestamp: &str,
) -> Result<Resumed> {
    let mut resumed = Resumed {
        continuation: None,
        expired: false,
        stale_mapping: None,
    };
    let task_id = match candidate {
        Candidate::New => return Ok(resumed),
        Candidate::Pending(id, _) => {
            // The source only locates a receipt. Never resume it as a task.
            resumed.stale_mapping = Some(id);
            return Ok(resumed);
        }
        Candidate::Cached(id) | Candidate::Mirrored(id) => id,
    };
    let owner = user_id.try_into()?;
    let row = store.get_active_task_owned_on(tx, task_id, owner).await?;
    let Some(row) = row else {
        resumed.stale_mapping = Some(task_id);
        return Ok(resumed);
    };
    if !timeout.is_zero()
        && let Some(updated) = task_column::<NaiveDateTime>(&row, "updated_at")
        && now.signed_duration_since(updated) > chrono::TimeDelta::from_std(timeout)?
    {
        resumed.expired = true;
        return Ok(resumed);
    }
    resumed.continuation =
        continuation::resolve(store, tx, &format!("resp_{task_id}"), owner, timestamp)
            .await
            .map_err(|error| {
                anyhow::anyhow!("DingTalk conversation continuation failed: {error:?}")
            })?;
    Ok(resumed)
}

#[cfg(test)]
mod tests;
