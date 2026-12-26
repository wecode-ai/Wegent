// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Protocol integration with the native callback, disposable MySQL and Redis.

use brz_mysql::Json;
use brz_redis::Redis;
use serde_json::Value;

use super::*;

const USER: i64 = 920_611;
const CHANNEL: i64 = 920_612;
const SUBSCRIPTION: i64 = 920_613;
const NEXT_CHANNEL: i64 = 920_614;
const NEXT_SUBSCRIPTION: i64 = 920_615;

#[tokio::test]
#[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS and WEGENT_TEST_REDIS_ADDRESS"]
async fn group_callback_commits_and_confirms_only_the_current_binding() -> Result<()> {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    anyhow::ensure!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await?;
    let index = format!("subscription:binding:pending:index:{USER}");
    let key = format!("subscription:binding:pending:{USER}:{CHANNEL}");
    let result = crate::migrations::mysql_tests::isolated(async |mysql| {
        seed(mysql).await?;
        let runtime = NativeDingTalkChat::new(
            CHANNEL,
            crate::app_test_support::app(mysql.clone()),
            mysql.clone(),
            redis.clone(),
            DefaultStaffMapper,
            brz_http::Client::builder().build()?,
            "http://127.0.0.1:1".into(),
        );
        let inbox = CardActionInbox::new(redis.clone(), CHANNEL);
        let delivery_id = wegent_database_migrations::test_support::uuid();
        let pending = json!({
            "user_id": USER, "channel_id": CHANNEL, "subscription_id": SUBSCRIPTION,
            "session_id": "current", "bind_group": true, "bind_private": false,
        })
        .to_string();
        redis.set_ex(key.as_str(), 600, pending.as_str()).await?;
        redis.set_ex(index.as_str(), 600, key.as_str()).await?;
        mysql
            .execute(
                "CREATE TRIGGER reject_address_update BEFORE UPDATE ON users FOR EACH ROW \
                 SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture address write failure'",
                (),
            )
            .await?;
        let ack = callback(&runtime, &inbox, &delivery_id).await?;
        mysql
            .execute("DROP TRIGGER reject_address_update", ())
            .await?;
        assert_retry_binding(ack);
        assert_eq!(redis.get::<_, String>(key.as_str()).await?, Some(pending));
        assert_eq!(
            redis.get::<_, String>(index.as_str()).await?,
            Some(key.clone())
        );
        let replacement = json!({
            "user_id": USER, "channel_id": CHANNEL, "session_id": "replacement",
            "bind_group": true, "bind_private": false,
        })
        .to_string();
        redis
            .set_ex(key.as_str(), 600, replacement.as_str())
            .await?;
        // The delivery that failed its address write still belongs to the
        // original session and cannot confirm an intervening replacement.
        assert_no_webhook(callback(&runtime, &inbox, &delivery_id).await?);
        assert_eq!(
            redis.get::<_, String>(key.as_str()).await?,
            Some(replacement)
        );
        for (channel, session, fail_snapshot) in [
            (CHANNEL + 1, "current", false),
            (CHANNEL, "old", false),
            (CHANNEL, "current", true),
            (CHANNEL, "current", false),
        ] {
            let pending = json!({
                "user_id": USER, "channel_id": channel, "subscription_id": SUBSCRIPTION,
                "session_id": session, "bind_group": true, "bind_private": false,
            });
            redis.set_ex(key.as_str(), 600, pending.to_string()).await?;
            redis.set_ex(index.as_str(), 600, key.as_str()).await?;
            if fail_snapshot {
                mysql
                    .execute(
                        "RENAME TABLE subscription_follows TO unavailable_follows",
                        (),
                    )
                    .await?;
            }
            let should_commit = channel == CHANNEL && session == "current" && !fail_snapshot;
            mysql
                .execute("UPDATE users SET preferences='{}' WHERE id=?", (USER,))
                .await?;
            let id = if should_commit {
                delivery_id.clone()
            } else {
                wegent_database_migrations::test_support::uuid()
            };
            let ack = callback(&runtime, &inbox, &id).await?;
            if should_commit || fail_snapshot {
                assert_retry_binding(ack);
            } else {
                assert_no_webhook(ack);
            }
            let preferences: String = mysql
                .fetch_one("SELECT preferences FROM users WHERE id=?", (USER,))
                .await?;
            let preferences: Value = serde_json::from_str(&preferences)?;
            assert_eq!(
                preferences["im_channels"][CHANNEL.to_string()]["last_conversation_id"],
                "fixture-group"
            );
            if fail_snapshot {
                mysql
                    .execute(
                        "RENAME TABLE unavailable_follows TO subscription_follows",
                        (),
                    )
                    .await?;
            }
            let Json(document): Json<Value> = mysql
                .fetch_one("SELECT json FROM kinds WHERE id=?", (SUBSCRIPTION,))
                .await?;
            let binding =
                &document["_internal"]["notification_channel_bindings"][CHANNEL.to_string()];
            let revision = &document["_internal"]["notification_channel_binding_revision"];
            if channel != CHANNEL || session != "current" || fail_snapshot {
                assert_eq!(binding["binding_session_id"], "current");
                assert_eq!(binding["bind_group"], false);
                assert_eq!(*revision, 4);
                assert_eq!(
                    redis.get::<_, String>(key.as_str()).await?,
                    Some(pending.to_string())
                );
                continue;
            }
            assert_eq!(binding["group_conversation_id"], "fixture-group");
            assert_eq!(binding["group_name"], "Binding fixture");
            assert_eq!(binding["bind_group"], true);
            assert_eq!(binding["bind_private"], true);
            assert!(binding.get("binding_session_id").is_none());
            assert_eq!(*revision, 5);
            // The database was committed even though publication was unavailable.
            assert_eq!(
                redis.get::<_, String>(key.as_str()).await?,
                Some(pending.to_string())
            );
            assert_eq!(
                redis.get::<_, String>(index.as_str()).await?,
                Some(key.clone())
            );
        }
        let mut events = redis.subscribe("socketio").await?;
        assert_no_webhook(callback(&runtime, &inbox, &delivery_id).await?);
        assert!(redis.get::<_, String>(key.as_str()).await?.is_none());
        assert!(redis.get::<_, String>(index.as_str()).await?.is_none());
        // Another delivery after confirmation must not publish it again.
        assert_no_webhook(callback(&runtime, &inbox, &delivery_id).await?);
        let draft = json!({
            "user_id":USER,"channel_id":CHANNEL,"session_id":"draft","bind_group":true,
        });
        redis.set_ex(key.as_str(), 600, draft.to_string()).await?;
        redis.set_ex(index.as_str(), 600, key.as_str()).await?;
        // A delayed retry for the committed subscription cannot take the draft.
        assert_no_webhook(callback(&runtime, &inbox, &delivery_id).await?);
        assert_eq!(
            redis.get::<_, String>(key.as_str()).await?,
            Some(draft.to_string())
        );
        assert_no_webhook(
            callback(
                &runtime,
                &inbox,
                &wegent_database_migrations::test_support::uuid(),
            )
            .await?,
        );
        let Json(document): Json<Value> = mysql
            .fetch_one("SELECT json FROM kinds WHERE id=?", (SUBSCRIPTION,))
            .await?;
        assert_eq!(
            document["_internal"]["notification_channel_binding_revision"],
            5
        );
        assert!(redis.get::<_, String>(key.as_str()).await?.is_none());
        redis
            .publish(
                "socketio",
                json!({"event":"fixture-barrier","room":format!("user:{USER}")}).to_string(),
            )
            .await?;
        let messages = tokio::time::timeout(Duration::from_secs(3), async {
            let mut messages = Vec::new();
            loop {
                let message = events
                    .next_message()
                    .await?
                    .context("Redis subscription closed")?;
                let event: Value = serde_json::from_slice(message.payload.as_ref())?;
                if event["room"] == format!("user:{USER}") {
                    if event["event"] == "fixture-barrier" {
                        return Ok::<_, anyhow::Error>(messages);
                    }
                    messages.push(event);
                }
            }
        })
        .await
        .context("waiting for DingTalk binding confirmations and Redis barrier")??;
        assert_eq!(messages.len(), 4, "{messages:?}");
        assert_eq!(messages[0]["event"], "subscription:group_info_received");
        assert_eq!(messages[1]["event"], "subscription:group_binding_updated");
        assert_eq!(messages[1]["data"][0]["group_bound"], true);
        assert_eq!(messages[1]["data"][0]["completed"], true);
        for message in &messages[..2] {
            let payload = &message["data"][0];
            assert_eq!(payload["subscription_id"], SUBSCRIPTION);
            assert_eq!(payload["session_id"], "current");
            assert_eq!(payload["channel_binding_revision"], 5);
            assert_eq!(payload["notification_level"], "default");
            assert_eq!(payload["notification_channel_ids"], json!([CHANNEL]));
            assert_eq!(
                payload["channel_binding_configs"][0]["group_conversation_id"],
                "fixture-group"
            );
        }
        assert_eq!(messages[2]["event"], "subscription:group_info_received");
        assert_eq!(messages[3]["event"], "subscription:group_binding_updated");
        for message in &messages[2..] {
            let payload = &message["data"][0];
            assert_eq!(payload["session_id"], "draft");
            assert!(payload.get("subscription_id").is_none());
            assert!(payload.get("channel_binding_revision").is_none());
        }
        exercise_http_binding(mysql, &redis, &runtime, &inbox).await?;
        exercise_deliveries_during_start(mysql, &redis, &runtime, &inbox).await?;
        Ok(())
    })
    .await;
    let [undo, lease] = wegent_subscriptions::pending_binding_start_keys(&index);
    redis
        .del_many([
            index,
            key,
            undo,
            lease,
            wegent_subscriptions::pending_binding_key(USER, NEXT_CHANNEL),
        ])
        .await?;
    result
}

async fn exercise_http_binding(
    mysql: &MysqlService,
    redis: &RedisService,
    runtime: &NativeDingTalkChat<DefaultStaffMapper>,
    inbox: &CardActionInbox,
) -> Result<()> {
    let http = BindingHttp::start(mysql, redis).await?;
    let draft_start = "/api/subscriptions/developer/binding/start";
    let draft_cancel = "/api/subscriptions/developer/binding/cancel";
    let start = format!("/api/subscriptions/{SUBSCRIPTION}/developer/binding/start");
    let cancel = format!("/api/subscriptions/{SUBSCRIPTION}/developer/binding/cancel");
    let request = json!({"channel_id":CHANNEL,"bind_private":false,"bind_group":true});

    let draft = http.post(draft_start, &request).await?;
    assert_eq!(draft["status"], "waiting");
    assert!(draft["subscription_id"].is_null());
    let cancelled = http
        .post(
            draft_cancel,
            &json!({
                "channel_id":CHANNEL,"session_id":draft["session_id"],
            }),
        )
        .await?;
    assert_eq!(cancelled["applied"], true);

    // The unscoped URL also accepts an existing subscription ID as a query parameter.
    let query_start = format!("{draft_start}?subscription_id={SUBSCRIPTION}");
    let (scoped, query) = tokio::join!(
        http.post(&start, &request),
        http.post(&query_start, &request)
    );
    let (scoped, query) = (scoped?, query?);
    assert_eq!(query["subscription_id"], SUBSCRIPTION);
    let revision = |value: &Value| value["channel_binding_revision"].as_i64().unwrap();
    let (earlier, later) = if revision(&scoped) < revision(&query) {
        (scoped, query)
    } else {
        (query, scoped)
    };
    assert_eq!(revision(&later), revision(&earlier) + 1);
    assert_ne!(earlier["session_id"], later["session_id"]);
    let stale = http
        .post(
            &cancel,
            &json!({
                "channel_id":CHANNEL,"session_id":earlier["session_id"],"clear_group_binding":true,
            }),
        )
        .await?;
    assert_eq!(stale["applied"], false);
    assert_eq!(
        stale["channel_binding_revision"],
        later["channel_binding_revision"]
    );

    let key = wegent_subscriptions::pending_binding_key(USER, CHANNEL);
    let index = wegent_subscriptions::pending_binding_index(USER);
    let pending = redis
        .get::<_, String>(key.as_str())
        .await?
        .context("HTTP start must publish the pending session")?;
    let pending: Value = serde_json::from_str(&pending)?;
    assert_eq!(pending["session_id"], later["session_id"]);
    assert_eq!(pending["subscription_id"], SUBSCRIPTION);
    assert_eq!(
        redis.get::<_, String>(index.as_str()).await?,
        Some(key.clone())
    );
    let cancelled = http
        .post(
            &cancel,
            &json!({
                "channel_id":CHANNEL,"session_id":later["session_id"],
            }),
        )
        .await?;
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(cancelled["applied"], true);
    assert!(redis.get::<_, String>(key.as_str()).await?.is_none());
    assert!(redis.get::<_, String>(index.as_str()).await?.is_none());

    let unbound_delivery = wegent_database_migrations::test_support::uuid();
    assert_no_webhook(callback(runtime, inbox, &unbound_delivery).await?);
    let mut subscriber = redis.subscribe("socketio").await?;
    let waiting = http.post(&start, &request).await?;
    let revision = waiting["channel_binding_revision"]
        .as_i64()
        .context("HTTP start did not return the binding revision")?;
    assert_eq!(waiting["status"], "waiting");
    assert_eq!(waiting["notification_level"], "default");
    assert_eq!(waiting["notification_channel_ids"], json!([CHANNEL]));
    let session = waiting["session_id"]
        .as_str()
        .context("HTTP start did not return a session")?;
    assert_no_webhook(callback(runtime, inbox, &unbound_delivery).await?);
    let Json(before): Json<Value> = mysql
        .fetch_one("SELECT json FROM kinds WHERE id=?", (SUBSCRIPTION,))
        .await?;
    assert_eq!(
        before["_internal"]["notification_channel_bindings"][CHANNEL.to_string()]["binding_session_id"],
        session
    );

    let pending_before = redis.get::<_, String>(key.as_str()).await?;
    assert!(pending_before.is_some());
    mysql
        .execute(
            "CREATE TRIGGER keep_subscription_binding BEFORE UPDATE ON kinds FOR EACH ROW \
             SET NEW.json=OLD.json, NEW.updated_at=OLD.updated_at",
            (),
        )
        .await?;
    let delivery_id = wegent_database_migrations::test_support::uuid();
    let suppressed = callback(runtime, inbox, &delivery_id).await?;
    mysql
        .execute("DROP TRIGGER keep_subscription_binding", ())
        .await?;
    assert_retry_binding(suppressed);
    let Json(unchanged): Json<Value> = mysql
        .fetch_one("SELECT json FROM kinds WHERE id=?", (SUBSCRIPTION,))
        .await?;
    assert_eq!(unchanged, before);
    assert_eq!(redis.get::<_, String>(key.as_str()).await?, pending_before);
    assert_eq!(
        redis.get::<_, String>(index.as_str()).await?,
        Some(key.clone())
    );
    redis
        .publish(
            "socketio",
            r#"{"event":"fixture-unpersisted-binding-barrier"}"#,
        )
        .await?;
    let message = tokio::time::timeout(Duration::from_secs(3), subscriber.next_message())
        .await
        .context("waiting for the unpersisted binding notification barrier")??
        .context("Redis subscription closed")?;
    let event: Value = serde_json::from_slice(message.payload.as_ref())?;
    assert_eq!(event["event"], "fixture-unpersisted-binding-barrier");

    let outcome = callback(runtime, inbox, &delivery_id).await?;
    assert_no_webhook(outcome);
    let Json(after): Json<Value> = mysql
        .fetch_one("SELECT json FROM kinds WHERE id=?", (SUBSCRIPTION,))
        .await?;
    let binding = &after["_internal"]["notification_channel_bindings"][CHANNEL.to_string()];
    assert_eq!(binding["group_conversation_id"], "fixture-group");
    assert_eq!(binding["bind_group"], true);
    assert!(binding.get("binding_session_id").is_none());
    assert_eq!(
        after["_internal"]["notification_channel_binding_revision"],
        revision + 1
    );
    assert!(redis.get::<_, String>(key.as_str()).await?.is_none());
    assert!(redis.get::<_, String>(index.as_str()).await?.is_none());

    tokio::time::timeout(Duration::from_secs(3), async {
        for name in [
            "subscription:group_info_received",
            "subscription:group_binding_updated",
        ] {
            let message = subscriber
                .next_message()
                .await?
                .context("Redis subscription closed")?;
            let event: Value = serde_json::from_slice(message.payload.as_ref())?;
            assert_eq!(event["event"], name);
            assert_eq!(event["room"], format!("user:{USER}"));
            let payload = &event["data"][0];
            assert_eq!(payload["subscription_id"], SUBSCRIPTION);
            assert_eq!(payload["session_id"], session);
            assert_eq!(payload["channel_binding_revision"], revision + 1);
            assert_eq!(
                payload["channel_binding_configs"][0]["group_conversation_id"],
                "fixture-group"
            );
        }
        Ok::<_, anyhow::Error>(())
    })
    .await
    .context("waiting for HTTP-started binding notifications")??;
    Ok(())
}

async fn exercise_deliveries_during_start(
    mysql: &MysqlService,
    redis: &RedisService,
    runtime: &NativeDingTalkChat<DefaultStaffMapper>,
    inbox: &CardActionInbox,
) -> Result<()> {
    mysql
        .execute(
            "INSERT INTO kinds SELECT ?, user_id, kind, 'next-channel', namespace, json, is_active, created_at, updated_at FROM kinds WHERE id=?",
            (NEXT_CHANNEL, CHANNEL),
        )
        .await?;
    mysql.execute(
        "INSERT INTO kinds VALUES (?,?,'Subscription','next-subscription','default','{}',1,NOW(),NOW())",
        (NEXT_SUBSCRIPTION, USER),
    ).await?;
    let http = BindingHttp::start(mysql, redis).await?;
    let next_runtime = NativeDingTalkChat::new(
        NEXT_CHANNEL,
        crate::app_test_support::app(mysql.clone()),
        mysql.clone(),
        redis.clone(),
        DefaultStaffMapper,
        brz_http::Client::builder().build()?,
        "http://127.0.0.1:1".into(),
    );
    let next_inbox = CardActionInbox::new(redis.clone(), NEXT_CHANNEL);
    let index = wegent_subscriptions::pending_binding_index(USER);
    let [undo, lease] = wegent_subscriptions::pending_binding_start_keys(&index);
    let old_key = wegent_subscriptions::pending_binding_key(USER, CHANNEL);
    let id = wegent_database_migrations::test_support::uuid;
    let mut events = redis.subscribe("socketio").await?;
    for (next_channel, rollback) in [(CHANNEL, false), (CHANNEL, true), (NEXT_CHANNEL, false)] {
        let request =
            |channel| json!({"channel_id":channel,"bind_private":false,"bind_group":true});
        let start =
            |subscription| format!("/api/subscriptions/{subscription}/developer/binding/start");
        let previous = http.post(&start(SUBSCRIPTION), &request(CHANNEL)).await?;
        let previous_session = previous["session_id"]
            .as_str()
            .context("missing old session")?;
        let previous_raw = redis
            .get::<_, String>(&old_key)
            .await?
            .context("missing old pending payload")?;
        let next_key = wegent_subscriptions::pending_binding_key(USER, next_channel);
        let saved_raw = redis.get::<_, String>(&next_key).await?.unwrap_or_default();
        // Recreate the published START state while holding finalization open.
        // The commit cases use the real HTTP mutation. The rollback case
        // publishes the candidate in Redis only, as after a failed DB commit.
        let next_session = if rollback {
            let session = id();
            let pending = json!({
                "user_id":USER, "channel_id":next_channel, "subscription_id":NEXT_SUBSCRIPTION,
                "session_id":session, "bind_group":true, "bind_private":false,
            });
            redis.set_ex(&next_key, 600, pending.to_string()).await?;
            session
        } else {
            http.post(&start(NEXT_SUBSCRIPTION), &request(next_channel))
                .await?["session_id"]
                .as_str()
                .context("missing candidate session")?
                .to_owned()
        };
        redis
            .set_ex(
                &undo,
                600,
                json!([[old_key, -1], [saved_raw, -1], false, next_session,]).to_string(),
            )
            .await?;
        redis.set_ex(&lease, 60, next_session.as_str()).await?;

        let old_delivery = id();
        let replay_old = || callback_for_group(runtime, inbox, CHANNEL, &old_delivery, "old-group");
        assert_retry_binding(replay_old().await?);
        let old_marker = format!("subscription:binding:delivery:{USER}:{CHANNEL}:{old_delivery}");
        assert_eq!(
            redis.get::<_, String>(&old_marker).await?.as_deref(),
            Some(previous_session)
        );
        let next_delivery = id();
        let (target, target_inbox) = if next_channel == CHANNEL {
            (runtime, inbox)
        } else {
            (&next_runtime, &next_inbox)
        };
        if next_channel != CHANNEL {
            assert_retry_binding(
                callback_for_group(
                    target,
                    target_inbox,
                    next_channel,
                    &next_delivery,
                    "old-group",
                )
                .await?,
            );
            let marker =
                format!("subscription:binding:delivery:{USER}:{next_channel}:{next_delivery}");
            assert_eq!(redis.get::<_, String>(marker).await?.as_deref(), Some(""));
        }

        if rollback {
            redis.set_ex(&old_key, 600, previous_raw.as_str()).await?;
        }
        redis.del_many([undo.as_str(), lease.as_str()]).await?;
        if rollback {
            assert_no_webhook(replay_old().await?);
            assert!(redis.get::<_, String>(&index).await?.is_none());
            assert_eq!(
                stored_group(mysql, SUBSCRIPTION, CHANNEL).await?,
                "old-group"
            );
            assert_binding_events(&mut events, SUBSCRIPTION, previous_session).await?;
            continue;
        }

        let pending = redis.get::<_, String>(&next_key).await?;
        assert_no_webhook(replay_old().await?);
        if next_channel != CHANNEL {
            assert_no_webhook(
                callback_for_group(
                    target,
                    target_inbox,
                    next_channel,
                    &next_delivery,
                    "old-group",
                )
                .await?,
            );
        }
        assert_eq!(redis.get::<_, String>(&next_key).await?, pending);
        assert_eq!(
            stored_group(mysql, NEXT_SUBSCRIPTION, next_channel).await?,
            Value::Null
        );

        assert_no_webhook(
            callback_for_group(target, target_inbox, next_channel, &id(), "new-group").await?,
        );
        assert_eq!(
            stored_group(mysql, NEXT_SUBSCRIPTION, next_channel).await?,
            "new-group"
        );
        assert!(redis.get::<_, String>(&index).await?.is_none());
        assert_binding_events(&mut events, NEXT_SUBSCRIPTION, &next_session).await?;
    }
    Ok(())
}

async fn stored_group(mysql: &MysqlService, subscription: i64, channel: i64) -> Result<Value> {
    let Json(document): Json<Value> = mysql
        .fetch_one("SELECT json FROM kinds WHERE id=?", (subscription,))
        .await?;
    Ok(document["_internal"]["notification_channel_bindings"][channel.to_string()]["group_conversation_id"].clone())
}

async fn assert_binding_events(
    events: &mut brz_redis::RedisSubscription,
    subscription: i64,
    session: &str,
) -> Result<()> {
    for name in [
        "subscription:group_info_received",
        "subscription:group_binding_updated",
    ] {
        let message = tokio::time::timeout(Duration::from_secs(3), events.next_message())
            .await
            .context("waiting for binding notification")??
            .context("Redis subscription closed")?;
        let event: Value = serde_json::from_slice(message.payload.as_ref())?;
        assert_eq!(event["event"], name);
        assert_eq!(event["data"][0]["subscription_id"], subscription);
        assert_eq!(event["data"][0]["session_id"], session);
    }
    Ok(())
}

struct BindingHttp {
    base: String,
    client: brz_http::Client,
    token: String,
    serving: tokio::task::JoinHandle<brz_http_server::Result<()>>,
}

impl BindingHttp {
    async fn start(mysql: &MysqlService, redis: &RedisService) -> Result<Self> {
        let app = crate::app_test_support::app(mysql.clone());
        let router = wegent_subscriptions::routes(std::sync::Arc::new(
            wegent_subscriptions::SubscriptionState {
                task_store: app.task_store.clone(),
                mysql: mysql.clone(),
                redis: Some(redis.clone()),
                socketio_redis: None,
                auth: app.auth.clone(),
                workspace_repository: app.workspace_repository.clone(),
            },
        ))?;
        let server = brz_http_server::Server::bind_with_authenticator(
            "127.0.0.1:0".parse()?,
            router,
            crate::auth::AppAuthenticator::new(app.authentication_services()),
        )
        .await?;
        let base = format!("http://{}", server.local_addr()?);
        let token = jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &json!({"sub":"fixture-user","exp":chrono::Utc::now().timestamp()+300}),
            &jsonwebtoken::EncodingKey::from_secret(app.auth.jwt_key.as_bytes()),
        )?;
        Ok(Self {
            base,
            token,
            client: brz_http::Client::builder()
                .timeout(Duration::from_secs(3))
                .build()?,
            serving: tokio::spawn(server.serve_until(std::future::pending())),
        })
    }

    async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        let response = self
            .client
            .post(format!("{}{path}", self.base))?
            .header("authorization", format!("Bearer {}", self.token))
            .json(body)
            .send()
            .await?;
        let status = response.status();
        let body: Value = response.json().await?;
        assert_eq!(status, http::StatusCode::OK, "{path}: {body}");
        Ok(body)
    }
}

impl Drop for BindingHttp {
    fn drop(&mut self) {
        self.serving.abort();
    }
}

async fn callback(
    runtime: &NativeDingTalkChat<DefaultStaffMapper>,
    inbox: &CardActionInbox,
    id: &str,
) -> Result<CallbackOutcome> {
    callback_for_group(runtime, inbox, CHANNEL, id, "fixture-group").await
}

async fn callback_for_group(
    runtime: &NativeDingTalkChat<DefaultStaffMapper>,
    inbox: &CardActionInbox,
    channel: i64,
    id: &str,
    group: &str,
) -> Result<CallbackOutcome> {
    let data = json!({
        "msgId": id, "msgtype":"text", "text":{"content":""},
        "senderId":"fixture-sender", "conversationType":"2",
        "conversationId":group, "conversationTitle":"Binding fixture",
    });
    let frame = json!({
        "type":"CALLBACK", "headers":{"messageId":id,"topic":"/v1.0/im/bot/messages/get"},
        "data": data.to_string(),
    });
    let event = StreamEvent::from_test_frame(channel, frame.to_string().as_bytes())?;
    Ok(runtime.handle_callback(channel, inbox, event).await)
}

fn assert_no_webhook(outcome: CallbackOutcome) {
    // An empty message reaches chat handling after binding. Without a webhook
    // the empty-message reply fails locally instead of using an external bot.
    assert_ack(outcome, 500, "DingTalk chat could not be accepted");
}

fn assert_retry_binding(outcome: CallbackOutcome) {
    assert_ack(
        outcome,
        503,
        "DingTalk subscription confirmation temporarily unavailable",
    );
}

fn assert_ack(outcome: CallbackOutcome, code: u16, response: &str) {
    let CallbackOutcome::Acknowledge(ack) = outcome else {
        panic!("expected DingTalk callback acknowledgment");
    };
    assert_eq!(ack.code, code);
    assert_eq!(ack.response, response);
}

async fn seed(mysql: &MysqlService) -> Result<()> {
    mysql.execute("CREATE TABLE users (id BIGINT PRIMARY KEY, user_name VARCHAR(64), is_active BOOLEAN, preferences VARCHAR(4096) NOT NULL, updated_at DATETIME, password_hash VARCHAR(64) NOT NULL DEFAULT '', email VARCHAR(64), git_info JSON, `role` VARCHAR(16) NOT NULL DEFAULT 'user', auth_source VARCHAR(16) NOT NULL DEFAULT 'local', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)", ()).await?;
    mysql.execute("CREATE TABLE kinds (id INT PRIMARY KEY, user_id INT, kind VARCHAR(32), name VARCHAR(64), namespace VARCHAR(32), json JSON, is_active TINYINT, created_at DATETIME, updated_at DATETIME)", ()).await?;
    mysql.execute("CREATE TABLE subscription_follows (id INT, subscription_id INT, follower_user_id INT, follow_type VARCHAR(32), invited_by_user_id INT, invitation_status VARCHAR(32), invited_at DATETIME, responded_at DATETIME, created_at DATETIME, updated_at DATETIME, config TEXT)", ()).await?;
    mysql
        .execute(
            "INSERT INTO users (id,user_name,is_active,preferences,updated_at) VALUES (?,'fixture-user',true,'{}',NOW())",
            (USER,),
        )
        .await?;
    wegent_identity::sensitive_data::use_test_key();
    let secret = wegent_identity::sensitive_data::encrypt_sensitive_data("fixture-secret")
        .expect("encrypt disposable fixture credential");
    let messager = json!({"spec":{"channelType":"dingtalk","config":{
        "client_id":"fixture-client", "client_secret":secret, "use_ai_card":false,
        "user_mapping_mode":"select_user", "user_mapping_config":{"target_user_id":USER},
    }}});
    let subscription = json!({"_internal":{
        "notification_channel_binding_revision":4,
        "notification_channel_bindings":{(CHANNEL.to_string()):{
            "bind_private":true,"bind_group":false,"binding_session_id":"current",
        }},
    }});
    mysql
        .execute(
            "INSERT INTO kinds VALUES (?,0,'Messager','fixture-channel','default',?,1,NOW(),NOW())",
            (CHANNEL, Json(messager)),
        )
        .await?;
    mysql.execute("INSERT INTO kinds VALUES (?,?,'Subscription','fixture-subscription','default',?,1,NOW(),NOW())", (SUBSCRIPTION, USER, Json(subscription))).await?;
    mysql.execute(
        "INSERT INTO subscription_follows (id,subscription_id,follower_user_id,config) VALUES (1,?,?,?)",
        (SUBSCRIPTION, USER, json!({"notification_level":"default","notification_channel_ids":[CHANNEL]}).to_string()),
    ).await?;
    Ok(())
}
