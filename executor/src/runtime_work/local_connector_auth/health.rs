//! Independent local availability and authoritative managed authentication projection.
use super::*;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};

pub async fn health(payload: Value) -> Result<Value, AppIpcError> {
    if gitlab_cli::is_target(&payload) {
        return gitlab_cli::health(&payload).await;
    }
    if github_cli::is_target(&payload) {
        return github_cli::health().await;
    }
    let (plugin_root, spec) = resolve_request(&payload).await?;
    let intent = AuthIntent::from_request(&payload);
    if spec.account_auth && intent == AuthIntent::ManagedRecovery {
        return managed_health(&plugin_root, &spec, &payload).await;
    }
    // Locally owned credentials remain usable independently of cloud availability.
    let local = probe_local_health(&plugin_root, &spec, &payload).await;
    if intent == AuthIntent::LocalWithSync
        || !intent.registers(spec.account_auth)
        || local.as_ref().is_ok_and(|result| result["status"] == "ok")
    {
        return local;
    }
    if let Some(mut status) = account_lifecycle(&plugin_root, &spec, "status").await? {
        status["localAvailable"] = local_availability(&local);
        return Ok(status);
    }
    local
}

pub(super) async fn probe_local_health(
    root: &Path,
    spec: &LocalAuthSpec,
    payload: &Value,
) -> Result<Value, AppIpcError> {
    let prepare = payload["prepareRuntime"] == true;
    let prepare_tool = prepare && AuthIntent::from_request(payload) == AuthIntent::LocalWithSync;
    let tool = resolve_auth_tool(spec.tool.as_ref(), prepare_tool).await?;
    if !prepare
        && crate::python_runtime::managed_python_bridge_configured()
        && python::command_uses_python(root, &spec.health, tool.as_deref())?
        && !crate::python_runtime::managed_python_ready()
            .await
            .map_err(|message| AppIpcError::new("python_runtime_unavailable", message))?
    {
        return Err(AppIpcError::new(
            "python_runtime_unavailable",
            "Python will be prepared when this plugin is used",
        ));
    }
    let result = run_plugin_command(
        root,
        &spec.health,
        tool.as_deref(),
        DEFAULT_COMMAND_TIMEOUT_SECONDS,
    )
    .await?;
    Ok(normalize_status_response(&result, spec, None))
}

fn local_availability(local: &Result<Value, AppIpcError>) -> Value {
    let Ok(local) = local else {
        return Value::Null;
    };
    if let Some(available) = local.get("localAvailable") {
        return available.clone();
    }
    match local["status"].as_str() {
        Some("ok") => Value::Bool(true),
        Some("need_login" | "need_scan") => Value::Bool(false),
        _ => Value::Null,
    }
}

async fn managed_health(
    root: &Path,
    spec: &LocalAuthSpec,
    payload: &Value,
) -> Result<Value, AppIpcError> {
    let managed = account_lifecycle_target(root, spec, "status", payload).await;
    let mut projected = match managed {
        Ok(Some(projected)) => projected,
        Ok(None) if payload["actionScope"] != "managed" => {
            let mut local = probe_local_health(root, spec, payload).await?;
            local["actionScope"] = json!("local");
            return Ok(local);
        }
        Ok(None) => {
            return Err(AppIpcError::new(
                "plugin_auth_package_sync_required",
                "This plugin has no managed account installation",
            ));
        }
        Err(error) => {
            json!({"status":"error","managedState":"unavailable","probeOutcome":"retryable_failure","reasonCode":error.code,"actionScope":"managed"})
        }
    };
    if local_lifecycle::login_pending(root, &spec.connector_slug) {
        projected["localSyncPending"] = json!(true);
    }
    projected["localAvailable"] = if projected["localSyncPending"] == true
        || projected["managedState"] == "needs_auth"
        || projected["status"] == "need_login" && projected["managedState"].is_null()
        || payload["actionScope"] == "managed"
            && (projected["probeOutcome"] == "retryable_failure"
                || projected["reasonCode"] == "plugin_auth_disconnected"
                || projected["reasonCode"] == "plugin_auth_sync_disabled")
    {
        local_availability(&probe_local_health(root, spec, payload).await)
    } else {
        Value::Null
    };
    Ok(projected)
}

pub(super) fn normalize_status_response(
    result: &Value,
    spec: &LocalAuthSpec,
    qr_image: Option<Value>,
) -> Value {
    let status = result
        .get(&spec.status_field)
        .and_then(Value::as_str)
        .unwrap_or("error")
        .to_owned();
    let normalized = if spec.ok_values.iter().any(|value| value == &status) {
        "ok".to_owned()
    } else {
        match status.as_str() {
            "preparing" | "waiting_browser" | "verifying" | "need_login" | "need_scan"
            | "waiting_scan" | "scanned" | "expired" | "cancelled" | "ok" | "refresh_required"
            | "refreshing" | "recovering" | "waiting_source" => status.clone(),
            _ => "error".to_owned(),
        }
    };
    let mut output = json!({
        "status": normalized,
        "rawStatus": status,
        "hint": result.get("hint").cloned().unwrap_or(Value::Null),
        "sid": result.get("sid").cloned().unwrap_or(Value::Null),
        "qrPath": result.get(&spec.qr_field).cloned().unwrap_or(Value::Null),
    });
    if let Some(image) = qr_image {
        output["qrImage"] = image;
    }
    if let Some(title) = result.get("title") {
        output["title"] = title.clone();
    }
    if let Some(final_url) = result.get("final_url") {
        output["finalUrl"] = final_url.clone();
    }
    for field in [
        "localAvailable",
        "managedState",
        "probeOutcome",
        "actionScope",
        "reasonCode",
        "errorCode",
        "accountId",
        "connectionId",
    ] {
        if let Some(value) = result.get(field) {
            output[field] = value.clone();
        }
    }
    for (wire, public) in [
        ("account_id", "accountId"),
        ("connection_id", "connectionId"),
        ("credential_expires_at", "credentialExpiresAt"),
    ] {
        if let Some(value) = result.get(wire) {
            output[public] = value.clone();
        }
    }
    output
}

pub(super) fn read_qr_image(result: &Value, qr_field: &str) -> Result<Option<Value>, AppIpcError> {
    let Some(path) = result.get(qr_field).and_then(Value::as_str) else {
        return Ok(None);
    };
    let path = PathBuf::from(path);
    if !path.is_file() {
        return Err(AppIpcError::new(
            "qr_image_missing",
            "QR image path from localAuth start does not exist",
        ));
    }
    let bytes = fs::read(&path)
        .map_err(|error| AppIpcError::new("qr_image_read_failed", error.to_string()))?;
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err(AppIpcError::new(
            "qr_image_invalid",
            "QR image is not a PNG file",
        ));
    }
    Ok(Some(json!({
        "mimeType": "image/png",
        "dataUrl": format!("data:image/png;base64,{}", BASE64.encode(bytes)),
        "path": path.display().to_string(),
    })))
}
