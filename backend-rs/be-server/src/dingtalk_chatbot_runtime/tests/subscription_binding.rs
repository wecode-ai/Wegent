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
        Ok(())
    })
    .await;
    redis.del_many([index, key]).await?;
    result
}

async fn callback(
    runtime: &NativeDingTalkChat<DefaultStaffMapper>,
    inbox: &CardActionInbox,
    id: &str,
) -> Result<CallbackOutcome> {
    let data = json!({
        "msgId": id, "msgtype":"text", "text":{"content":""},
        "senderId":"fixture-sender", "conversationType":"2",
        "conversationId":"fixture-group", "conversationTitle":"Binding fixture",
    });
    let frame = json!({
        "type":"CALLBACK", "headers":{"messageId":id,"topic":"/v1.0/im/bot/messages/get"},
        "data": data.to_string(),
    });
    let event = StreamEvent::from_test_frame(CHANNEL, frame.to_string().as_bytes())?;
    Ok(runtime.handle_callback(CHANNEL, inbox, event).await)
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
    mysql.execute("CREATE TABLE users (id BIGINT PRIMARY KEY, user_name VARCHAR(64), is_active BOOLEAN, preferences VARCHAR(4096) NOT NULL, updated_at DATETIME)", ()).await?;
    mysql.execute("CREATE TABLE kinds (id INT PRIMARY KEY, user_id INT, kind VARCHAR(32), name VARCHAR(64), namespace VARCHAR(32), json JSON, is_active TINYINT, created_at DATETIME, updated_at DATETIME)", ()).await?;
    mysql.execute("CREATE TABLE subscription_follows (id INT, subscription_id INT, follower_user_id INT, follow_type VARCHAR(32), invited_by_user_id INT, invitation_status VARCHAR(32), invited_at DATETIME, responded_at DATETIME, created_at DATETIME, updated_at DATETIME, config TEXT)", ()).await?;
    mysql
        .execute(
            "INSERT INTO users VALUES (?,'fixture-user',true,'{}',NOW())",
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
