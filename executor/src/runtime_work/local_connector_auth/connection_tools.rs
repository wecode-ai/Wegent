//! Execute plugin-declared tool binaries with isolated JSON output handling.
use super::super::connection_managed_plugins::ManagedInstallation;
use super::*;
use tokio::io::{AsyncRead, AsyncReadExt};

pub(crate) type ToolAdmission<'a> = dyn Fn() -> Result<(), AppIpcError> + Sync + 'a;

const MAX_TOOL_OUTPUT_BYTES: usize = 8 * 1024 * 1024;

pub(crate) struct PreparedPluginTool {
    command: Command,
    tool: PathBuf,
    plugin_key: String,
    connector_slug: String,
    dws: bool,
}

impl PreparedPluginTool {
    pub(super) async fn run_checked(
        self,
        args: &[String],
        admit: &ToolAdmission<'_>,
    ) -> Result<Value, AppIpcError> {
        admit()?;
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
    user: i64,
    args: &[String],
) -> Result<Value, AppIpcError> {
    run_declared_plugin_tool_checked(plugin_key, tool_id, user, args, &|| Ok(())).await
}

pub(crate) async fn run_declared_plugin_tool_checked(
    plugin_key: &str,
    tool_id: &str,
    user: i64,
    args: &[String],
    admit: &ToolAdmission<'_>,
) -> Result<Value, AppIpcError> {
    let (root, connector_slug, installed_id) =
        resolve_declared_plugin_target(plugin_key, tool_id).await?;
    if user > 0
        && installed_id
            .as_ref()
            .is_some_and(|installation| installation.account["userId"].as_i64() != Some(user))
    {
        return Err(super::super::connection_managed_plugins::unavailable());
    }
    run_connection_tool_checked(
        &root,
        plugin_key,
        &connector_slug,
        None,
        args,
        installed_id,
        None,
        admit,
    )
    .await
}

type DeclaredPluginTarget = (PathBuf, String, Option<ManagedInstallation>);

fn resolve_declared_plugin_target<'a>(
    plugin_key: &'a str,
    tool_id: &'a str,
) -> futures_util::future::BoxFuture<'a, Result<DeclaredPluginTarget, AppIpcError>> {
    // Erase the MCP-handler/app-server startup future cycle without changing execution.
    Box::pin(async move {
        let root = super::super::connection_managed_plugins::ManagedPlugins::load(None)
            .await?
            .reply_root(plugin_key)?;
        let (root, installed_id) = match root {
            Some((root, installed_id)) => (root, Some(installed_id)),
            None => {
                let client =
                    crate::agents::CodexAppServerClient::new(crate::agents::resolve_codex_binary());
                let installed =
                    super::super::connection_dependencies::legacy_inventory(&client).await?;
                let (plugin, source) =
                    super::super::connection_dependencies::installed_plugin_by_key(
                        &installed, plugin_key,
                    )?;
                let root = super::super::connection_cli::dependency_root(
                    &plugin,
                    &source,
                    &crate::agents::wework_codex_home(),
                )?;
                (root, None)
            }
        };
        let target = connection_auth_target(&root, plugin_key, &json!({"toolId":tool_id}))?;
        let connector_slug = target["connectorSlug"]
            .as_str()
            .ok_or_else(|| AppIpcError::new("local_auth_invalid", "Missing connector identity"))?
            .to_owned();
        Ok((root, connector_slug, installed_id))
    })
}

#[cfg(test)]
pub(crate) async fn run_connection_tool(
    root: &Path,
    plugin_key: &str,
    connector_slug: &str,
    args: &[String],
) -> Result<Value, AppIpcError> {
    run_connection_tool_with_installation(root, plugin_key, connector_slug, None, args, None, None)
        .await
}

pub(in crate::runtime_work) async fn list_connection_accounts(
    root: &Path,
    plugin_key: &str,
    connector_slug: &str,
    installation: Option<ManagedInstallation>,
) -> Result<Vec<String>, AppIpcError> {
    super::account_auth_bridge::list_accounts(root, plugin_key, connector_slug, installation).await
}

pub(in crate::runtime_work) async fn run_connection_tool_with_installation(
    root: &Path,
    plugin_key: &str,
    connector_slug: &str,
    account_id: Option<String>,
    args: &[String],
    installation: Option<ManagedInstallation>,
    output: Option<&mut tempfile::NamedTempFile>,
) -> Result<Value, AppIpcError> {
    run_connection_tool_checked(
        root,
        plugin_key,
        connector_slug,
        account_id,
        args,
        installation,
        output,
        &|| Ok(()),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(in crate::runtime_work) async fn run_connection_tool_checked(
    root: &Path,
    plugin_key: &str,
    connector_slug: &str,
    account_id: Option<String>,
    args: &[String],
    installation: Option<ManagedInstallation>,
    output: Option<&mut tempfile::NamedTempFile>,
    admit: &ToolAdmission<'_>,
) -> Result<Value, AppIpcError> {
    let manifest = read_plugin_manifest(root)?;
    if manifest["name"].as_str() != Some(plugin_key) {
        return Err(AppIpcError::new(
            "connection_dependency_denied",
            "Installed plugin manifest identity does not match",
        ));
    }
    if plugin_key == "dingtalk" {
        if let Some(installation) = installation {
            if super::dingtalk_account_auth::has_account_auth(&manifest, connector_slug) {
                return super::dingtalk_account_auth::run_registered(
                    root,
                    &manifest,
                    connector_slug,
                    installation,
                    account_id,
                    args,
                    output,
                    admit,
                )
                .await;
            }
        } else if let Some(result) = super::dingtalk_account_auth::try_run(
            root,
            &manifest,
            connector_slug,
            account_id.clone(),
            args,
            admit,
        )
        .await
        {
            return result;
        }
    } else if super::account_auth_bridge::has_account_auth(&manifest, connector_slug) {
        if let Some(installation) = installation {
            return super::account_auth_bridge::run_registered(
                plugin_key,
                connector_slug,
                installation,
                account_id,
                args,
                admit,
            )
            .await;
        } else if let Some(result) = super::account_auth_bridge::try_run_local(
            root,
            &manifest,
            plugin_key,
            connector_slug,
            account_id.clone(),
            args,
            admit,
        )
        .await
        {
            return result;
        }
    }
    if account_id
        .as_deref()
        .is_some_and(|id| !id.trim().is_empty())
    {
        return Err(AppIpcError::new(
            "connector_auth_required",
            format!("pluginKey={plugin_key} connectorSlug={connector_slug}"),
        ));
    }
    prepare_connection_tool_from_manifest(root, &manifest, plugin_key, connector_slug)
        .await?
        .run_checked(args, admit)
        .await
}

pub(super) async fn prepare_connection_tool_from_manifest(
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

pub(super) fn parse_connection_tool_output(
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
    async fn dingtalk_tool_checks_current_admission_before_spawning() {
        let tool = PreparedPluginTool {
            command: Command::new("unavailable-dingtalk-test-tool"),
            tool: PathBuf::from("unavailable-dingtalk-test-tool"),
            plugin_key: "dingtalk".into(),
            connector_slug: "dingtalk".into(),
            dws: true,
        };
        let error = tool
            .run_checked(&[], &|| {
                Err(AppIpcError::new(
                    "stand_in_reply_authorization_revoked",
                    "Revoked",
                ))
            })
            .await
            .unwrap_err();
        assert_eq!(error.code, "stand_in_reply_authorization_revoked");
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

    #[cfg(unix)]
    #[tokio::test]
    async fn explicit_account_id_never_falls_back_to_unbound_local_auth_cli() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let marker = root.join("executed");
        let script = root.join("local-tool.sh");
        fs::write(
            &script,
            format!(
                "#!/bin/sh\ntouch {}\nprintf '{{\"success\":true}}'\n",
                marker.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir(root.join(".codex-plugin")).unwrap();
        fs::write(
            root.join(".codex-plugin/plugin.json"),
            json!({
                "name": "mail-plugin",
                "connectors": [{
                    "slug": "mail-local",
                    "localAuth": {
                        "kind": "cli",
                        "health": ["health"],
                        "start": ["login"],
                        "tool": {"id": "mail-cli", "path": script.to_string_lossy()}
                    }
                }]
            })
            .to_string(),
        )
        .unwrap();

        let err = run_connection_tool_checked(
            root,
            "mail-plugin",
            "mail-local",
            Some("alice@example.com".to_owned()),
            &[],
            None,
            None,
            &|| Ok(()),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "connector_auth_required");
        assert!(
            crate::runtime_work::connection_action_lease::is_pre_delivery_rejection(&err),
            "failing closed on unbound explicit accountId must be a pre-delivery rejection"
        );
        assert!(
            !marker.exists(),
            "raw local CLI must not execute when explicit accountId cannot be bound"
        );
    }
}
