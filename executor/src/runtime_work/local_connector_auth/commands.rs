//! Execute commands from the selected local connector package.
use super::*;
use std::{env, process::Stdio};
use tokio::process::Command;

pub(super) async fn run_plugin_command(
    plugin_root: &Path,
    args: &[String],
    tool: Option<&Path>,
    timeout_seconds: u64,
) -> Result<Value, AppIpcError> {
    run_package_command(
        plugin_root,
        args,
        CommandOptions {
            tool,
            timeout_seconds,
            configuration: false,
            context: None,
        },
    )
    .await
}

pub(super) async fn run_plugin_command_with_context(
    plugin_root: &Path,
    args: &[String],
    tool: Option<&Path>,
    timeout_seconds: u64,
    context: Option<&Value>,
) -> Result<Value, AppIpcError> {
    run_package_command(
        plugin_root,
        args,
        CommandOptions {
            tool,
            timeout_seconds,
            configuration: false,
            context,
        },
    )
    .await
}

pub(crate) async fn run_configuration_command(
    plugin_root: &Path,
    args: &[String],
    timeout_seconds: u64,
) -> Result<Value, AppIpcError> {
    run_package_command(
        plugin_root,
        args,
        CommandOptions {
            tool: None,
            timeout_seconds,
            configuration: true,
            context: None,
        },
    )
    .await
}

struct CommandOptions<'a> {
    tool: Option<&'a Path>,
    timeout_seconds: u64,
    configuration: bool,
    context: Option<&'a Value>,
}

async fn run_package_command(
    plugin_root: &Path,
    args: &[String],
    options: CommandOptions<'_>,
) -> Result<Value, AppIpcError> {
    let mut invocation = diagnostics::Invocation::new(plugin_root);
    let result = async {
        let (requires_python, selected) =
            python::prepare_command(plugin_root, args, options.tool).await?;
        run_plugin_command_inner(
            plugin_root,
            args,
            &options,
            requires_python,
            selected.as_ref(),
            &invocation,
        )
        .await
    }
    .await;
    invocation.finish(result.as_ref().err().map(|error| error.code.as_str()));
    result
}

pub(super) struct PackageProcess {
    // Tree cleanup needs the root before its kill_on_drop runs.
    pub(super) tree: Option<wegent_subprocess::ProcessTreeGuard>,
    pub(super) child: tokio::process::Child,
}

pub(super) struct InteractiveProcess {
    pub(super) package: PackageProcess,
    #[cfg(unix)]
    pub(super) group: super::interactive_configuration::ProcessGroup,
}

fn prepare_package_command(
    plugin_root: &Path,
    args: &[String],
    options: &CommandOptions<'_>,
    requires_python: bool,
    selected: Option<&crate::python_runtime::PluginPythonInterpreter>,
) -> Result<Command, AppIpcError> {
    if args.is_empty() {
        return Err(AppIpcError::new(
            "local_auth_invalid",
            "Command arguments are required",
        ));
    }
    let program = if options.configuration {
        resolve_package_program(plugin_root, &args[0], cfg!(windows))?
    } else {
        resolve_program(plugin_root, &args[0])?
    };
    let rest = &args[1..];
    let direct = crate::python_runtime::is_python_program(&args[0]);
    let mut command = if let Some(selected) = selected.filter(|_| direct) {
        let mut command = Command::new(&selected.path);
        selected
            .configure(&mut command)
            .map_err(|message| AppIpcError::new("python_runtime_unavailable", message))?;
        if program
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("py"))
        {
            command.arg(&program);
        }
        command.args(rest);
        command
    } else {
        plugin_command(&program, rest)?
    };
    command
        .current_dir(plugin_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command.env_remove("WEGENT_PLUGIN_AUTH_CONTEXT");
    command.env_remove("WEGENT_PLUGIN_AUTH_BINDING_HOME");
    if options.configuration {
        for name in [
            "AUTH_TOKEN",
            "WEGENT_AUTH_TOKEN",
            "WEWORK_SPACE_AUTH_TOKEN",
            "WEGENT_RUNTIME_AUTH_TOKEN",
            "WEGENT_TURN_BROKER",
            "WEGENT_TURN_BROKER_TOKEN",
            "WEGENT_SKILL_IDENTITY_TOKEN",
            "WEGENT_PLUGIN_AUTH_BROKER",
            "WEGENT_PLUGIN_AUTH_BROKER_TOKEN",
            "WEGENT_PLUGIN_AUTH_MODE",
            "WEGENT_PLUGIN_AUTH_BINDING_HOME",
            "WEWORK_PLUGIN_CONFIGURATION_SESSION",
        ] {
            command.env_remove(name);
        }
    } else {
        command.envs(crate::plugin_account_auth::broker::environment());
    }
    if let Some(context) = options.context {
        command.env("WEGENT_PLUGIN_AUTH_CONTEXT", context.to_string());
    }
    if requires_python {
        let result = if let Some(selected) = selected.filter(|_| !direct) {
            selected.configure(&mut command)
        } else if selected.is_some() {
            Ok(())
        } else {
            crate::python_runtime::isolate_python_environment(&mut command)
        };
        result.map_err(|message| AppIpcError::new("python_runtime_unavailable", message))?;
    }
    if let Some(tool) = options.tool {
        command.env("WEGENT_LOCAL_AUTH_TOOL", tool);
    }
    Ok(command)
}

async fn spawn_package_command(
    mut command: Command,
    configuration: bool,
) -> Result<PackageProcess, AppIpcError> {
    let mut tree = if configuration {
        Some(
            wegent_subprocess::ProcessTreeGuard::prepare_child(&mut command).map_err(|_| {
                AppIpcError::new(
                    "plugin_configuration_failed",
                    "Cannot prepare the configuration process",
                )
            })?,
        )
    } else {
        None
    };
    let mut child = command
        .spawn()
        .map_err(|error| AppIpcError::new("local_auth_failed", error.to_string()))?;
    if let Some(tree) = &mut tree {
        if tree.attach_child(&child).is_err() {
            tree.terminate();
            let _ = child.kill().await;
            return Err(AppIpcError::new(
                "plugin_configuration_failed",
                "Cannot contain the configuration process",
            ));
        }
    }
    Ok(PackageProcess { child, tree })
}

pub(super) async fn prepare_interactive_configuration(
    plugin_root: &Path,
    args: &[String],
    timeout_seconds: u64,
) -> Result<Command, AppIpcError> {
    let (requires_python, selected) = python::prepare_command(plugin_root, args, None).await?;
    let options = CommandOptions {
        tool: None,
        timeout_seconds,
        configuration: true,
        context: None,
    };
    let mut command = prepare_package_command(
        plugin_root,
        args,
        &options,
        requires_python,
        selected.as_ref(),
    )?;
    command
        .stdin(Stdio::piped())
        .env("WEWORK_PLUGIN_CONFIGURATION_SESSION", "1");
    Ok(command)
}

pub(super) async fn spawn_configuration_command(
    command: Command,
) -> Result<InteractiveProcess, AppIpcError> {
    // Only interactive sessions own a Unix group; one-shot command lifetimes
    // and Windows job containment keep their existing behavior.
    #[cfg(unix)]
    {
        let mut command = command;
        let (child, group) = super::interactive_configuration::spawn_unix_process(&mut command)
            .map_err(|error| AppIpcError::new("plugin_configuration_failed", error.to_string()))?;
        Ok(InteractiveProcess {
            package: PackageProcess { child, tree: None },
            group,
        })
    }
    #[cfg(not(unix))]
    Ok(InteractiveProcess {
        package: spawn_package_command(command, true).await?,
    })
}

async fn run_plugin_command_inner(
    plugin_root: &Path,
    args: &[String],
    options: &CommandOptions<'_>,
    requires_python: bool,
    selected: Option<&crate::python_runtime::PluginPythonInterpreter>,
    invocation: &diagnostics::Invocation,
) -> Result<Value, AppIpcError> {
    let command = prepare_package_command(plugin_root, args, options, requires_python, selected)?;
    let mut process = spawn_package_command(
        command,
        options.configuration
            || options
                .context
                .is_some_and(|value| value["purpose"] == "managed_recovery"),
    )
    .await?;
    let child = &mut process.child;
    let tree = &mut process.tree;
    let mut stdout_pipe = child.stdout.take().expect("piped stdout");
    let stderr_pipe = child.stderr.take().expect("piped stderr");
    let collect = async {
        use tokio::io::AsyncReadExt;
        let stdout = async {
            let mut bytes = Vec::new();
            if options.configuration {
                (&mut stdout_pipe)
                    .take(64 * 1024 + 1)
                    .read_to_end(&mut bytes)
                    .await?;
                if bytes.len() > 64 * 1024 {
                    return Err(std::io::Error::other(
                        "Configuration output exceeds its limit",
                    ));
                }
            } else {
                stdout_pipe.read_to_end(&mut bytes).await?;
            }
            Ok(bytes)
        };
        let (stdout, stderr, status) = tokio::try_join!(
            stdout,
            diagnostics::read_stderr(stderr_pipe, |event| {
                if !options.configuration {
                    invocation.emit(event);
                }
            }),
            async {
                match tree {
                    Some(tree) => tree.wait_child(child).await,
                    None => child.wait().await,
                }
            }
        )?;
        Ok::<_, std::io::Error>(std::process::Output {
            stdout,
            stderr,
            status,
        })
    };
    let output = tokio::time::timeout(Duration::from_secs(options.timeout_seconds), collect).await;
    if options.configuration && !matches!(&output, Ok(Ok(_))) {
        if let Some(tree) = tree {
            tree.terminate();
        }
        let _ = child.kill().await;
        return Err(AppIpcError::new(
            "plugin_configuration_failed",
            "Plugin configuration did not complete",
        ));
    }
    let output = output
        .map_err(|_| AppIpcError::new("local_auth_timeout", "localAuth command timed out"))?
        .map_err(|error| AppIpcError::new("local_auth_failed", error.to_string()))?;

    if options.configuration && !output.status.success() {
        return Err(AppIpcError::new(
            "plugin_configuration_failed",
            "Plugin configuration command failed",
        ));
    }

    invocation.emit(json!({"stage": "process_exit", "status": if output.status.success() { "ok" } else { "failed" }, "exit_code": output.status.code()}));
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if options.configuration {
        let result: Value = serde_json::from_str(&stdout).map_err(|_| {
            AppIpcError::new(
                "plugin_configuration_failed",
                "Plugin configuration returned an invalid result",
            )
        })?;
        if result["status"] == "configured" {
            if let Some(tree) = tree {
                tree.disarm().map_err(|_| {
                    AppIpcError::new(
                        "plugin_configuration_failed",
                        "Cannot finish the configuration process",
                    )
                })?;
            }
        }
        return Ok(result);
    }
    if stdout.is_empty() {
        return Err(AppIpcError::new(
            "local_auth_failed",
            "localAuth command returned empty output",
        ));
    }
    let parsed: Value = serde_json::from_str(&stdout).map_err(|_| {
        AppIpcError::new(
            "local_auth_invalid_json",
            "localAuth command returned invalid JSON",
        )
    })?;
    // Non-zero exit is allowed for need_login/health failures when JSON is present.
    let _ = output.status;
    Ok(parsed)
}

pub(super) fn plugin_command(program: &Path, rest: &[String]) -> Result<Command, AppIpcError> {
    let search_paths = env::var_os("PATH")
        .map(|value| env::split_paths(&value).collect::<Vec<_>>())
        .unwrap_or_default();
    let system_root = env::var_os("SystemRoot")
        .or_else(|| env::var_os("WINDIR"))
        .map(PathBuf::from);
    plugin_command_for_platform(
        program,
        rest,
        cfg!(windows),
        &search_paths,
        system_root.as_deref(),
    )
}

pub(super) fn plugin_command_for_platform(
    program: &Path,
    rest: &[String],
    windows: bool,
    search_paths: &[PathBuf],
    system_root: Option<&Path>,
) -> Result<Command, AppIpcError> {
    if looks_like_shell_script(program) {
        let mut cmd = Command::new("sh");
        cmd.arg(interpreter_script_path(program));
        for arg in rest {
            cmd.arg(arg);
        }
        Ok(cmd)
    } else if program
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("ps1"))
    {
        let powershell_program = if windows {
            resolve_windows_powershell_program(search_paths, system_root)?
        } else {
            PathBuf::from("pwsh")
        };
        Ok(powershell_command(program, rest, &powershell_program))
    } else {
        let mut cmd = Command::new(program);
        for arg in rest {
            cmd.arg(arg);
        }
        Ok(cmd)
    }
}

pub(super) fn powershell_command(
    program: &Path,
    rest: &[String],
    powershell_program: &Path,
) -> Command {
    let mut cmd = Command::new(powershell_program);
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
    ]);
    cmd.arg(interpreter_script_path(program));
    for arg in rest {
        cmd.arg(arg);
    }
    cmd
}

fn interpreter_script_path(program: &Path) -> PathBuf {
    interpreter_script_path_with(program, same_canonical_file)
}

pub(super) fn interpreter_script_path_with(
    program: &Path,
    same_file: impl Fn(&Path, &Path) -> bool,
) -> PathBuf {
    let stripped = crate::path_compat::strip_windows_verbatim_prefix(program);
    if stripped == program || has_windows_normalized_segment(&stripped) {
        return program.to_path_buf();
    }
    if same_file(program, &stripped) {
        stripped
    } else {
        program.to_path_buf()
    }
}

pub(super) fn same_canonical_file(original: &Path, candidate: &Path) -> bool {
    match (fs::canonicalize(original), fs::canonicalize(candidate)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

fn has_windows_normalized_segment(path: &Path) -> bool {
    path.to_string_lossy()
        .split(['\\', '/'])
        .filter(|segment| !segment.is_empty())
        .any(|segment| {
            segment == "." || segment == ".." || segment.ends_with('.') || segment.ends_with(' ')
        })
}

pub(super) fn resolve_windows_powershell_program(
    search_paths: &[PathBuf],
    system_root: Option<&Path>,
) -> Result<PathBuf, AppIpcError> {
    if let Some(pwsh) = search_paths
        .iter()
        .map(|directory| directory.join("pwsh.exe"))
        .find_map(|candidate| {
            if candidate.is_file() {
                candidate.canonicalize().ok()
            } else {
                None
            }
        })
    {
        return Ok(pwsh);
    }

    let windows_powershell = system_root
        .unwrap_or_else(|| Path::new(r"C:\Windows"))
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    if windows_powershell.is_file() {
        return Ok(windows_powershell);
    }

    Err(AppIpcError::new(
        "local_auth_powershell_missing",
        "PowerShell was not found. Install PowerShell 7 (pwsh.exe) or enable Windows PowerShell 5.1 (powershell.exe).",
    ))
}

fn resolve_program(plugin_root: &Path, arg: &str) -> Result<PathBuf, AppIpcError> {
    resolve_program_for_platform(plugin_root, arg, cfg!(windows))
}

pub(super) fn resolve_program_for_platform(
    plugin_root: &Path,
    arg: &str,
    windows: bool,
) -> Result<PathBuf, AppIpcError> {
    validate_relative_arg(arg)?;
    resolve_package_program(plugin_root, arg, windows)
}

fn resolve_package_program(
    plugin_root: &Path,
    arg: &str,
    windows: bool,
) -> Result<PathBuf, AppIpcError> {
    let candidate = plugin_root.join(arg);
    if windows
        && candidate
            .extension()
            .and_then(|extension| extension.to_str())
            == Some("sh")
    {
        let powershell = candidate.with_extension("ps1");
        if powershell.is_file() {
            return Ok(powershell);
        }
    }
    if candidate.exists() {
        return Ok(candidate);
    }
    // Allow bare interpreter names such as python3 only when no path separators.
    if !arg.contains('/') && !arg.contains('\\') {
        return Ok(PathBuf::from(arg));
    }
    Err(AppIpcError::new(
        "local_auth_command_missing",
        format!("Command not found in plugin: {arg}"),
    ))
}

fn looks_like_shell_script(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|ext| ext.to_str()),
        Some("sh") | Some("bash")
    )
}
