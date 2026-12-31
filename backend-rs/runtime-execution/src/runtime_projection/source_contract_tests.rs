//! Shared live projection contracts.
use super::*;

#[test]
fn a_process_completion_clears_the_stream_and_never_supplies_a_notification_preview() {
    for data in [
        json!({"value":"private","valueOrigin":"process_fallback"}),
        json!({"value":"private","valueOrigin":"empty"}),
        json!({"value":"preview","result":{"value":"private","value_origin":"process_fallback"}}),
        json!({"phase":"commentary","text":"private"}),
        json!({"response":{"output":[
            {"type":"message","role":"assistant","phase":"commentary",
             "content":[{"type":"output_text","text":"private"}]}
        ]}}),
    ] {
        let payload = json!({"data":data,"text":"aggregate preview"});
        assert_eq!(final_text(&payload).as_deref(), Some(""));
        assert_eq!(
            lifecycle::notification_text("completed", &runtime_identity(payload).for_issue())
                .as_deref(),
            Some("")
        );
    }
}

#[test]
fn a_mixed_response_projects_only_the_answer_even_with_a_flattened_preview() {
    let payload = json!({"data":{"output_text":"private answer","response":{"output":[
        {"type":"message","role":"assistant","phase":"commentary",
         "content":[{"type":"output_text","text":"private "}]},
        {"type":"message","role":"assistant","phase":"final_answer",
         "content":[{"type":"output_text","channel":"analysis","text":"hidden"},
                    {"type":"output_text","text":"answer"}]}
    ]}}});
    assert_eq!(final_text(&payload).as_deref(), Some("answer"));
}

#[tokio::test]
async fn explicitly_private_chunks_cannot_update_a_streaming_issue() {
    let mut tx = RecordingTransaction::default();
    let payload = json!({"data":{"phase":"commentary","delta":"progress","text":"preview"}});
    for event_name in ["response.output_text.delta", "response.output_text.done"] {
        let identity = RuntimeIdentity {
            event_name,
            runtime_task_id: "task".into(),
            payload: &payload,
        };
        let projected = project_runtime_event(
            &mut tx,
            &crate::TestActivities,
            ChatLookup::Deferred(7, "device", None),
            &identity.for_issue(),
            false,
            &mut Vec::new(),
        )
        .await
        .unwrap();
        assert!(projected.is_none());
        assert!(tx.queries().is_empty());
    }
}

#[test]
fn live_projection_keeps_an_opaque_source_for_viewer_authorized_history_reads() {
    let message = completed_message(
        json!({"private_prompt":"private input","kind":"task_ai_subagent"}),
        "completed",
        "trigger",
        "project",
        "issue",
    );
    for view in [
        projected_view(&message),
        projected_delta_view(&message, "private output"),
    ] {
        let shared = crate::project_chat_message::shared_message_payload(&view);
        assert_eq!(shared["traceState"], "restricted");
        let trace = shared["traceRef"]
            .as_str()
            .expect("persisted source reference");
        assert_eq!(trace.len(), 64);
        assert!(!trace.contains(&message.runtime_task_id));
        assert!(shared["runtimeAddress"].is_null());
        assert_eq!(shared["content"], "");
        assert!(shared["metadata"].get("private_prompt").is_none());
        assert_eq!(shared["traceRef"], message.view()["traceRef"]);
    }
    let mut unavailable = message.clone();
    unavailable.runtime_device_id.clear();
    assert!(projected_view(&unavailable)["traceRef"].is_null());
    assert_eq!(
        projected_view(&unavailable)["traceState"],
        "history-unavailable"
    );
    unavailable.runtime_device_id = "another-device".into();
    assert_ne!(
        projected_view(&unavailable)["traceRef"],
        projected_view(&message)["traceRef"]
    );
}
