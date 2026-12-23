//! Bridge DingTalk connection reads and replies through `plugin_account_auth`.
use super::super::connection_managed_plugins::ManagedInstallation;
use super::{
    connection_tools::{
        parse_connection_tool_output, prepare_connection_tool_from_manifest, ToolAdmission,
    },
    AppIpcError,
};
use crate::plugin_account_auth::{
    broker, local_lifecycle, AuthError, ExecutionRequest, DINGTALK_SOURCE_IMAGE_COMMAND,
    MAX_DINGTALK_SOURCE_IMAGE_BYTES,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    fs,
    future::Future,
    io::{Cursor, Write},
    path::Path,
};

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

pub(super) async fn run_registered(
    root: &Path,
    manifest: &Value,
    connector_slug: &str,
    installation: ManagedInstallation,
    args: &[String],
    output: Option<&mut tempfile::NamedTempFile>,
    admit: &ToolAdmission<'_>,
) -> Result<Value, AppIpcError> {
    let broker = broker::connection_account()
        .await
        .filter(|account| account.scope() == &installation.account)
        .ok_or_else(|| {
            map_plugin_auth_error(
                AuthError("plugin_auth_broker_unavailable"),
                "dingtalk",
                connector_slug,
            )
        })?;
    if let Some(file) = output {
        if !dws_native_metadata(root).is_some_and(|metadata| {
            metadata["capabilities"]
                .as_array()
                .is_some_and(|capabilities| {
                    capabilities
                        .iter()
                        .any(|capability| capability == DINGTALK_SOURCE_IMAGE_COMMAND)
                })
        }) {
            return Err(AppIpcError::new(
                "connection_source_image_update_required",
                "Update the DingTalk plugin to read images with this account",
            ));
        }
        return download_source_image(&broker, connector_slug, installation, args, file).await;
    }
    if args
        .first()
        .is_some_and(|command| command == DINGTALK_SOURCE_IMAGE_COMMAND)
    {
        return Err(invalid_download());
    }
    let admission = || admit().map_err(|_| AuthError("stand_in_reply_authorization_revoked"));
    run_dingtalk_account_auth_with(
        root,
        manifest,
        connector_slug,
        installation.id,
        args,
        |request| broker.execute_checked(request, installation.checksum.clone(), &admission),
        |id, slug| broker.list_accounts(id, slug),
        || async { None },
    )
    .await
}

async fn download_source_image(
    broker: &broker::ConnectionAccount,
    connector_slug: &str,
    installation: ManagedInstallation,
    args: &[String],
    file: &mut tempfile::NamedTempFile,
) -> Result<Value, AppIpcError> {
    let (path, args) = args.split_last().ok_or_else(invalid_download)?;
    let args = args
        .strip_suffix(&["--output".to_owned()])
        .ok_or_else(invalid_download)?;
    if Path::new(path) != file.path() || uses_output_file(args) {
        return Err(invalid_download());
    }
    let (account_id, args) = strip_dingtalk_profile_arg(args)?;
    let account = account_id.ok_or_else(invalid_download)?;
    let expected = ["chat", "message", "download-media", "--type", "mediaId"];
    if !args
        .iter()
        .map(String::as_str)
        .take(expected.len())
        .eq(expected)
    {
        return Err(invalid_download());
    }
    let mut command = vec![DINGTALK_SOURCE_IMAGE_COMMAND.to_owned()];
    command.extend(args);
    let stdout = broker
        .execute(
            ExecutionRequest {
                installed_plugin_id: installation.id,
                connector_slug: connector_slug.to_owned(),
                account_id: Some(account),
                args: command,
                working_directory: None,
            },
            installation.checksum,
        )
        .await
        .map_err(|error| map_plugin_auth_error(error, "dingtalk", connector_slug))?;
    broker
        .authorize()
        .await
        .map_err(|error| map_plugin_auth_error(error, "dingtalk", connector_slug))?;
    write_source_image(&stdout, file)?;
    Ok(json!({"success":true}))
}

fn invalid_download() -> AppIpcError {
    AppIpcError::new(
        "connection_tool_denied",
        "Only a native source image download with a selected account is allowed",
    )
}

fn invalid_image() -> AppIpcError {
    AppIpcError::new(
        "connection_cli_response_invalid",
        "The DingTalk source download did not produce a valid image",
    )
}

fn write_source_image(stdout: &str, file: &mut tempfile::NamedTempFile) -> Result<(), AppIpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Download<'a> {
        image_base64: &'a str,
    }
    let download: Download<'_> = serde_json::from_str(stdout).map_err(|_| invalid_image())?;
    if download.image_base64.len() > MAX_DINGTALK_SOURCE_IMAGE_BYTES.div_ceil(3) * 4 {
        return Err(invalid_image());
    }
    let bytes = STANDARD
        .decode(download.image_base64)
        .map_err(|_| invalid_image())?;
    if bytes.len() > MAX_DINGTALK_SOURCE_IMAGE_BYTES {
        return Err(invalid_image());
    }
    let format = image::guess_format(&bytes).map_err(|_| invalid_image())?;
    if !matches!(
        format,
        image::ImageFormat::Png
            | image::ImageFormat::Jpeg
            | image::ImageFormat::Gif
            | image::ImageFormat::WebP
    ) {
        return Err(invalid_image());
    }
    let (width, height) = image::ImageReader::with_format(Cursor::new(&bytes), format)
        .into_dimensions()
        .map_err(|_| invalid_image())?;
    let maximum_pixels = image::Limits::default().max_alloc.unwrap_or(u64::MAX) / 4;
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > maximum_pixels {
        return Err(invalid_image());
    }
    file.as_file_mut()
        .write_all(&bytes)
        .map_err(|_| invalid_image())
}

pub(super) async fn try_run(
    root: &Path,
    manifest: &Value,
    connector_slug: &str,
    args: &[String],
    admit: &ToolAdmission<'_>,
) -> Option<Result<Value, AppIpcError>> {
    if !broker::is_available() && !has_profile(args) {
        return None;
    }
    match local_lifecycle::installed_plugin_id_for_connector(root, connector_slug).await {
        Ok(Some(installed_plugin_id)) => {
            // Only unbound device commands can use the independently selected CLI profile.
            // Registered sources and named profiles must keep their original authority.
            let check = |error| map_plugin_auth_error(error, "dingtalk", connector_slug);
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
            if permit.local && !has_profile(args) {
                let prepared = match prepare_connection_tool_from_manifest(
                    root,
                    manifest,
                    "dingtalk",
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
                run_dingtalk_account_auth_with(
                    root,
                    manifest,
                    connector_slug,
                    installed_plugin_id,
                    args,
                    |request| async move {
                        broker::execute_local_checked(request, &|| {
                            admit().map_err(|_| AuthError("stand_in_reply_authorization_revoked"))
                        })
                        .await
                    },
                    |id, slug| async move { broker::list_local_accounts(id, &slug).await },
                    || async {
                        match prepare_connection_tool_from_manifest(
                            root,
                            manifest,
                            "dingtalk",
                            connector_slug,
                        )
                        .await
                        {
                            Ok(prepared) => Some(prepared.run_checked(args, &checked).await),
                            Err(_) => None,
                        }
                    },
                )
                .await,
            )
        }
        Ok(None) => None,
        Err(error) if has_profile(args) => Some(Err(map_plugin_auth_error(
            error,
            "dingtalk",
            connector_slug,
        ))),
        Err(error) => Some(
            match prepare_connection_tool_from_manifest(root, manifest, "dingtalk", connector_slug)
                .await
            {
                Ok(prepared) => prepared.run_checked(args, admit).await,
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
async fn run_dingtalk_account_auth_with<F, Fut, A, AFut, L, LFut>(
    root: &Path,
    manifest: &Value,
    connector_slug: &str,
    installed_plugin_id: u64,
    args: &[String],
    execute_local: F,
    list_accounts: A,
    fallback_local: L,
) -> Result<Value, AppIpcError>
where
    F: Fn(ExecutionRequest) -> Fut,
    Fut: Future<Output = Result<String, AuthError>>,
    A: FnOnce(u64, String) -> AFut,
    AFut: Future<Output = Result<Vec<String>, AuthError>>,
    L: FnOnce() -> LFut,
    LFut: Future<Output = Option<Result<Value, AppIpcError>>>,
{
    let (account_id, stripped_args) = strip_dingtalk_profile_arg(args)?;
    let named_profile = account_id.is_some();
    if uses_output_file(args) {
        if !named_profile {
            if let Some(result) = fallback_local().await {
                return result;
            }
        }
        return Err(AppIpcError::new(
            "connection_cli_request_failed",
            "Image download is not supported by the account-authenticated DingTalk adapter",
        ));
    }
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
        Err(AuthError("plugin_auth_account_selection_required"))
            if command == DingTalkCommand::ListProfiles =>
        {
            list_multi_account_profiles(
                installed_plugin_id,
                connector_slug,
                &execute_local,
                list_accounts,
            )
            .await
        }
        Err(AuthError("stand_in_reply_authorization_revoked")) => Err(AppIpcError::new(
            "stand_in_reply_authorization_revoked",
            "Automatic reply authorization was revoked; reply was not sent",
        )),
        Err(error) => {
            if !named_profile && is_local_dws_fallback_error(command, error) {
                if let Some(result) = fallback_local().await {
                    return result;
                }
            }
            handle_dingtalk_account_auth_error(command, error, connector_slug)
        }
    }
}

async fn list_multi_account_profiles<F, Fut, A, AFut>(
    installed_plugin_id: u64,
    connector_slug: &str,
    execute_local: &F,
    list_accounts: A,
) -> Result<Value, AppIpcError>
where
    F: Fn(ExecutionRequest) -> Fut,
    Fut: Future<Output = Result<String, AuthError>>,
    A: FnOnce(u64, String) -> AFut,
    AFut: Future<Output = Result<Vec<String>, AuthError>>,
{
    let account_ids = match list_accounts(installed_plugin_id, connector_slug.to_owned()).await {
        Ok(ids) => ids,
        Err(AuthError("plugin_auth_invalid_operation")) => {
            return handle_dingtalk_account_auth_error(
                DingTalkCommand::ListProfiles,
                AuthError("plugin_auth_account_selection_required"),
                connector_slug,
            );
        }
        Err(error) => {
            return handle_dingtalk_account_auth_error(
                DingTalkCommand::ListProfiles,
                error,
                connector_slug,
            );
        }
    };
    let mut statuses = BTreeSet::new();
    for account_id in account_ids {
        let request = ExecutionRequest {
            installed_plugin_id,
            connector_slug: connector_slug.to_owned(),
            account_id: Some(account_id),
            args: vec!["account-status".to_owned()],
            working_directory: None,
        };
        match execute_local(request).await {
            Ok(stdout) => {
                if let Some(identity) = parse_account_status_output(&stdout)? {
                    statuses.insert(identity);
                }
            }
            Err(error) if is_auth_required_error(error) => continue,
            Err(error) => return Err(map_plugin_auth_error(error, "dingtalk", connector_slug)),
        }
    }
    Ok(synthesize_list_profiles_many(&statuses))
}

// Message and search values are opaque even when they look like CLI options.
fn option_args(args: &[String]) -> impl Iterator<Item = &str> {
    let mut operand = false;
    args.iter().map(String::as_str).filter(move |arg| {
        if std::mem::take(&mut operand) {
            return false;
        }
        operand = matches!(*arg, "--text" | "--query");
        !operand
    })
}

fn has_profile(args: &[String]) -> bool {
    option_args(args).any(|arg| arg == "--profile" || arg.starts_with("--profile="))
}

fn uses_output_file(args: &[String]) -> bool {
    option_args(args).any(|arg| {
        let name = arg.split('=').next().unwrap_or(arg);
        name == "--output"
            || name == "-o"
            || (name.starts_with("-o") && !name.starts_with("--"))
            || (name.starts_with('-')
                && !name.starts_with("--")
                && !name.starts_with("-f")
                && name[1..].contains('o'))
    })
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
    let version = dws_native_metadata(root)
        .and_then(|metadata| {
            metadata["upstreamVersion"]
                .as_str()
                .map(str::trim)
                .filter(|version| !version.is_empty())
                .map(str::to_owned)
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

fn dws_native_metadata(root: &Path) -> Option<Value> {
    let (platform, file_name) = dws_native_platform()?;
    let metadata_path = root.join("scripts/native").join(platform).join(file_name);
    let metadata = fs::symlink_metadata(&metadata_path).ok()?;
    if !metadata.is_file() || metadata.len() > 65_536 {
        return None;
    }
    serde_json::from_slice(&fs::read(metadata_path).ok()?).ok()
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
    let mut statuses = BTreeSet::new();
    if let Some(identity) = status {
        statuses.insert(identity);
    }
    synthesize_list_profiles_many(&statuses)
}

fn synthesize_list_profiles_many(statuses: &BTreeSet<(String, String)>) -> Value {
    if statuses.len() == 1 {
        let (corp_id, user_id) = statuses.iter().next().expect("single status");
        let profile = format!("{corp_id}:{user_id}");
        return json!({
            "currentProfile": profile,
            "profiles": [{
                "profile": profile,
                "corpId": corp_id,
                "userId": user_id,
                "isCurrent": true,
                "isOrgCurrent": true,
                "status": "active",
            }],
        });
    }
    let profiles: Vec<Value> = statuses
        .iter()
        .map(|(corp_id, user_id)| {
            json!({
                "profile": format!("{corp_id}:{user_id}"),
                "corpId": corp_id,
                "userId": user_id,
                "isCurrent": false,
                "isOrgCurrent": false,
                "status": "active",
            })
        })
        .collect();
    json!({
        "currentProfile": Value::Null,
        "profiles": profiles,
    })
}

fn is_local_dws_fallback_error(command: DingTalkCommand, error: AuthError) -> bool {
    match command {
        DingTalkCommand::AuthStatus | DingTalkCommand::ListProfiles => matches!(
            error.0,
            "plugin_auth_device_not_granted"
                | "plugin_auth_disconnected"
                | "plugin_auth_connection_not_found"
                | "plugin_auth_backend_unavailable"
                | "plugin_auth_broker_unavailable"
                | "plugin_auth_plugin_not_found"
                | "plugin_auth_not_supported"
                | "plugin_auth_package_sync_required"
        ),
        // Business commands (including replies) must never fall back to local dws
        // on cancellation or ambiguous backend unavailability where broker execution
        // may already have run.
        DingTalkCommand::Business => matches!(
            error.0,
            "plugin_auth_device_not_granted"
                | "plugin_auth_disconnected"
                | "plugin_auth_connection_not_found"
                | "plugin_auth_broker_unavailable"
                | "plugin_auth_plugin_not_found"
                | "plugin_auth_not_supported"
                | "plugin_auth_package_sync_required"
        ),
    }
}

fn is_auth_required_error(error: AuthError) -> bool {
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

fn is_auth_status_pending_error(error: AuthError) -> bool {
    matches!(
        error.0,
        "plugin_auth_recovery_pending"
            | "plugin_auth_source_unavailable"
            | "plugin_auth_source_retry_pending"
            | "plugin_auth_refresh_required"
            | "plugin_auth_refresh_in_progress"
            | "plugin_auth_owner_unavailable"
    )
}

fn handle_dingtalk_account_auth_error(
    command: DingTalkCommand,
    error: AuthError,
    connector_slug: &str,
) -> Result<Value, AppIpcError> {
    if is_auth_required_error(error)
        || (command == DingTalkCommand::AuthStatus && is_auth_status_pending_error(error))
    {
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

#[cfg(test)]
#[path = "dingtalk_account_auth_tests.rs"]
mod tests;
