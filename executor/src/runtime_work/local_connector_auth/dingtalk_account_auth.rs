//! Bridge DingTalk connection reads and replies through `plugin_account_auth`.
use super::{
    connection_tools::{parse_connection_tool_output, prepare_connection_tool_from_manifest},
    AppIpcError,
};
use crate::plugin_account_auth::{broker, local_lifecycle, AuthError, ExecutionRequest};
use serde_json::{json, Value};
use std::{fs, future::Future, path::Path};

pub(super) async fn try_run(
    root: &Path,
    manifest: &Value,
    connector_slug: &str,
    args: &[String],
) -> Option<Result<Value, AppIpcError>> {
    if !broker::is_available() {
        return None;
    }
    match local_lifecycle::installed_plugin_id_for_connector(root, connector_slug) {
        Ok(Some(installed_plugin_id)) => Some(
            run_dingtalk_account_auth_with(
                root,
                manifest,
                connector_slug,
                installed_plugin_id,
                args,
                broker::execute_local,
                || async {
                    match prepare_connection_tool_from_manifest(
                        root,
                        manifest,
                        "dingtalk",
                        connector_slug,
                    )
                    .await
                    {
                        Ok(prepared) => Some(prepared.run(args).await),
                        Err(_) => None,
                    }
                },
            )
            .await,
        ),
        Ok(None) => None,
        Err(error) => Some(
            match prepare_connection_tool_from_manifest(root, manifest, "dingtalk", connector_slug)
                .await
            {
                Ok(prepared) => prepared.run(args).await,
                Err(_) => Err(map_plugin_auth_error(error, "dingtalk", connector_slug)),
            },
        ),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DingTalkCommand {
    AuthStatus,
    ListProfiles,
    Business,
}

fn classify_dingtalk_command(args: &[String]) -> DingTalkCommand {
    match (
        args.first().map(String::as_str),
        args.get(1).map(String::as_str),
    ) {
        (Some("auth"), Some("status")) => DingTalkCommand::AuthStatus,
        (Some("profile"), Some("list")) => DingTalkCommand::ListProfiles,
        _ => DingTalkCommand::Business,
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_dingtalk_account_auth_with<F, Fut, L, LFut>(
    root: &Path,
    manifest: &Value,
    connector_slug: &str,
    installed_plugin_id: u64,
    args: &[String],
    execute_local: F,
    fallback_local: L,
) -> Result<Value, AppIpcError>
where
    F: FnOnce(ExecutionRequest) -> Fut,
    Fut: Future<Output = Result<String, AuthError>>,
    L: FnOnce() -> LFut,
    LFut: Future<Output = Option<Result<Value, AppIpcError>>>,
{
    if uses_output_file(args) {
        return match fallback_local().await {
            Some(result) => result,
            None => Err(AppIpcError::new(
                "connection_cli_request_failed",
                "Image download is not supported by the account-authenticated DingTalk adapter",
            )),
        };
    }
    let (account_id, stripped_args) = strip_dingtalk_profile_arg(args)?;
    if stripped_args.first().map(String::as_str) == Some("version") {
        return Ok(dws_account_auth_component_info(root, manifest));
    }
    let command = classify_dingtalk_command(&stripped_args);
    let request = ExecutionRequest {
        installed_plugin_id,
        connector_slug: connector_slug.to_owned(),
        account_id: match command {
            DingTalkCommand::ListProfiles => None,
            DingTalkCommand::AuthStatus | DingTalkCommand::Business => account_id,
        },
        args: match command {
            DingTalkCommand::AuthStatus | DingTalkCommand::ListProfiles => {
                vec!["account-status".to_owned()]
            }
            DingTalkCommand::Business => stripped_args,
        },
        working_directory: None,
    };
    match execute_local(request).await {
        Ok(stdout) => match command {
            DingTalkCommand::AuthStatus => Ok(synthesize_auth_status(parse_account_status_output(
                &stdout,
            )?)),
            DingTalkCommand::ListProfiles => Ok(synthesize_list_profiles(
                parse_account_status_output(&stdout)?,
            )),
            DingTalkCommand::Business => {
                parse_connection_tool_output(stdout.as_bytes(), true, "dingtalk", connector_slug)
            }
        },
        Err(error) => {
            if is_local_dws_fallback_error(error) {
                if let Some(result) = fallback_local().await {
                    return result;
                }
            }
            handle_dingtalk_account_auth_error(command, error, connector_slug)
        }
    }
}

fn uses_output_file(args: &[String]) -> bool {
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if matches!(arg.as_str(), "--text" | "--query") {
            index += 2;
            continue;
        }
        let name = arg.split('=').next().unwrap_or(arg);
        if name == "--output"
            || name == "-o"
            || (name.starts_with("-o") && !name.starts_with("--"))
            || (name.starts_with('-')
                && !name.starts_with("--")
                && !name.starts_with("-f")
                && name[1..].contains('o'))
        {
            return true;
        }
        index += 1;
    }
    false
}

fn strip_dingtalk_profile_arg(
    args: &[String],
) -> Result<(Option<String>, Vec<String>), AppIpcError> {
    let mut account_id: Option<String> = None;
    let mut stripped = Vec::with_capacity(args.len());
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if matches!(arg.as_str(), "--text" | "--query") {
            stripped.push(arg.clone());
            if let Some(value) = args.get(index + 1) {
                stripped.push(value.clone());
                index += 2;
            } else {
                index += 1;
            }
            continue;
        }
        if arg == "--profile" {
            let Some(value) = args.get(index + 1).filter(|value| !value.trim().is_empty()) else {
                return Err(AppIpcError::new(
                    "connection_cli_request_failed",
                    "Invalid DingTalk profile argument",
                ));
            };
            if account_id
                .as_deref()
                .is_some_and(|existing| existing != value)
            {
                return Err(AppIpcError::new(
                    "connection_cli_request_failed",
                    "Conflicting DingTalk profile arguments",
                ));
            }
            account_id = Some(value.clone());
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--profile=") {
            if value.trim().is_empty() {
                return Err(AppIpcError::new(
                    "connection_cli_request_failed",
                    "Invalid DingTalk profile argument",
                ));
            }
            if account_id
                .as_deref()
                .is_some_and(|existing| existing != value)
            {
                return Err(AppIpcError::new(
                    "connection_cli_request_failed",
                    "Conflicting DingTalk profile arguments",
                ));
            }
            account_id = Some(value.to_owned());
            index += 1;
            continue;
        }
        stripped.push(arg.clone());
        index += 1;
    }
    Ok((account_id, stripped))
}

fn dws_account_auth_component_info(root: &Path, manifest: &Value) -> Value {
    let version = dws_native_platform()
        .and_then(|(platform, file_name)| {
            read_dws_upstream_version(&root.join("scripts/native").join(platform).join(file_name))
        })
        .or_else(|| {
            manifest["version"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "1.0.58".to_owned());
    json!({
        "version": version,
        "componentSource": "managed",
    })
}

fn dws_native_platform() -> Option<(&'static str, &'static str)> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some(("darwin-arm64", "dws-account-auth.json")),
        ("macos", "x86_64") => Some(("darwin-amd64", "dws-account-auth.json")),
        ("linux", "x86_64") => Some(("linux-amd64", "dws-account-auth.json")),
        ("linux", "aarch64") => Some(("linux-arm64", "dws-account-auth.json")),
        ("windows", "x86_64") => Some(("windows-amd64", "dws-account-auth.exe.json")),
        ("windows", "aarch64") => Some(("windows-arm64", "dws-account-auth.exe.json")),
        _ => None,
    }
}

fn read_dws_upstream_version(metadata_path: &Path) -> Option<String> {
    let metadata = fs::symlink_metadata(metadata_path).ok()?;
    if !metadata.is_file() || metadata.len() > 65_536 {
        return None;
    }
    let value: Value = serde_json::from_slice(&fs::read(metadata_path).ok()?).ok()?;
    value["upstreamVersion"]
        .as_str()
        .map(str::trim)
        .filter(|version| !version.is_empty())
        .map(str::to_owned)
}

fn parse_account_status_output(stdout: &str) -> Result<Option<(String, String)>, AppIpcError> {
    let value: Value = serde_json::from_str(stdout).map_err(|_| {
        AppIpcError::new(
            "connection_cli_response_invalid",
            "DingTalk account status did not return JSON",
        )
    })?;
    if value["authenticated"] == false {
        return Ok(None);
    }
    if value["authenticated"] != true {
        return Err(AppIpcError::new(
            "connection_cli_response_invalid",
            "Invalid DingTalk account status response",
        ));
    }
    let account_id = value["accountId"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            AppIpcError::new(
                "connection_cli_response_invalid",
                "Missing DingTalk account identity",
            )
        })?;
    let Some((corp_id, user_id)) = account_id.split_once(':') else {
        return Err(AppIpcError::new(
            "connection_cli_response_invalid",
            "Malformed DingTalk account identity",
        ));
    };
    if corp_id.is_empty() || user_id.is_empty() || user_id.contains(':') {
        return Err(AppIpcError::new(
            "connection_cli_response_invalid",
            "Malformed DingTalk account identity",
        ));
    }
    Ok(Some((corp_id.to_owned(), user_id.to_owned())))
}

fn synthesize_auth_status(status: Option<(String, String)>) -> Value {
    match status {
        Some((corp_id, user_id)) => json!({
            "success": true,
            "authenticated": true,
            "token_valid": true,
            "user_id": user_id,
            "corp_id": corp_id,
        }),
        None => json!({
            "success": true,
            "authenticated": false,
            "token_valid": false,
        }),
    }
}

fn synthesize_list_profiles(status: Option<(String, String)>) -> Value {
    match status {
        Some((corp_id, user_id)) => {
            let profile = format!("{corp_id}:{user_id}");
            json!({
                "currentProfile": profile,
                "profiles": [{
                    "profile": profile,
                    "corpId": corp_id,
                    "userId": user_id,
                    "isCurrent": true,
                    "isOrgCurrent": true,
                    "status": "active",
                }],
            })
        }
        None => json!({
            "currentProfile": Value::Null,
            "profiles": [],
        }),
    }
}

fn is_local_dws_fallback_error(error: AuthError) -> bool {
    matches!(
        error.0,
        "plugin_auth_device_not_granted"
            | "plugin_auth_disconnected"
            | "plugin_auth_connection_not_found"
            | "plugin_auth_backend_unavailable"
            | "plugin_auth_broker_unavailable"
            | "plugin_auth_plugin_not_found"
            | "plugin_auth_not_supported"
            | "plugin_auth_package_sync_required"
    )
}

fn is_auth_required_error(error: AuthError) -> bool {
    matches!(
        error.0,
        "plugin_auth_device_not_granted"
            | "plugin_auth_disconnected"
            | "plugin_auth_reconnect_required"
            | "plugin_auth_connection_not_found"
    )
}

fn handle_dingtalk_account_auth_error(
    command: DingTalkCommand,
    error: AuthError,
    connector_slug: &str,
) -> Result<Value, AppIpcError> {
    if is_auth_required_error(error) {
        return match command {
            DingTalkCommand::AuthStatus => Ok(json!({
                "success": true,
                "authenticated": false,
                "token_valid": false,
                "reason": error.0,
            })),
            DingTalkCommand::ListProfiles => Ok(json!({
                "currentProfile": Value::Null,
                "profiles": [],
            })),
            DingTalkCommand::Business => {
                Err(map_plugin_auth_error(error, "dingtalk", connector_slug))
            }
        };
    }
    Err(map_plugin_auth_error(error, "dingtalk", connector_slug))
}

fn map_plugin_auth_error(error: AuthError, plugin_key: &str, connector_slug: &str) -> AppIpcError {
    if is_auth_required_error(error) {
        return AppIpcError::new(
            "connector_auth_required",
            format!("pluginKey={plugin_key} connectorSlug={connector_slug}"),
        );
    }
    let (code, message) = match error.0 {
        "plugin_auth_account_selection_required" => (
            "dingtalk_account_changed",
            "Multiple DingTalk accounts are granted on this device; select an explicit account",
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
        | "plugin_auth_refresh_in_progress"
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_work::local_connector_auth::connection_auth_target;

    #[test]
    fn connection_auth_target_accepts_unique_account_auth_only_connectors_and_preserves_guards() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join(".codex-plugin")).unwrap();
        let path = root.path().join(".codex-plugin/plugin.json");
        let connector = json!({
            "slug": "dingtalk",
            "accountAuth": {
                "protocolVersion": 1,
                "credentialType": "oauth2",
                "adapter": "scripts/account-auth.py"
            }
        });
        fs::write(
            &path,
            json!({"name": "dingtalk", "connectors": [connector.clone()]}).to_string(),
        )
        .unwrap();

        assert_eq!(
            connection_auth_target(root.path(), "dingtalk", &json!({"toolId": "dws"})).unwrap(),
            json!({"pluginKey": "dingtalk", "connectorSlug": "dingtalk"})
        );
        assert_eq!(
            connection_auth_target(
                root.path(),
                "dingtalk",
                &json!({"connectorSlug": "dingtalk"})
            )
            .unwrap(),
            json!({"pluginKey": "dingtalk", "connectorSlug": "dingtalk"})
        );
        assert_eq!(
            connection_auth_target(root.path(), "dingtalk", &json!({"toolId": "unrelated"}))
                .unwrap_err()
                .code,
            "connection_tool_unavailable"
        );
        assert_eq!(
            connection_auth_target(root.path(), "other", &json!({"toolId": "dws"}))
                .unwrap_err()
                .code,
            "connection_dependency_denied"
        );

        fs::write(
            &path,
            json!({"name": "dingtalk", "connectors": [connector.clone(), connector]}).to_string(),
        )
        .unwrap();
        assert_eq!(
            connection_auth_target(root.path(), "dingtalk", &json!({"toolId": "dws"}))
                .unwrap_err()
                .code,
            "connection_tool_unavailable"
        );
    }

    #[test]
    fn strips_dingtalk_profile_flags_and_detects_output_files_without_corrupting_text() {
        let args = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        let (account, stripped) = strip_dingtalk_profile_arg(&args(&[
            "chat",
            "message",
            "reply",
            "--text",
            "--profile keep-me",
            "--profile",
            "corp1:user1",
            "--format",
            "json",
        ]))
        .unwrap();
        assert_eq!(account.as_deref(), Some("corp1:user1"));
        assert_eq!(
            stripped,
            args(&[
                "chat",
                "message",
                "reply",
                "--text",
                "--profile keep-me",
                "--format",
                "json",
            ])
        );

        let (account, stripped) = strip_dingtalk_profile_arg(&args(&[
            "auth",
            "status",
            "--profile=corp2:user2",
            "--format",
            "json",
        ]))
        .unwrap();
        assert_eq!(account.as_deref(), Some("corp2:user2"));
        assert_eq!(stripped, args(&["auth", "status", "--format", "json"]));

        assert!(strip_dingtalk_profile_arg(&args(&["auth", "status", "--profile"])).is_err());
        assert!(strip_dingtalk_profile_arg(&args(&["auth", "status", "--profile="])).is_err());
        assert!(strip_dingtalk_profile_arg(&args(&[
            "chat",
            "search",
            "--profile",
            "a:1",
            "--profile=b:2"
        ]))
        .is_err());

        assert!(uses_output_file(&args(&[
            "chat",
            "message",
            "download-media",
            "--output",
            "/tmp/a.png"
        ])));
        assert!(uses_output_file(&args(&["chat", "--output=/tmp/a.png"])));
        assert!(uses_output_file(&args(&["chat", "-o", "/tmp/a.png"])));
        assert!(!uses_output_file(&args(&[
            "chat",
            "message",
            "reply",
            "--text",
            "-o literal",
            "--format",
            "json"
        ])));
    }

    #[tokio::test]
    async fn dingtalk_account_auth_router_synthesizes_metadata_parses_business_and_handles_errors()
    {
        let root = tempfile::tempdir().unwrap();
        let manifest = json!({"name": "dingtalk", "version": "1.2.3", "connectors": []});
        let args = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();

        let version_from_manifest = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["version", "--format", "json"]),
            |_| async { panic!("version must not call broker") },
            || async { None },
        )
        .await
        .unwrap();
        assert_eq!(
            version_from_manifest,
            json!({"version": "1.2.3", "componentSource": "managed"})
        );
        if let Some((platform, file_name)) = dws_native_platform() {
            let dir = root.path().join("scripts/native").join(platform);
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join(file_name),
                json!({"upstreamVersion": "1.0.58"}).to_string(),
            )
            .unwrap();
            let version_from_native = run_dingtalk_account_auth_with(
                root.path(),
                &manifest,
                "dingtalk",
                42,
                &args(&["version", "--format", "json"]),
                |_| async { panic!("version must not call broker") },
                || async { None },
            )
            .await
            .unwrap();
            assert_eq!(
                version_from_native,
                json!({"version": "1.0.58", "componentSource": "managed"})
            );
        }

        let auth = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&[
                "auth",
                "status",
                "--profile",
                "corp1:user1",
                "--format",
                "json",
            ]),
            |request: ExecutionRequest| async move {
                assert_eq!(request.installed_plugin_id, 42);
                assert_eq!(request.connector_slug, "dingtalk");
                assert_eq!(request.account_id.as_deref(), Some("corp1:user1"));
                assert_eq!(request.args, vec!["account-status"]);
                Ok(r#"{"authenticated":true,"accountId":"corp1:user1"}"#.into())
            },
            || async { None },
        )
        .await
        .unwrap();
        assert_eq!(
            auth,
            json!({
                "success": true,
                "authenticated": true,
                "token_valid": true,
                "user_id": "user1",
                "corp_id": "corp1"
            })
        );

        let profiles = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["profile", "list", "--format", "json"]),
            |request: ExecutionRequest| async move {
                assert_eq!(request.account_id, None);
                assert_eq!(request.args, vec!["account-status"]);
                Ok(r#"{"authenticated":true,"accountId":"corp1:user1"}"#.into())
            },
            || async { None },
        )
        .await
        .unwrap();
        assert_eq!(
            profiles,
            json!({
                "currentProfile": "corp1:user1",
                "profiles": [{
                    "profile": "corp1:user1",
                    "corpId": "corp1",
                    "userId": "user1",
                    "isCurrent": true,
                    "isOrgCurrent": true,
                    "status": "active"
                }]
            })
        );

        let perm_error = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&[
                "chat",
                "message",
                "reply",
                "--profile",
                "corp1:user1",
                "--format",
                "json",
            ]),
            |request: ExecutionRequest| async move {
                assert_eq!(request.account_id.as_deref(), Some("corp1:user1"));
                assert_eq!(
                    request.args,
                    vec!["chat", "message", "reply", "--format", "json"]
                );
                Ok(r#"{"success":false,"code":"PAT_SCOPE_AUTH_REQUIRED","data":{"errorType":"missing_scope"}}"#.into())
            },
            || async { None },
        )
        .await
        .unwrap_err();
        assert_eq!(perm_error.code, "dingtalk_permissions_required");

        let auth_error = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&[
                "contact",
                "user",
                "get-self",
                "--profile",
                "corp1:user1",
                "--format",
                "json",
            ]),
            |_| async { Ok(r#"{"success":false,"error":{"code":"AUTH_REQUIRED"}}"#.into()) },
            || async { None },
        )
        .await
        .unwrap_err();
        assert_eq!(auth_error.code, "connector_auth_required");
        assert_eq!(
            auth_error.message,
            "pluginKey=dingtalk connectorSlug=dingtalk"
        );

        let selection_error = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["profile", "list", "--format", "json"]),
            |_| async { Err(AuthError("plugin_auth_account_selection_required")) },
            || async { panic!("account selection error must not fall back to local dws") },
        )
        .await
        .unwrap_err();
        assert_eq!(selection_error.code, "dingtalk_account_changed");
        assert_eq!(
            selection_error.provider_code.as_deref(),
            Some("plugin_auth_account_selection_required")
        );

        let cloud_status = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["auth", "status", "--format", "json"]),
            |_| async { Err(AuthError("plugin_auth_device_not_granted")) },
            || async { None },
        )
        .await
        .unwrap();
        assert_eq!(
            cloud_status,
            json!({
                "success": true,
                "authenticated": false,
                "token_valid": false,
                "reason": "plugin_auth_device_not_granted"
            })
        );

        let cloud_profiles = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["profile", "list", "--format", "json"]),
            |_| async { Err(AuthError("plugin_auth_device_not_granted")) },
            || async { None },
        )
        .await
        .unwrap();
        assert_eq!(
            cloud_profiles,
            json!({"currentProfile": null, "profiles": []})
        );

        let desktop_fallback = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["profile", "list", "--format", "json"]),
            |_| async { Err(AuthError("plugin_auth_connection_not_found")) },
            || async { Some(Ok(json!({"currentProfile": "local:user", "profiles": []}))) },
        )
        .await
        .unwrap();
        assert_eq!(desktop_fallback["currentProfile"], "local:user");

        let reconnect_err = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["chat", "search", "--query", "ops", "--format", "json"]),
            |_| async { Err(AuthError("plugin_auth_reconnect_required")) },
            || async { panic!("reconnect_required must not fall back to local dws") },
        )
        .await
        .unwrap_err();
        assert_eq!(reconnect_err.code, "connector_auth_required");

        let download_fallback = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&[
                "chat",
                "message",
                "download-media",
                "--output",
                "/tmp/out.png",
            ]),
            |_| async { panic!("--output must never be forwarded to dws-account-auth") },
            || async { Some(Ok(json!({"success": true}))) },
        )
        .await
        .unwrap();
        assert_eq!(download_fallback, json!({"success": true}));

        let download_cloud_err = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&[
                "chat",
                "message",
                "download-media",
                "--output",
                "/tmp/out.png",
            ]),
            |_| async { panic!("--output must never be forwarded to dws-account-auth") },
            || async { None },
        )
        .await
        .unwrap_err();
        assert_eq!(download_cloud_err.code, "connection_cli_request_failed");

        assert_eq!(
            map_plugin_auth_error(AuthError("plugin_auth_timeout"), "dingtalk", "dingtalk").code,
            "connection_cli_timeout"
        );
        assert_eq!(
            map_plugin_auth_error(
                AuthError("plugin_auth_execution_timeout"),
                "dingtalk",
                "dingtalk"
            )
            .code,
            "connection_cli_timeout"
        );
        assert_eq!(
            map_plugin_auth_error(
                AuthError("plugin_auth_output_too_large"),
                "dingtalk",
                "dingtalk"
            )
            .code,
            "connection_cli_response_invalid"
        );
        assert_eq!(
            map_plugin_auth_error(
                AuthError("plugin_auth_execution_failed"),
                "dingtalk",
                "dingtalk"
            )
            .code,
            "connection_cli_request_failed"
        );
        assert_eq!(
            map_plugin_auth_error(
                AuthError("plugin_auth_backend_unavailable"),
                "dingtalk",
                "dingtalk"
            )
            .code,
            "connection_cli_request_unavailable"
        );
    }
}
