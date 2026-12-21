// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Personal API conversation detail reads the owning Runtime's transcript.
//! The latest turn may span several pages even when the caller asks for one.
use crate::RuntimeRequestServices;
use crate::runtime_work_transcript::{TranscriptServices, native_page_bound};
use crate::wework_cancel::{find_task, snapshot, turn_status};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use brz_http_server::StatusCode;
use serde_json::{Value, json};
use std::collections::HashSet;
use wegent_http_compat::FastApiError as Error;

fn address(id: &str) -> Result<[String; 2], Error> {
    let bad = || Error::detail(StatusCode::BAD_REQUEST, "Invalid Wework resource ID");
    let encoded = id
        .strip_prefix("conv_")
        .filter(|_| id.len() <= 8192)
        .ok_or_else(bad)?;
    let raw = URL_SAFE_NO_PAD
        .decode(encoded.trim_end_matches('='))
        .map_err(|_| bad())?;
    let pair: [String; 2] = serde_json::from_slice(&raw).map_err(|_| bad())?;
    if pair.iter().any(String::is_empty) {
        return Err(bad());
    }
    Ok(pair)
}

fn page_limit(limit: Option<i64>) -> Result<i64, Error> {
    let n = limit.unwrap_or(20);
    let (kind, msg, ctx) = match n {
        1..=200 => return Ok(n),
        ..=0 => (
            "greater_than_equal",
            "Input should be greater than or equal to 1",
            json!({"ge":1}),
        ),
        _ => (
            "less_than_equal",
            "Input should be less than or equal to 200",
            json!({"le":200}),
        ),
    };
    Err(Error::request_validation(
        json!([{"type":kind,"loc":["query","limit"],"msg":msg,"input":n.to_string(),"ctx":ctx}]),
    ))
}

// Pydantic's model_dump(exclude_none=True) uses field names here. Opaque
// dictionaries such as blocks and attachments keep their original keys.
fn public_message(message: &mut Value) {
    let Some(object) = message.as_object_mut() else {
        return;
    };
    object.retain(|_, v| !v.is_null());
    for (key, name) in [
        ("clientUserMessageId", "client_user_message_id"),
        ("runtimeGuidance", "runtime_guidance"),
        ("suppressedUserMessage", "suppressed_user_message"),
        ("turnId", "turn_id"),
        ("subtaskId", "subtask_id"),
        ("createdAt", "created_at"),
        ("fileChanges", "file_changes"),
    ] {
        if let Some(v) = object.remove(key) {
            object.insert(name.into(), v);
        }
    }
    if let Some(source) = object.get_mut("source").and_then(Value::as_object_mut) {
        source.retain(|_, v| !v.is_null());
        for (key, name) in [("taskId", "task_id"), ("sourceName", "source_name")] {
            if let Some(v) = source.remove(key) {
                source.insert(name.into(), v);
            }
        }
    }
}

fn latest(device: &str, task: &Value, messages: &[Value]) -> Result<Option<Value>, Error> {
    let Some(index) = messages.iter().rposition(|m| m["role"] == "user") else {
        return Ok(None);
    };
    let user = &messages[index];
    let replies = &messages[index + 1..];
    let key = user["clientUserMessageId"]
        .as_str()
        .filter(|v| !v.is_empty())
        .or_else(|| user["id"].as_str())
        .ok_or_else(Error::internal)?;
    let raw = serde_json::to_vec(&(device, &task["taskId"], key)).map_err(|_| Error::internal())?;
    let id = format!("resp_{}", URL_SAFE_NO_PAD.encode(raw));
    snapshot(
        &id,
        device,
        task,
        user,
        replies,
        true,
        turn_status(task, replies, true),
    )
    .map(Some)
}

async fn latest_turn(
    services: &TranscriptServices<'_>,
    user: i32,
    device: &str,
    task: &Value,
    mut query: Value,
    page: &Value,
) -> Result<Option<Value>, Error> {
    let first = query.get("beforeCursor").is_none();
    query["limit"] = json!(200);
    query
        .as_object_mut()
        .ok_or_else(Error::internal)?
        .remove("beforeCursor");
    let mut next = if first {
        None
    } else {
        Some(native_page_bound(services, user, &query).await?)
    };
    let mut seen = HashSet::new();
    let mut chunks = Vec::new();
    loop {
        let current = next.as_ref().unwrap_or(page);
        let messages = current["messages"].as_array().ok_or_else(Error::internal)?;
        if messages.iter().any(|m| m["role"] == "user") {
            if chunks.is_empty() {
                return latest(device, task, messages);
            }
            let mut all = messages.clone();
            for mut chunk in chunks.into_iter().rev() {
                all.append(&mut chunk);
            }
            return latest(device, task, &all);
        }
        if current["hasMoreBefore"] != true {
            return Ok(None);
        }
        let cursor = current["beforeCursor"]
            .as_str()
            .filter(|s| !s.is_empty() && seen.insert(s.to_string()))
            .ok_or_else(|| {
                Error::detail(
                    StatusCode::BAD_GATEWAY,
                    "Runtime returned a non-advancing transcript cursor",
                )
            })?;
        query["beforeCursor"] = json!(cursor);
        chunks.push(messages.clone());
        next = Some(native_page_bound(services, user, &query).await?);
    }
}

#[brz_http_server::get("/api/v1/conversations/:conversation_id", access = public)]
async fn wework_detail(
    #[inject(state)] services: TranscriptServices<'_>,
    #[header("x-api-key")] key: Option<&str>,
    #[header("authorization")] auth: Option<&str>,
    conversation_id: &str,
    limit: Option<i64>,
    before: Option<String>,
) -> Result<Value, Error> {
    let user = wegent_identity::flexible_auth::wework_api_user(&services.mysql, key, auth)
        .await?
        .id;
    let limit = page_limit(limit)?;
    let [device, id] = address(conversation_id)?;
    let state = services.state;
    let rpc = RuntimeRequestServices {
        auth: &state.auth,
        mysql: &state.devices.mysql,
        transport: state.devices.as_ref().into(),
        proxy: state.proxy.as_ref(),
    };
    let (summary, task, mut query) = find_task(&rpc, user, &device, &id).await?;
    let mut item = super::conversations::conversation(&device, &summary);
    query["limit"] = json!(limit);
    if let Some(before) = before {
        query["beforeCursor"] = json!(before);
    }
    let mut page = native_page_bound(&services, user, &query).await?;
    item["latest_response"] = latest_turn(&services, user, &device, &task, query, &page)
        .await?
        .unwrap_or(Value::Null);
    item["has_more"] = page["hasMoreBefore"].take();
    item["before"] = page["beforeCursor"].take();
    for m in page["messages"]
        .as_array_mut()
        .ok_or_else(Error::internal)?
    {
        public_message(m);
    }
    item["messages"] = page["messages"].take();
    Ok(item)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_invalid_addresses_and_limits() {
        assert_eq!(address("conv_WyJkIiwidCJd").unwrap(), ["d", "t"]);
        for id in ["bad", "conv_WyJkIl0", "conv_WyJkIiwiIl0"] {
            assert_eq!(address(id).unwrap_err().status(), StatusCode::BAD_REQUEST);
        }
        assert_eq!(page_limit(None).unwrap(), 20);
        assert_eq!(page_limit(Some(200)).unwrap(), 200);
        for n in [0, 201] {
            assert_eq!(
                page_limit(Some(n)).unwrap_err().status(),
                StatusCode::UNPROCESSABLE_ENTITY
            );
        }
    }
    #[test]
    fn public_messages_preserve_nested_payloads() {
        let mut row = json!({"clientUserMessageId":"key","turnId":null,"status":null,"blocks":[{"taskId":null}],"source":{"source":"connection_event","sourceName":"app"}});
        public_message(&mut row);
        assert_eq!(
            row,
            json!({"client_user_message_id":"key","blocks":[{"taskId":null}],"source":{"source":"connection_event","source_name":"app"}})
        );
    }
    #[test]
    fn snapshot_uses_last_user_and_client_identity() {
        let task = json!({"taskId":"t","status":"done","modelSelection":{"modelName":"m"}});
        let messages = [
            json!({"role":"user","id":"old"}),
            json!({"role":"user","id":"local","clientUserMessageId":"key","createdAt":1700000001000_i64}),
            json!({"role":"assistant","id":"a","content":"hello"}),
        ];
        let snapshot = latest("d", &task, &messages).unwrap().unwrap();
        assert_eq!(
            snapshot["id"],
            format!("resp_{}", URL_SAFE_NO_PAD.encode(r#"["d","t","key"]"#))
        );
        assert_eq!(snapshot["created_at"], 1700000001);
        assert_eq!(snapshot["status"], "completed");
        assert_eq!(snapshot["output"][0]["content"][0]["text"], "hello");
        assert!(latest("d", &task, &messages[2..]).unwrap().is_none());
    }
}
