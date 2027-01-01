// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::json;
use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as MysqlValue};

use crate::dingtalk_card_identity::MappedStaff;

use super::*;

const CHANNEL: i64 = 19;

struct Directory;

impl ChatbotUserMapper for Directory {
    async fn map_staff(&self, message: &ChatbotMessage) -> Result<Option<MappedStaff>> {
        assert_eq!(message.sender_staff_id(), Some("staff-7"));
        assert_eq!(message.sender_corp_id(), Some("corp"));
        Ok(Some(MappedStaff {
            user_name: "employee".to_owned(),
            email: Some("employee@example.test".to_owned()),
        }))
    }
}

#[tokio::test]
async fn binds_chatbot_identity_to_active_channel_account_and_legacy_source() {
    let mysql = MysqlRows::start(|sql| {
        if sql.contains("FROM kinds") {
            assert!(sql.contains("kind='Messager' AND user_id=0 AND is_active=true"));
            vec![(
                "json",
                MysqlValue::Text(
                    json!({"spec":{"config":{"user_mapping_mode":"email"}}}).to_string(),
                ),
            )]
        } else {
            assert_eq!(
                sql,
                "SELECT id,user_name FROM users WHERE email=? AND is_active=true AND auth_source <> 'bot' LIMIT 1"
            );
            vec![
                ("id", MysqlValue::I64(42)),
                ("user_name", MysqlValue::Text("employee".to_owned())),
            ]
        }
    })
    .await;

    let data = json!({
        "msgtype": "text",
        "msgId": "message-id",
        "senderId": "dingtalk-sender",
        "senderStaffId": "staff-7",
        "senderCorpId": "corp",
        "conversationType": "2",
        "conversationId": "conversation",
        "text": {"content": format!("  {}多  ", "钉".repeat(30))},
        "user_id": 9001,
        "channel_id": 9002,
        "task_id": 9003
    });
    let message = decode(CallbackTopic::ChatbotMessage, CHANNEL, data).unwrap();
    assert_eq!(message.stream_message_id(), "offline-stream-event");
    assert_eq!(message.message_id().as_deref(), Some("message-id"));
    assert_eq!(message.channel_id(), CHANNEL);
    assert!(message.is_group());

    let resolved = resolve_existing_account(&mysql.mysql, &Directory, message)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(resolved.user_name(), "employee");
    let turn = resolved.legacy_text().unwrap();
    assert_eq!(turn.user_id, 42);
    assert_eq!(turn.text, format!("{}多", "钉".repeat(30)));
    assert_eq!(turn.title, format!("dingtalk: {}...", "钉".repeat(30)));
    assert_eq!(
        turn.user_result,
        json!({
            "source": {"source": "im", "channel_type": "dingtalk", "channel_label": "钉钉"}
        })
    );
}

#[test]
fn rejects_wrong_route_and_preserves_source_quote_and_media_for_routing() {
    let text = json!({
        "msgtype": "text",
        "originalProcessQueryKey": "  process-key  ",
        "text": {"content": "  /STATUS@bot  ", "isReplyMsg": true,
                 "repliedMsg": {"msgType": "file", "msgId": "quoted", "content": {"downloadCode": "file-code"}}}
    });
    assert!(decode(CallbackTopic::ChatbotMessage, 20, text.clone()).is_err());
    assert!(decode(CallbackTopic::CardAction, CHANNEL, text.clone()).is_err());

    let message = decode(CallbackTopic::ChatbotMessage, CHANNEL, text).unwrap();
    assert_eq!(
        message.reply_to_message_id().as_deref(),
        Some("process-key")
    );
    assert_eq!(
        message.file_content(),
        Some(&json!({"downloadCode":"file-code"}))
    );
    assert!(!message.eligible_for_legacy_text());

    let rich = decode(CallbackTopic::ChatbotMessage, CHANNEL, json!({
        "msgtype": "richText",
        "content": {"richText": [{"text": "first"}, {"downloadCode": "image-code"}, {"text": "second"}]}
    })).unwrap();
    assert_eq!(rich.text(), "first second");
    assert_eq!(rich.image_download_codes(), ["image-code"]);
    assert!(!rich.eligible_for_legacy_text());
}

#[tokio::test]
async fn rejects_callbacks_for_a_messager_disabled_after_connect() {
    let mysql = MysqlRows::start(|sql| {
        assert!(
            sql.contains("FROM kinds"),
            "disabled callback attempted an account lookup"
        );
        vec![(
            "json",
            MysqlValue::Text(json!({"spec":{"isEnabled":false}}).to_string()),
        )]
    })
    .await;
    let message = decode(
        CallbackTopic::ChatbotMessage,
        CHANNEL,
        json!({"senderStaffId":"staff-7","senderCorpId":"corp","msgtype":"text","text":{"content":"hello"}}),
    )
    .unwrap();
    assert!(
        resolve_existing_account(&mysql.mysql, &Directory, message)
            .await
            .is_err()
    );
}

fn decode(topic: CallbackTopic, expected_channel: i64, data: Value) -> Result<ChatbotMessage> {
    ChatbotMessage::decode(
        StreamEvent::for_test(CHANNEL, topic, data),
        expected_channel,
    )
}
