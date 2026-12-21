//! Parse connector authorization declarations and validate relative commands.

use super::{parse_tool_spec, AppIpcError, LocalAuthSpec};
use serde_json::Value;
use std::path::{Component, Path};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum AuthIntent {
    Local,
    LocalWithSync,
    // Older clients register an existing login without requesting recovery proof.
    Legacy,
    ManagedRecovery,
}

impl AuthIntent {
    pub(super) fn from_request(payload: &Value) -> Self {
        if payload["purpose"] == "local" || payload["actionScope"] == "local" {
            Self::Local
        } else if payload["purpose"] == "local_with_sync"
            && payload["accountId"].is_null()
            && payload["connectionId"].is_null()
        {
            Self::LocalWithSync
        } else if payload["purpose"] == "managed_recovery" || payload["actionScope"] == "managed" {
            Self::ManagedRecovery
        } else {
            Self::Legacy
        }
    }

    pub(super) fn registers(self, account_auth: bool) -> bool {
        account_auth && self != Self::Local
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct BrowserAuthTarget {
    pub(super) intent: AuthIntent,
    pub(super) account_auth: bool,
    account: Option<String>,
    connection: Option<String>,
}

pub(super) fn browser_auth_target(payload: &Value, account_auth: bool) -> BrowserAuthTarget {
    BrowserAuthTarget {
        account_auth,
        intent: AuthIntent::from_request(payload),
        account: payload["accountId"].as_str().map(str::to_owned),
        connection: payload["connectionId"].as_str().map(str::to_owned),
    }
}

pub(super) fn parse_local_auth_spec(
    manifest: &Value,
    connector_slug: Option<&str>,
) -> Result<LocalAuthSpec, AppIpcError> {
    let connector = manifest["connectors"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| {
            let slug = item.get("slug").and_then(Value::as_str).unwrap_or_default();
            match connector_slug {
                Some(expected) => slug == expected,
                None => item.get("localAuth").is_some(),
            }
        });
    let connector = connector.ok_or_else(|| {
        AppIpcError::new(
            "local_auth_missing",
            "Plugin does not declare a localAuth connector",
        )
    })?;
    parse_local_auth_connector(connector)
}

pub(super) fn parse_local_auth_connector(connector: &Value) -> Result<LocalAuthSpec, AppIpcError> {
    let local_auth = connector
        .get("localAuth")
        .ok_or_else(|| AppIpcError::new("local_auth_missing", "localAuth is required"))?;
    let kind = local_auth
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("local_qr")
        .to_owned();
    if kind != "local_qr" && kind != "browser_oauth" {
        return Err(AppIpcError::new(
            "local_auth_invalid",
            format!("Unsupported localAuth kind: {kind}"),
        ));
    }
    let poll = if kind == "local_qr" {
        command_list(local_auth.get("poll"))?
    } else {
        optional_command_list(local_auth.get("poll"))?
    };
    let default_timeout = if kind == "browser_oauth" { 300 } else { 45 };
    let managed_recovery = local_auth
        .get("managedRecovery")
        .filter(|value| !value.is_null());
    let managed_recovery_environment = managed_recovery
        .and_then(|value| value.get("sourceDirectoryEnvironment"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    if managed_recovery.is_some_and(|value| {
        kind != "browser_oauth"
            || connector["accountAuth"]["credentialType"] != "oauth2"
            || value.as_object().map(|object| object.len()) != Some(1)
            || managed_recovery_environment.as_deref().is_none_or(|name| {
                connector["accountAuth"]["localEnvironment"][name]["type"] != "directory"
            })
    }) {
        return Err(AppIpcError::new(
            "local_auth_invalid",
            "Recovery source must be a declared directory",
        ));
    }
    Ok(LocalAuthSpec {
        connector_slug: connector["slug"].as_str().unwrap_or_default().to_owned(),
        account_auth: connector["accountAuth"].is_object(),
        auth_definition: connector["accountAuth"].clone(),
        managed_recovery_environment,
        kind,
        health: command_list(local_auth.get("health"))?,
        start: command_list(local_auth.get("start"))?,
        poll,
        logout: optional_command_list(local_auth.get("logout"))?,
        qr_field: local_auth
            .get("qrField")
            .and_then(Value::as_str)
            .unwrap_or("qr_path")
            .to_owned(),
        status_field: local_auth
            .get("statusField")
            .and_then(Value::as_str)
            .unwrap_or("status")
            .to_owned(),
        ok_values: local_auth
            .get("okValues")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .filter(|items| !items.is_empty())
            .unwrap_or_else(|| vec!["ok".to_owned()]),
        timeout_seconds: local_auth
            .get("timeoutSeconds")
            .and_then(Value::as_u64)
            .unwrap_or(default_timeout)
            .clamp(15, 600),
        tool: parse_tool_spec(local_auth.get("tool"))?,
    })
}

fn command_list(value: Option<&Value>) -> Result<Vec<String>, AppIpcError> {
    let Some(Value::Array(items)) = value else {
        return Err(AppIpcError::new(
            "local_auth_invalid",
            "localAuth command list is required",
        ));
    };
    let mut commands = Vec::new();
    for item in items {
        let Some(text) = item.as_str().map(str::trim).filter(|text| !text.is_empty()) else {
            continue;
        };
        validate_relative_arg(text)?;
        commands.push(text.to_owned());
    }
    if commands.is_empty() {
        return Err(AppIpcError::new(
            "local_auth_invalid",
            "localAuth command list is empty",
        ));
    }
    Ok(commands)
}

fn optional_command_list(value: Option<&Value>) -> Result<Vec<String>, AppIpcError> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) if items.is_empty() => Ok(Vec::new()),
        _ => command_list(value),
    }
}

pub(super) fn validate_relative_arg(arg: &str) -> Result<(), AppIpcError> {
    let path = Path::new(arg);
    if path.is_absolute()
        || arg.starts_with('~')
        || arg.contains('\\')
        || (arg.len() >= 3
            && arg.as_bytes()[0].is_ascii_alphabetic()
            && arg.as_bytes()[1] == b':'
            && matches!(arg.as_bytes()[2], b'/' | b'\\'))
    {
        return Err(AppIpcError::new(
            "local_auth_invalid",
            "Absolute paths are not allowed in localAuth commands",
        ));
    }
    for component in path.components() {
        if matches!(component, Component::RootDir | Component::Prefix(_)) {
            return Err(AppIpcError::new(
                "local_auth_invalid",
                "Absolute paths are not allowed in localAuth commands",
            ));
        }
        if matches!(component, Component::ParentDir) {
            return Err(AppIpcError::new(
                "local_auth_invalid",
                "Parent-directory traversal is not allowed in localAuth commands",
            ));
        }
    }
    Ok(())
}

pub(super) fn ensure_wait_seconds_zero(command: &mut Vec<String>) {
    if let Some(index) = command.iter().position(|item| item == "--wait-seconds") {
        if let Some(value) = command.get_mut(index + 1) {
            *value = "0".to_owned();
            return;
        }
    }
    command.push("--wait-seconds".to_owned());
    command.push("0".to_owned());
}
