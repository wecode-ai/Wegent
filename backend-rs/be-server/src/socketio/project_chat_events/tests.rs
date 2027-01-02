// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::socketio::project_chat_messages::MessageRow;

#[test]
fn payload_aliases_normalize_the_public_shape() {
    let normalized = payload(&json!({
        "projectId": "p",
        "clientMessageId": "c",
        "taskId": "t",
        "afterSequence": 4
    }));
    assert_eq!(normalized.get("project_id"), Some(&json!("p")));
    assert_eq!(normalized.get("client_message_id"), Some(&json!("c")));
    assert_eq!(normalized.get("task_id"), Some(&json!("t")));
    assert_eq!(normalized.get("after_sequence"), Some(&json!(4)));
}

#[test]
fn exact_message_reads_do_not_target_subscription_rooms() {
    for task_id in [None, Some("issue")] {
        let mut data = json!({"projectId": "project", "taskId": task_id});
        let history = SubscribeRequest::parse(&payload(&data)).unwrap();
        assert_eq!(
            history.subscription_room(),
            Some(project_chat_room("project", task_id))
        );

        data["messageId"] = json!("message");
        let exact = SubscribeRequest::parse(&payload(&data)).unwrap();
        assert_eq!(exact.subscription_room(), None);
        data["messageIds"] = json!(["old", "older"]);
        assert!(SubscribeRequest::parse(&payload(&data)).is_err());
        data["messageId"] = Value::Null;
        let batch = SubscribeRequest::parse(&payload(&data)).unwrap();
        assert_eq!(batch.subscription_room(), None);
        assert_eq!(batch.message_ids.unwrap(), ["old", "older"]);
        for invalid in [
            json!([]),
            json!([""]),
            json!([1]),
            json!(vec!["x"; LIMIT_MAX as usize + 1]),
        ] {
            data["messageIds"] = invalid;
            assert!(SubscribeRequest::parse(&payload(&data)).is_err());
        }
    }
}

#[test]
fn the_view_renders_empty_columns_as_null() {
    let row = MessageRow {
        id: 1345,
        message_id: "m".into(),
        client_message_id: String::new(),
        project_id: "1562781927862537980".into(),
        task_id: String::new(),
        sender_type: "user".into(),
        sender_id: "157".into(),
        sender_name: "sifang".into(),
        message_type: "text".into(),
        content: "hi".into(),
        metadata: None,
        trigger_message_id: String::new(),
        reply_to_message_id: String::new(),
        thread_root_message_id: String::new(),
        agent_id: String::new(),
        runtime_device_id: String::new(),
        runtime_task_id: String::new(),
        status: "completed".into(),
        created_at: chrono::NaiveDate::from_ymd_opt(2026, 11, 9)
            .unwrap()
            .and_hms_opt(13, 13, 8)
            .unwrap(),
        updated_at: chrono::NaiveDate::from_ymd_opt(2026, 11, 9)
            .unwrap()
            .and_hms_opt(13, 13, 8)
            .unwrap(),
    };
    let view = super::super::project_chat_messages::message_view(&row);
    assert_eq!(view["clientMessageId"], Value::Null);
    assert_eq!(view["taskId"], Value::Null);
    assert_eq!(view["createdAt"], json!("2026-11-09T05:13:08+00:00"));
    assert_eq!(view["metadata"], json!({}));
}

#[test]
fn activity_keys_match_the_source_sha256() {
    let key = runtime_activity_key("d", "t", "m").expect("identity");
    assert_eq!(key.len(), 64);
    assert!(key.chars().all(|c| c.is_ascii_hexdigit()));
    assert!(runtime_activity_key("", "t", "m").is_none());
}
