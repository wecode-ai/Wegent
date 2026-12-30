// SPDX-License-Identifier: Apache-2.0

//! Generic `accountAuth` execution bridge for any connection dependency plugin
//! whose connector declares `accountAuth` in `.codex-plugin/plugin.json`.

use std::{collections::BTreeSet, future::Future, path::Path};

use serde_json::Value;

use super::super::connection_managed_plugins::ManagedInstallation;
use super::{
    connection_tools::{prepare_connection_tool_from_manifest, ToolAdmission},
    diagnostics, read_plugin_manifest, AppIpcError,
};
use crate::plugin_account_auth::{broker, local_lifecycle, AuthError, ExecutionRequest};

pub(super) fn has_account_auth(manifest: &Value, connector_slug: &str) -> bool {
    manifest["connectors"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|connector| {
            connector["slug"].as_str() == Some(connector_slug)
                && connector["accountAuth"].is_object()
        })
}

pub(super) fn is_auth_required_error(error: AuthError) -> bool {
    matches!(
        error.0,
        "plugin_auth_device_not_granted"
            | "plugin_auth_disconnected"
            | "plugin_auth_reconnect_required"
            | "plugin_auth_connection_not_found"
            | "plugin_auth_recovery_expired"
            | "plugin_auth_recovery_not_completed"
            | "plugin_auth_recovery_mismatch"
    )
}

pub(super) fn map_plugin_auth_error(
    error: AuthError,
    plugin_key: &str,
    connector_slug: &str,
) -> AppIpcError {
    if is_auth_required_error(error) {
        return AppIpcError::new(
            "connector_auth_required",
            format!("pluginKey={plugin_key} connectorSlug={connector_slug}"),
        );
    }
    if error.0 == "stand_in_reply_authorization_revoked" {
        return AppIpcError::new(
            "stand_in_reply_authorization_revoked",
            "Automatic reply authorization was revoked; reply was not sent",
        );
    }
    let (code, message) = match error.0 {
        "plugin_auth_account_selection_required" if plugin_key == "dingtalk" => (
            "dingtalk_account_changed",
            "Multiple DingTalk accounts are granted on this device; select an explicit account",
        ),
        "plugin_auth_account_selection_required" => (
            "connector_account_selection_required",
            "Multiple accounts are granted on this device; select an explicit account",
        ),
        "plugin_auth_execution_cancelled" => (
            "connection_cli_request_failed",
            "Plugin account request was cancelled",
        ),
        "plugin_auth_timeout" | "plugin_auth_execution_timeout" => {
            ("connection_cli_timeout", "Plugin account request timed out")
        }
        "plugin_auth_output_too_large"
        | "plugin_auth_invalid_output"
        | "plugin_auth_invalid_response" => (
            "connection_cli_response_invalid",
            "Plugin account response was invalid",
        ),
        "plugin_auth_backend_unavailable"
        | "plugin_auth_broker_unavailable"
        | "plugin_auth_broker_busy"
        | "plugin_auth_owner_unavailable"
        | "plugin_auth_refresh_required"
        | "plugin_auth_refresh_in_progress"
        | "plugin_auth_recovery_pending"
        | "plugin_auth_source_unavailable"
        | "plugin_auth_source_retry_pending"
        | "plugin_auth_busy_retry_later"
        | "plugin_auth_exchange_failed"
        | "plugin_auth_transport_unavailable"
        | "plugin_auth_transport_failed"
        | "plugin_auth_package_sync_required" => (
            "connection_cli_request_unavailable",
            "Plugin account request is temporarily unavailable",
        ),
        _ => (
            "connection_cli_request_failed",
            "Plugin account request failed",
        ),
    };
    let mut mapped = AppIpcError::new(code, message);
    mapped.provider_code = Some(error.0.to_owned());
    mapped
}

fn json_error_code(value: &Value) -> Option<&str> {
    value["error"]
        .as_str()
        .or_else(|| value["error"]["code"].as_str())
        .or_else(|| value["errorCode"].as_str())
        .or_else(|| value["code"].as_str())
}

fn is_auth_error_code(code: &str) -> bool {
    matches!(
        code,
        "authentication_required"
            | "authentication_failed"
            | "need_login"
            | "AUTH_REQUIRED"
            | "connector_auth_required"
            | "NOT_LOGGED_IN"
    )
}

fn is_retryable_error_code(code: &str) -> bool {
    matches!(
        code,
        "network_error"
            | "request_failed"
            | "NETWORK_ERROR"
            | "SERVER_ERROR"
            | "ECONNRESET"
            | "ECONNREFUSED"
            | "ETIMEDOUT"
            | "EHOSTUNREACH"
            | "ENETUNREACH"
            | "EAI_AGAIN"
    )
}

pub(super) fn parse_account_auth_output(
    stdout: &str,
    plugin_key: &str,
    connector_slug: &str,
) -> Result<Value, AppIpcError> {
    let value: Value = serde_json::from_str(stdout).map_err(|_| {
        AppIpcError::new(
            "connection_cli_response_invalid",
            "Plugin account tool did not return JSON",
        )
    })?;
    let has_error_field =
        value["error"].is_object() || value["error"].as_str().is_some_and(|s| !s.is_empty());
    let is_failure = value["success"] == false || value["ok"] == false || has_error_field;
    if is_failure {
        let code = json_error_code(&value).unwrap_or("request_failed");
        if is_auth_error_code(code) {
            let mut err = AppIpcError::new(
                "connector_auth_required",
                format!("pluginKey={plugin_key} connectorSlug={connector_slug}"),
            );
            err.provider_code = diagnostics::identifier(code).then(|| code.to_owned());
            return Err(err);
        }
        let mut err = AppIpcError::new(
            if is_retryable_error_code(code) {
                "connection_cli_request_unavailable"
            } else {
                "connection_cli_request_failed"
            },
            if diagnostics::identifier(code) {
                format!("Plugin tool request failed ({code})")
            } else {
                "Plugin tool request failed".to_owned()
            },
        );
        err.provider_code = diagnostics::identifier(code).then(|| code.to_owned());
        return Err(err);
    }
    Ok(value)
}

pub(super) async fn run_registered(
    plugin_key: &str,
    connector_slug: &str,
    installation: ManagedInstallation,
    account_id: Option<String>,
    args: &[String],
    admit: &ToolAdmission<'_>,
) -> Result<Value, AppIpcError> {
    let broker = broker::connection_account()
        .await
        .filter(|account| account.scope() == &installation.account)
        .ok_or_else(|| {
            map_plugin_auth_error(
                AuthError("plugin_auth_broker_unavailable"),
                plugin_key,
                connector_slug,
            )
        })?;
    let admission = || admit().map_err(|_| AuthError("stand_in_reply_authorization_revoked"));
    run_with_executor(
        plugin_key,
        connector_slug,
        installation.id,
        account_id,
        args,
        |request| broker.execute_checked(request, installation.checksum.clone(), &admission),
    )
    .await
}

fn has_local_auth_tool(manifest: &Value, connector_slug: &str) -> bool {
    manifest["connectors"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|connector| {
            connector["slug"].as_str() == Some(connector_slug)
                && connector["localAuth"]["tool"].is_object()
        })
}

pub(super) async fn try_run_local(
    root: &Path,
    manifest: &Value,
    plugin_key: &str,
    connector_slug: &str,
    account_id: Option<String>,
    args: &[String],
    admit: &ToolAdmission<'_>,
) -> Option<Result<Value, AppIpcError>> {
    let explicit_account = account_id.is_some();
    if !broker::is_available() {
        return explicit_account.then(|| {
            Err(map_plugin_auth_error(
                AuthError("plugin_auth_broker_unavailable"),
                plugin_key,
                connector_slug,
            ))
        });
    }
    match local_lifecycle::installed_plugin_id_for_connector(root, connector_slug).await {
        Ok(Some(installed_plugin_id)) => {
            // Only unbound device commands can use the independently selected local CLI.
            // Explicit account selections must keep their managed authority.
            let check = |error| map_plugin_auth_error(error, plugin_key, connector_slug);
            let permit =
                match local_lifecycle::CommandPermit::acquire(installed_plugin_id, connector_slug)
                    .await
                {
                    Ok(permit) => permit,
                    Err(error) => return Some(Err(check(error))),
                };
            let checked = || {
                permit.check().map_err(check)?;
                admit()
            };
            if permit.local && !explicit_account && has_local_auth_tool(manifest, connector_slug) {
                let prepared = match prepare_connection_tool_from_manifest(
                    root,
                    manifest,
                    plugin_key,
                    connector_slug,
                )
                .await
                {
                    Ok(prepared) => prepared,
                    Err(error) => return Some(Err(error)),
                };
                return Some(prepared.run_checked(args, &checked).await);
            }
            Some(
                run_with_executor(
                    plugin_key,
                    connector_slug,
                    installed_plugin_id,
                    account_id,
                    args,
                    |request| async move {
                        broker::execute_local_checked(request, &|| {
                            admit().map_err(|_| AuthError("stand_in_reply_authorization_revoked"))
                        })
                        .await
                    },
                )
                .await,
            )
        }
        Ok(None) => explicit_account.then(|| {
            Err(map_plugin_auth_error(
                AuthError("plugin_auth_connection_not_found"),
                plugin_key,
                connector_slug,
            ))
        }),
        Err(error) => Some(Err(map_plugin_auth_error(
            error,
            plugin_key,
            connector_slug,
        ))),
    }
}

async fn run_with_executor<F, Fut>(
    plugin_key: &str,
    connector_slug: &str,
    installed_plugin_id: u64,
    account_id: Option<String>,
    args: &[String],
    execute: F,
) -> Result<Value, AppIpcError>
where
    F: FnOnce(ExecutionRequest) -> Fut,
    Fut: Future<Output = Result<String, AuthError>>,
{
    let request = ExecutionRequest {
        installed_plugin_id,
        connector_slug: connector_slug.to_owned(),
        account_id,
        args: args.to_vec(),
        working_directory: None,
    };
    let stdout = execute(request)
        .await
        .map_err(|error| map_plugin_auth_error(error, plugin_key, connector_slug))?;
    parse_account_auth_output(&stdout, plugin_key, connector_slug)
}

pub(super) async fn list_accounts(
    root: &Path,
    plugin_key: &str,
    connector_slug: &str,
    installation: Option<ManagedInstallation>,
) -> Result<Vec<String>, AppIpcError> {
    let manifest = read_plugin_manifest(root)?;
    if manifest["name"].as_str() != Some(plugin_key) {
        return Err(AppIpcError::new(
            "connection_dependency_denied",
            "Installed plugin manifest identity does not match",
        ));
    }
    if !has_account_auth(&manifest, connector_slug) {
        return Ok(Vec::new());
    }
    let result = if let Some(installation) = installation {
        let broker = broker::connection_account()
            .await
            .filter(|account| account.scope() == &installation.account)
            .ok_or_else(|| {
                map_plugin_auth_error(
                    AuthError("plugin_auth_broker_unavailable"),
                    plugin_key,
                    connector_slug,
                )
            })?;
        broker
            .list_accounts(installation.id, connector_slug.to_owned())
            .await
    } else if broker::is_available() {
        match local_lifecycle::installed_plugin_id_for_connector(root, connector_slug).await {
            Ok(Some(installed_plugin_id)) => {
                match local_lifecycle::CommandPermit::acquire(installed_plugin_id, connector_slug)
                    .await
                {
                    Ok(permit) if permit.revoking => Err(AuthError("plugin_auth_disconnected")),
                    Ok(_) => broker::list_local_accounts(installed_plugin_id, connector_slug).await,
                    Err(error) => Err(error),
                }
            }
            Ok(None) => return Ok(Vec::new()),
            Err(error) => Err(error),
        }
    } else {
        return Ok(Vec::new());
    };
    match result {
        Ok(ids) => {
            let unique: BTreeSet<String> = ids
                .into_iter()
                .map(|id| id.trim().to_owned())
                .filter(|id| !id.is_empty())
                .collect();
            Ok(unique.into_iter().collect())
        }
        Err(error) if is_auth_required_error(error) => Ok(Vec::new()),
        Err(error) => Err(map_plugin_auth_error(error, plugin_key, connector_slug)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_auth_errors_consistently_with_provider_codes() {
        let auth = map_plugin_auth_error(
            AuthError("plugin_auth_reconnect_required"),
            "mail-plugin",
            "mail-acct",
        );
        assert_eq!(auth.code, "connector_auth_required");
        assert_eq!(
            auth.message,
            "pluginKey=mail-plugin connectorSlug=mail-acct"
        );

        let revoked = map_plugin_auth_error(
            AuthError("stand_in_reply_authorization_revoked"),
            "mail-plugin",
            "mail-acct",
        );
        assert_eq!(revoked.code, "stand_in_reply_authorization_revoked");

        let unavailable = map_plugin_auth_error(
            AuthError("plugin_auth_backend_unavailable"),
            "mail-plugin",
            "mail-acct",
        );
        assert_eq!(unavailable.code, "connection_cli_request_unavailable");
        assert_eq!(
            unavailable.provider_code.as_deref(),
            Some("plugin_auth_backend_unavailable")
        );

        let multi = map_plugin_auth_error(
            AuthError("plugin_auth_account_selection_required"),
            "mail-plugin",
            "mail-acct",
        );
        assert_eq!(multi.code, "connector_account_selection_required");
        assert_eq!(
            multi.provider_code.as_deref(),
            Some("plugin_auth_account_selection_required")
        );

        let dt_multi = map_plugin_auth_error(
            AuthError("plugin_auth_account_selection_required"),
            "dingtalk",
            "dingtalk",
        );
        assert_eq!(dt_multi.code, "dingtalk_account_changed");
    }

    #[test]
    fn parses_json_error_fields_for_auth_and_network_failures() {
        let ok = parse_account_auth_output(
            r#"{"status":"sent","messageId":"<m1@example.com>"}"#,
            "mail",
            "acct",
        )
        .unwrap();
        assert_eq!(ok["status"], "sent");

        for payload in [
            r#"{"error":"authentication_required","message":"token expired"}"#,
            r#"{"error":"authentication_failed"}"#,
            r#"{"success":false,"error":{"code":"authentication_required","message":"secret"}}"#,
        ] {
            let err = parse_account_auth_output(payload, "mail", "acct").unwrap_err();
            assert_eq!(err.code, "connector_auth_required");
            assert_eq!(err.message, "pluginKey=mail connectorSlug=acct");
            assert!(err.provider_code.is_some());
        }

        let net = parse_account_auth_output(
            r#"{"error":"network_error","message":"dns failed"}"#,
            "mail",
            "acct",
        )
        .unwrap_err();
        assert_eq!(net.code, "connection_cli_request_unavailable");
        assert_eq!(net.provider_code.as_deref(), Some("network_error"));
        assert!(!net.message.contains("dns failed"));

        let bad_req = parse_account_auth_output(
            r#"{"ok":false,"error":{"code":"INVALID_RECIPIENT","message":"bad email"}}"#,
            "mail",
            "acct",
        )
        .unwrap_err();
        assert_eq!(bad_req.code, "connection_cli_request_failed");
        assert_eq!(bad_req.provider_code.as_deref(), Some("INVALID_RECIPIENT"));
        assert!(!bad_req.message.contains("bad email"));
    }

    #[tokio::test]
    async fn generic_account_auth_bridge_passes_account_id_and_args_structurally() {
        let res = run_with_executor(
            "mail-plugin",
            "mail-acct",
            99,
            Some("acct-42".to_owned()),
            &["list".into(), "--limit".into(), "10".into()],
            |req| async move {
                assert_eq!(req.installed_plugin_id, 99);
                assert_eq!(req.connector_slug, "mail-acct");
                assert_eq!(req.account_id.as_deref(), Some("acct-42"));
                assert_eq!(req.args, vec!["list", "--limit", "10"]);
                Ok(json!({"items": [{"id": "1"}]}).to_string())
            },
        )
        .await
        .unwrap();
        assert_eq!(res["items"][0]["id"], "1");
    }
}
