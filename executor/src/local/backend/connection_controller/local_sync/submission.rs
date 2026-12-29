//! Send exactly the release and restore intent recorded by the device.
use super::*;

pub(super) fn optional_origin(value: &str) -> &str {
    if !value.is_empty()
        && value.len() <= 100
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
    {
        value
    } else {
        ""
    }
}

fn acknowledged(headers: &reqwest::header::HeaderMap, operation: &str, order: u64) -> bool {
    let value = |name: &str| headers.get(name).and_then(|header| header.to_str().ok());
    value("X-Plugin-Delivery-Mode") == Some("local_pull_v1")
        && value("X-Plugin-Operation-Id") == Some(operation)
        && value("X-Plugin-Intent-Order").and_then(|value| value.parse::<u64>().ok()) == Some(order)
}

pub(super) async fn submit(
    connection: &ConnectionConfig,
    instance: &str,
    request: &Value,
    source_device_id: &str,
) -> Result<SubmitOutcome, AppIpcError> {
    let action = request["action"]
        .as_str()
        .ok_or_else(|| error("invalid_params"))?;
    let id = request["targetId"].as_u64().unwrap_or(0);
    let plugin_key = request["targetId"].as_str().unwrap_or_default();
    if action == "ensure_builtin" {
        if plugin_key.is_empty()
            || plugin_key.len() > 128
            || !plugin_key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
        {
            return Err(error("invalid_params"));
        }
    } else if id == 0 {
        return Err(error("invalid_params"));
    }
    let operation = request["operationId"]
        .as_str()
        .ok_or_else(|| error("invalid_params"))?;
    let intent_order = request["intentOrder"]
        .as_u64()
        .filter(|value| *value > 0 && *value < i64::MAX as u64)
        .ok_or_else(|| error("plugin_local_journal_invalid"))?;
    let client = backend_http_client().map_err(|_| error("plugin_local_http_unavailable"))?;
    let base = connection.backend_url.trim_end_matches('/');
    let (method, path) = match action {
        "install" => (
            reqwest::Method::POST,
            format!("/api/plugins/marketplace/{id}/install"),
        ),
        "update" => (reqwest::Method::PUT, format!("/api/plugins/installed/{id}")),
        "ensure_builtin" => (
            reqwest::Method::POST,
            format!("/api/plugins/builtin/{plugin_key}/ensure-installed"),
        ),
        "uninstall" => (
            reqwest::Method::DELETE,
            format!("/api/plugins/installed/{id}"),
        ),
        _ => return Err(error("invalid_params")),
    };
    let mut builder = client
        .request(method, format!("{base}{path}"))
        .bearer_auth(&connection.auth_token)
        .query(&[
            ("delivery_mode", "local_pull_v1"),
            ("local_instance_id", instance),
            ("operation_id", operation),
            ("source_device_id", optional_origin(source_device_id)),
        ])
        .query(&[("local_intent_order", intent_order)])
        .header("Idempotency-Key", operation)
        .timeout(Duration::from_secs(30));
    if action == "ensure_builtin" {
        builder = builder.json(&json!({}));
    }
    if action == "update" {
        builder = builder.json(&request["payload"]);
    }
    if action == "install" {
        // Old journals retained UI confirmation data but sent only release_id.
        // Preserve the original request hash if the acknowledgement was lost.
        let payload = match request.get("installRequestVersion") {
            None => &Value::Null,
            Some(version) if version == 2 => &request["payload"],
            _ => return Err(error("plugin_local_journal_invalid")),
        };
        if payload["restoreDeleted"] == true {
            builder = builder.query(&[("restore_deleted", true)]);
        }
        if let Some(confirmation) = payload.get("confirmedRelease").filter(|v| !v.is_null()) {
            let version = confirmation["version"]
                .as_str()
                .ok_or_else(|| error("invalid_params"))?;
            let digest = confirmation["sha256"]
                .as_str()
                .ok_or_else(|| error("invalid_params"))?;
            builder =
                builder.query(&[("confirmed_version", version), ("confirmed_sha256", digest)]);
        }
        if let Some(release) = request["payload"]["releaseId"].as_i64() {
            builder = builder.query(&[("release_id", release)]);
        }
    }
    let response = builder
        .send()
        .await
        .map_err(|_| error("plugin_local_http_unavailable"))?;
    let status = response.status();
    let ack = acknowledged(response.headers(), operation, intent_order);
    let terminal = response
        .headers()
        .get("X-Plugin-Operation-State")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let rejected = terminal == "rejected";
    if !status.is_success() {
        let value = response.json::<Value>().await.unwrap_or_default();
        let code = value["detail"]
            .as_str()
            .unwrap_or("plugin_local_intent_failed");
        if ack && terminal == "superseded" && status.as_u16() == 409 && code == "INTENT_SUPERSEDED"
        {
            return Ok(SubmitOutcome::Superseded);
        }
        let definitive = matches!(status.as_u16(), 400 | 403 | 404 | 422)
            || (status.as_u16() == 409
                && matches!(code, "INTENT_SUPERSEDED" | "PLUGIN_UPDATE_RELEASE_CHANGED"));
        if ack && rejected && definitive && value["detail"].is_string() {
            return Ok(SubmitOutcome::Rejected {
                failure: error(code),
                status: status.as_u16(),
            });
        }
        return Err(error(code));
    }
    // Missing acknowledgements can mean an old replica ignored the new mode.
    if !ack || rejected {
        return Err(error("plugin_local_acceptance_unconfirmed"));
    }
    Ok(SubmitOutcome::Accepted)
}
