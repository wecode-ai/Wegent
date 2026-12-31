// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Protocol integration with real receipt recovery and disposable MySQL and Redis.

use super::*;
use brz_mysql::Json;
use brz_redis::Redis;

const CHANNEL: i64 = 920_622;

async fn stage_receipt(redis: &RedisService, key: &str, prior: i64, receipt: i64) -> Result<()> {
    let state = json!({
        "generation":"before-recovery",
        "previous_task_id":prior.to_string(),
        "delivery_id":receipt.to_string(),
    });
    redis
        .set_ex(format!("{key}:state"), 600, state.to_string())
        .await?;
    Ok(())
}

async fn assert_published(redis: &RedisService, key: &str) -> Result<()> {
    let raw: String = redis
        .get(format!("{key}:state"))
        .await?
        .context("missing state")?;
    let state: serde_json::Value = serde_json::from_str(&raw)?;
    let generation = state["generation"].as_str().context("missing generation")?;
    assert!(!generation.is_empty() && generation != "before-recovery");
    assert_eq!(state, json!({"generation":generation}));
    Ok(())
}

// The Redis inbox outlives the isolated MySQL schema. Keep the randomized
// channel and subsequent auto-increment IDs within the signed INTEGER range.
fn channel_for(conversation: &str) -> Result<i64> {
    Ok(1_000_000 + i64::from_str_radix(&conversation[..7], 16)?)
}

#[tokio::test]
#[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS and WEGENT_TEST_REDIS_ADDRESS"]
async fn group_and_private_turns_after_new_resolve_the_team_owners_shell() -> Result<()> {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    anyhow::ensure!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await?;
    for (chat, owner) in [("2", 0_i64), ("1", 611)] {
        let conversation = wegent_database_migrations::test_support::uuid();
        let channel = channel_for(&conversation)?;
        let key = format!("channel:conv_task:dingtalk:{conversation}:611");
        crate::migrations::mysql_tests::isolated(async |mysql| {
            crate::migrations::upgrade(mysql).await?;
            seed(mysql, channel).await?;
            mysql.execute("UPDATE users SET preferences=JSON_OBJECT('default_execution_target','cloud') WHERE id=611", ()).await?;
            mysql.execute("UPDATE kinds SET user_id=? WHERE id IN (7102,7103,7104)", (owner,)).await?;
            mysql.execute("UPDATE kinds SET json=JSON_OBJECT('spec',JSON_OBJECT('runtime','ClaudeCode')) WHERE id=7104", ()).await?;
            if owner == 0 {
                // A caller-owned Shell must not shadow the public Team's Shell.
                mysql.execute("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at)
                    VALUES (611,'Shell','receipt-shell','default',JSON_OBJECT('spec',JSON_OBJECT('shellType','Unsupported')),1,NOW(),NOW())", ()).await?;
            }
            mysql.execute(
                "UPDATE kinds SET json=JSON_SET(json,'$.spec.defaultTeamId',7102,
                 '$.spec.config.user_mapping_mode','select_user',
                 '$.spec.config.user_mapping_config',JSON_OBJECT('target_user_id',611)) WHERE id=?",
                (channel,),
            ).await?;
            let runtime = NativeDingTalkChat::new(
                channel, crate::app_test_support::app(mysql.clone()).dingtalk_resources(), mysql.clone(),
                redis.clone(), StaffMapper::default(), brz_http::Client::builder().build()?,
                "http://127.0.0.1:1".into(),
            );
            let inbox = CardActionInbox::new(redis.clone(), channel);
            let callback = async |content: &str| -> Result<CallbackOutcome> {
                let id = format!("{conversation}-{content}");
                let data = json!({
                    "msgId":id,"msgtype":"text","text":{"content":content},
                    "senderId":"fixture-sender","senderStaffId":"fixture-staff",
                    "conversationType":chat,"conversationId":conversation,"isInAtList":chat=="2",
                });
                let frame = json!({
                    "type":"CALLBACK","headers":{"messageId":id,"topic":"/v1.0/im/bot/messages/get"},
                    "data":data.to_string(),
                });
                let event = StreamEvent::from_test_frame(channel, frame.to_string().as_bytes())?;
                Ok(runtime.handle_callback(channel, &inbox, event).await)
            };
            redis.set_ex(key.as_str(), 600, "8101").await?;
            stage_receipt(&redis, &key, 8101, 999).await?;
            // No external webhook: /new clears the mapping before attempting its reply.
            assert!(matches!(callback("/new").await?, CallbackOutcome::Acknowledge(ack) if ack.code == 500));
            assert_eq!(redis.get::<_, i64>(key.as_str()).await?, None);
            assert_published(&redis, &key).await?;
            let CallbackOutcome::DeliveryEnqueued { id, response } = callback("hello").await? else {
                anyhow::bail!("expected an accepted turn for conversation type {chat}");
            };
            assert_eq!(response.code, 200);
            let task: i64 = redis.get(key.as_str()).await?.context("new task mapping")?;
            let store::IndexedDelivery::Ready(delivery) = store::indexed(mysql, channel, id).await? else {
                anyhow::bail!("missing durable delivery");
            };
            let plan = delivery.plan;
            assert_eq!((plan.user_id, plan.team_id, plan.task_id), (611, 7102, task));
            assert!(plan.new_session && plan.task_mode && plan.device_id.is_none());
            assert!(matches!(callback("hello").await?,
                CallbackOutcome::Acknowledge(ack) if ack.code == 200 && ack.response == "OK (duplicate)"));
            assert_user_turns(mysql, task, &["hello"]).await?;
            // Receipt recovery must reach model resolution with the same Shell.
            let receipts = inbox.outstanding().await?;
            assert_eq!(receipts.len(), 1);
            assert_eq!(native_delivery_id(&receipts[0])?, Some(id));
            runtime.run_card_action(channel, &inbox, &receipts[0]).await?;
            assert_state(mysql, id, task, "failed", "FAILED").await?;
            // A pending receipt must win over a stale primary in either chat mode.
            redis.set_ex(key.as_str(), 600, "8101").await?;
            stage_receipt(&redis, &key, 8101, id).await?;
            assert!(matches!(callback("recover").await?, CallbackOutcome::DeliveryEnqueued { response, .. } if response.code == 200));
            assert_eq!(redis.get::<_, i64>(key.as_str()).await?, Some(task));
            assert_published(&redis, &key).await?;
            assert!(matches!(callback("recover").await?, CallbackOutcome::Acknowledge(ack) if ack.code == 200 && ack.response == "OK (duplicate)"));
            let receipts = inbox.outstanding().await?;
            assert_eq!(receipts.len(), 1);
            runtime.run_card_action(channel, &inbox, &receipts[0]).await?;
            // An invalid alias must not silently become Chat. Explicit shellType wins.
            let invalid = if owner == 0 {
                json!({"runtime":"Unsupported"})
            } else {
                json!({"shellType":"Unsupported","runtime":"ClaudeCode"})
            };
            mysql.execute("UPDATE kinds SET json=? WHERE id=7104", (Json(json!({"spec":invalid})),)).await?;
            // The configuration reply also has no external webhook.
            assert!(matches!(callback("blocked").await?, CallbackOutcome::Acknowledge(ack) if ack.code == 500));
            assert_user_turns(mysql, task, &["hello", "recover"]).await?;
            assert!(inbox.outstanding().await?.is_empty());
            Ok(())
        }).await?;
        redis.del(key.as_str()).await?;
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS and WEGENT_TEST_REDIS_ADDRESS"]
async fn group_callback_replaces_an_unavailable_conversation_task() -> Result<()> {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    anyhow::ensure!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await?;
    let group = wegent_database_migrations::test_support::uuid();
    let group_channel = channel_for(&group)?;
    let cache_key = format!("channel:conv_task:dingtalk:{group}:611");
    let result = crate::migrations::mysql_tests::isolated(async |mysql| {
        crate::migrations::upgrade(mysql).await?;
        seed(mysql, group_channel).await?;
        mysql.execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.spec.defaultTeamId',7102, \
             '$.spec.config.user_mapping_mode','select_user', \
             '$.spec.config.user_mapping_config',JSON_OBJECT('target_user_id',611)) WHERE id=?",
            (group_channel,),
        ).await?;
        let runtime = NativeDingTalkChat::new(
            group_channel, crate::app_test_support::app(mysql.clone()).dingtalk_resources(), mysql.clone(),
            redis.clone(), StaffMapper::default(), brz_http::Client::builder().build()?,
            "http://127.0.0.1:1".into(),
        );
        let inbox = CardActionInbox::new(redis.clone(), group_channel);
        let stale_task = 8101_i64;
        mysql.execute(
            "INSERT INTO tasks (id,user_id,kind,name,namespace,json,is_active,created_at,updated_at,project_id,is_group_chat) VALUES
             (?,611,'Task','deleted-conversation','default','{}',0,NOW(),NOW(),0,0),
             (8102,612,'Task','foreign-conversation','default','{}',1,NOW(),NOW(),0,0)",
            (stale_task,),
        ).await?;
        redis.set_ex(cache_key.as_str(), 600, stale_task.to_string()).await?;

        let first = format!("{group}-first");
        let callback = async |id: &str, content: &str| -> Result<CallbackOutcome> {
            let data = json!({
                "msgId":id,"msgtype":"text","text":{"content":content},
                "senderId":"fixture-sender","conversationType":"2",
                "conversationId":group,"isInAtList":true,
            });
            let frame = json!({
                "type":"CALLBACK","headers":{"messageId":id,"topic":"/v1.0/im/bot/messages/get"},
                "data":data.to_string(),
            });
            let event = StreamEvent::from_test_frame(group_channel, frame.to_string().as_bytes())?;
            Ok(runtime.handle_callback(group_channel, &inbox, event).await)
        };

        mysql.execute("RENAME TABLE tasks TO unavailable_tasks", ()).await?;
        let unavailable = callback(&first, "first message").await?;
        mysql.execute("RENAME TABLE unavailable_tasks TO tasks", ()).await?;
        assert!(matches!(unavailable, CallbackOutcome::Acknowledge(ack) if ack.code == 500));
        assert_eq!(redis.get::<_, i64>(cache_key.as_str()).await?, Some(stale_task));

        let lease_key = format!("{cache_key}:recovery-lease");
        redis.set_ex(lease_key.as_str(), 60, "other-callback").await?;
        let contended = callback(&first, "first message").await;
        redis.del(lease_key.as_str()).await?;
        assert!(matches!(contended?, CallbackOutcome::Acknowledge(ack) if ack.code == 500));
        assert_eq!(redis.get::<_, i64>(cache_key.as_str()).await?, Some(stale_task));

        // A pre-commit index left by a rollback cannot authorize a continuation.
        stage_receipt(&redis, &cache_key, stale_task, 999).await?;
        let CallbackOutcome::DeliveryEnqueued { id, response } = callback(&first, "first message").await? else {
            anyhow::bail!("the message that found the deleted task must be enqueued");
        };
        assert_eq!(response.code, 200);
        let task: i64 = redis.get(cache_key.as_str()).await?.context("replacement task mapping")?;
        assert_ne!(task, stale_task);
        assert_published(&redis, &cache_key).await?;
        assert!(matches!(callback(&first, "first message").await?,
            CallbackOutcome::Acknowledge(ack) if ack.code == 200 && ack.response == "OK (duplicate)"));
        assert_user_turns(mysql, task, &["first message"]).await?;

        // Complete the first durable delivery using the same missing-model path
        // covered by the receipt recovery test, then continue the replacement.
        let receipts = inbox.outstanding().await?;
        assert_eq!(receipts.len(), 1);
        assert_eq!(native_delivery_id(&receipts[0])?, Some(id));
        runtime.run_card_action(group_channel, &inbox, &receipts[0]).await?;
        assert!(inbox.outstanding().await?.is_empty());
        // Recreate a committed receipt whose post-commit mapping write was lost.
        redis.set_ex(cache_key.as_str(), 600, stale_task.to_string()).await?;
        stage_receipt(&redis, &cache_key, stale_task, id).await?;
        let next = format!("{group}-next");
        assert!(matches!(callback(&next, "continued message").await?,
            CallbackOutcome::DeliveryEnqueued { response, .. } if response.code == 200));
        assert_eq!(redis.get::<_, i64>(cache_key.as_str()).await?, Some(task));
        assert_user_turns(mysql, task, &["first message", "continued message"]).await?;
        assert_published(&redis, &cache_key).await?;
        let receipts = inbox.outstanding().await?;
        assert_eq!(receipts.len(), 1);
        runtime.run_card_action(group_channel, &inbox, &receipts[0]).await?;
        // The expired primary cannot supply the old ID after a failed publication.
        // Only the conversation-scoped address and the settled receipt remain.
        stage_receipt(&redis, &cache_key, stale_task, id).await?;
        redis.del(cache_key.as_str()).await?;
        let expired = format!("{group}-expired");
        assert!(matches!(callback(&expired, "after expiry").await?,
            CallbackOutcome::DeliveryEnqueued { response, .. } if response.code == 200));
        assert_eq!(redis.get::<_, i64>(cache_key.as_str()).await?, Some(task));
        assert_published(&redis, &cache_key).await?;
        assert_user_turns(mysql, task, &["first message", "continued message", "after expiry"]).await?;
        assert!(matches!(callback(&expired, "after expiry").await?,
            CallbackOutcome::Acknowledge(ack) if ack.code == 200 && ack.response == "OK (duplicate)"));
        let receipts = inbox.outstanding().await?;
        assert_eq!(receipts.len(), 1);
        runtime.run_card_action(group_channel, &inbox, &receipts[0]).await?;
        let normal = format!("{group}-normal");
        // A receipt left behind for a different primary must not hijack this task.
        stage_receipt(&redis, &cache_key, stale_task, 999).await?;
        assert!(matches!(callback(&normal, "normal continuation").await?,
            CallbackOutcome::DeliveryEnqueued { response, .. } if response.code == 200));
        assert_published(&redis, &cache_key).await?;
        assert_user_turns(mysql, task, &["first message", "continued message", "after expiry", "normal continuation"]).await?;

        redis.set_ex(cache_key.as_str(), 600, "8102").await?;
        let foreign = format!("{group}-foreign");
        assert!(matches!(callback(&foreign, "isolated message").await?,
            CallbackOutcome::DeliveryEnqueued { response, .. } if response.code == 200));
        let isolated: i64 = redis.get(cache_key.as_str()).await?.context("owned task mapping")?;
        assert_ne!(isolated, 8102);
        assert_ne!(isolated, task);
        assert_user_turns(mysql, isolated, &["isolated message"]).await?;
        assert_user_turns(mysql, stale_task, &[]).await?;
        assert_user_turns(mysql, 8102, &[]).await?;
        let (owner,): (i64,) = mysql.fetch_one("SELECT user_id FROM tasks WHERE id=?", (isolated,)).await?;
        assert_eq!(owner, 611);
        Ok(())
    }).await;
    redis.del(cache_key.as_str()).await?;
    result
}

async fn assert_user_turns(mysql: &MysqlService, task: i64, expected: &[&str]) -> Result<()> {
    let turns: Vec<(String,)> = mysql
        .fetch_all(
            "SELECT prompt FROM subtasks WHERE task_id=? AND role='USER' ORDER BY message_id",
            (task,),
        )
        .await?;
    let prompts = turns
        .iter()
        .map(|(prompt,)| prompt.as_str())
        .collect::<Vec<_>>();
    assert_eq!(prompts, expected);
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS and WEGENT_TEST_REDIS_ADDRESS"]
async fn model_rejection_settles_the_turn_and_removes_the_recovery_index() -> Result<()> {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    anyhow::ensure!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await?;
    crate::migrations::mysql_tests::isolated(async |mysql| {
        crate::migrations::upgrade(mysql).await?;
        seed(mysql, CHANNEL).await?;
        let runtime = NativeDingTalkChat::new(
            CHANNEL, crate::app_test_support::app(mysql.clone()).dingtalk_resources(), mysql.clone(),
            redis.clone(), StaffMapper::default(), brz_http::Client::builder().build()?,
            "http://127.0.0.1:1".into(),
        );
        let inbox = CardActionInbox::new(redis.clone(), CHANNEL);
        for (task, missing_reference) in [(7101, false), (7201, true)] {
            let id = stage(mysql, task, missing_reference).await?;
            inbox.index_native_delivery(id).await?;
            let receipts = inbox.outstanding().await?;
            assert_eq!(receipts.len(), 1);
            let recover = async || runtime.run_card_action(CHANNEL, &inbox, &receipts[0]).await;
            if !missing_reference {
                mysql.execute("RENAME TABLE users TO unavailable_users", ()).await?;
                assert!(recover().await.is_err());
                assert_eq!(inbox.outstanding().await?, receipts);
                assert_state(mysql, id, task, "pending", "PENDING").await?;
                mysql.execute("RENAME TABLE unavailable_users TO users", ()).await?;
                mysql.execute("CREATE TRIGGER interrupt_settlement BEFORE UPDATE ON subtasks FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture settlement failure'", ()).await?;
                let error = recover().await.unwrap_err();
                assert!(format!("{error:#}").contains("fixture settlement failure"), "{error:#}");
                assert_eq!(inbox.outstanding().await?, receipts);
                assert_state(mysql, id, task, "model_not_found", "PENDING").await?;
                mysql.execute("DROP TRIGGER interrupt_settlement", ()).await?;
                // Resumption must skip request preparation entirely.
                mysql.execute("RENAME TABLE users TO unavailable_users", ()).await?;
            }
            recover().await?;
            assert_state(mysql, id, task, "failed", "FAILED").await?;
            assert!(inbox.outstanding().await?.is_empty());
            if !missing_reference {
                mysql.execute("RENAME TABLE unavailable_users TO users", ()).await?;
            }
        }
        Ok(())
    }).await
}

async fn assert_state(
    mysql: &MysqlService,
    id: i64,
    task: i64,
    phase: &str,
    status: &str,
) -> Result<()> {
    type Snapshot = (
        Json<serde_json::Value>,
        bool,
        Json<serde_json::Value>,
        String,
    );
    let (delivery, active, parent, assistant): Snapshot = mysql
        .fetch_one(
            "SELECT k.json, k.is_active, t.json, s.status FROM kinds k \
         JOIN tasks t ON t.id=? JOIN subtasks s ON s.task_id=t.id AND s.role='ASSISTANT' \
         WHERE k.id=?",
            (task, id),
        )
        .await?;
    assert_eq!(delivery.0["phase"], phase);
    assert_eq!(active, phase != "failed");
    assert_eq!(parent.0["status"]["status"], status);
    assert_eq!(assistant, status);
    Ok(())
}

async fn seed(mysql: &MysqlService, channel: i64) -> Result<()> {
    mysql.execute("INSERT INTO users (id,user_name,password_hash,email,is_active,role,auth_source,preferences,git_info,created_at,updated_at) VALUES (611,'receipt-owner','unused','',1,'user','password','{}','{}',NOW(),NOW())",()).await?;
    wegent_identity::sensitive_data::use_test_key();
    let secret = wegent_identity::sensitive_data::encrypt_sensitive_data("fixture-secret")
        .expect("encrypt disposable fixture credential");
    for (id, owner, kind, name, spec) in [
        (
            channel,
            0,
            "Messager",
            "receipt-channel",
            json!({"channelType":"dingtalk","config":{
                "client_id":"fixture-client","client_secret":secret,"use_ai_card":false
            }}),
        ),
        (
            7102,
            611,
            "Team",
            "receipt-team",
            json!({"members":[{"botRef":{"name":"receipt-bot","namespace":"default"}}]}),
        ),
        (
            7103,
            611,
            "Bot",
            "receipt-bot",
            json!({"shellRef":{"name":"receipt-shell","namespace":"default"},"modelRef":{"name":"missing-model","namespace":"default"}}),
        ),
        (
            7104,
            611,
            "Shell",
            "receipt-shell",
            json!({"shellType":"Chat"}),
        ),
    ] {
        mysql.execute("INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (?,?,?,?,'default',?,1,NOW(),NOW())",
            (id,owner,kind,name,Json(json!({"spec":spec})))).await?;
    }
    Ok(())
}

async fn stage(mysql: &MysqlService, task: i64, missing_reference: bool) -> Result<i64> {
    if missing_reference {
        mysql
            .execute(
                "UPDATE kinds SET json=JSON_REMOVE(json,'$.spec.modelRef') WHERE id=7103",
                (),
            )
            .await?;
    }
    mysql.execute("INSERT INTO tasks (id,user_id,kind,name,namespace,json,is_active,created_at,updated_at,project_id,is_group_chat) VALUES (?,611,'Task',?,'default',?,1,NOW(),NOW(),0,0)",
        (task,format!("receipt-{task}"),Json(json!({"status":{"status":"PENDING"},"spec":{}})))).await?;
    for (message, role, status) in [(1, "USER", "COMPLETED"), (2, "ASSISTANT", "PENDING")] {
        mysql.execute("INSERT INTO subtasks (id,user_id,task_id,team_id,title,bot_ids,`role`,executor_namespace,executor_name,executor_deleted_at,message_id,status,progress,created_at,updated_at,completed_at,sender_type,sender_user_id,reply_to_subtask_id,parent_id,prompt) VALUES (?,611,?,7102,'','[7103]',?,'default','',0,?,?,0,NOW(),NOW(),NOW(),'TEAM',611,0,?,'fixture')",
            (task+message,task,role,message,status,message-1)).await?;
    }
    let document = json!({"phase":"pending","delivered":null,"plan":{
        "channel_id":CHANNEL,"client_id":"fixture-client","user_id":611,
        "task_id":task,"assistant_id":task+2,"user_subtask_id":task+1,
        "team_id":7102,"bot_ids":[7103],"new_session":true,"request_id":format!("fixture-{task}"),
        "card":{"channel_id":CHANNEL,"user_id":611,
        "address":{"conversationType":"1","senderStaffId":"offline-staff"},
        "out_track_id":"01234567890123456789012345678901","config":null}
    }});
    let inserted=mysql.execute("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (0,'DingTalkDelivery',?,'internal',?,1,NOW(),NOW())",
        (format!("fixture-{task}"),Json(document))).await?;
    Ok(i64::try_from(inserted.last_insert_id)?)
}
