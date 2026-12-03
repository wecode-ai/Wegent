//! Only a provider-confirmed terminal update counts as one outgoing IM message.
use crate::task_runtime::{stand_in_telemetry::MessageDirection, LocalTaskStore};
use serde_json::{json, Value};

pub(super) fn requested(event: &Value) -> bool {
    let payload = &event["payload"];
    let im = |source: &Value| source["stand_in"] == true && source["source"] == "im";
    matches!(
        payload["event_type"].as_str(),
        Some("response.completed" | "response.failed" | "response.incomplete" | "error")
    ) && (im(&payload["source"])
        || payload["standInGuidanceSources"]
            .as_object()
            .is_some_and(|sources| sources.values().any(im)))
}

pub(super) fn record(response: &Value) {
    let Some(ack) = super::super::client::ack_payload(response) else {
        return;
    };
    let (Some(user), Some(receipts)) = (
        ack["userId"].as_i64(),
        ack["standInMessagesSent"].as_array(),
    ) else {
        return;
    };
    let result = LocalTaskStore::from_env().and_then(|store| {
        for receipt in receipts {
            if let (Some(channel @ ("dingtalk" | "telegram" | "weibo")), Some(id)) =
                (receipt["channel"].as_str(), receipt["id"].as_str())
            {
                store.record_stand_in_message(user, MessageDirection::Sent, channel, json!(id))?;
            }
        }
        Ok(())
    });
    if result.is_err() {
        crate::logging::log_executor_event("Stand-in IM receipt persistence failed", &[]);
    }
}
