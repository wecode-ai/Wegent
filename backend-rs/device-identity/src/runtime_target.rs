// SPDX-License-Identifier: Apache-2.0

//! Validate a stored runtime target against the caller's current device identities.
use brz_mysql::{MysqlResult, MysqlTransaction};
use serde_json::Value;

pub async fn validate<Q: MysqlTransaction>(
    query: &mut Q,
    owner: i32,
    environment: &str,
    device_id: &str,
    metadata: &Value,
) -> MysqlResult<Result<Option<String>, String>> {
    let allowed = match environment {
        "local" => ["local", "app"],
        "cloud" => ["cloud", "remote"],
        _ => return Ok(Err("Execution environment must be local or cloud".into())),
    };
    if device_id.is_empty() {
        return Ok(Err("Wework execution must bind an execution device".into()));
    }
    let Some(device) =
        super::resolve_owned_device_alias_on(&mut &mut *query, owner.into(), device_id).await?
    else {
        return Ok(Err("Execution device not found".into()));
    };
    let actual = device
        .json
        .pointer("/spec/deviceType")
        .and_then(Value::as_str)
        .unwrap_or("local");
    if !allowed.contains(&actual) {
        return Ok(Err(format!(
            "Device '{device_id}' is type '{actual}', expected a {environment} device"
        )));
    }
    Ok(validate_model(metadata).map(|()| {
        device
            .json
            .pointer("/spec/displayName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }))
}

fn validate_model(metadata: &Value) -> Result<(), String> {
    if !matches!(
        metadata["model_type"].as_str(),
        Some("public" | "user" | "group")
    ) {
        return Ok(());
    }
    let options = &metadata["model_options"];
    let namespace = options["weworkCloudModelNamespace"]
        .as_str()
        .unwrap_or("")
        .trim();
    let owner = options["weworkCloudModelResourceUserId"]
        .as_str()
        .and_then(|s| s.trim().parse::<u64>().ok());
    if namespace.is_empty() || owner.is_none() {
        return Err("Cloud model identity is incomplete".into());
    }
    Ok(())
}
