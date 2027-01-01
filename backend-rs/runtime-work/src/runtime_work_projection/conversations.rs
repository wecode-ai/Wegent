// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{LocalTaskSummary, RuntimeWorkListResponse};
use crate::{RuntimeWorkState, http_compat::FastApiError};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use brz_http_server::StatusCode;
use serde_json::{Value, json};

fn timestamp(raw: Option<&Value>) -> i64 {
    match raw {
        Some(Value::String(s)) => chrono::DateTime::parse_from_rfc3339(s)
            .map(|t| t.timestamp())
            .unwrap_or_default(),
        Some(v) => {
            let n = v.as_i64().unwrap_or_default();
            if n > 100_000_000_000 { n / 1000 } else { n }
        }
        None => 0,
    }
}

pub(super) fn conversation(device: &str, task: &LocalTaskSummary) -> Value {
    let identity = serde_json::to_vec(&[device, task.task_id.as_str()]).expect("string pair");
    json!({
    "id":format!("conv_{}",URL_SAFE_NO_PAD.encode(identity)),
    "object":"conversation","title":task.title,
    "created_at":timestamp(task.created_at.as_ref()),"updated_at":timestamp(task.updated_at.as_ref()),
    "running":task.running,"status":task.status,"device_id":device,"runtime":task.runtime,
    "model":task.model_selection.as_ref().map_or("",|m|m.model_name.as_str())
    })
}

fn page(
    work: RuntimeWorkListResponse,
    after: Option<&str>,
    limit: usize,
) -> Result<Value, FastApiError> {
    let mut items = Vec::new();
    for ws in work
        .chats
        .into_iter()
        .chain(work.projects.into_iter().flat_map(|p| p.device_workspaces))
    {
        items.extend(
            ws.tasks
                .iter()
                .map(|task| conversation(&ws.device_id, task)),
        );
    }
    items.sort_by(|a, b| {
        b["updated_at"]
            .as_i64()
            .cmp(&a["updated_at"].as_i64())
            .then_with(|| b["id"].as_str().cmp(&a["id"].as_str()))
    });
    let start = match after.filter(|v| !v.is_empty()) {
        Some(id) => {
            items
                .iter()
                .position(|v| v["id"] == id)
                .ok_or_else(|| FastApiError::bad_request("Invalid conversation cursor"))?
                + 1
        }
        None => 0,
    };
    let data = &items[start..items.len().min(start + limit)];
    Ok(
        json!({"object":"list","data":data,"has_more":items.len()>start+limit,
 "first_id":data.first().map(|v|&v["id"]),"last_id":data.last().map(|v|&v["id"])}),
    )
}

async fn online(state: &RuntimeWorkState, user: i64, device: &str) -> Result<(), FastApiError> {
    let fail = |code: &str, message: String| {
        FastApiError::json_body(
            if code == "device_not_found" {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::SERVICE_UNAVAILABLE
            },
            json!({"detail":{"code":code,"message":message}}),
        )
    };
    let id=crate::device_identity::resolve_runtime_route_identity(&state.devices.mysql,user,device).await.map_err(|_|FastApiError::internal())?.ok_or_else(||fail("device_not_found","Device not found, access denied, or ambiguous historical identity; select a specific device".into()))?;
    let name = &id.logical_device_id;
    let Some(Value::Object(info)) = crate::device_online_state::read_online_state::<Value>(
        state.devices.redis.as_ref(),
        user,
        &id.runtime_device_id,
    )
    .await
    .ok()
    .flatten() else {
        return Err(fail(
            "device_offline",
            format!("Device '{name}' is offline"),
        ));
    };
    if info
        .get("socket_id")
        .and_then(Value::as_str)
        .is_none_or(|s| s.trim().is_empty())
    {
        return Err(fail(
            "runtime_route_missing",
            format!("Device '{name}' has no current Runtime socket"),
        ));
    }
    if !crate::runtime_work::runtime_instance_matches(&id.runtime_instance_id, &info) {
        return Err(fail(
            "runtime_route_missing",
            format!("Device '{name}' reported a stale Runtime route"),
        ));
    }
    Ok(())
}

#[brz_http_server::get("/api/v1/conversations",access=public)]
#[allow(clippy::too_many_arguments)]
async fn wework_conversations(
    #[inject(state)] state: &RuntimeWorkState,
    #[header("x-api-key")] key: Option<&str>,
    #[header("authorization")] auth: Option<&str>,
    #[header("x-request-id")] request_id: Option<&str>,
    limit: Option<i64>,
    after: Option<String>,
    execution: Option<String>,
    device_id: Option<String>,
) -> Result<Value, FastApiError> {
    let user =
        wegent_identity::flexible_auth::wework_api_user(&state.devices.mysql, key, auth).await?;
    let limit = limit.unwrap_or(20);
    let mut errors = Vec::new();
    if !(1..=100).contains(&limit) {
        let (kind, msg, ctx) = if limit < 1 {
            (
                "greater_than_equal",
                "Input should be greater than or equal to 1",
                json!({"ge":1}),
            )
        } else {
            (
                "less_than_equal",
                "Input should be less than or equal to 100",
                json!({"le":100}),
            )
        };
        errors.push(json!({"type":kind,"msg":msg,"loc":["query","limit"],"input":limit.to_string(),"ctx":ctx}));
    }
    if let Some(v) = execution.filter(|v| v != "wework") {
        errors.push(json!({"type":"literal_error","msg":"Input should be 'wework'","loc":["query","execution"],"input":v,"ctx":{"expected":"'wework'"}}));
    }
    if !errors.is_empty() {
        return Err(FastApiError::request_validation(errors));
    }
    if let Some(id) = device_id.as_deref() {
        online(state, i64::from(user.id), id).await?;
    }
    let work = crate::runtime_work::list_runtime_work(
        state,
        user.id,
        request_id,
        device_id.as_deref(),
        false,
    )
    .await?;
    page(work, after.as_deref(), limit as usize)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_uses_seconds_and_rejects_unknown_cursor() {
        for input in [
            json!(1704067200000_i64),
            json!(1704067200),
            json!("2024-01-01T00:00:00Z"),
        ] {
            assert_eq!(timestamp(Some(&input)), 1704067200);
        }
        let empty = || RuntimeWorkListResponse {
            projects: vec![],
            chats: vec![],
            total_tasks: 0,
        };
        assert_eq!(
            page(empty(), None, 20).unwrap(),
            json!({"object":"list","data":[],"has_more":false,"first_id":null,"last_id":null})
        );
        assert!(page(empty(), Some("unknown"), 20).is_err());
    }
}
