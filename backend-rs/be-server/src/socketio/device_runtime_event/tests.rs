// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn the_live_channel_hashes_the_python_identity() {
    assert_eq!(
        live_channel(
            3246,
            "d30dc060-a1e9-40d6-bbfe-9cecf790f04d",
            "runtime-958444342"
        ),
        "wework-api:live:316423e8c73ddf248bbecdc44406d17004a081eb8a299c299a5453636fb9a656"
    );
}

#[test]
fn the_relay_room_is_user_addressed() {
    assert_eq!(runtime_user_room(3246), "wework-runtime:user:3246");
    assert_eq!(
        project_chat_room("project-1", Some("issue-1")),
        "wework-project-chat:task:project-1:issue-1"
    );
    assert_eq!(
        project_chat_room("project-1", None),
        "wework-project-chat:project:project-1"
    );
}

#[test]
fn the_envelope_injects_the_logical_device_identity() {
    let data = json!({
        "event": "response.block.created",
        "payload": {"taskId": "runtime-1", "data": {"kind": "text"}},
        "type": "event"
    });
    let envelope = working_envelope(data.as_object().unwrap().clone(), "logical-7");
    let nested = envelope.get("payload").unwrap().as_object().unwrap();
    assert_eq!(nested.get("deviceId").unwrap(), "logical-7");
    assert_eq!(nested.get("device_id").unwrap(), "logical-7");
    assert_eq!(nested.get("taskId").unwrap(), "runtime-1");
    assert_eq!(envelope.get("type").unwrap(), "event");
}

#[test]
fn a_missing_nested_payload_becomes_the_device_identity() {
    let data = json!({"event": "x"});
    let envelope = working_envelope(data.as_object().unwrap().clone(), "logical-7");
    assert_eq!(
        envelope.get("payload").unwrap(),
        &json!({"deviceId": "logical-7", "device_id": "logical-7"})
    );
}

#[test]
fn consent_markers_stay_private_and_app_readers_get_the_record_route() {
    let data = json!({
        "event": "response.output_text.delta",
        "appRemoteTaskAccessEnabled": true,
        "payload": {"taskId": "task-1", "deviceId": "reported-id"}
    });
    let persisted = working_envelope(data.as_object().unwrap().clone(), "logical-id");
    let relayed = working_envelope(persisted.as_object().unwrap().clone(), "app-record-72");
    assert!(relayed.get("appRemoteTaskAccessEnabled").is_none());
    assert_eq!(persisted["payload"]["deviceId"], "logical-id");
    assert_eq!(relayed["payload"]["deviceId"], "app-record-72");
    assert_eq!(relayed["payload"]["device_id"], "app-record-72");
    assert_eq!(relayed["payload"]["taskId"], "task-1");
}

#[test]
fn the_identity_prefers_the_camel_case_task_id() {
    let envelope = json!({
        "event": "response.block.created",
        "payload": {"taskId": "runtime-1", "localTaskId": "runtime-2"}
    });
    let identity = RuntimeIdentity::parse(&envelope).expect("identity");
    assert_eq!(identity.runtime_task_id, "runtime-1");
    assert_eq!(identity.event_name, "response.block.created");
}

#[test]
fn a_zero_task_id_falls_back_to_the_nested_value() {
    let payload = json!({"taskId": 0, "data": {"taskId": "fallback"}});
    let selected = truthy_task_id(payload.get("taskId")).or_else(|| {
        payload
            .get("data")
            .and_then(|data| data.get("taskId"))
            .and_then(|value| truthy_task_id(Some(value)))
    });
    assert_eq!(selected.as_deref(), Some("fallback"));
}

#[test]
fn a_falsy_task_id_without_fallback_publishes_nothing() {
    assert_eq!(truthy_task_id(Some(&json!(0))), None);
    assert_eq!(truthy_task_id(Some(&json!(0.0))), None);
    assert_eq!(truthy_task_id(Some(&json!(false))), None);
    assert_eq!(truthy_task_id(Some(&json!(""))), None);
    assert_eq!(truthy_task_id(Some(&Value::Null)), None);
    assert_eq!(truthy_task_id(None), None);
}

#[test]
fn a_string_task_id_is_published_unchanged() {
    assert_eq!(
        truthy_task_id(Some(&json!("runtime-1"))),
        Some("runtime-1".into())
    );
    assert_eq!(truthy_task_id(Some(&json!(7))), Some("7".into()));
}

#[test]
fn terminal_event_names_match_the_source_set() {
    assert!(TERMINAL_EVENT_TYPES.contains(&"response.completed"));
    assert!(!TERMINAL_EVENT_TYPES.contains(&"response.block.created"));
    assert!(!TERMINAL_EVENT_TYPES.contains(&"thread/tokenUsage/updated"));
}

fn plan(value: Value) -> Option<NotificationPlan> {
    notification_plan(273, "device-a", value.as_object().expect("payload object"))
}

#[test]
fn memory_review_is_silent_with_event_context_or_an_existing_task_snapshot() {
    for (value, silent) in [
        (
            json!({"conversationContext": "stand_in_memory_review"}),
            true,
        ),
        (
            json!({"data": {"task": {"runtimeHandle": {"origin": {
                "type": "stand_in_schedule", "memoryReview": true
            }}}}}),
            true,
        ),
        (
            json!({"data": {"task": {"runtimeHandle": {"origin": {"type": "stand_in_schedule"}}}}}),
            false,
        ),
    ] {
        assert_eq!(
            is_stand_in_memory_review(value.as_object().unwrap()),
            silent
        );
    }
}

#[test]
fn an_im_sourced_event_is_never_notified() {
    let outcome = plan(json!({
        "taskId": "runtime-1",
        "event_type": "response.completed",
        "source": {"source": "im"},
        "data": {"value": "done"},
    }));
    assert!(outcome.is_none());
}

#[test]
fn a_notification_requires_a_task_and_a_terminal_type() {
    assert!(
        plan(json!({
            "event_type": "response.completed",
            "data": {"value": "done"},
        }))
        .is_none()
    );
    assert!(
        plan(json!({
            "taskId": "   ",
            "event_type": "response.completed",
            "data": {"value": "done"},
        }))
        .is_none()
    );
    assert!(
        plan(json!({
            "taskId": "runtime-1",
            "event_type": "response.block.created",
            "data": {"value": "done"},
        }))
        .is_none()
    );
    assert!(
        plan(json!({
            "taskId": "runtime-1",
            "event_type": "",
            "data": {"value": "done"},
        }))
        .is_none()
    );
}

#[test]
fn a_completed_reply_becomes_a_notification_plan() {
    let outcome = plan(json!({
        "taskId": "  runtime-1  ",
        "event_type": "response.completed",
        "data": {"value": "done", "valueOrigin": "final"},
    }))
    .expect("plan");
    assert_eq!(outcome.local_task_id, "runtime-1");
    assert_eq!(outcome.event_type, "response.completed");
    assert_eq!(outcome.status, "COMPLETED");
    assert_eq!(outcome.content, "done");
}

#[test]
fn an_empty_completed_reply_is_skipped() {
    // `data.value` present but empty: the source's `COMPLETED` reply with
    // no content and no waiting marker returns before any IM settings read.
    assert!(
        plan(json!({
            "taskId": "runtime-1",
            "event_type": "response.completed",
            "data": {"value": ""},
        }))
        .is_none()
    );
    // No `data.value` and no parsable response object.
    assert!(
        plan(json!({
            "taskId": "runtime-1",
            "event_type": "response.completed",
            "data": {},
        }))
        .is_none()
    );
}

#[test]
fn a_completed_reply_without_value_reads_the_response_output() {
    let outcome = plan(json!({
        "taskId": "runtime-1",
        "event_type": "response.completed",
        "data": {"response": {"output": [{"content": [
            {"type": "output_text", "text": "hel"},
            {"type": "reasoning", "text": "ignored"},
            {"text": "lo"},
        ]}]}},
    }))
    .expect("plan");
    assert_eq!(outcome.status, "COMPLETED");
    assert_eq!(outcome.content, "hello");
}

#[test]
fn an_empty_reply_waiting_for_user_input_is_notified() {
    let direct = plan(json!({
        "taskId": "runtime-1",
        "event_type": "response.completed",
        "data": {"value": "", "silent_exit_reason": "waiting_for_user_input"},
    }))
    .expect("plan");
    assert_eq!(direct.status, "COMPLETED");
    assert_eq!(direct.content, "");

    let nested = plan(json!({
        "taskId": "runtime-1",
        "event_type": "response.completed",
        "data": {"response": {"silent_exit_reason": "waiting_for_user_input"}},
    }))
    .expect("plan");
    assert_eq!(nested.status, "COMPLETED");
    assert_eq!(nested.content, "");
}

#[test]
fn an_error_event_uses_the_message_as_content() {
    let outcome = plan(json!({
        "taskId": "runtime-1",
        "event_type": "error",
        "data": {"message": "boom"},
    }))
    .expect("plan");
    assert_eq!(outcome.status, "FAILED");
    assert_eq!(outcome.content, "boom");

    let defaulted = plan(json!({
        "taskId": "runtime-1",
        "event_type": "error",
        "data": {},
    }))
    .expect("plan");
    assert_eq!(defaulted.content, "Unknown error");
}

#[test]
fn failed_and_incomplete_events_use_the_error_message() {
    let failed = plan(json!({
        "taskId": "runtime-1",
        "event_type": "response.failed",
        "data": {"error": {"message": "bad"}},
    }))
    .expect("plan");
    assert_eq!(failed.status, "FAILED");
    assert_eq!(failed.content, "bad");

    let incomplete = plan(json!({
        "taskId": "runtime-1",
        "event_type": "response.incomplete",
        "data": {"response": {"error": {"message": "cut"}}},
    }))
    .expect("plan");
    assert_eq!(incomplete.status, "CANCELLED");
    assert_eq!(incomplete.content, "cut");
}
