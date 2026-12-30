// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::channel::{Channel, callback_info};
use crate::dingtalk_card::{CardAccessToken, CardCredentials};
use crate::dingtalk_card_inbox::CardActionInbox;

#[test]
fn custom_card_wire_matches_source_group_private_and_hosted_addresses() {
    let config = TemplateCardConfig::parse(json!({
        "template_id": "  ticket-config  ",
        "content_key": "answer",
        "follow_up_status_key": "status",
        "initial_data": {"answer": "overridden", "status": "overridden", (AUTO_LAYOUT): "operator-layout"}
    })).unwrap();
    let track = "wegent-chat-test";
    assert_eq!(
        config.create_body(track),
        json!({
            "cardTemplateId":"ticket-config", "outTrackId":track,
            "cardData":{"cardParamMap":{"sys_full_json_obj":"operator-layout","answer":"","status":"idle","flowStatus":"1"}},
            "callbackType":"STREAM", "imGroupOpenSpaceModel":{"supportForward":false},
            "imRobotOpenSpaceModel":{"supportForward":false}
        })
    );
    let group = json!({
        "conversationType":"2", "conversationId":"group-5", "senderStaffId":"different",
        "hostingContext":{"userId":"host-id"}
    });
    assert_eq!(
        delivery_body(&group, "robot-code", track).unwrap(),
        json!({
            "outTrackId":track, "userIdType":1, "openSpaceId":"dtv1.card//IM_GROUP.group-5",
            "imGroupOpenDeliverModel":{"robotCode":"robot-code", "extension":{"hostingRepliedContext":"{\"userId\": \"host-id\"}"}}
        })
    );
    let private =
        json!({"conversationType":"1", "conversationId":"private", "senderStaffId":"staff"});
    assert_eq!(
        delivery_body(&private, "robot-code", track).unwrap(),
        json!({
            "outTrackId":track, "userIdType":1, "openSpaceId":"dtv1.card//IM_ROBOT.staff",
            "imRobotOpenDeliverModel":{"spaceType":"IM_ROBOT"}
        })
    );
    assert!(delivery_body(&json!({"conversationType":"2"}), "robot", track).is_err());
    assert!(
        TemplateCardConfig::parse(json!({"template_id":"template","content_key":"flowStatus"}))
            .is_err()
    );

    let response = json!({"result": [
        {"success":true, "spaceType":"IM_GROUP", "spaceId":"group-5", "carrierId":"match"},
        {"success":false, "spaceType":"IM_GROUP", "spaceId":"group-5", "carrierId":"failed"},
        {"success":true, "spaceType":"IM_GROUP", "spaceId":"foreign", "carrierId":"foreign"}
    ]});
    assert_eq!(
        successful_carriers(&response, &group),
        BTreeSet::from(["match".to_owned()])
    );
}

#[tokio::test]
#[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
async fn registers_delivered_card_for_existing_callback_and_binding_readers() -> Result<()> {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    assert!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await?;
    let config = TemplateCardConfig::parse(json!({"template_id":"offline-template"}))?;
    let address = json!({
        "senderStaffId":"offline-staff", "senderCorpId":"offline-corp",
        "conversationId":"offline-group", "conversationType":"2",
        "msgId":"published-message", "sessionWebhook":"excluded", "text":{"content":"excluded"}
    });
    let mut delivered = DeliveredTemplateCard {
        channel_id: 19,
        user_id: 42,
        address: reply_address(&address),
        out_track_id: TemplateCardConfig::new_track_id(),
        config: Some(config),
        carriers: BTreeSet::from(["matched-carrier".to_owned()]),
    };
    let (task, assistant) = (1234, 9_007_199_254_740_993);
    delivered.register(&redis, task, assistant).await?;
    delivered.register(&redis, task, assistant).await?;
    let callback = callback_info(&redis, Channel::DingTalk, &task.to_string())
        .await
        .unwrap();
    assert_eq!(callback["card_instance_id"], delivered.out_track_id);
    assert_eq!(callback["card_subtask_id"], assistant);
    assert_eq!(
        callback["incoming_message_data"]["msgId"],
        "published-message"
    );
    assert!(
        callback["incoming_message_data"]
            .get("sessionWebhook")
            .is_none()
    );
    assert!(callback["incoming_message_data"].get("text").is_none());
    let inbox = CardActionInbox::new(redis.clone(), delivered.channel_id);
    let binding = inbox.load_binding(delivered.out_track_id()).await?.unwrap();
    assert_eq!(binding.subtask_id, assistant);
    assert!(!binding.ready);
    let digest = Sha256::digest(br#"["offline-group", "matched-carrier"]"#);
    let quote: String = redis
        .get(format!("dingtalk:card_quote:19:{digest:x}"))
        .await?
        .unwrap();
    assert_eq!(
        serde_json::from_str::<String>(&quote)?,
        delivered.out_track_id
    );

    delivered.out_track_id = TemplateCardConfig::new_track_id();
    assert!(
        delivered
            .register(&redis, task, assistant + 1)
            .await
            .is_err()
    );
    assert!(
        inbox
            .load_binding(delivered.out_track_id())
            .await?
            .is_none()
    );

    // A runtime response has no backend subtask id and must retain the
    // original, server-side address when the recipient continues this card.
    delivered.carriers.clear();
    let runtime_task = json!({"deviceId":"desktop","localTaskId":"assistant"});
    let runtime_key = format!("runtime:desktop:assistant:{}", delivered.out_track_id());
    delivered
        .register_runtime(
            &redis,
            &runtime_key,
            runtime_task.as_object().unwrap().clone(),
        )
        .await?;
    let binding = inbox.load_binding(delivered.out_track_id()).await?.unwrap();
    assert!(matches!(binding.task_id, CardTaskId::Runtime(ref id) if id == &runtime_key));
    assert_eq!(binding.subtask_id, 0);
    assert_eq!(binding.runtime_task.as_ref(), runtime_task.as_object());
    let callback = callback_info(&redis, Channel::DingTalk, &runtime_key)
        .await
        .unwrap();
    assert_eq!(callback["card_instance_id"], delivered.out_track_id());
    assert_eq!(callback["card_subtask_id"], 0);
    Ok(())
}

#[tokio::test]
async fn authenticated_template_delivery_uses_the_production_http_path_order() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as MysqlValue};

    use crate::dingtalk_chatbot::{ChatbotMessage, ChatbotUserMapper, resolve_existing_account};
    use crate::dingtalk_gateway::CallbackTopic;
    use crate::dingtalk_socket::StreamEvent;

    struct AccountMapper;
    impl ChatbotUserMapper for AccountMapper {
        async fn map_staff(
            &self,
            _: &ChatbotMessage,
        ) -> Result<Option<crate::dingtalk_card_identity::MappedStaff>> {
            panic!("active configured account resolves ahead of the mapper");
        }
    }

    struct CardAuth;
    impl CardAuthorization for CardAuth {
        async fn active_credentials(&self, channel: i64) -> Result<CardCredentials, String> {
            assert_eq!(channel, 89);
            Ok(CardCredentials {
                client_id: "offline-robot".into(),
                client_secret: "offline-secret".into(),
            })
        }

        async fn exchange_token(
            &self,
            _: &brz_http::Client,
            _: &CardCredentials,
        ) -> Result<CardAccessToken, String> {
            Ok(CardAccessToken {
                token: "offline-access".into(),
                expires_in: 900,
            })
        }
    }

    let mysql = MysqlRows::start(|sql| {
        if sql.contains("FROM kinds") {
            vec![("json", MysqlValue::Text(json!({
                "spec":{"config":{"user_mapping_mode":"select_user","user_mapping_config":{"target_user_id":42}}}
            }).to_string()))]
        } else {
            assert!(sql.contains("FROM users WHERE id=? AND is_active=true"));
            vec![("id", MysqlValue::I64(42)),("user_name",MysqlValue::Text("offline-user".into()))]
        }
    }).await;
    let source = StreamEvent::for_test(
        89,
        CallbackTopic::ChatbotMessage,
        json!({
            "msgtype":"text", "text":{"content":"question"}, "senderStaffId":"staff",
            "conversationType":"2", "conversationId":"offline-group"
        }),
    );
    let message = resolve_existing_account(
        &mysql.mysql,
        &AccountMapper,
        ChatbotMessage::decode(source, 89)?,
    )
    .await?
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let endpoint = format!("http://{}", listener.local_addr()?);
    let track = TemplateCardConfig::new_track_id();
    let config = TemplateCardConfig::parse(json!({"template_id":"offline-template"}))?;
    let expected_create = config.create_body(&track);
    let expected_delivery =
        delivery_body(message.message().callback_data(), "offline-robot", &track)?;
    let task = tokio::spawn(async move {
        for (path, expected) in [
            ("instances", expected_create),
            ("instances/deliver", expected_delivery),
        ] {
            let mut socket = BufReader::new(listener.accept().await?.0);
            let mut line = String::new();
            socket.read_line(&mut line).await?;
            assert_eq!(line, format!("POST /v1.0/card/{path} HTTP/1.1\r\n"));
            let mut length = 0;
            let mut token = false;
            loop {
                line.clear();
                anyhow::ensure!(socket.read_line(&mut line).await? > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(value) = line.strip_prefix("content-length:") {
                    length = value.trim().parse()?;
                }
                token |= line == "x-acs-dingtalk-access-token: offline-access\r\n";
            }
            assert!(token);
            let mut body = vec![0; length];
            socket.read_exact(&mut body).await?;
            assert_eq!(serde_json::from_slice::<Value>(&body)?, expected);
            let response = json!({
                "success":true,"result":[{"success":true,"spaceType":"IM_GROUP","spaceId":"offline-group","carrierId":"accepted"}]
            }).to_string();
            socket.write_all(format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{response}", response.len()
            ).as_bytes()).await?;
        }
        Ok::<(), anyhow::Error>(())
    });
    let client = brz_http::Client::builder()
        .configure(|builder| builder.no_proxy())
        .build()?;
    let mut card = DingTalkCardTransport::new(CardAuth, Some(client));
    card.api_base = Some(endpoint);
    let delivered = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        card.deliver_template_card(&message, config, &track),
    )
    .await??;
    assert_eq!(delivered.out_track_id(), track);
    assert_eq!(delivered.carriers, BTreeSet::from(["accepted".into()]));
    task.await??;
    Ok(())
}

#[tokio::test]
#[ignore = "requires explicit disposable WEGENT_TEST_REDIS_ADDRESS"]
async fn text_only_turn_claims_one_reply_and_never_opens_a_card() -> Result<()> {
    use crate::dingtalk_card::{CardRef, CardStream};
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct Text(AtomicUsize);
    impl CardStream for Text {
        async fn update(&self, _: &CardRef<'_>, _: &str) -> Result<(), String> {
            panic!("unexpected card update")
        }
        async fn fail(&self, _: &CardRef<'_>, _: &str) -> Result<(), String> {
            panic!("unexpected card failure")
        }
        async fn finish(&self, _: &CardRef<'_>, _: &str) -> Result<(), String> {
            panic!("unexpected card finish")
        }
        async fn send_text(&self, id: i64, address: &Value, body: &str) -> Result<(), String> {
            assert_eq!(id, 19);
            assert_eq!(address["senderStaffId"], "staff");
            assert!(address.get("sessionWebhook").is_none());
            assert_eq!(body, "answer");
            self.0.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
    }
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    assert!(address.ip().is_loopback());
    let redis = RedisService::single(address.to_string()).await?;
    let key = TemplateCardConfig::new_track_id();
    let delivery = TemplateCardDelivery {
        channel_id: 19,
        user_id: 42,
        config: None,
        out_track_id: TemplateCardConfig::new_track_id(),
        address: reply_address(
            &json!({"conversationType":"1","senderStaffId":"staff","sessionWebhook":"excluded"}),
        ),
    };
    delivery.register_text(&redis, &key, 77).await?;
    let info = callback_info(&redis, Channel::DingTalk, &key)
        .await
        .unwrap();
    let transport = Text(AtomicUsize::new(0));
    for first in [true, false] {
        let sent = crate::dingtalk_stream::finish(
            &redis,
            &transport,
            &key,
            &info,
            "COMPLETED",
            Some(&json!({"value":"answer"})),
            None,
        )
        .await;
        assert_eq!(sent, first);
    }
    assert_eq!(transport.0.load(Ordering::Relaxed), 1);
    assert!(
        callback_info(&redis, Channel::DingTalk, &key)
            .await
            .is_none()
    );
    Ok(())
}
