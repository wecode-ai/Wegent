// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Update the account's default private IM session and return the full settings.

use super::*;
use crate::{
    device_online_state::{cache_manager_mget, redis_primary_get},
    http_compat::validation::{Rule, optional, required, required_json, validate},
    runtime_work_im_notification_sessions::USER_PRIVATE_SESSIONS_PREFIX,
};
use brz_http_server::StatusCode;
use brz_redis::{RedisService, SetOptions};
use chrono::{DateTime, Local, NaiveDateTime};
use futures_util::{StreamExt, TryStreamExt, stream};
use serde_json::json;
use std::collections::{HashMap, HashSet};

impl GlobalNotification {
    fn parse(mut body: Value) -> Result<Self, FastApiError> {
        let key = if body.get("sessionKey").is_some() {
            "sessionKey"
        } else {
            "session_key"
        };
        validate(
            &mut body,
            &[
                required("enabled", Rule::Boolean),
                optional(key, Rule::Text),
            ],
        )?;
        Ok(Self {
            enabled: body["enabled"] == true,
            session_key: body[key].as_str().map(str::to_owned),
        })
    }
}

#[derive(Deserialize)]
struct CachedSession {
    #[serde(flatten)]
    session: PrivateSession,
    mode: Option<String>,
    last_seen_at: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
}

fn timestamp(text: &str) -> Option<f64> {
    let micros = if let Ok(instant) = DateTime::parse_from_rfc3339(text) {
        instant.timestamp_micros()
    } else {
        NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f")
            .ok()?
            .and_local_timezone(Local)
            .earliest()?
            .timestamp_micros()
    };
    Some(micros as f64 / 1_000_000.0)
}

enum LegacyMode {
    Chat,
    StandIn,
}

struct OwnedSession {
    view: SessionView,
    seen: Option<f64>,
    mode: Option<(String, LegacyMode)>,
}

impl CachedSession {
    fn owned(self, user: i64) -> Option<OwnedSession> {
        if self.session.user_id != user {
            return None;
        }
        let seen = self.last_seen_at.as_deref().and_then(timestamp);
        if (self.last_seen_at.as_deref().is_some_and(|s| !s.is_empty()) && seen.is_none())
            || [self.created_at, self.updated_at]
                .iter()
                .flatten()
                .any(|s| !s.is_empty() && timestamp(s).is_none())
        {
            return None;
        }
        let mode = match self.mode.as_deref() {
            Some("chat") => Some(LegacyMode::Chat),
            Some("stand_in" | "task") => Some(LegacyMode::StandIn),
            _ => None,
        }
        .map(|mode| {
            (
                format!(
                    "channel:private_session_mode:{user}:{}",
                    self.session.session_key
                ),
                mode,
            )
        });
        Some(OwnedSession {
            view: SessionView::from_session(&self.session),
            seen,
            mode,
        })
    }
}

// Existing sessions can carry legacy inline modes. Only missing entries need
// a conditional write, which must never overwrite a newer mode choice.
async fn migrate_modes(
    redis: &RedisService,
    modes: Vec<(String, LegacyMode)>,
) -> Result<(), FastApiError> {
    if modes.is_empty() {
        return Ok(());
    }
    let keys: Vec<_> = modes.iter().map(|(key, _)| key.as_str()).collect();
    let current = redis
        .mget::<_, RedisBytes>(keys)
        .await
        .map_err(redis_error)?;
    if current.iter().flatten().any(|raw| raw.as_ref() == b"null") {
        return Err(FastApiError::unhandled());
    }
    let missing = modes
        .into_iter()
        .zip(current)
        .filter_map(|(item, old)| old.is_none().then_some(item));
    stream::iter(missing)
        .map(|(key, mode)| async move {
            let mode = match mode {
                LegacyMode::Chat => r#""chat""#,
                LegacyMode::StandIn => r#""stand_in""#,
            };
            if !redis
                .set_with(&key, mode, SetOptions::default().if_absent())
                .await
                .unwrap_or(false)
                && primary_document(redis, &key)
                    .await?
                    .is_none_or(|v| v.is_null())
            {
                return Err(FastApiError::unhandled());
            }
            Ok(())
        })
        .buffer_unordered(8)
        .try_collect()
        .await
}

async fn select_session(
    redis: &RedisService,
    user: i64,
    key: &str,
) -> Result<SessionView, FastApiError> {
    let missing = || FastApiError::detail(StatusCode::NOT_FOUND, "IM private session not found");
    let session: CachedSession = cache_get(Some(redis), &private_session_key(key))
        .await
        .and_then(|value| value.project())
        .ok_or_else(missing)?;
    let OwnedSession { view, seen, mode } = session.owned(user).ok_or_else(missing)?;
    if let Some(mode) = mode {
        migrate_modes(redis, vec![mode]).await?;
    }
    redis
        .zadd(
            format!("{USER_PRIVATE_SESSIONS_PREFIX}{user}"),
            seen.ok_or_else(FastApiError::unhandled)?,
            &view.session_key,
        )
        .await
        .map_err(redis_error)?;
    Ok(view)
}

fn redis_error(error: brz_redis::RedisError) -> FastApiError {
    tracing::error!(%error, "IM notification settings Redis failure");
    FastApiError::unhandled()
}

// A rejected conditional write or a failed SET must be checked against the writer.
async fn primary_document(
    redis: &RedisService,
    key: &str,
) -> Result<Option<OpaqueJson>, FastApiError> {
    let raw = redis_primary_get(redis, key).await.map_err(redis_error)?;
    Ok(raw.and_then(|bytes| decode_json(bytes.as_ref())))
}

async fn save(
    redis: &RedisService,
    user: i64,
    settings: GlobalNotification,
) -> Result<GlobalSettings, FastApiError> {
    let session = match settings.session_key.as_deref() {
        Some(key) if !key.is_empty() => Some(select_session(redis, user, key).await?),
        _ => None,
    };
    let key = global_notification_key(user);
    let document = json!({
        "enabled": settings.enabled,
        "session_key": settings.session_key,
        "updated_at": Local::now().format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
    });
    if let Err(error) = redis.set(&key, document.to_string()).await {
        // Legacy SET is best effort, but the subsequent settings read is strict.
        tracing::warn!(%error, "IM notification settings write failed");
        let previous = primary_document(redis, &key).await?;
        let old = GlobalNotification::from_value(previous.as_ref());
        let session = match old.session_key.as_deref() {
            Some(key) => load_session(Some(redis), user, key).await,
            None => None,
        };
        return Ok(GlobalSettings {
            enabled: old.enabled,
            session_key: old.session_key,
            session,
        });
    }
    Ok(GlobalSettings {
        enabled: settings.enabled,
        session_key: settings.session_key,
        session,
    })
}

async fn subscriptions(
    redis: &RedisService,
    user: i64,
    updated: &GlobalSettings,
) -> Result<Vec<TaskSubscription>, FastApiError> {
    let value = cache_get(Some(redis), &runtime_task_subscriptions_key(user)).await;
    let tasks = normalize_subscriptions(value.as_ref());
    let mut unique: HashSet<_> = tasks.iter().flat_map(|(_, keys)| keys.iter()).collect();
    let mut views = HashMap::with_capacity(unique.len());
    if let (Some(key), Some(view)) = (&updated.session_key, &updated.session)
        && unique.remove(key)
    {
        views.insert(key.clone(), view.clone());
    }
    let names: Vec<_> = unique.into_iter().collect();
    for batch in names.chunks(256) {
        let keys = batch.iter().map(|name| private_session_key(name)).collect();
        let values = cache_manager_mget::<CachedSession>(Some(redis), keys).await;
        let mut modes = Vec::new();
        for (name, value) in batch.iter().zip(values) {
            if let Some(session) = value.and_then(|session| session.owned(user)) {
                views.insert((*name).clone(), session.view);
                modes.extend(session.mode);
            }
        }
        migrate_modes(redis, modes).await?;
    }
    Ok(tasks
        .into_iter()
        .map(|(task_key, session_keys)| {
            let sessions = session_keys
                .iter()
                .filter_map(|k| views.get(k).cloned())
                .collect();
            TaskSubscription {
                address: TaskAddress::from_notification_key(&task_key),
                session_keys,
                sessions,
            }
        })
        .collect())
}

#[brz_http_server::put("/api/runtime-work/im-notifications/global")]
async fn update_global_notification(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: &[u8],
) -> Result<SettingsResponse, FastApiError> {
    let settings = GlobalNotification::parse(required_json(body)?)?;
    let user = i64::from(user.id);
    let redis = state
        .devices
        .redis
        .as_ref()
        .ok_or_else(FastApiError::unhandled)?;
    let global = save(redis, user, settings).await?;
    let runtime_task_subscriptions = subscriptions(redis, user, &global).await?;
    Ok(SettingsResponse {
        global,
        runtime_task_subscriptions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn global_update_accepts_aliases_and_clears_an_omitted_session() {
        let parsed =
            GlobalNotification::parse(json!({"enabled":"yes", "session_key":"a","sessionKey":""}))
                .unwrap();
        assert!(parsed.enabled);
        assert_eq!(parsed.session_key.as_deref(), Some(""));
        let parsed = GlobalNotification::parse(json!({"enabled":0})).unwrap();
        assert!(!parsed.enabled);
        assert_eq!(parsed.session_key, None);
        assert!(GlobalNotification::parse(json!({"enabled":null})).is_err());
        assert!(GlobalNotification::parse(json!({"enabled":true,"session_key":1})).is_err());
    }

    #[tokio::test]
    #[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
    async fn global_switch_checks_ownership_and_indexes_the_selected_private_session() {
        let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")
            .unwrap()
            .parse()
            .unwrap();
        assert!(address.ip().is_loopback());
        let redis = RedisService::single(address.to_string()).await.unwrap();
        let user = 941234;
        let session = "global-test";
        let key = private_session_key(session);
        let mode = format!("channel:private_session_mode:{user}:{session}");
        let index = format!("{USER_PRIVATE_SESSIONS_PREFIX}{user}");
        let global = global_notification_key(user);
        let tasks = runtime_task_subscriptions_key(user);
        let keys = [&key, &mode, &index, &global, &tasks];
        redis.del_many(keys).await.unwrap();

        // The reader still sees no mode after a concurrent writer chose chat.
        let writer = wegent_backend_test_support::redis_lease::RedisLease::start().await;
        let split = RedisService::noshard(writer.address.clone(), [address.to_string()])
            .await
            .unwrap();
        split.set(&mode, r#""chat""#).await.unwrap();
        assert!(split.get::<_, RedisBytes>(&mode).await.unwrap().is_none());
        migrate_modes(&split, vec![(mode.clone(), LegacyMode::StandIn)])
            .await
            .unwrap();
        assert_eq!(
            primary_document(&split, &mode)
                .await
                .unwrap()
                .unwrap()
                .to_value(),
            json!("chat")
        );

        let value = json!({
            "user_id":user,"session_key":session,"mode":"task","channel_type":"dingtalk",
            "channel_id":12,"conversation_id":"test","sender_id":"s","last_seen_at":"2026-01-01T00:00:00Z"
        });
        redis.set(&key, value.to_string()).await.unwrap();
        let settings = || GlobalNotification {
            enabled: false,
            session_key: Some(session.to_owned()),
        };
        let error = save(&redis, user + 1, settings()).await.unwrap_err();
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        let saved = save(&redis, user, settings()).await.unwrap();
        assert_eq!(saved.session.as_ref().unwrap().channel_label, "钉钉");
        assert_eq!(
            redis.get::<_, String>(&mode).await.unwrap().unwrap(),
            r#""stand_in""#
        );
        let entries: Vec<(String, f64)> = redis.zrevrange_with_scores(&index, 0, -1).await.unwrap();
        assert_eq!(entries, vec![(session.to_owned(), 1767225600.0)]);
        redis
            .set(
                &tasks,
                json!({"dev\u{0}task":[session,"missing",session]}).to_string(),
            )
            .await
            .unwrap();
        let tasks = subscriptions(&redis, user, &saved).await.unwrap();
        assert_eq!(tasks[0].sessions.len(), 2);
        assert_eq!(tasks[0].session_keys.len(), 3);
        redis.set(&mode, r#""chat""#).await.unwrap();
        let cleared = save(&redis, user, GlobalNotification::default())
            .await
            .unwrap();
        let tasks = subscriptions(&redis, user, &cleared).await.unwrap();
        assert_eq!(tasks[0].sessions.len(), 2);
        assert_eq!(
            redis.get::<_, String>(&mode).await.unwrap().unwrap(),
            r#""chat""#
        );
        let document = cache_get(Some(&redis), &global).await.unwrap();
        assert_eq!(
            GlobalNotification::from_value(Some(&document)),
            GlobalNotification::default()
        );
        redis.del_many(keys).await.unwrap();
    }
}
