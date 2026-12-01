//! Execute plugin-declared tool binaries with isolated JSON output handling.
use super::*;
use tokio::io::{AsyncRead, AsyncReadExt};

const MAX_TOOL_OUTPUT_BYTES: usize = 8 * 1024 * 1024;

pub(crate) struct PreparedPluginTool {
    command: Command,
    tool: PathBuf,
    plugin_key: String,
    connector_slug: String,
    dws: bool,
}

impl PreparedPluginTool {
    pub(crate) async fn run(self, args: &[String]) -> Result<Value, AppIpcError> {
        let mut result = run_tool_command(
            self.command,
            &self.tool,
            args,
            &self.plugin_key,
            &self.connector_slug,
        )
        .await?;
        if self.dws && args == ["version", "--format", "json"] {
            let source = dws_component_source(
                &self.tool,
                env::var_os("DWS_BINARY_PATH").as_deref().map(Path::new),
                env::var_os("WEWORK_COMPONENT_DWS_PATH")
                    .as_deref()
                    .map(Path::new),
                env::var("WEWORK_COMPONENT_DWS_SOURCE").ok().as_deref(),
            );
            let fields = result.as_object_mut().ok_or_else(|| {
                AppIpcError::new(
                    "connection_cli_response_invalid",
                    "DWS version must be a JSON object",
                )
            })?;
            fields.insert("componentSource".to_owned(), json!(source));
        }
        Ok(result)
    }
}

pub(crate) fn connection_auth_target(
    root: &Path,
    plugin_key: &str,
    declaration: &Value,
) -> Result<Value, AppIpcError> {
    let manifest = read_plugin_manifest(root)?;
    if manifest["name"].as_str() != Some(plugin_key) {
        return Err(AppIpcError::new(
            "connection_dependency_denied",
            "Installed plugin manifest identity does not match",
        ));
    }
    let connectors: Vec<&Value> = manifest["connectors"]
        .as_array()
        .into_iter()
        .flatten()
        .collect();
    let local_matches: Vec<&Value> = connectors
        .iter()
        .copied()
        .filter(|connector| {
            connector["localAuth"].is_object()
                && if let Some(tool) = declaration["toolId"].as_str() {
                    connector["localAuth"]["tool"]["id"].as_str() == Some(tool)
                } else {
                    connector["slug"] == declaration["connectorSlug"]
                }
        })
        .collect();
    let matches = if !local_matches.is_empty() {
        local_matches
    } else {
        let declared_slug = declaration["connectorSlug"]
            .as_str()
            .filter(|slug| !slug.is_empty());
        let dingtalk_dws =
            plugin_key == "dingtalk" && declaration["toolId"].as_str() == Some("dws");
        connectors
            .into_iter()
            .filter(|connector| {
                connector["accountAuth"].is_object()
                    && !connector["localAuth"].is_object()
                    && (declared_slug.is_some_and(|slug| connector["slug"].as_str() == Some(slug))
                        || (dingtalk_dws && connector["slug"].as_str() == Some("dingtalk")))
            })
            .collect()
    };
    if matches.len() != 1 {
        return Err(AppIpcError::new(
            "connection_tool_unavailable",
            "The dependency must declare one matching localAuth tool",
        ));
    }
    let slug = matches[0]["slug"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppIpcError::new("local_auth_invalid", "Missing connector identity"))?;
    if matches[0]["localAuth"].is_object() {
        parse_local_auth_spec(&manifest, Some(slug))?;
    }
    Ok(json!({"pluginKey":plugin_key,"connectorSlug":slug}))
}

// Replies retain the existing source-bound permission checks in the caller.
pub(crate) async fn run_declared_plugin_tool(
    plugin_key: &str,
    tool_id: &str,
    args: &[String],
) -> Result<Value, AppIpcError> {
    let (root, connector_slug) = resolve_declared_plugin_target(plugin_key, tool_id).await?;
    run_connection_tool(&root, plugin_key, &connector_slug, args).await
}

fn resolve_declared_plugin_target<'a>(
    plugin_key: &'a str,
    tool_id: &'a str,
) -> futures_util::future::BoxFuture<'a, Result<(PathBuf, String), AppIpcError>> {
    // Erase the MCP-handler/app-server startup future cycle without changing execution.
    Box::pin(async move {
        let client =
            crate::agents::CodexAppServerClient::new(crate::agents::resolve_codex_binary());
        let installed = client
            .request("plugin/installed", json!({"cwds":[]}))
            .await
            .map_err(|_| {
                AppIpcError::new(
                    "dependency_unavailable",
                    "Cannot read Codex dependency inventory",
                )
            })?;
        let (plugin, source) =
            super::super::connection_dependencies::installed_plugin_by_key(&installed, plugin_key)?;
        let root = super::super::connection_cli::dependency_root(
            &plugin,
            &source,
            &crate::agents::wework_codex_home(),
        )?;
        let target = connection_auth_target(&root, plugin_key, &json!({"toolId":tool_id}))?;
        let connector_slug = target["connectorSlug"]
            .as_str()
            .ok_or_else(|| AppIpcError::new("local_auth_invalid", "Missing connector identity"))?
            .to_owned();
        Ok((root, connector_slug))
    })
}

pub(crate) async fn run_connection_tool(
    root: &Path,
    plugin_key: &str,
    connector_slug: &str,
    args: &[String],
) -> Result<Value, AppIpcError> {
    let manifest = read_plugin_manifest(root)?;
    if manifest["name"].as_str() != Some(plugin_key) {
        return Err(AppIpcError::new(
            "connection_dependency_denied",
            "Installed plugin manifest identity does not match",
        ));
    }
    if plugin_key == "dingtalk" && crate::plugin_account_auth::broker::is_available() {
        match crate::plugin_account_auth::local_lifecycle::installed_plugin_id_for_connector(
            root,
            connector_slug,
        ) {
            Ok(Some(installed_plugin_id)) => {
                return run_dingtalk_account_auth_with(
                    root,
                    &manifest,
                    connector_slug,
                    installed_plugin_id,
                    args,
                    crate::plugin_account_auth::broker::execute_local,
                    || async {
                        match prepare_connection_tool_from_manifest(
                            root,
                            &manifest,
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
                .await;
            }
            Ok(None) => {}
            Err(error) => {
                return match prepare_connection_tool_from_manifest(
                    root,
                    &manifest,
                    plugin_key,
                    connector_slug,
                )
                .await
                {
                    Ok(prepared) => prepared.run(args).await,
                    Err(_) => Err(map_plugin_auth_error(error, plugin_key, connector_slug)),
                };
            }
        }
    }
    prepare_connection_tool_from_manifest(root, &manifest, plugin_key, connector_slug)
        .await?
        .run(args)
        .await
}

async fn prepare_connection_tool_from_manifest(
    root: &Path,
    manifest: &Value,
    plugin_key: &str,
    connector_slug: &str,
) -> Result<PreparedPluginTool, AppIpcError> {
    let spec = parse_local_auth_spec(manifest, Some(connector_slug))?;
    let tool = resolve_auth_tool(spec.tool.as_ref(), false)
        .await?
        .ok_or_else(|| {
            AppIpcError::new(
                "local_auth_tool_missing",
                "The dependency must declare a localAuth tool",
            )
        })?;
    Ok(PreparedPluginTool {
        command: prepare_tool_command(root, &tool).await?,
        tool,
        plugin_key: plugin_key.to_owned(),
        connector_slug: connector_slug.to_owned(),
        dws: plugin_key == "dingtalk"
            && spec.tool.as_ref().map(LocalAuthToolSpec::id) == Some("dws"),
    })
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
    F: FnOnce(crate::plugin_account_auth::ExecutionRequest) -> Fut,
    Fut: std::future::Future<Output = Result<String, crate::plugin_account_auth::AuthError>>,
    L: FnOnce() -> LFut,
    LFut: std::future::Future<Output = Option<Result<Value, AppIpcError>>>,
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
    let request = crate::plugin_account_auth::ExecutionRequest {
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

fn is_local_dws_fallback_error(error: crate::plugin_account_auth::AuthError) -> bool {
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

fn is_auth_required_error(error: crate::plugin_account_auth::AuthError) -> bool {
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
    error: crate::plugin_account_auth::AuthError,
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

fn map_plugin_auth_error(
    error: crate::plugin_account_auth::AuthError,
    plugin_key: &str,
    connector_slug: &str,
) -> AppIpcError {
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

fn dws_component_source(
    actual: &Path,
    configured: Option<&Path>,
    component: Option<&Path>,
    component_source: Option<&str>,
) -> &'static str {
    if component == Some(actual) {
        match component_source {
            Some("managed") => return "managed",
            Some("bundled") => return "bundled",
            _ => {}
        }
    }
    if configured == Some(actual) {
        "external"
    } else {
        "bundled"
    }
}

#[cfg(test)]
async fn run_tool_json(
    root: &Path,
    tool: &Path,
    args: &[String],
    plugin_key: &str,
    connector_slug: &str,
) -> Result<Value, AppIpcError> {
    let command = prepare_tool_command(root, tool).await?;
    run_tool_command(command, tool, args, plugin_key, connector_slug).await
}

async fn prepare_tool_command(root: &Path, tool: &Path) -> Result<Command, AppIpcError> {
    let requires_python = tool
        .to_str()
        .is_some_and(crate::python_runtime::is_python_program);
    let selected = if requires_python && crate::python_runtime::managed_python_bridge_configured() {
        Some(
            crate::python_runtime::prepare_plugin_python(root, true)
                .await
                .map_err(|message| AppIpcError::new("python_runtime_unavailable", message))?,
        )
    } else {
        None
    };
    let mut command = Command::new(
        selected
            .as_ref()
            .map_or(tool, |python| python.path.as_path()),
    );
    if let Some(selected) = &selected {
        selected
            .configure(&mut command)
            .map_err(|message| AppIpcError::new("python_runtime_unavailable", message))?;
        if tool
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("py"))
        {
            command.arg(tool);
        }
    }
    crate::process::hide_windows_console(&mut command);
    command
        .current_dir(root)
        .envs(crate::plugin_account_auth::broker::environment())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if requires_python && selected.is_none() {
        crate::python_runtime::isolate_python_environment(&mut command)
            .map_err(|message| AppIpcError::new("python_runtime_unavailable", message))?;
    }
    Ok(command)
}

async fn run_tool_command(
    mut command: Command,
    tool: &Path,
    args: &[String],
    plugin_key: &str,
    connector_slug: &str,
) -> Result<Value, AppIpcError> {
    let mut child = command.args(args).spawn().map_err(|_cause| {
        #[cfg(test)]
        eprintln!(
            "Connection tool spawn failed: kind={:?} os_error={:?}",
            _cause.kind(),
            _cause.raw_os_error()
        );
        AppIpcError::new(
            "connection_cli_unavailable",
            "Plugin tool could not be started",
        )
    })?;
    let stdout = child.stdout.take().expect("piped plugin stdout");
    let stderr = child.stderr.take().expect("piped plugin stderr");
    let output = tokio::time::timeout(Duration::from_secs(40), async {
        let (stdout, stderr) = tokio::try_join!(
            read_tool_stdout(stdout, MAX_TOOL_OUTPUT_BYTES),
            read_tool_stdout(stderr, MAX_TOOL_OUTPUT_BYTES)
        )?;
        let status = child
            .wait()
            .await
            .map_err(|_| AppIpcError::new("connection_cli_failed", "Plugin tool wait failed"))?;
        Ok::<_, AppIpcError>(std::process::Output {
            stdout,
            stderr,
            status,
        })
    })
    .await
    .map_err(|_| AppIpcError::new("connection_cli_timeout", "Plugin tool request timed out"))??;
    let result = parse_connection_tool_streams(
        &output.stdout,
        &output.stderr,
        output.status.success(),
        plugin_key,
        connector_slug,
    );
    if let Err(error) = &result {
        log_tool_failure(tool, plugin_key, connector_slug, &output, error);
    }
    result
}

fn log_tool_failure(
    tool: &Path,
    plugin_key: &str,
    connector_slug: &str,
    output: &std::process::Output,
    error: &AppIpcError,
) {
    let mut diagnostic = output_diagnostic(
        &output.stdout,
        output.status.success(),
        output.status.code(),
    );
    let stderr = output_diagnostic(
        &output.stderr,
        output.status.success(),
        output.status.code(),
    );
    diagnostic["stderrBytes"] = json!(output.stderr.len());
    diagnostic["stderrJsonError"] = stderr["jsonError"].clone();
    diagnostic["stderrFirstKind"] = stderr["firstKind"].clone();
    diagnostic["category"] = json!(error.code);
    for bytes in [&output.stdout, &output.stderr] {
        if let Ok(value) = serde_json::from_slice::<Value>(bytes) {
            if let Some(code) =
                tool_error_code(&value).filter(|code| super::diagnostics::identifier(code))
            {
                diagnostic["providerCode"] = json!(code);
                break;
            }
        }
    }
    crate::logging::log_executor_event(
        "Connection tool output rejected",
        &[
            ("plugin_key", plugin_key.to_owned()),
            ("connector_slug", connector_slug.to_owned()),
            (
                "tool",
                tool.file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
            ),
            ("diagnostic", diagnostic.to_string()),
        ],
    );
}

fn parse_connection_tool_streams(
    stdout: &[u8],
    stderr: &[u8],
    success: bool,
    plugin_key: &str,
    connector_slug: &str,
) -> Result<Value, AppIpcError> {
    let stdout_value = serde_json::from_slice::<Value>(stdout).ok();
    let stderr_value = serde_json::from_slice::<Value>(stderr).ok();
    let use_stderr = !success
        && !stdout_value.as_ref().is_some_and(declared_tool_failure)
        && stderr_value.as_ref().is_some_and(declared_tool_failure);
    if plugin_key == "dingtalk"
        && !success
        && stderr_value.is_none()
        && !stdout_value.as_ref().is_some_and(declared_tool_failure)
        && stderr.split(|byte| *byte == b'\n').any(|line| {
            serde_json::from_slice::<Value>(line).is_ok_and(|value| dws_permission_missing(&value))
        })
    {
        return Err(dws_permission_error());
    }
    parse_connection_tool_output(
        if use_stderr { stderr } else { stdout },
        success,
        plugin_key,
        connector_slug,
    )
}

fn tool_error_code(value: &Value) -> Option<&str> {
    value["error"]["code"]
        .as_str()
        .or_else(|| value["errorCode"].as_str())
        .or_else(|| value["code"].as_str())
}

fn declared_tool_failure(value: &Value) -> bool {
    value["success"] == false
        || value["ok"] == false
        || value["error"].is_object()
        || tool_error_code(value).is_some()
}

fn dws_permission_missing(value: &Value) -> bool {
    value["success"] == false
        && value["code"] == "PAT_SCOPE_AUTH_REQUIRED"
        && value["data"]["errorType"] == "missing_scope"
}

fn dws_permission_error() -> AppIpcError {
    AppIpcError::new(
        "dingtalk_permissions_required",
        "DingTalk requires additional permission for this action",
    )
}

// Only structural metadata may leave the CLI boundary; never include output or arguments.
fn output_diagnostic(bytes: &[u8], success: bool, exit_code: Option<i32>) -> Value {
    let first = bytes.iter().find(|byte| !byte.is_ascii_whitespace());
    let first_kind = match first {
        None => "empty",
        Some(b'{') => "object",
        Some(b'[') => "array",
        Some(_) => "other",
    };
    let error = serde_json::from_slice::<Value>(bytes).err();
    json!({
        "stdoutBytes":bytes.len(),
        "exitSuccess":success,
        "exitCode":exit_code,
        "utf8":std::str::from_utf8(bytes).is_ok(),
        "bom":bytes.starts_with(&[0xef,0xbb,0xbf]),
        "firstKind":first_kind,
        "jsonError":error.as_ref().map(|error|format!("{:?}",error.classify())),
        "line":error.as_ref().map(serde_json::Error::line),
        "column":error.as_ref().map(serde_json::Error::column),
    })
}

async fn read_tool_stdout(
    stdout: impl AsyncRead + Unpin,
    limit: usize,
) -> Result<Vec<u8>, AppIpcError> {
    let mut bytes = Vec::new();
    stdout
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| {
            AppIpcError::new(
                "connection_cli_failed",
                "Plugin tool output could not be read",
            )
        })?;
    if bytes.len() > limit {
        return Err(AppIpcError::new(
            "connection_cli_response_invalid",
            "Plugin tool response exceeded the size limit",
        ));
    }
    Ok(bytes)
}

fn parse_connection_tool_output(
    bytes: &[u8],
    success: bool,
    plugin_key: &str,
    connector_slug: &str,
) -> Result<Value, AppIpcError> {
    if bytes.len() > MAX_TOOL_OUTPUT_BYTES {
        return Err(AppIpcError::new(
            "connection_cli_response_invalid",
            "Plugin tool response exceeded the size limit",
        ));
    }
    let value: Value = serde_json::from_slice(bytes).map_err(|_| {
        AppIpcError::new(
            if success {
                "connection_cli_response_invalid"
            } else {
                "connection_cli_failed"
            },
            if success {
                "Plugin tool did not return JSON"
            } else {
                "Plugin tool exited without a structured outcome"
            },
        )
    })?;
    if !success || value["success"] == false || value["ok"] == false || value["error"].is_object() {
        if plugin_key == "dingtalk" && dws_permission_missing(&value) {
            return Err(dws_permission_error());
        }
        let code = tool_error_code(&value).unwrap_or("request_failed");
        if matches!(
            code,
            "need_login" | "AUTH_REQUIRED" | "connector_auth_required" | "NOT_LOGGED_IN"
        ) {
            return Err(AppIpcError::new(
                "connector_auth_required",
                format!("pluginKey={plugin_key} connectorSlug={connector_slug}"),
            ));
        }
        let declared_failure = declared_tool_failure(&value);
        let mut error = AppIpcError::new(
            if declared_failure && retryable_tool_request(code) {
                "connection_cli_request_unavailable"
            } else if declared_failure {
                "connection_cli_request_failed"
            } else {
                "connection_cli_failed"
            },
            if super::diagnostics::identifier(code) {
                format!("Plugin tool request failed ({code})")
            } else {
                "Plugin tool request failed".to_owned()
            },
        );
        error.provider_code = super::diagnostics::identifier(code).then(|| code.to_owned());
        return Err(error);
    }
    Ok(value)
}

fn retryable_tool_request(code: &str) -> bool {
    matches!(
        code,
        "request_failed"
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

#[cfg(test)]
mod connection_tool_tests {
    use super::*;

    #[test]
    fn reports_the_component_source_of_the_selected_binary() {
        let managed = Path::new("components/managed/dws");
        let standalone = Path::new("tools/dws");
        assert_eq!(
            dws_component_source(managed, Some(managed), Some(managed), Some("managed")),
            "managed"
        );
        assert_eq!(
            dws_component_source(standalone, Some(standalone), Some(managed), Some("managed")),
            "external"
        );
        assert_eq!(
            dws_component_source(Path::new("bin/dws"), Some(standalone), None, None),
            "bundled"
        );
    }

    #[test]
    fn distinguishes_missing_dingtalk_permission_from_expired_authentication() {
        let permission = br#"{"success":false,"code":"PAT_SCOPE_AUTH_REQUIRED","data":{"errorType":"missing_scope"}}"#;
        assert_eq!(
            parse_connection_tool_streams(b"", permission, false, "dingtalk", "dingtalk")
                .unwrap_err()
                .code,
            "dingtalk_permissions_required"
        );
        let noisy = [b"warning\n", permission.as_slice()].concat();
        assert_eq!(
            parse_connection_tool_streams(b"", &noisy, false, "dingtalk", "dingtalk")
                .unwrap_err()
                .code,
            "dingtalk_permissions_required"
        );
        assert_ne!(
            parse_connection_tool_streams(b"", b"403 Forbidden", false, "dingtalk", "dingtalk")
                .unwrap_err()
                .code,
            "dingtalk_permissions_required"
        );
    }

    #[cfg(unix)]
    fn tool_fixture(root: &Path, name: &str) -> PathBuf {
        // A checked-in inode cannot retain a writer inherited by parallel forks.
        let fixture =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/connection-tool-outcome.sh");
        let script = root.join(name);
        std::os::unix::fs::symlink(fixture, &script).unwrap();
        script
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn writable_tool_inodes_fail_before_structured_output_is_available() {
        use std::io::Write;
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("fresh-tool");
        let mut writer = fs::File::create(&script).unwrap();
        writer.write_all(b"#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
        let cause = std::process::Command::new(&script).spawn().unwrap_err();
        assert_eq!(cause.raw_os_error(), Some(libc::ETXTBSY));
        let error = run_tool_json(temp.path(), &script, &[], "plugin", "account")
            .await
            .unwrap_err();
        assert_eq!(error.code, "connection_cli_unavailable");
        drop(writer);
    }

    #[test]
    fn generic_and_transport_failures_retain_structured_causes_and_only_reads_get_retry_hints() {
        for code in [
            "request_failed",
            "NETWORK_ERROR",
            "SERVER_ERROR",
            "ECONNRESET",
            "ECONNREFUSED",
            "ETIMEDOUT",
            "EHOSTUNREACH",
            "ENETUNREACH",
            "EAI_AGAIN",
        ] {
            for stderr in [false, true] {
                let bytes = serde_json::to_vec(
                    &json!({"success":false,"error":{"code":code,"message":"private-token"}}),
                )
                .unwrap();
                let error = parse_connection_tool_streams(
                    if stderr { b"" } else { &bytes },
                    if stderr { &bytes } else { b"" },
                    false,
                    "plugin",
                    "account",
                )
                .unwrap_err();
                assert_eq!(error.code, "connection_cli_request_unavailable");
                assert_eq!(error.provider_code.as_deref(), Some(code));
                assert_eq!(
                    error.retry_after_ms, None,
                    "An action outcome cannot authorize replay"
                );
                assert!(!error.message.contains("private-token"));
                let read = crate::runtime_work::connection_cli::collection_read_error(error);
                assert_eq!(read.retry_after_ms, Some(30_000));
                assert_eq!(read.provider_code.as_deref(), Some(code));
            }
        }
        let bytes = br#"{"success":false,"error":{"message":"private-token"}}"#;
        let error = parse_connection_tool_output(bytes, false, "plugin", "account").unwrap_err();
        assert_eq!(error.provider_code.as_deref(), Some("request_failed"));
        assert_eq!(error.code, "connection_cli_request_unavailable");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn structured_generic_action_failure_is_never_replayed() {
        let temp = tempfile::tempdir().unwrap();
        let script = tool_fixture(temp.path(), "generic-action");
        let error = run_tool_json(temp.path(), &script, &[], "plugin", "account")
            .await
            .unwrap_err();
        assert_eq!(error.code, "connection_cli_request_unavailable");
        assert_eq!(error.retry_after_ms, None);
        assert_eq!(fs::read(temp.path().join("attempts")).unwrap(), b"x");
    }

    #[test]
    fn failed_process_output_is_not_classified_as_a_successful_malformed_response() {
        for stdout in [b"".as_slice(), b"not json".as_slice()] {
            let error = parse_connection_tool_output(stdout, false, "mail", "account").unwrap_err();
            assert_eq!(error.code, "connection_cli_failed");
            assert!(!error.message.contains("not json"));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn structured_stderr_errors_preserve_auth_identity_without_exposing_messages() {
        let temp = tempfile::tempdir().unwrap();
        let script = tool_fixture(temp.path(), "auth-stderr");
        let error = run_tool_json(temp.path(), &script, &[], "exact-plugin", "exact-connector")
            .await
            .unwrap_err();
        assert_eq!(error.code, "connector_auth_required");
        assert_eq!(
            error.message,
            "pluginKey=exact-plugin connectorSlug=exact-connector"
        );
        assert!(!error.message.contains("private-token"));
    }

    #[test]
    fn structured_stderr_rejections_never_become_retryable_reads_or_successes() {
        for code in [
            "FORBIDDEN",
            "403",
            "PERMISSION_DENIED",
            "EPERM",
            "EACCES",
            "CERTIFICATE_VERIFY_FAILED",
            "INVALID_ARGUMENT",
            "unknown_failure",
        ] {
            let stderr = serde_json::to_vec(
                &json!({"success":false,"error":{"code":code,"message":"private-token"}}),
            )
            .unwrap();
            let error = parse_connection_tool_streams(b"", &stderr, false, "plugin", "account")
                .unwrap_err();
            assert_eq!(error.code, "connection_cli_request_failed");
            assert_eq!(error.provider_code.as_deref(), Some(code));
            assert!(error.message.contains(code));
            assert!(!error.message.contains("private-token"));
            assert_eq!(
                crate::runtime_work::connection_cli::collection_read_error(error).retry_after_ms,
                None
            );
        }
        assert_eq!(
            parse_connection_tool_streams(b"", br#"{"success":true}"#, false, "plugin", "account")
                .unwrap_err()
                .code,
            "connection_cli_failed"
        );
        assert_eq!(
            parse_connection_tool_streams(
                b"bad json",
                br#"{"success":true}"#,
                true,
                "plugin",
                "account"
            )
            .unwrap_err()
            .code,
            "connection_cli_response_invalid"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unknown_action_failure_is_executed_once_without_a_retry_hint() {
        let temp = tempfile::tempdir().unwrap();
        let script = tool_fixture(temp.path(), "unknown-action");
        let error = run_tool_json(temp.path(), &script, &[], "plugin", "account")
            .await
            .unwrap_err();
        assert_eq!(error.code, "connection_cli_failed");
        assert_eq!(error.retry_after_ms, None);
        assert_eq!(fs::read(temp.path().join("attempts")).unwrap(), b"x");
        assert!(!error.message.contains("private"));
    }

    #[test]
    fn malformed_output_diagnostics_never_contain_response_contents() {
        let secret = "private-token-and-message";
        for bytes in [
            Vec::new(),
            format!("\u{feff}{secret}").into_bytes(),
            format!("{{\"token\":\"{secret}\"").into_bytes(),
            vec![0xff, 0xfe],
        ] {
            let diagnostic = output_diagnostic(&bytes, false, Some(2));
            assert_eq!(diagnostic["stdoutBytes"], bytes.len());
            assert_eq!(diagnostic["exitSuccess"], false);
            assert_eq!(diagnostic["exitCode"], 2);
            assert!(!diagnostic.to_string().contains(secret));
            assert!(diagnostic["jsonError"].is_string());
        }
        let bom = output_diagnostic(b"\xef\xbb\xbf{}", true, Some(0));
        assert_eq!(bom["bom"], true);
        assert_eq!(bom["utf8"], true);
        assert_eq!(bom["firstKind"], "other");
        let object = output_diagnostic(b"  {", true, Some(0));
        assert_eq!(object["firstKind"], "object");
        assert_eq!(object["jsonError"], "Eof");
        assert_eq!(
            output_diagnostic(b"\n ", true, Some(0))["firstKind"],
            "empty"
        );
    }

    #[test]
    fn connection_tool_identity_follows_the_installed_manifest_and_rejects_ambiguity() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join(".codex-plugin")).unwrap();
        for slug in ["dingtalk", "dingtalk-local"] {
            let connector = json!({"slug":slug,"localAuth":{"kind":"browser_oauth","health":["health"],"start":["login"],"tool":{"id":"dws","source":"bundled"}}});
            let path = root.path().join(".codex-plugin/plugin.json");
            fs::write(
                &path,
                json!({"name":"dingtalk","connectors":[connector.clone()]}).to_string(),
            )
            .unwrap();
            assert_eq!(
                connection_auth_target(root.path(), "dingtalk", &json!({"toolId":"dws"})).unwrap(),
                json!({"pluginKey":"dingtalk","connectorSlug":slug})
            );
            if slug == "dingtalk-local" {
                assert_eq!(
                    load_local_auth_spec(root.path(), Some("dingtalk"))
                        .unwrap_err()
                        .code,
                    "local_auth_missing"
                );
            }
            assert!(
                connection_auth_target(root.path(), "other", &json!({"toolId":"dws"})).is_err()
            );
            assert!(connection_auth_target(
                root.path(),
                "dingtalk",
                &json!({"toolId":"unrelated"})
            )
            .is_err());
            fs::write(
                &path,
                json!({"name":"dingtalk","connectors":[connector.clone(),connector]}).to_string(),
            )
            .unwrap();
            assert_eq!(
                connection_auth_target(root.path(), "dingtalk", &json!({"toolId":"dws"}))
                    .unwrap_err()
                    .code,
                "connection_tool_unavailable"
            );
        }
    }

    #[tokio::test]
    async fn connection_cli_rejects_oversized_stdout_before_the_process_closes_it() {
        use tokio::io::AsyncWriteExt;
        let (reader, mut writer) = tokio::io::duplex(16);
        writer.write_all(b"12345").await.unwrap();
        let error = tokio::time::timeout(Duration::from_secs(1), read_tool_stdout(reader, 4))
            .await
            .expect("output limit must not wait for EOF")
            .unwrap_err();
        assert_eq!(error.code, "connection_cli_response_invalid");
        drop(writer);
    }

    #[tokio::test]
    async fn connection_cli_accepts_an_exact_limit_and_reports_read_errors_without_partial_results()
    {
        assert_eq!(read_tool_stdout(&b"1234"[..], 4).await.unwrap(), b"1234");
        struct Broken;
        impl AsyncRead for Broken {
            fn poll_read(
                self: std::pin::Pin<&mut Self>,
                _: &mut std::task::Context<'_>,
                _: &mut tokio::io::ReadBuf<'_>,
            ) -> std::task::Poll<std::io::Result<()>> {
                std::task::Poll::Ready(Err(std::io::Error::other("untrusted error detail")))
            }
        }
        let error = read_tool_stdout(Broken, 4).await.unwrap_err();
        assert_eq!(error.code, "connection_cli_failed");
        assert!(!error.message.contains("untrusted"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn connection_cli_executes_arguments_literally_without_a_shell() {
        let temp = tempfile::tempdir().unwrap();
        let value = json!({"success":true,"value":"$(echo injected); `echo injected`"});
        let actual = run_tool_json(
            temp.path(),
            Path::new("/bin/echo"),
            &[value.to_string()],
            "mail",
            "account",
        )
        .await
        .unwrap();
        assert_eq!(actual, value);
    }

    #[tokio::test]
    async fn connection_cli_rejects_a_manifest_from_another_plugin_before_tool_resolution() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir(temp.path().join(".codex-plugin")).unwrap();
        fs::write(
            temp.path().join(".codex-plugin/plugin.json"),
            r#"{"name":"other","connectors":[]}"#,
        )
        .unwrap();
        assert_eq!(
            run_connection_tool(temp.path(), "mail", "account", &[])
                .await
                .unwrap_err()
                .code,
            "connection_dependency_denied"
        );
    }

    #[test]
    fn connection_cli_preserves_json_and_requires_a_successful_exit() {
        let bytes = br#"{"success":true,"result":{"items":[]}}"#;
        assert_eq!(
            parse_connection_tool_output(bytes, true, "mail", "account").unwrap()["result"]
                ["items"],
            json!([])
        );
        assert_eq!(
            parse_connection_tool_output(bytes, false, "mail", "account")
                .unwrap_err()
                .code,
            "connection_cli_failed"
        );
        assert_eq!(
            parse_connection_tool_output(b"not json", true, "mail", "account")
                .unwrap_err()
                .code,
            "connection_cli_response_invalid"
        );
        assert_eq!(
            parse_connection_tool_output(&vec![b' '; 8 * 1024 * 1024 + 1], true, "mail", "account")
                .unwrap_err()
                .code,
            "connection_cli_response_invalid"
        );
    }

    #[test]
    fn connection_cli_auth_errors_keep_declared_identity_and_network_failures_are_not_login_errors()
    {
        for code in [
            "need_login",
            "AUTH_REQUIRED",
            "connector_auth_required",
            "NOT_LOGGED_IN",
        ] {
            let bytes =
                serde_json::to_vec(&json!({"success":false,"error":{"code":code}})).unwrap();
            let error =
                parse_connection_tool_output(&bytes, false, "existing-plugin", "original-slug")
                    .unwrap_err();
            assert_eq!(error.code, "connector_auth_required");
            assert_eq!(
                error.message,
                "pluginKey=existing-plugin connectorSlug=original-slug"
            );
        }
        for code in ["FORBIDDEN", "403"] {
            let bytes = serde_json::to_vec(
                &json!({"success":false,"error":{"code":code,"message":"secret"}}),
            )
            .unwrap();
            let error = parse_connection_tool_output(&bytes, false, "mail", "account").unwrap_err();
            assert_eq!(error.code, "connection_cli_request_failed");
            assert!(!error.message.contains("secret"));
        }
    }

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
        use crate::plugin_account_auth::{AuthError, ExecutionRequest};

        let root = tempfile::tempdir().unwrap();
        let manifest = json!({"name": "dingtalk", "version": "1.2.3", "connectors": []});
        let args = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();

        // componentInfo falls back to manifest version when platform json is absent, and reads upstreamVersion when present.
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

        // authStatus & listProfiles synthesize DWS shapes from account-status.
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

        // Business/reply stdout passes through parse_connection_tool_output (PAT_SCOPE_AUTH_REQUIRED & AUTH_REQUIRED).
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

        // Multi-account ambiguity must NOT collapse into silent empty profiles.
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

        // Not-granted on cloud (no local dws) returns clean auth-required shapes, never local_auth_tool_missing.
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

        // Fallback-eligible miss transparently falls back to local dws when present.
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

        // Reconnect-required never falls back to detached local Keychain.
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

        // --output never invokes dws-account-auth; falls back to local dws or returns explicit error.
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

        // AuthError -> AppIpcError mapping checks.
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
