// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Cancel a native Wework response only on the caller's owning Runtime.
use crate::runtime_work_transcript::{ensure_owned_device, native_page, touch_workspace_mapping};
use crate::runtime_work_transcript_request::normalized_address;
use crate::{CallFailure, RuntimeRequestServices, RuntimeWorkState, call_owned_runtime};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use brz_http_server::StatusCode;
use serde_json::{Value, json};
use wegent_http_compat::FastApiError as Error;

fn decode(identifier: &str) -> Result<[String; 3], Error> {
    let bad = || Error::detail(StatusCode::BAD_REQUEST, "Invalid Wework resource ID");
    let encoded = identifier
        .strip_prefix("resp_")
        .filter(|_| identifier.len() <= 8192)
        .ok_or_else(bad)?;
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded.trim_end_matches('='))
        .map_err(|_| bad())?;
    let ids: [String; 3] = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    if ids.iter().any(String::is_empty) {
        return Err(bad());
    }
    Ok(ids)
}

fn lookup_error(code: &str, message: &str) -> Error {
    let status = match code {
        "task_not_found" | "device_not_found" => StatusCode::NOT_FOUND,
        "device_offline" | "runtime_route_missing" => StatusCode::SERVICE_UNAVAILABLE,
        "remote_control_disabled" => StatusCode::FORBIDDEN,
        _ => StatusCode::BAD_GATEWAY,
    };
    Error::json_body(status, json!({"detail":{"code":code,"message":message}}))
}

fn task_lookup(
    result: &Value,
    id: &str,
) -> Result<(crate::runtime_work_projection::LocalTaskSummary, Value), Error> {
    if result["success"] != true {
        let code = result["code"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("runtime_task_lookup_failed");
        let msg = result["error"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("Task lookup failed");
        return Err(Error::json_body(
            if code == "task_not_found" {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_GATEWAY
            },
            json!({"detail":{"code":code,"message":msg}}),
        ));
    }
    let bad = || {
        Error::detail(
            StatusCode::BAD_GATEWAY,
            "Runtime returned invalid task metadata",
        )
    };
    let task = result["task"].as_object().ok_or_else(bad)?;
    let path = task
        .get("workspacePath")
        .or_else(|| task.get("workspace_path"))
        .and_then(Value::as_str)
        .ok_or_else(bad)?;
    let summary =
        crate::runtime_work_projection::local_task_summary(task, path).map_err(|_| bad())?;
    let data = serde_json::to_value(&summary).map_err(|_| Error::internal())?;
    if data["taskId"] != id {
        return Err(Error::detail(
            StatusCode::BAD_GATEWAY,
            "Runtime returned a different task identity",
        ));
    }
    Ok((summary, data))
}

pub(crate) async fn find_task(
    rpc: &RuntimeRequestServices<'_>,
    user: i32,
    device: &str,
    task_id: &str,
) -> Result<
    (
        crate::runtime_work_projection::LocalTaskSummary,
        Value,
        Value,
    ),
    Error,
> {
    let result = call_owned_runtime(
        rpc,
        user.into(),
        device,
        "runtime.tasks.get",
        json!({"taskId":task_id}),
        30,
        false,
        None,
    )
    .await
    .map_err(|failure| match failure {
        CallFailure::Rpc(e) => lookup_error(&e.code, &e.message),
        CallFailure::Internal => Error::internal(),
    })?;
    let (summary, task) = task_lookup(&result, task_id)?;
    let query = json!({"deviceId":device,"taskId":task_id,"workspacePath":task["workspacePath"],"runtimeHandle":result["task"]["runtimeHandle"],"limit":200,"includeFullContent":true});
    Ok((summary, task, query))
}

pub async fn cancel_native_response(
    state: &RuntimeWorkState,
    user: i32,
    identifier: &str,
) -> Result<Value, Error> {
    let [device, task_id, message_id] = decode(identifier)?;
    let rpc = RuntimeRequestServices {
        auth: &state.auth,
        mysql: &state.devices.mysql,
        transport: state.devices.as_ref().into(),
        proxy: state.proxy.as_ref(),
    };
    let (_, task, mut query) = find_task(&rpc, user, &device, &task_id).await?;
    let mut seen = std::collections::HashSet::new();
    let mut messages = Vec::new();
    let index = loop {
        let mut page = native_page(state, user, &query).await?;
        let mut chunk = page["messages"]
            .as_array_mut()
            .map(std::mem::take)
            .ok_or_else(Error::internal)?;
        chunk.append(&mut messages);
        messages = chunk;
        if let Some(i) = messages.iter().position(|m| {
            m["role"] == "user"
                && m["clientUserMessageId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| m["id"].as_str())
                    == Some(&message_id)
        }) {
            break i;
        }
        if page["hasMoreBefore"] != true {
            return Err(Error::detail(
                StatusCode::NOT_FOUND,
                "Response turn not found in the Runtime transcript",
            ));
        }
        let cursor = page["beforeCursor"]
            .as_str()
            .filter(|c| !c.is_empty() && seen.insert(c.to_string()))
            .ok_or_else(|| {
                Error::detail(
                    StatusCode::BAD_GATEWAY,
                    "Runtime returned a non-advancing transcript cursor",
                )
            })?;
        query["beforeCursor"] = json!(cursor);
    };
    let later = &messages[index + 1..];
    let end = later
        .iter()
        .position(|m| m["role"] == "user")
        .unwrap_or(later.len());
    let replies = &later[..end];
    let latest = end == later.len();
    let status = turn_status(&task, replies, latest);
    let mut response = snapshot(
        identifier,
        &device,
        &task,
        &messages[index],
        replies,
        latest,
        status,
    )?;
    if !matches!(status, "queued" | "in_progress") {
        return Ok(response);
    }
    let turn = replies
        .iter()
        .rev()
        .map(|m| &m["subtaskId"])
        .find(|v| !v.is_null());
    if turn.is_none() && (!latest || task["running"] == true) {
        return Err(Error::detail(
            StatusCode::CONFLICT,
            "Runtime did not provide a turn identity for targeted cancellation",
        ));
    }
    let address = normalized_address(&crate::TranscriptRequest::validated(&query)?);
    ensure_owned_device(state, user.into(), &device).await?;
    touch_workspace_mapping(state, user.into(), &address).await?;
    let mut payload = address.payload();
    if let Some(id) = turn {
        payload.insert(
            "subtask_id".into(),
            id.as_str()
                .and_then(|s| s.parse::<u64>().ok())
                .map(Value::from)
                .unwrap_or_else(|| id.clone()),
        );
    }
    let ack = call_owned_runtime(
        &rpc,
        user.into(),
        &device,
        "runtime.tasks.cancel",
        Value::Object(payload),
        30,
        false,
        None,
    )
    .await
    .map_err(|failure| match failure {
        CallFailure::Rpc(e) => Error::detail(StatusCode::BAD_GATEWAY, e.message),
        CallFailure::Internal => Error::internal(),
    })?;
    if ack["success"] == false || ack["accepted"] == false {
        return Err(Error::detail(
            StatusCode::CONFLICT,
            ack["error"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(if ack["success"] == false {
                    "Runtime cancel failed"
                } else {
                    "Runtime rejected cancellation"
                }),
        ));
    }
    response["cancellation_requested"] = json!(true);
    Ok(response)
}

pub(crate) fn turn_status(task: &Value, replies: &[Value], latest: bool) -> &'static str {
    if latest && !replies.is_empty() && task["running"] == true {
        return "in_progress";
    }
    let current = task["turnStatus"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| task["status"].as_str());
    for value in current
        .filter(|_| latest)
        .into_iter()
        .chain(replies.iter().rev().filter_map(|m| m["status"].as_str()))
    {
        return match value.to_lowercase().replace(['-', '_'], "").as_str() {
            "queued" | "pending" => "queued",
            "running" | "streaming" | "busy" | "inprogress" => {
                if latest && replies.is_empty() {
                    "queued"
                } else {
                    "in_progress"
                }
            }
            "done" | "succeeded" | "completed" => "completed",
            "error" | "failed" => "failed",
            "cancelled" | "canceled" | "interrupted" => "cancelled",
            "incomplete" => "incomplete",
            _ => continue,
        };
    }
    if !replies.is_empty() {
        "completed"
    } else if latest {
        "queued"
    } else {
        "incomplete"
    }
}

pub(crate) fn snapshot(
    id: &str,
    device: &str,
    task: &Value,
    user: &Value,
    replies: &[Value],
    latest: bool,
    status: &str,
) -> Result<Value, Error> {
    let time = &user["createdAt"];
    let created = if let Some(n) = time.as_i64() {
        if n > 100_000_000_000 { n / 1000 } else { n }
    } else if let Some(s) = time.as_str() {
        chrono::DateTime::parse_from_rfc3339(s)
            .map_err(|_| Error::internal())?
            .timestamp()
    } else {
        0
    };
    let conv = URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&json!([device, task["taskId"]])).map_err(|_| Error::internal())?,
    );
    let output_status = match status {
        "queued" | "in_progress" => "in_progress",
        "completed" => "completed",
        _ => "incomplete",
    };
    let output=replies.iter().filter(|m|m["role"]=="assistant"&&m["content"].as_str().is_some_and(|s|!s.is_empty())).map(|m|json!({"type":"message","id":format!("msg_{}",m["id"].as_str().unwrap_or_default()),"role":"assistant","status":output_status,"content":[{"type":"output_text","text":m["content"],"annotations":[]}]})).collect::<Vec<_>>();
    Ok(
        json!({"id":id,"object":"response","created_at":created,"status":status,"error":null,"model":task["modelSelection"]["modelName"].as_str().unwrap_or_default(),"output":output,"pending_user_input":null,"pending_user_input_payload":null,"previous_response_id":null,"conversation":{"id":format!("conv_{conv}")},"is_latest":latest,"cancellation_requested":false}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_handles_require_three_nonempty_components() {
        for parts in [
            json!(["a", "b"]),
            json!(["a", "", "c"]),
            json!(["a", 1, "c"]),
        ] {
            assert!(
                decode(&format!(
                    "resp_{}",
                    URL_SAFE_NO_PAD.encode(parts.to_string())
                ))
                .is_err()
            );
        }
        let id = format!("resp_{}", URL_SAFE_NO_PAD.encode(r#"["a","b","c"]"#));
        assert_eq!(decode(&id).unwrap(), ["a", "b", "c"]);
    }
    #[test]
    fn missing_runtime_task_preserves_code_and_message() {
        let result = json!({"success":false,"code":"task_not_found","error":"Task not found on the owning Runtime"});
        let error = task_lookup(&result, "task").err().expect("missing task");
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            error.body_json(),
            json!({"detail":{"code":"task_not_found","message":"Task not found on the owning Runtime"}})
        );
    }
    #[test]
    fn turn_state_does_not_cancel_a_newer_turn() {
        let task = json!({"running":true,"turnStatus":"running"});
        assert_eq!(turn_status(&task, &[], true), "queued");
        assert_eq!(
            turn_status(&task, &[json!({"status":"completed"})], false),
            "completed"
        );
        assert_eq!(
            turn_status(&task, &[json!({"status":"completed"})], true),
            "in_progress"
        );
        assert_eq!(turn_status(&task, &[], false), "incomplete");
    }
}
