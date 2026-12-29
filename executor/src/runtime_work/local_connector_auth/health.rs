//! Independent local availability and authoritative managed authentication projection.
use super::*;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};

const DEVICE_NOT_GRANTED: &str = "plugin_auth_device_not_granted";

fn disabled(reason: &str) -> Value {
    json!({"status":"need_login","managedState":"disabled","probeOutcome":"confirmed",
        "reasonCode":reason,"actionScope":"managed"})
}

pub async fn health(payload: Value) -> Result<Value, AppIpcError> {
    if gitlab_cli::is_target(&payload) {
        return gitlab_cli::health(&payload).await;
    }
    if github_cli::is_target(&payload) {
        return github_cli::health().await;
    }
    let (plugin_root, spec) = resolve_request(&payload).await?;
    let intent = AuthIntent::from_request(&payload);
    if spec.account_auth && intent == AuthIntent::LocalWithSync {
        let device = local_lifecycle::device_state(&plugin_root, &spec.connector_slug)
            .await
            .map_err(|e| AppIpcError::new(e.0, e.0))?;
        if device.disconnected {
            return Ok(disabled("plugin_auth_sync_disabled"));
        }
        if spec.managed_recovery_environment.is_some() {
            let mut local = payload;
            local["preferLocalLogin"] = json!(true);
            return managed_health(&plugin_root, &spec, &local).await;
        }
        let local = probe_local_health(&plugin_root, &spec, &payload).await?;
        if device.needs_reconnect {
            let mut status = disabled("plugin_auth_disconnected");
            status["localAvailable"] = json!(local["status"] == "ok");
            return Ok(status);
        }
        if local["status"] == "need_login" {
            if let Some(managed) = device
                .transferred_account()
                .await
                .map_err(|e| AppIpcError::new(e.0, e.0))?
            {
                return Ok(managed);
            }
        }
        return Ok(local);
    }
    if spec.account_auth && intent == AuthIntent::ManagedRecovery {
        return managed_health(&plugin_root, &spec, &payload).await;
    }
    // Locally owned credentials remain usable independently of cloud availability.
    let local = probe_local_health(&plugin_root, &spec, &payload).await;
    if !intent.registers(spec.account_auth)
        || local.as_ref().is_ok_and(|result| result["status"] == "ok")
    {
        return local;
    }
    if let Some(mut status) =
        account_lifecycle_target(&plugin_root, &spec, "status", &Value::Null).await?
    {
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
    let prepare_tool = prepare
        && (matches!(
            AuthIntent::from_request(payload),
            AuthIntent::LocalWithSync | AuthIntent::Local
        ) || prefers_local_login(spec, payload));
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
    // A transferred profile can delegate its health command to the broker.
    // A confirmed device refusal already answers the device probe. Keep login
    // on the managed path without a second cloud request or a CLI fallback.
    if spec.account_auth && prefers_local_login(spec, payload) && device_grant_denied(&result) {
        return Ok(disabled(DEVICE_NOT_GRANTED));
    }
    Ok(normalize_status_response(&result, spec))
}

fn device_grant_denied(result: &Value) -> bool {
    result["status"] == "error"
        && result["code"] == DEVICE_NOT_GRANTED
        && result["managedState"] == "unavailable"
        && result["probeOutcome"] == "confirmed"
        && result["localAvailable"].is_null()
        && result["actionScope"] != "local"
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

pub(super) fn prefers_local_login(spec: &LocalAuthSpec, payload: &Value) -> bool {
    payload["preferLocalLogin"] == true && unbound_profile(spec, payload)
}

fn unbound_profile(spec: &LocalAuthSpec, payload: &Value) -> bool {
    spec.managed_recovery_environment.is_some()
        && payload["actionScope"] == "managed"
        && payload["accountId"].is_null()
        && payload["connectionId"].is_null()
}

// An isolated OAuth source is not a CLI session. Only a connector that
// explicitly identifies its ordinary profile can authorize it independently.
pub(super) fn independent_local_profile(health: &Value) -> bool {
    health["actionScope"] == "local"
        && health["probeOutcome"] != "retryable_failure"
        && health["managedState"].is_null()
        && health["accountId"].is_null()
        && health["connectionId"].is_null()
        && ((health["status"] == "need_login" && health["localAvailable"] == false)
            || (health["status"] == "ok" && health["localAvailable"] == true))
}

pub(super) fn local_probe_is_final(result: &Value) -> bool {
    independent_local_profile(result)
        || (result["managedState"] == "disabled" && result["reasonCode"] == DEVICE_NOT_GRANTED)
        || result["status"] == "error"
        || result["probeOutcome"] == "retryable_failure"
}

pub(super) async fn managed_health(
    root: &Path,
    spec: &LocalAuthSpec,
    payload: &Value,
) -> Result<Value, AppIpcError> {
    let pending = || local_lifecycle::login_pending(root, &spec.connector_slug);
    let local = if prefers_local_login(spec, payload) {
        let result = probe_local_health(root, spec, payload).await?;
        if local_probe_is_final(&result) {
            return Ok(result);
        }
        Some(Ok(result))
    } else if payload["prepareRuntime"] != true
        && unbound_profile(spec, payload)
        && (pending()
            || local_lifecycle::pending_at(root, &spec.connector_slug)
                .await
                .unwrap_or(false))
    {
        // A failed delivery drops its in-memory reservation during backoff.
        // Check the current installation after probing, before contacting the broker.
        let mut result = probe_local_health(root, spec, payload).await;
        if let Ok(local) = &mut result {
            if local["status"] == "ok"
                && independent_local_profile(local)
                && (pending()
                    || local_lifecycle::device_state(root, &spec.connector_slug)
                        .await
                        .is_ok_and(|device| device.login_pending))
            {
                local["localSyncPending"] = json!(true);
                return result;
            }
        }
        Some(result)
    } else {
        None
    };
    project_managed_health(root, spec, payload, local).await
}

pub(super) async fn project_managed_health(
    root: &Path,
    spec: &LocalAuthSpec,
    payload: &Value,
    local: Option<Result<Value, AppIpcError>>,
) -> Result<Value, AppIpcError> {
    let pending = || local_lifecycle::login_pending(root, &spec.connector_slug);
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
    // Only management views need a second, independent availability probe.
    // The plugin health command can itself delegate back to this same broker.
    if payload["chatRecovery"] == true {
        if pending() && projected["probeOutcome"] != "retryable_failure" {
            projected["localSyncPending"] = json!(true);
        }
        return Ok(projected);
    }
    projected["localAvailable"] = if pending()
        || projected["localSyncPending"] == true
        || projected["managedState"] == "needs_auth"
        || projected["status"] == "need_login" && projected["managedState"].is_null()
        || payload["actionScope"] == "managed"
            && (projected["probeOutcome"] == "retryable_failure"
                || projected["reasonCode"] == "plugin_auth_disconnected"
                || projected["reasonCode"] == "plugin_auth_sync_disabled")
    {
        let result = match local {
            Some(result) => result,
            None => probe_local_health(root, spec, payload).await,
        };
        local_availability(&result)
    } else {
        Value::Null
    };
    if pending() {
        projected["localSyncPending"] = json!(true);
    }
    Ok(projected)
}

pub(super) fn normalize_status_response(result: &Value, spec: &LocalAuthSpec) -> Value {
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
    });
    // A provider can leave a stale or already deleted file path on a completed challenge.
    if matches!(
        normalized.as_str(),
        "waiting_scan" | "need_scan" | "need_login"
    ) {
        output["qrPath"] = result.get(&spec.qr_field).cloned().unwrap_or(Value::Null);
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

pub(super) fn read_qr_image(result: &Value) -> Result<Option<Value>, AppIpcError> {
    let Some(path) = result.get("qrPath").and_then(Value::as_str) else {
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
