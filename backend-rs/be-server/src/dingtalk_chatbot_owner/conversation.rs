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

const RESET_PRIVATE: &str = "
redis.call('set', KEYS[3], ARGV[1])
return redis.call('del', KEYS[1], KEYS[2])
";

const STAGE_RECOVERY: &str = "
if redis.call('get', KEYS[2]) ~= ARGV[1] then return 0 end
if (redis.call('get', KEYS[1]) or '') ~= ARGV[2] then return 0 end
redis.call('set', KEYS[3], ARGV[3], 'EX', ARGV[4])
return 1
";

const REPLACE_MAPPING: &str = "
if redis.call('get', KEYS[2]) ~= ARGV[1] then return 0 end
if (redis.call('get', KEYS[1]) or '') ~= ARGV[2] then return 0 end
redis.call('set', KEYS[1], ARGV[3], 'EX', ARGV[4])
redis.call('del', KEYS[3])
return 1
";

const CLEAR_NO_RESTORE: &str = "
if (redis.call('get', KEYS[1]) or '') ~= ARGV[1] then return 0 end
return redis.call('del', KEYS[2])
";

// A Python-locked session must finish its read/modify/write first. Compare the
// stored bytes to preserve concurrent updates and keep integer IDs out of Lua's
// floating-point JSON decoder.
const REMEMBER_SESSION: &str = "
if KEYS[4] and (redis.call('exists', KEYS[4]) ~= 0 or redis.call('get', KEYS[5]) ~= ARGV[5]) then
    return -1
end
if redis.call('exists', KEYS[2]) ~= 0 then return 0 end
if (redis.call('get', KEYS[1]) or '') ~= ARGV[1] then return 0 end
redis.call('set', KEYS[1], ARGV[2])
redis.call('zadd', KEYS[3], ARGV[3], ARGV[4])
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
    Forget,
    Remember(i64),
    Recover(i64),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Candidate {
    New,
    Cached(i64),
    Mirrored(i64),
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

    pub(super) async fn candidate(&self, redis: &RedisService) -> Result<Candidate> {
        let Some(conversation_id) = self.conversation_id else {
            return Ok(Candidate::New);
        };
        let cached = cache_value(redis, &self.conversation_key(conversation_id)).await?;
        if !cached.is_null() {
            return Ok(Candidate::Cached(
                task_id(&cached).context("Invalid cached DingTalk task")?,
            ));
        }
        if python_truthy(&cache_value(redis, &self.no_restore_key(conversation_id)).await?) {
            return Ok(Candidate::New);
        }
        let Some(session_key) = self.session_key() else {
            return Ok(Candidate::New);
        };
        let session = self.load_session(redis, &session_key).await?;
        Ok(task_id(&session["chat_task_id"]).map_or(Candidate::New, Candidate::Mirrored))
    }

    pub(super) async fn remember(
        &self,
        redis: &RedisService,
        task_id: i64,
        now: NaiveDateTime,
        recovery: Option<&RecoveryLease>,
    ) -> Result<()> {
        let Some(conversation_id) = self.conversation_id else {
            return Ok(());
        };
        let key = self.conversation_key(conversation_id);
        let update = if let Some(recovery) = recovery {
            if !recovery.write(REPLACE_MAPPING, task_id).await? {
                return Ok(());
            }
            SessionUpdate::Recover(task_id)
        } else {
            let options =
                SetOptions::default().with_expiration(SetExpiration::Seconds(CONVERSATION_TTL));
            ensure!(
                redis.set_with(key, task_id.to_string(), options).await?,
                "DingTalk conversation address was not saved"
            );
            SessionUpdate::Remember(task_id)
        };
        if let Some(session_key) = self.session_key()
            && let Err(error) = self
                .save_session(redis, conversation_id, &session_key, update, now)
                .await
        {
            let _ = redis
                .set_with(
                    self.no_restore_key(conversation_id),
                    "true",
                    SetOptions::default(),
                )
                .await;
            return Err(error);
        }
        if matches!(update, SessionUpdate::Remember(_)) && self.session_key().is_some() {
            let _: i64 = redis
                .eval(
                    CLEAR_NO_RESTORE,
                    [
                        self.conversation_key(conversation_id).as_str(),
                        self.no_restore_key(conversation_id).as_str(),
                    ],
                    (task_id.to_string(),),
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
        candidate: Candidate,
    ) -> Result<RecoveryLease> {
        let conversation = self
            .conversation_id
            .context("Missing DingTalk conversation")?;
        let key = self.conversation_key(conversation);
        let prior = match candidate {
            Candidate::New => bail!("Missing DingTalk recovery task"),
            Candidate::Cached(id) | Candidate::Mirrored(id) => id,
        };
        let lease_key = format!("{key}:recovery-lease");
        let token = lock_token();
        let options = SetOptions::default()
            .with_expiration(SetExpiration::Seconds(UPDATE_LEASE_TTL))
            .if_absent();
        let mut lease = RecoveryLease {
            redis: redis.clone(),
            pending_key: format!("{key}:recovery:{prior}"),
            key: key.clone(),
            ownership: Some((lease_key.clone(), token.clone())),
            previous: None,
        };
        if !redis.set_with(lease_key, token, options).await? {
            lease.ownership = None;
            bail!("DingTalk conversation recovery is in progress");
        }
        lease.previous = primary_value(redis, &key).await?;
        let unchanged = match (&lease.previous, candidate) {
            (Some(raw), Candidate::Cached(id)) => {
                task_id(&serde_json::from_slice(raw.as_ref())?) == Some(id)
            }
            (None, Candidate::Mirrored(_)) => self.candidate(redis).await? == candidate,
            _ => false,
        };
        ensure!(unchanged, "DingTalk conversation changed during recovery");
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
        let lease = format!("{key}:recovery-lease");
        let Some(session) = self.session_key() else {
            redis.del_many([lease, key]).await?;
            return Ok(());
        };
        // Do not restore the old mirror while /new waits for its write lock.
        let fence = self.no_restore_key(conversation);
        let token = serde_json::to_string(&lock_token())?;
        let _: i64 = redis
            .eval(RESET_PRIVATE, [&key, &lease, &fence], (&token,))
            .await?;
        if let Err(error) = self
            .save_session(
                redis,
                conversation,
                &session,
                SessionUpdate::Forget,
                chrono::Local::now().naive_local(),
            )
            .await
        {
            tracing::warn!(%error, "Could not clear DingTalk private chat mirror");
        } else {
            release_recovery(redis, &fence, &token).await;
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
                SessionUpdate::Remember(id) | SessionUpdate::Recover(id) => {
                    previous["chat_task_id"] = json!(id);
                }
                SessionUpdate::Forget => previous["chat_task_id"] = Value::Null,
                SessionUpdate::Touch => {}
            }
            let prior = raw
                .as_ref()
                .map(|bytes| std::str::from_utf8(bytes.as_ref()))
                .transpose()?
                .unwrap_or_default();
            let body = previous.to_string();
            // Check the reset fence and the exact published ID in the same
            // operation as the mirror write. A superseded recovery must stop.
            let saved: i64 = if let SessionUpdate::Recover(id) = update {
                redis
                    .eval(
                        REMEMBER_SESSION,
                        [
                            &key,
                            &lock,
                            &index,
                            &self.no_restore_key(conversation_id),
                            &self.conversation_key(conversation_id),
                        ],
                        [
                            prior,
                            body.as_str(),
                            &score.to_string(),
                            session_key,
                            &id.to_string(),
                        ],
                    )
                    .await?
            } else {
                redis
                    .eval(
                        REMEMBER_SESSION,
                        [&key, &lock, &index],
                        (prior, body.as_str(), score, session_key),
                    )
                    .await?
            };
            match saved {
                -1 | 1 => return Ok(()),
                0 if tokio::time::Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                _ => bail!("DingTalk private session address was not saved"),
            }
        }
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
    pending_key: String,
    ownership: Option<(String, String)>,
    previous: Option<RedisBytes>,
}

impl RecoveryLease {
    async fn write(&self, script: &str, id: i64) -> Result<bool> {
        let (lock, token) = self.ownership.as_ref().context("Inactive recovery lease")?;
        let previous = self.previous.as_ref().map_or(&[][..], |raw| raw.as_ref());
        let changed: i64 = self
            .redis
            .eval(
                script,
                [&self.key, lock, &self.pending_key],
                (token.as_str(), previous, id.to_string(), CONVERSATION_TTL),
            )
            .await?;
        Ok(changed == 1)
    }

    // Publish the receipt ID before commit. If the subsequent mapping write
    // fails, the next lease holder can distinguish a commit from a rollback.
    pub(super) async fn stage(&self, delivery_id: i64) -> Result<()> {
        // The channel row is locked until commit. Bound only this Redis write,
        // so a timeout can still roll back the entire submission.
        let staged = tokio::time::timeout(
            Duration::from_secs(1),
            self.write(STAGE_RECOVERY, delivery_id),
        )
        .await
        .context("DingTalk recovery staging timed out")??;
        ensure!(staged, "DingTalk recovery lost ownership before commit");
        Ok(())
    }

    pub(super) async fn committed_task(
        &self,
        tx: &mut MysqlTransactionService,
        conversation: &Conversation<'_>,
    ) -> Result<Option<i64>> {
        let Some(receipt) = task_id(&cache_value(&self.redis, &self.pending_key).await?) else {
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
