// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Protocol integration with real receipt recovery and disposable MySQL and Redis.

use super::*;
use brz_mysql::Json;

const CHANNEL: i64 = 920_622;

#[tokio::test]
#[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS and WEGENT_TEST_REDIS_ADDRESS"]
async fn model_rejection_settles_the_turn_and_removes_the_recovery_index() -> Result<()> {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    anyhow::ensure!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await?;
    crate::migrations::mysql_tests::isolated(async |mysql| {
        crate::migrations::upgrade(mysql).await?;
        seed(mysql).await?;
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

async fn seed(mysql: &MysqlService) -> Result<()> {
    mysql.execute("INSERT INTO users (id,user_name,password_hash,email,is_active,role,auth_source,preferences,git_info,created_at,updated_at) VALUES (611,'receipt-owner','unused','',1,'user','password','{}','{}',NOW(),NOW())",()).await?;
    wegent_identity::sensitive_data::use_test_key();
    let secret = wegent_identity::sensitive_data::encrypt_sensitive_data("fixture-secret")
        .expect("encrypt disposable fixture credential");
    for (id, owner, kind, name, spec) in [
        (
            CHANNEL,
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
