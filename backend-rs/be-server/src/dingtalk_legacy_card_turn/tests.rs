// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn card_event_identity_uses_the_source_shape() {
    let record = serde_json::from_value::<CardActionRecord>(json!({
        "binding": {"channel_id": 11, "user_id": 12, "task_id": 13, "subtask_id": 14,
                    "incoming_data": {}, "config": {}, "ready": true},
        "track_id": "card", "event_id": "AbC", "text": "message", "image_urls": [],
        "actor_staff_id": "employee", "state": "running"
    }))
    .unwrap();
    assert_eq!(
        card_user_result(&record),
        json!({"source": {
            "source": "im", "channel_type": "dingtalk", "channel_label": "钉钉",
            "channel_id": 11, "message_id": "AbC"
        }})
    );
}

#[test]
fn card_turn_ids_continue_the_inherited_or_local_suffix() {
    let task = json!({"spec": {"fork": {"sourceTaskId": 82, "afterMessageId": 12}}});
    let ids = message_ids(&task, Some(4)).unwrap();
    assert_eq!((ids.next_message_id, ids.parent_id), (13, 12));
    assert_eq!(message_ids(&task, Some(20)).unwrap().next_message_id, 21);
    assert!(message_ids(&task, Some(i64::MAX)).is_err());
}
