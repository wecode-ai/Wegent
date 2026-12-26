// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `LoopItemExecution`'s persisted intent envelope.
//!
//! Source: `app/models/loop_item_execution.py`'s `execution_intent`,
//! `runtime_selection` and `runtime_origin_context` properties plus
//! `_serialize_execution_intent` / `execution_runtime_task_id`. A V1 row
//! stored the Runtime selection dictionary directly, so the selection
//! property falls back to the whole decoded payload.
//!
//! Callers pass the stored `execution_payload`; the envelope is only read.

use serde_json::{Value, json};

use crate::json_compat::{python_str, python_truthy};

/// `RUNTIME_TASK_ID_PREFIX` for a retry attempt without a thread to resume.
const RUNTIME_TASK_ID_PREFIX: &str = "codex-queue";

/// `LoopItemExecution.execution_intent`: the stored envelope when it decodes
/// to a JSON object, otherwise `{}`.
pub fn execution_intent(payload: Option<&str>) -> Value {
    let Some(payload) = payload.filter(|payload| !payload.is_empty()) else {
        return json!({});
    };
    match serde_json::from_str::<Value>(payload) {
        Ok(value @ Value::Object(_)) => value,
        _ => json!({}),
    }
}

/// `LoopItemExecution.runtime_selection`: the nested selection when it is an
/// object, and otherwise the whole intent value (V1 rows stored the selection
/// dictionary directly).
pub fn runtime_selection(intent: &Value) -> Value {
    match intent.get("runtime_selection") {
        Some(selection @ Value::Object(_)) => selection.clone(),
        _ => intent.clone(),
    }
}

/// `LoopItemExecution.runtime_origin_context`: an object or `{}`.
pub fn runtime_origin_context(intent: &Value) -> Value {
    intent
        .get("origin_context")
        .filter(|context| context.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}))
}

/// `_serialize_execution_intent(runtime_selection=..., origin_context=...)`
/// over the previous attempt's stored intent.
pub fn retry_execution_payload(intent: &Value) -> brz_mysql::MysqlResult<String> {
    use wegent_project_coordination::project_execution::{dispatch, progress};
    let mut origin = runtime_origin_context(intent);
    if let Some(fields) = origin.as_object_mut() {
        progress::reset_output(fields);
    }
    let mut retry = json!({"schema_version":2,"runtime_selection":runtime_selection(intent),"origin_context":origin});
    if intent["runtime_selection"]["executor_kind"] == "collaboration_group_dispatch"
        && intent["dispatch_request"]["kind"] == "collaboration_group"
    {
        retry["dispatch_request"] = json!({"kind":"collaboration_group"});
    }
    dispatch::encode(&retry)
}

/// `execution_runtime_task_id`: `str(origin.comment_continue_task_id or
/// runtime_task_id_for(id))`, so any truthy reported value is converted with
/// Python's `str`.
pub fn retry_runtime_task_id(intent: &Value, retry_id: i64) -> String {
    intent["origin_context"]
        .get("comment_continue_task_id")
        .filter(|value| python_truthy(value))
        .map(python_str)
        .unwrap_or_else(|| format!("{RUNTIME_TASK_ID_PREFIX}-{retry_id}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v1_intents_keep_the_whole_selection_and_reject_non_objects() {
        // V1 rows stored the selection dictionary directly at the top level.
        let payload = Some(r#"{"executor_kind":"local","device_id":"device-1"}"#);
        let parsed: Value =
            serde_json::from_str(&retry_execution_payload(&execution_intent(payload)).unwrap())
                .unwrap();
        assert_eq!(
            parsed,
            json!({
                "schema_version": 2,
                "runtime_selection": {"executor_kind": "local", "device_id": "device-1"},
                "origin_context": {},
            })
        );
        for (payload, expected_selection) in [
            (Some("[1,2]"), json!({})),
            (Some("not-json"), json!({})),
            (Some("null"), json!({})),
            (None, json!({})),
            (
                Some(r#"{"runtime_selection":null,"origin_context":{"keep":1}}"#),
                json!({"runtime_selection": null, "origin_context": {"keep": 1}}),
            ),
        ] {
            let intent = execution_intent(payload);
            assert_eq!(
                runtime_selection(&intent),
                expected_selection,
                "{payload:?}"
            );
        }
        assert_eq!(
            runtime_origin_context(&execution_intent(Some(r#"{"origin_context":[1]}"#))),
            json!({})
        );
        assert_eq!(
            runtime_origin_context(&execution_intent(Some(r#"{"origin_context":{"a":1}}"#))),
            json!({"a": 1})
        );
    }

    #[test]
    fn retry_drops_both_sources_of_output_before_admission() {
        let original = json!({"runtime_selection":{},"origin_context":{
            "dispatch_role":"member","public_output_execution_id":665,
            "runtime_output_execution_id":665,"comment_continue_task_id":"keep"}});
        let retry = retry_execution_payload(&original).unwrap();
        assert_eq!(
            execution_intent(Some(&retry))["origin_context"],
            json!({"dispatch_role":"member","comment_continue_task_id":"keep"})
        );
    }

    #[test]
    fn retry_payload_preserves_the_intent_shape() {
        let payload = Some(
            r#"{"schema_version":2,"runtime_selection":{"executor_kind":"local"},"origin_context":{"comment_continue_task_id":"thread-1"}}"#,
        );
        assert_eq!(
            retry_execution_payload(&execution_intent(payload)).unwrap(),
            r#"{"schema_version":2,"runtime_selection":{"executor_kind":"local"},"origin_context":{"comment_continue_task_id":"thread-1"}}"#
        );
        assert_eq!(
            retry_runtime_task_id(&execution_intent(payload), 9),
            "thread-1"
        );
        assert_eq!(
            retry_runtime_task_id(&json!({"schema_version":2,"origin_context":{}}), 9),
            "codex-queue-9"
        );
        // `str(value or canonical)`: a truthy non-string reported thread id is
        // converted with Python's `str`.
        assert_eq!(
            retry_runtime_task_id(
                &json!({"origin_context":{"comment_continue_task_id":77}}),
                9
            ),
            "77"
        );
    }
}
