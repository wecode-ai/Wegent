// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::{json, Value};

pub(crate) fn request_params(params: &Value) -> Option<Value> {
    let address = params.get("url")?.as_str()?;
    let url = url::Url::parse(address).ok()?;
    let is_loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if (url.scheme() != "https" && !(url.scheme() == "http" && is_loopback))
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let elicitation_id = params.get("elicitationId")?.as_str()?;
    if elicitation_id.trim().is_empty() {
        return None;
    }
    Some(json!({
        "itemId": "mcp_server_elicitation",
        "interactionKind": "mcp_url",
        "mode": "url",
        "url": address,
        "elicitationId": elicitation_id,
        "serverName": params.get("serverName"),
        "message": params.get("message"),
        "questions": [],
    }))
}

pub(crate) fn response_result(response: &Value) -> Value {
    let action = response
        .pointer("/answers/__mcp_url/answers/0")
        .and_then(Value::as_str);
    // Consent to opening the browser is not proof of successful authorization.
    json!({"action": match action {
        Some("accept") => "accept",
        Some("decline") => "decline",
        _ => "cancel",
    }})
}
