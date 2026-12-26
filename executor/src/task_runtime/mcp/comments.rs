// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{json, string_argument, SpaceContextGrant, SpaceMcpRequestContext, TaskRuntime, Value};
use crate::protocol::ExecutionRequest;
use crate::task_runtime::{
    store::{board_receipts::BoardWriteReceipt, task_provider},
    LocalCommentCreate, TaskProviderKind, TaskRuntimeError,
};
use sha2::{Digest, Sha256};
use std::time::Duration;

#[cfg(test)]
mod tests;

pub(super) fn collaboration_source(
    grant: Option<&SpaceContextGrant>,
    body: &Value,
    wait_for_reply: bool,
) -> Result<Option<Value>, String> {
    let Some((grant, dispatch_id)) = grant
        .filter(|grant| grant.role.is_some())
        .and_then(|grant| grant.dispatch_id.as_deref().map(|id| (grant, id)))
    else {
        return if wait_for_reply {
            Err(
                "Only the assigned collaboration manager or member can wait for an Issue reply"
                    .into(),
            )
        } else {
            Ok(None)
        };
    };
    let address = super::delivery_address(Some(grant)).map_err(|error| error.to_string())?;
    let mut source = json!({
        "device_id": address.device_id,
        "task_id": address.task_id,
        "dispatch_id": dispatch_id,
        "wait_for_reply": wait_for_reply
    });
    let message_id = if wait_for_reply || body["reply_to_comment_id"].is_string() {
        // A manager reuses the same runtime task across multiple decisions.
        let key = if wait_for_reply && super::is_manager_context(Some(grant)) {
            let turn = grant
                .manager_turn_id
                .as_deref()
                .filter(|id| !id.is_empty())
                .ok_or("Collaboration manager turn identity is missing")?;
            source["turn_id"] = json!(turn);
            json!([
                "manager-question",
                turn,
                body["reply_to_comment_id"],
                body["body"]
            ])
        } else {
            json!(["explicit-reply", body["reply_to_comment_id"], body["body"]])
        };
        format!("{:x}", Sha256::digest(key.to_string().as_bytes()))
    } else {
        uuid::Uuid::new_v4().to_string()
    };
    source["message_id"] = json!(message_id);
    Ok(Some(source))
}

pub(super) async fn send_collaboration(request: reqwest::RequestBuilder) -> Result<Value, String> {
    // The member can start speaking before its running activity is recorded.
    // Retry only the backend's explicit readiness response with the same message ID.
    for delay_ms in [100, 250, 500, 1_000, 2_000, 4_000] {
        let response = request
            .try_clone()
            .ok_or("Collaboration comment request cannot be replayed")?
            .send()
            .await
            .map_err(|error| error.to_string())?;
        if response.status() != reqwest::StatusCode::TOO_EARLY {
            return super::backend_json(response).await;
        }
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    super::backend_json(response).await
}

pub(super) fn create_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "space_id": {"type": "string"},
            "item_id": {"type": "string"},
            "body": {"type": "string", "minLength": 1},
            "reply_to_comment_id": {"type": "string", "minLength": 1, "maxLength": 64},
            "wait_for_reply": {
                "type":"boolean",
                "description":"Backend collaboration managers and members can set true for a blocking question with a structured user mention. Omit reply_to_comment_id to open a new discussion. The task resumes when the mentioned user replies to the question. Omit for informational mentions."
            },
            "mentions": {
                "type": "array", "maxItems": 64,
                "items": {
                    "type": "object",
                    "properties": {
                        "type": {"type": "string", "enum": ["user", "agent"]},
                        "id": {"type": "string", "minLength": 1, "maxLength": 128},
                        "label": {"type": "string", "minLength": 1, "maxLength": 255}
                    },
                    "required": ["type", "id", "label"]
                }
            }
        },
        "required": ["space_id", "item_id", "body"]
    })
}

pub(super) async fn add_local(
    runtime: &TaskRuntime,
    arguments: &Value,
    context: &SpaceMcpRequestContext,
) -> Result<Value, TaskRuntimeError> {
    let project_id = string_argument(arguments, "space_id")?;
    let item_id = string_argument(arguments, "item_id")?;
    let body = string_argument(arguments, "body")?;
    let project = runtime.stand_in_store().get_project(project_id)?;
    if task_provider(&project)? != TaskProviderKind::Local {
        if arguments.get("reply_to_comment_id").is_some()
            || arguments
                .get("mentions")
                .is_some_and(|mentions| mentions != &json!([]))
        {
            return Err(TaskRuntimeError::Invalid(
                "Structured replies and mentions require a native Issue".into(),
            ));
        }
        return runtime
            .add_comment(project_id, item_id, body)
            .await
            .and_then(|comment| serde_json::to_value(comment).map_err(super::invalid_json));
    }
    runtime.get_task(project_id, item_id).await?;
    write_local(runtime, context, project_id, item_id, arguments, None)
}

/// Only a host-prepared runtime origin may attribute a comment to a role.
pub(super) fn local_stand_in_origin(request: &ExecutionRequest) -> Option<Value> {
    let origin = request.extra.get("origin")?;
    let (owner, role, device, task) = if let Some(identity) = super::stand_in_identity(request) {
        (
            identity.user,
            identity
                .role
                .or_else(|| (origin["type"] == "stand_in_identity").then(|| "@primary".into()))?,
            identity.device,
            identity.task_id,
        )
    } else if origin["type"] == "issue_dispatch" && origin["initiatedBy"] == "stand_in" {
        (
            origin["userId"].as_i64()?,
            origin["standInId"].as_str()?.into(),
            origin["deviceId"].as_str()?.into(),
            request
                .extra
                .get("runtimeLocalTaskId")
                .and_then(Value::as_str)
                .or_else(|| origin["runtimeTaskId"].as_str())
                .unwrap_or(&request.task_id)
                .into(),
        )
    } else {
        return None;
    };
    if owner < 0 || role.is_empty() || device.is_empty() || task.is_empty() {
        return None;
    }
    let name = origin["roleName"]
        .as_str()
        .or_else(|| origin["standInName"].as_str());
    Some(json!({"user_id":owner,"role_id":role,"device_id":device,"task_id":task,"name":name}))
}

/// Internal provenance is added after tool validation and contains no caller-supplied fields.
pub(super) fn cloud_automation_source(origin: Option<&Value>) -> Option<(&str, &str)> {
    let origin = origin?;
    let device = origin["device_id"].as_str().filter(|id| !id.is_empty())?;
    let task = origin["task_id"].as_str().filter(|id| !id.is_empty())?;
    Some((device, task))
}

pub(super) fn validated_mentions(arguments: &Value) -> Result<Vec<Value>, TaskRuntimeError> {
    let invalid = || TaskRuntimeError::Invalid("Invalid structured mention".into());
    let Some(mentions) = arguments.get("mentions") else {
        return Ok(Vec::new());
    };
    let mentions = mentions
        .as_array()
        .filter(|mentions| mentions.len() <= 64)
        .ok_or_else(invalid)?;
    mentions
        .iter()
        .map(|mention| {
            let kind = mention["type"]
                .as_str()
                .filter(|kind| matches!(*kind, "user" | "agent"))
                .ok_or_else(invalid)?;
            let id = mention["id"]
                .as_str()
                .filter(|id| !id.trim().is_empty() && id.len() <= 128)
                .ok_or_else(invalid)?;
            let label = mention["label"]
                .as_str()
                .filter(|label| !label.trim().is_empty() && label.chars().count() <= 255)
                .ok_or_else(invalid)?;
            if kind == "user" && id.parse::<i64>().ok().is_none_or(|value| value < 0) {
                return Err(invalid());
            }
            Ok(json!({"type":kind,"id":id,"label":label}))
        })
        .collect()
}

pub(super) fn write_local(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    project: &str,
    issue: &str,
    arguments: &Value,
    receipt: Option<&BoardWriteReceipt>,
) -> Result<Value, TaskRuntimeError> {
    let body = string_argument(arguments, "body")?;
    if body.trim().is_empty() {
        return Err(TaskRuntimeError::Invalid("Comment body is required".into()));
    }
    let reply = arguments
        .get("reply_to_comment_id")
        .map(|value| {
            value
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 64)
                .map(str::to_owned)
                .ok_or_else(|| TaskRuntimeError::Invalid("Invalid reply target".into()))
        })
        .transpose()?;
    let mentions = validated_mentions(arguments)?;
    let comment = runtime.stand_in_store().create_mcp_comment(
        &LocalCommentCreate {
            project_id: project.into(),
            task_id: issue.into(),
            client_message_id: receipt.map(|receipt| receipt.id.clone()),
            sender_type: "system".into(),
            sender_id: "wework_space".into(),
            sender_name: "Wework".into(),
            content: body.into(),
            metadata: json!({"activity_type":"mcp_comment","mentions":mentions}),
            reply_to_message_id: reply,
        },
        receipt,
        context.local_comment_origin.as_ref(),
    )?;
    Ok(
        json!({"id":comment.message_id,"body":comment.content,"author":comment.sender_name,
        "web_url":null,"created_at":comment.created_at,"updated_at":comment.updated_at}),
    )
}

pub(super) async fn list(
    runtime: &TaskRuntime,
    arguments: &Value,
) -> Result<Value, TaskRuntimeError> {
    let project_id = string_argument(arguments, "space_id")?;
    let item_id = string_argument(arguments, "item_id")?;
    let project = runtime
        .list_projects()?
        .into_iter()
        .find(|project| project.id == project_id)
        .ok_or(TaskRuntimeError::ProjectNotFound)?;
    if task_provider(&project)? != TaskProviderKind::Local {
        return Err(TaskRuntimeError::UnsupportedProvider(
            "Local activity comments require a local task provider".to_owned(),
        ));
    }
    runtime.get_task(project_id, item_id).await?;
    let after = arguments
        .get("after_sequence")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let limit = arguments
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(200);
    if after < 0 || !(1..=500).contains(&limit) {
        return Err(TaskRuntimeError::Invalid(
            "Invalid comment cursor or limit".to_owned(),
        ));
    }
    let mut comments = runtime.list_comments(project_id, item_id, after)?;
    if after == 0 && comments.len() > limit as usize {
        comments.drain(..comments.len() - limit as usize);
    }
    Ok(json!(comments
        .into_iter()
        .take(limit as usize)
        .map(|comment| json!({
            "id": comment.message_id,
            "body": comment.content,
            "author": comment.sender_name,
            "web_url": null,
            "created_at": comment.created_at,
            "updated_at": comment.updated_at,
            "sequence_number": comment.sequence_number,
        }))
        .collect::<Vec<_>>()))
}
