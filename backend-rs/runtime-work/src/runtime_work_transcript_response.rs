// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `RuntimeTranscriptResponse` projection for
//! `POST /api/runtime-work/transcript`.
//!
//! Mirrors `app.schemas.runtime_work.RuntimeTranscriptResponse` and
//! `NormalizedRuntimeMessage` pydantic validation: the source model's field
//! order and aliases, its defaults for absent keys, and the `str | int`
//! smart-union scalars. Unknown executor keys are dropped.

use serde::Serialize;
use serde_json::{Map, Value};

/// defaults. Unknown executor keys are dropped by the projection.
#[derive(Debug, Serialize)]
pub(crate) struct RuntimeTranscriptResponse {
    #[serde(rename = "taskId")]
    local_task_id: String,
    #[serde(rename = "threadId")]
    thread_id: Option<String>,
    #[serde(rename = "workspacePath")]
    workspace_path: String,
    runtime: String,
    title: Option<String>,
    messages: Vec<NormalizedRuntimeMessage>,
    turns: Vec<Value>,
    #[serde(rename = "runtimeTurns")]
    runtime_turns: Option<Vec<Value>>,
    #[serde(rename = "supersededTurnIds")]
    superseded_turn_ids: Vec<String>,
    running: Option<bool>,
    origin: Option<Value>,
    #[serde(skip)]
    personal_runtime_control: bool,
    #[serde(
        rename = "acceptedClientUserMessageIds",
        skip_serializing_if = "Option::is_none"
    )]
    accepted_client_user_message_ids: Option<Vec<String>>,
    #[serde(rename = "historyUnavailable")]
    history_unavailable: bool,
    #[serde(rename = "turnNavigation")]
    turn_navigation: Vec<Value>,
    #[serde(rename = "contextUsage")]
    context_usage: Option<Value>,
    #[serde(rename = "fullContent")]
    full_content: bool,
    #[serde(rename = "rangeStart")]
    range_start: Option<i64>,
    #[serde(rename = "rangeEnd")]
    range_end: Option<i64>,
    #[serde(rename = "hasMoreBefore")]
    has_more_before: bool,
    #[serde(rename = "beforeCursor")]
    before_cursor: Option<String>,
    #[serde(rename = "hasMoreAfter")]
    has_more_after: bool,
    #[serde(rename = "afterCursor")]
    after_cursor: Option<String>,
    #[serde(rename = "parseError")]
    parse_error: Option<String>,
}

/// `NormalizedRuntimeMessage`: `str | int` unions keep their JSON scalar.
#[derive(Debug, Serialize)]
struct NormalizedRuntimeMessage {
    id: String,
    #[serde(rename = "clientUserMessageId")]
    client_user_message_id: Option<String>,
    #[serde(rename = "runtimeGuidance")]
    runtime_guidance: Option<bool>,
    #[serde(
        rename = "suppressedUserMessage",
        skip_serializing_if = "Option::is_none"
    )]
    suppressed_user_message: Option<bool>,
    #[serde(rename = "turnId")]
    turn_id: Option<String>,
    role: String,
    content: String,
    #[serde(rename = "subtaskId")]
    subtask_id: Option<Value>,
    status: Option<String>,
    #[serde(rename = "createdAt")]
    created_at: Option<Value>,
    source: Option<RuntimeMessageSource>,
    attachments: Vec<Value>,
    blocks: Vec<Value>,
    #[serde(rename = "fileChanges")]
    file_changes: Option<Value>,
}

#[derive(Debug, serde::Deserialize, Serialize)]
#[serde(tag = "source", rename_all = "snake_case")]
enum RuntimeMessageSource {
    Im {
        external_id: String,
        channel_type: String,
        channel_id: i64,
        conversation_id: String,
        sender_id: String,
        message_id: Option<String>,
    },
    ConnectionEvent {
        #[serde(
            rename = "sourceName",
            alias = "source_name",
            skip_serializing_if = "Option::is_none"
        )]
        source_name: Option<String>,
    },
    ConnectionWork,
    WeworkControl,
    StandInActivity {
        #[serde(
            rename = "taskId",
            alias = "task_id",
            skip_serializing_if = "Option::is_none"
        )]
        task_id: Option<String>,
    },
}

fn field<'a>(object: &'a Map<String, Value>, alias: &str, name: &str) -> Option<&'a Value> {
    object.get(alias).or_else(|| object.get(name))
}

fn strings(value: &Value) -> Result<Vec<String>, ()> {
    value
        .as_array()
        .ok_or(())?
        .iter()
        .map(|item| item.as_str().map(str::to_owned).ok_or(()))
        .collect()
}

/// Keep only the task identity and turns needed by an IM continuation.
pub struct OwnedTranscript {
    pub task_id: String,
    pub workspace_path: String,
    pub runtime: String,
    pub origin: Option<Value>,
    pub personal_runtime_control: bool,
    pub turns: Vec<Value>,
}

impl From<RuntimeTranscriptResponse> for OwnedTranscript {
    fn from(history: RuntimeTranscriptResponse) -> Self {
        Self {
            task_id: history.local_task_id,
            workspace_path: history.workspace_path,
            runtime: history.runtime,
            origin: history.origin,
            personal_runtime_control: history.personal_runtime_control,
            turns: history.turns,
        }
    }
}

impl RuntimeTranscriptResponse {
    /// `RuntimeTranscriptResponse.model_validate(result)`.
    pub(crate) fn from_value(value: &Value) -> Result<Self, ()> {
        let object = value.as_object().ok_or(())?;
        let runtime = required_string(object, "runtime")?;
        if !matches!(runtime.as_str(), "codex" | "claude_code" | "acp") {
            return Err(());
        }
        let messages = match object.get("messages") {
            None => Vec::new(),
            Some(Value::Array(items)) => items
                .iter()
                .map(NormalizedRuntimeMessage::from_value)
                .collect::<Result<Vec<_>, ()>>()?,
            Some(_) => return Err(()),
        };
        let turns = object
            .get("turns")
            .and_then(Value::as_array)
            .ok_or(())?
            .iter()
            .map(|turn| turn.as_object().map(|_| turn.clone()).ok_or(()))
            .collect::<Result<Vec<_>, ()>>()?;
        let turn_navigation = optional_object_list(object.get("turnNavigation"))?;
        Ok(Self {
            local_task_id: field(object, "taskId", "local_task_id")
                .and_then(Value::as_str)
                .ok_or(())?
                .to_owned(),
            thread_id: optional_string(field(object, "threadId", "thread_id"))?,
            workspace_path: required_string(object, "workspacePath")?,
            runtime,
            title: optional_string(object.get("title"))?,
            messages,
            turns,
            runtime_turns: field(object, "runtimeTurns", "runtime_turns")
                .filter(|v| !v.is_null())
                .map(|v| optional_object_list(Some(v)))
                .transpose()?,
            superseded_turn_ids: field(object, "supersededTurnIds", "superseded_turn_ids")
                .map(strings)
                .transpose()?
                .unwrap_or_default(),
            accepted_client_user_message_ids: field(
                object,
                "acceptedClientUserMessageIds",
                "accepted_client_user_message_ids",
            )
            .filter(|v| !v.is_null())
            .map(strings)
            .transpose()?,
            running: optional_bool(object.get("running"))?,
            origin: optional_object(object.get("origin"))?,
            personal_runtime_control: field(
                object,
                "personalRuntimeControl",
                "personal_runtime_control",
            ) == Some(&Value::Bool(true)),
            history_unavailable: boolean_field(object, "historyUnavailable")?,
            turn_navigation,
            context_usage: optional_object(object.get("contextUsage"))?,
            full_content: boolean_field(object, "fullContent")?,
            range_start: optional_integer(object.get("rangeStart"))?,
            range_end: optional_integer(object.get("rangeEnd"))?,
            has_more_before: boolean_field(object, "hasMoreBefore")?,
            before_cursor: optional_string(object.get("beforeCursor"))?,
            has_more_after: boolean_field(object, "hasMoreAfter")?,
            after_cursor: optional_string(object.get("afterCursor"))?,
            parse_error: optional_string(object.get("parseError"))?,
        })
    }
}

impl NormalizedRuntimeMessage {
    fn from_value(value: &Value) -> Result<Self, ()> {
        let object = value.as_object().ok_or(())?;
        let role = required_string(object, "role")?;
        if !matches!(role.as_str(), "user" | "assistant" | "system" | "tool") {
            return Err(());
        }
        Ok(Self {
            id: required_string(object, "id")?,
            client_user_message_id: optional_string(object.get("clientUserMessageId"))?,
            runtime_guidance: optional_bool(field(object, "runtimeGuidance", "runtime_guidance"))?,
            suppressed_user_message: optional_bool(field(
                object,
                "suppressedUserMessage",
                "suppressed_user_message",
            ))?,
            turn_id: optional_string(object.get("turnId"))?,
            role,
            content: match object.get("content") {
                None => String::new(),
                Some(Value::String(content)) => content.clone(),
                Some(_) => return Err(()),
            },
            subtask_id: optional_scalar(object.get("subtaskId"))?,
            status: optional_string(object.get("status"))?,
            created_at: optional_scalar(object.get("createdAt"))?,
            source: match object.get("source") {
                None | Some(Value::Null) => None,
                Some(source) => Some(serde_json::from_value(source.clone()).map_err(|_| ())?),
            },
            attachments: optional_object_list(object.get("attachments"))?,
            blocks: optional_object_list(object.get("blocks"))?,
            file_changes: optional_object(object.get("fileChanges"))?,
        })
    }
}

fn required_string(object: &Map<String, Value>, key: &str) -> Result<String, ()> {
    match object.get(key) {
        Some(Value::String(value)) => Ok(value.clone()),
        _ => Err(()),
    }
}

fn optional_string(value: Option<&Value>) -> Result<Option<String>, ()> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(()),
    }
}

fn optional_object(value: Option<&Value>) -> Result<Option<Value>, ()> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(value @ Value::Object(_)) => Ok(Some(value.clone())),
        Some(_) => Err(()),
    }
}

fn optional_object_list(value: Option<&Value>) -> Result<Vec<Value>, ()> {
    match value {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| item.is_object().then(|| item.clone()).ok_or(()))
            .collect(),
        Some(_) => Err(()),
    }
}

fn optional_bool(value: Option<&Value>) -> Result<Option<bool>, ()> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(()),
    }
}

fn boolean_field(object: &Map<String, Value>, key: &str) -> Result<bool, ()> {
    match object.get(key) {
        None => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(()),
    }
}

/// `Optional[str | int]` in pydantic smart-union lax mode.
fn optional_scalar(value: Option<&Value>) -> Result<Option<Value>, ()> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(_)) => Ok(value.cloned()),
        Some(Value::Bool(value)) => Ok(Some(Value::from(i64::from(*value)))),
        Some(Value::Number(number)) => {
            if let Some(value) = number.as_i64() {
                return Ok(Some(Value::from(value)));
            }
            if let Some(value) = number.as_u64() {
                return Ok(Some(Value::from(value)));
            }
            let value = number.as_f64().ok_or(())?;
            if value.fract() == 0.0 {
                return Ok(Some(Value::from(value as i64)));
            }
            Err(())
        }
        Some(_) => Err(()),
    }
}

/// `Optional[int]`.
fn optional_integer(value: Option<&Value>) -> Result<Option<i64>, ()> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => {
            if let Some(value) = number.as_i64() {
                return Ok(Some(value));
            }
            let value = number.as_f64().ok_or(())?;
            if value.fract() == 0.0 {
                Ok(Some(value as i64))
            } else {
                Err(())
            }
        }
        Some(_) => Err(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn response_projection_applies_model_defaults_and_drops_extras() {
        let value = json!({
            "taskId": "runtime-1",
            "workspacePath": "/work/project",
            "runtime": "codex",
            "messages": [
                {
                    "id": "m1",
                    "role": "user",
                    "content": "hi",
                    "runtimeStatus": "done",
                    "subtaskId": 3,
                    "createdAt": "2026-10-21T00:00:00Z",
                }
            ],
            "turns": [{"id": "turn-1"}],
            "success": true,
            "hasMoreAfter": true,
            "afterCursor": "offset:4",
        });
        let response = RuntimeTranscriptResponse::from_value(&value).expect("valid response");
        assert_eq!(response.title, None);
        assert_eq!(response.range_start, None);
        assert!(!response.history_unavailable);
        assert!(!response.full_content);
        assert!(response.turn_navigation.is_empty());
        let message = &response.messages[0];
        assert!(message.attachments.is_empty());
        assert!(message.blocks.is_empty());
        assert!(message.file_changes.is_none());
        assert!(message.source.is_none());
        let serialized = crate::json_contract_tests::serialized(response).unwrap();
        assert_eq!(serialized["taskId"], "runtime-1");
        assert_eq!(serialized["title"], Value::Null);
        assert_eq!(serialized["messages"][0]["subtaskId"], 3);
        assert_eq!(serialized["messages"][0]["attachments"], json!([]));
        assert_eq!(serialized["hasMoreAfter"], true);
        assert!(serialized["messages"][0].get("runtimeStatus").is_none());
    }

    #[test]
    fn response_retains_history_and_drops_private_control_fields() {
        let value = json!({
            "taskId":"task", "threadId":"thread", "workspacePath":"/work", "runtime":"acp",
            "turns":[], "runtimeTurns":[{"id":"r"}], "supersededTurnIds":["old"],
            "acceptedClientUserMessageIds":["m"],"personalRuntimeControl":true,
            "messages":[
                {"id":"m","role":"user","runtimeGuidance":true,"suppressedUserMessage":false,
                    "source":{"source":"connection_event","source_name":"name","extra":"ignored"}},
                {"id":"w","role":"assistant","source":{"source":"connection_work"}},
                {"id":"a","role":"tool","source":{"source":"stand_in_activity","taskId":"task"}},
                {"id":"h","role":"user","source":{"source":"wework_control","personalRuntimeControl":true}}
            ]
        });
        let response = RuntimeTranscriptResponse::from_value(&value).unwrap();
        assert!(response.personal_runtime_control);
        let output = crate::json_contract_tests::serialized(response).unwrap();
        for field in [
            "threadId",
            "runtimeTurns",
            "supersededTurnIds",
            "acceptedClientUserMessageIds",
        ] {
            assert_eq!(output[field], value[field]);
        }
        assert!(output.get("personalRuntimeControl").is_none());
        let messages = &output["messages"];
        assert_eq!(
            messages[0]["source"],
            json!({"source":"connection_event","sourceName":"name"})
        );
        assert_eq!(messages[0]["runtimeGuidance"], true);
        assert_eq!(messages[0]["suppressedUserMessage"], false);
        assert!(messages[1].get("suppressedUserMessage").is_none());
        assert_eq!(messages[2]["source"]["taskId"], "task");
        assert_eq!(messages[3]["source"], json!({"source":"wework_control"}));
    }

    #[test]
    fn response_projection_rejects_invalid_contract_values() {
        let base = json!({
            "taskId": "runtime-1",
            "workspacePath": "/work/project",
            "runtime": "codex",
            "turns": [],
        });
        assert!(RuntimeTranscriptResponse::from_value(&base).is_ok());
        let mut invalid = base.clone();
        invalid["runtime"] = json!("other");
        assert!(RuntimeTranscriptResponse::from_value(&invalid).is_err());
        let mut invalid = base.clone();
        invalid["messages"] = json!([{"id": "m", "role": "human"}]);
        assert!(RuntimeTranscriptResponse::from_value(&invalid).is_err());
        let mut invalid = base;
        invalid["messages"] = json!([{"id": "m", "role": "user", "content": null}]);
        assert!(RuntimeTranscriptResponse::from_value(&invalid).is_err());
    }
}
