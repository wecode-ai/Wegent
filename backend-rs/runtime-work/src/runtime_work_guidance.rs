// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Steer a live turn without building another execution or reading its transcript.

use std::collections::HashSet;

use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::auth::RuntimeAccount;
use crate::http_compat::FastApiError;
use crate::runtime_work_goal::{TaskControlAddress, decode_request, validation_error};
use crate::runtime_work_http::{dispatch_message, message_target};
use crate::runtime_work_transcript::update_workspace_mapping;
use crate::{NormalizedAddress, RuntimeWorkState};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Guidance {
    address: TaskControlAddress,
    #[serde(default)]
    message: String,
    #[serde(default, alias = "attachment_ids")]
    attachment_ids: Vec<i64>,
    #[serde(alias = "client_guidance_id")]
    client_guidance_id: Option<String>,
    #[serde(alias = "conversation_context")]
    conversation_context: Option<String>,
    #[serde(alias = "additional_context")]
    additional_context: Option<Map<String, Value>>,
}

struct PreparedGuidance {
    address: NormalizedAddress,
    payload: Map<String, Value>,
    attachment_ids: Vec<i64>,
}

impl Guidance {
    fn prepare(self) -> Result<PreparedGuidance, FastApiError> {
        if self.message.trim().is_empty() && self.attachment_ids.is_empty() {
            return Err(validation_error(
                &["body"],
                "message or attachment is required",
            ));
        }
        let address = self.address.normalize()?;
        let mut payload = address.payload();
        payload.insert("message".into(), Value::String(self.message));
        if let Some(id) = self.client_guidance_id.filter(|id| !id.is_empty()) {
            payload.insert("clientGuidanceId".into(), Value::String(id));
        }
        if let Some(context) = self.conversation_context {
            if context != "private_discussion" {
                return Err(validation_error(
                    &["body", "conversationContext"],
                    "Invalid context",
                ));
            }
            payload.insert("conversationContext".into(), Value::String(context));
        }
        if let Some(extra) = self.additional_context.filter(|extra| !extra.is_empty()) {
            if !extra.values().all(Value::is_object) {
                return Err(validation_error(
                    &["body", "additionalContext"],
                    "Invalid context",
                ));
            }
            payload.insert("additionalContext".into(), Value::Object(extra));
        }
        Ok(PreparedGuidance {
            address,
            payload,
            attachment_ids: self.attachment_ids,
        })
    }
}

#[brz_http_server::post("/api/runtime-work/guidance")]
async fn guide(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] account: RuntimeAccount,
    #[header("x-wework-control-task")] control: Option<&str>,
    body: Value,
) -> Result<Value, FastApiError> {
    crate::require_personal_control(&state.auth, account.id, account.via_device_key, control)?;
    let PreparedGuidance {
        address,
        mut payload,
        attachment_ids,
    } = decode_request::<Guidance>(body)?.prepare()?;
    let owner = i64::from(account.id);
    let target = message_target(state, owner, &address.device_id).await?;
    update_workspace_mapping(state, owner, &address).await?;
    if !attachment_ids.is_empty() {
        let attachments = state
            .compiler
            .as_ref()
            .ok_or_else(FastApiError::internal)?
            .attachments(owner, &attachment_ids)
            .await?;
        if !available(&attachment_ids, &attachments) {
            return Ok(receipt(
                &address.task_id,
                json!({"success":false,
                "error":"One or more attachments are unavailable","code":"guidance_attachment_unavailable"}),
            ));
        }
        payload.insert("attachments".into(), Value::Array(attachments));
        payload.insert("attachmentDownload".into(), download(state, &account)?);
    }
    let result = dispatch_message(
        state,
        target,
        "runtime.tasks.guidance",
        Value::Object(payload),
        false,
        false,
    )
    .await?;
    Ok(receipt(&address.task_id, result))
}

fn available(ids: &[i64], attachments: &[Value]) -> bool {
    let ready: HashSet<_> = attachments
        .iter()
        .filter_map(|a| a["id"].as_i64())
        .collect();
    ids.iter().all(|id| ready.contains(id))
}

fn download(state: &RuntimeWorkState, account: &RuntimeAccount) -> Result<Value, FastApiError> {
    let token = wegent_identity::wework_auth_tokens::create_token(
        &state.auth.jwt_key,
        &state.auth.algorithm,
        json!({"type":"task_token","task_id":0,"subtask_id":0,"user_id":account.id,
               "user_name":account.user_name,"exp":chrono::Utc::now().timestamp() + 15 * 60}),
    )?;
    let url = wegent_identity::config::env_or_dotenv("BACKEND_INTERNAL_URL")
        .unwrap_or_else(|| "http://localhost:8000".into());
    Ok(json!({"backendUrl":url, "authToken":token}))
}

fn receipt(task: &str, reply: Value) -> Value {
    let success = reply["success"] != false;
    json!({
        "accepted":reply.get("accepted").map_or(success, crate::json_compat::python_truthy),
        "success":success,
        "taskId":reply["taskId"].as_str().filter(|s| !s.is_empty()).unwrap_or(task),
        "turnId":reply["turnId"].as_str().or(reply["turn_id"].as_str()),
        "guidanceId":reply["guidanceId"].as_str().or(reply["guidance_id"].as_str()),
        "error":reply["error"],"code":reply["code"]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guidance_preserves_identity_and_rejects_missing_input_or_attachments() {
        let request =
            |message: &str, ids: Value| {
                decode_request::<Guidance>(json!({
            "address":{"deviceId":"pc","taskId":" t ","runtimeHandle":{"threadId":"untrusted"}},
            "clientGuidanceId":"g","conversationContext":"private_discussion",
            "message":message,"attachmentIds":ids,"executionRequest":{"untrusted":true}
        })).unwrap().prepare()
            };
        assert!(request("  ", json!([])).is_err());
        let prepared = request("", json!([5, 6])).unwrap();
        assert_eq!(
            Value::Object(prepared.payload),
            json!({"deviceId":"pc","taskId":"t","message":"",
            "clientGuidanceId":"g","conversationContext":"private_discussion"})
        );
        assert!(!available(&prepared.attachment_ids, &[json!({"id":5})]));
        assert!(available(
            &prepared.attachment_ids,
            &[json!({"id":6}), json!({"id":5})]
        ));
    }

    #[test]
    fn guidance_keeps_turn_identity_and_rejection_code() {
        let ok = receipt("t", json!({"turn_id":"turn","guidance_id":"g"}));
        assert_eq!(ok["turnId"], "turn");
        assert_eq!(ok["guidanceId"], "g");
        assert_eq!(ok["accepted"], true);
        let rejected = receipt("t", json!({"success":false,"code":"no_active_turn"}));
        assert_eq!(rejected["accepted"], false);
        assert_eq!(rejected["taskId"], "t");
        assert_eq!(rejected["code"], "no_active_turn");
    }
}
