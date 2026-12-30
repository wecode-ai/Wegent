// SPDX-License-Identifier: Apache-2.0
//! Authenticated loopback transport shared by Windows, macOS and Linux.

use super::{AuthError, NativeAdapter, MAX_FRAME_BYTES};
use serde_json::Value;
use std::{
    path::Path,
    process::Stdio,
    sync::atomic::{AtomicBool, AtomicU8, Ordering},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
};

mod failure;
pub(crate) use failure::{AdapterFailure, CredentialEffect};

pub(super) const MAX_STDOUT_BYTES: u64 = 1024 * 1024;
const FAILURE_DRAIN_TIMEOUT: Duration = Duration::from_secs(1);
const DIAGNOSTIC_DRAIN_TIMEOUT: Duration = Duration::from_millis(100);

pub(super) struct AdapterResult {
    pub frame: Option<Value>,
    pub stdout: Vec<u8>,
    pub failure: Option<AdapterFailure>,
}

struct AdapterChild {
    child: Child,
    tree: wegent_subprocess::ProcessTreeGuard,
    #[cfg(unix)]
    group_id: Option<u32>,
}

impl Drop for AdapterChild {
    fn drop(&mut self) {
        // Terminate descendants before killing the root, which taskkill needs alive.
        self.tree.terminate();
        #[cfg(unix)]
        if let Some(id) = self.group_id {
            // SAFETY: the child was created as leader of its own process group.
            unsafe {
                libc::kill(-(id as i32), libc::SIGKILL);
            }
        }
        let _ = self.child.start_kill();
    }
}

pub(super) fn adapter_uses_python(adapter: &NativeAdapter) -> bool {
    adapter
        .script
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("py"))
}

pub(super) async fn ensure_adapter_python(adapter: &NativeAdapter) -> Result<(), AuthError> {
    if adapter_uses_python(adapter) {
        crate::python_runtime::prepare_plugin_python(&adapter.root, true)
            .await
            .map_err(|_| AuthError("python_runtime_unavailable"))?;
    }
    Ok(())
}

pub(super) async fn invoke(
    adapter: &NativeAdapter,
    interpreter: &Path,
    arguments: &[String],
    frame: Option<Value>,
    working_directory: Option<&Path>,
    deadline: Duration,
) -> Result<AdapterResult, AuthError> {
    invoke_checked(
        adapter,
        interpreter,
        arguments,
        frame,
        working_directory,
        deadline,
        InvocationPolicy {
            output_limit: MAX_STDOUT_BYTES,
            admit: &|| Ok(()),
        },
    )
    .await
}

pub(super) struct InvocationPolicy<'a> {
    pub(super) output_limit: u64,
    pub(super) admit: &'a super::execution::Admission<'a>,
}

pub(super) async fn invoke_checked(
    adapter: &NativeAdapter,
    interpreter: &Path,
    arguments: &[String],
    frame: Option<Value>,
    working_directory: Option<&Path>,
    deadline: Duration,
    policy: InvocationPolicy<'_>,
) -> Result<AdapterResult, AuthError> {
    invoke_detailed(
        adapter,
        interpreter,
        arguments,
        frame,
        working_directory,
        deadline,
        policy,
    )
    .await
    .map_err(|failure| failure.error)
}

struct InvocationState<'a> {
    started: AtomicBool,
    output_limit: u64,
    admit: &'a super::execution::Admission<'a>,
}

pub(super) async fn invoke_detailed(
    adapter: &NativeAdapter,
    interpreter: &Path,
    arguments: &[String],
    frame: Option<Value>,
    working_directory: Option<&Path>,
    deadline: Duration,
    policy: InvocationPolicy<'_>,
) -> Result<AdapterResult, AdapterFailure> {
    let state = InvocationState {
        started: AtomicBool::new(false),
        output_limit: policy.output_limit,
        admit: policy.admit,
    };
    invoke_inner(
        adapter,
        interpreter,
        arguments,
        frame,
        working_directory,
        deadline,
        &state,
    )
    .await
    .map_err(|error| {
        if state.started.load(Ordering::Acquire) {
            error.into()
        } else {
            AdapterFailure::before_provider(error)
        }
    })
}

async fn invoke_inner(
    adapter: &NativeAdapter,
    interpreter: &Path,
    arguments: &[String],
    frame: Option<Value>,
    working_directory: Option<&Path>,
    deadline: Duration,
    state: &InvocationState<'_>,
) -> Result<AdapterResult, AuthError> {
    let output_limit = state.output_limit;
    let requires_python = adapter_uses_python(adapter);
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| AuthError("plugin_auth_transport_unavailable"))?;
    let port = listener
        .local_addr()
        .map_err(|_| AuthError("plugin_auth_transport_unavailable"))?
        .port();
    let mut nonce = [0u8; 32];
    getrandom::fill(&mut nonce).map_err(|_| AuthError("plugin_auth_transport_unavailable"))?;
    let selected = if requires_python && crate::python_runtime::managed_python_bridge_configured() {
        Some(
            crate::python_runtime::ready_plugin_python(&adapter.root)
                .await
                .map_err(|_| AuthError("python_runtime_unavailable"))?,
        )
    } else {
        None
    };
    let mut command = Command::new(
        selected
            .as_ref()
            .map_or(interpreter, |python| python.path.as_path()),
    );
    // The owner retains the adapter's download scratch space through child cleanup.
    let scratch = (output_limit > MAX_STDOUT_BYTES)
        .then(|| {
            tempfile::Builder::new()
                .prefix("wework-dws-download-")
                .tempdir()
        })
        .transpose()
        .map_err(|_| AuthError("plugin_auth_transport_unavailable"))?;
    let local_configuration = super::local_configuration::capture_with_context(
        adapter.definition.local_environment.as_ref(),
        arguments.first().map(String::as_str),
        adapter.authorization_context.as_ref(),
    )?;
    crate::process::hide_windows_console(&mut command);
    command
        .current_dir(working_directory.unwrap_or(&adapter.root))
        .env_clear()
        .envs(native_environment())
        // Imports must not mutate the verified, shared plugin package.
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env("WEGENT_PLUGIN_AUTH_PORT", port.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(scratch) = &scratch {
        command.env("TMPDIR", scratch.path());
        command.env("TMP", scratch.path());
        command.env("TEMP", scratch.path());
    }
    if requires_python {
        let result = if let Some(selected) = &selected {
            selected.configure(&mut command)
        } else {
            crate::python_runtime::isolate_python_environment(&mut command)
        };
        result.map_err(|_| AuthError("python_runtime_unavailable"))?;
    }
    command.arg(&adapter.script).args(arguments);
    if let Some(configuration) = local_configuration {
        command.env("WEGENT_PLUGIN_AUTH_LOCAL_CONFIGURATION", configuration);
    }
    if let Some(context) = adapter.authorization_context.as_ref() {
        command.env("WEGENT_PLUGIN_AUTH_CONTEXT", context.to_string());
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.as_std_mut().process_group(0);
    }
    (state.admit)()?;
    let spawned = command
        .spawn()
        .map_err(|_| AuthError("plugin_auth_launch_failed"))?;
    state.started.store(true, Ordering::Release);
    let mut child = AdapterChild {
        tree: wegent_subprocess::ProcessTreeGuard::new(spawned.id()),
        #[cfg(unix)]
        group_id: spawned.id(),
        child: spawned,
    };
    let transport_stage = AtomicU8::new(0);
    let stdout_finished = AtomicBool::new(false);
    tokio::time::timeout(deadline, async {
        let mut stdin = child
            .child
            .stdin
            .take()
            .ok_or(AuthError("plugin_auth_transport_unavailable"))?;
        stdin
            .write_all(&nonce)
            .await
            .map_err(|_| AuthError("plugin_auth_transport_unavailable"))?;
        drop(stdin);
        transport_stage.store(1, Ordering::Relaxed);
        let stdout = child
            .child
            .stdout
            .take()
            .ok_or(AuthError("plugin_auth_transport_unavailable"))?;
        let stderr = child
            .child
            .stderr
            .take()
            .ok_or(AuthError("plugin_auth_transport_unavailable"))?;
        let output = async {
            let stdout = async {
                let mut bytes = Vec::new();
                stdout
                    .take(output_limit + 1)
                    .read_to_end(&mut bytes)
                    .await
                    .map_err(|_| AuthError("plugin_auth_execution_failed"))?;
                if bytes.len() as u64 > output_limit {
                    return Err(AuthError("plugin_auth_output_too_large"));
                }
                stdout_finished.store(true, Ordering::Relaxed);
                Ok(bytes)
            };
            let diagnostic = crate::runtime_work::local_connector_auth::diagnostics::read_stderr(
                stderr,
                |mut event| {
                    event["connector"] = serde_json::json!(adapter.connector_slug);
                    crate::runtime_work::local_connector_auth::diagnostics::log_event(event);
                },
            );
            tokio::pin!(stdout, diagnostic);
            tokio::select! {
                result = &mut stdout => {
                    let bytes = result?;
                    // A descendant inheriting stderr must not suppress the result.
                    let _ = tokio::time::timeout(DIAGNOSTIC_DRAIN_TIMEOUT, diagnostic).await;
                    Ok(bytes)
                },
                _ = &mut diagnostic => stdout.await,
            }
        };
        let transfer = async {
            let mut stream = authenticate(&listener, &nonce).await?;
            transport_stage.store(2, Ordering::Relaxed);
            if let Some(frame) = frame {
                let bytes = serde_json::to_vec(&frame)
                    .map_err(|_| AuthError("plugin_auth_invalid_credential"))?;
                if bytes.len() > MAX_FRAME_BYTES {
                    return Err(AuthError("plugin_auth_invalid_credential"));
                }
                stream
                    .write_u32(bytes.len() as u32)
                    .await
                    .map_err(|_| AuthError("plugin_auth_transport_failed"))?;
                stream
                    .write_all(&bytes)
                    .await
                    .map_err(|_| AuthError("plugin_auth_transport_failed"))?;
                stream
                    .shutdown()
                    .await
                    .map_err(|_| AuthError("plugin_auth_transport_failed"))?;
                if arguments.first().map(String::as_str) != Some("refresh") {
                    transport_stage.store(3, Ordering::Relaxed);
                    return Ok(None);
                }
            }
            {
                let length = stream
                    .read_u32()
                    .await
                    .map_err(|_| AuthError("plugin_auth_transport_failed"))?
                    as usize;
                if length == 0 || length > MAX_FRAME_BYTES {
                    return Err(AuthError("plugin_auth_invalid_credential"));
                }
                let mut bytes = vec![0; length];
                stream
                    .read_exact(&mut bytes)
                    .await
                    .map_err(|_| AuthError("plugin_auth_transport_failed"))?;
                let response = serde_json::from_slice(&bytes)
                    .map_err(|_| AuthError("plugin_auth_invalid_credential"))?;
                transport_stage.store(3, Ordering::Relaxed);
                Ok(Some(response))
            }
        };
        // Keep ownership of the child PID until transfer/output finish. A timed-out
        // grandchild holding stdout must not leave us signalling a recycled PID.
        tokio::pin!(output, transfer);
        let mut collected = None;
        let frame = tokio::select! {
            result = &mut transfer => result,
            result = &mut output => {
                collected = Some(result?);
                tokio::select! {
                    result = &mut transfer => result,
                    error = wait_for_failure(&child.child) => Err(error),
                }
            },
            error = wait_for_failure(&child.child) => Err(error),
        };
        let stdout = if let Some(stdout) = collected {
            stdout
        } else if frame.is_err() {
            tokio::time::timeout(FAILURE_DRAIN_TIMEOUT, &mut output)
                .await
                .map_err(|_| AuthError("plugin_auth_execution_failed"))??
        } else {
            output.await?
        };
        let status = child
            .child
            .wait()
            .await
            .map_err(|_| AuthError("plugin_auth_execution_failed"))?;
        child
            .tree
            .disarm()
            .map_err(|_| AuthError("plugin_auth_execution_failed"))?;
        #[cfg(unix)]
        {
            child.group_id = None;
        }
        let failure = if status.success() {
            None
        } else {
            failure::parse(&stdout)
        };
        if let Some(failure) = failure {
            if failure.error.0 == super::broker::chat::AUTH_REQUIRED
                && (frame.is_err() || arguments.first().map(String::as_str) != Some("run"))
            {
                return Err(AuthError("plugin_auth_execution_failed"));
            }
            crate::logging::log_executor_event(
                "plugin auth adapter rejected operation",
                &[
                    ("connector_slug", adapter.connector_slug.clone()),
                    ("code", failure.error.0.to_owned()),
                    ("stage", failure.stage.to_owned()),
                    (
                        "credential_effect",
                        format!("{:?}", failure.credential_effect),
                    ),
                ],
            );
            return Ok(AdapterResult {
                frame: None,
                stdout,
                failure: Some(failure),
            });
        }
        if !status.success() {
            return Err(AuthError("plugin_auth_execution_failed"));
        }
        Ok(AdapterResult {
            frame: frame?,
            stdout,
            failure: None,
        })
    })
    .await
    .map_err(|_| {
        // Report only fixed stage names, never private frames or adapter output.
        let stage = match transport_stage.load(Ordering::Relaxed) {
            0 => "nonce_write",
            1 => "authenticate",
            2 => "frame_exchange",
            _ => "process_exit",
        };
        crate::logging::log_executor_event(
            "plugin_auth_timeout",
            &[
                ("transport_stage", stage.to_string()),
                (
                    "stdout_finished",
                    stdout_finished.load(Ordering::Relaxed).to_string(),
                ),
                ("deadline_ms", deadline.as_millis().to_string()),
            ],
        );
        AuthError("plugin_auth_timeout")
    })?
}

async fn wait_for_failure(child: &Child) -> AuthError {
    loop {
        match exited_unsuccessfully(child) {
            Ok(false) => tokio::time::sleep(Duration::from_millis(20)).await,
            Ok(true) | Err(_) => return AuthError("plugin_auth_execution_failed"),
        }
    }
}

#[cfg(unix)]
fn exited_unsuccessfully(child: &Child) -> std::io::Result<bool> {
    let pid = child
        .id()
        .ok_or_else(|| std::io::Error::other("child unavailable"))?;
    // SAFETY: waitid writes a siginfo_t for our owned child. WNOWAIT deliberately
    // keeps its PID reserved until private I/O and process-group cleanup finish.
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        if libc::waitid(
            libc::P_PID,
            pid as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        ) != 0
        {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                return Ok(false);
            }
            return Err(error);
        }
        // A successful child can exit before we drain its buffered private frame.
        Ok(info.si_pid() != 0 && (info.si_code != libc::CLD_EXITED || info.si_status() != 0))
    }
}

#[cfg(windows)]
fn exited_unsuccessfully(child: &Child) -> std::io::Result<bool> {
    use windows_sys::Win32::{
        Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::Threading::{GetExitCodeProcess, WaitForSingleObject},
    };
    let handle = child
        .raw_handle()
        .ok_or_else(|| std::io::Error::other("child unavailable"))?;
    // SAFETY: Child owns this handle throughout the query; neither call closes it.
    unsafe {
        match WaitForSingleObject(handle, 0) {
            WAIT_TIMEOUT => Ok(false),
            WAIT_OBJECT_0 => {
                let mut code = 0;
                if GetExitCodeProcess(handle, &mut code) == 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(code != 0)
            }
            _ => Err(std::io::Error::last_os_error()),
        }
    }
}

async fn authenticate(listener: &TcpListener, nonce: &[u8; 32]) -> Result<TcpStream, AuthError> {
    loop {
        let (mut stream, _) = listener
            .accept()
            .await
            .map_err(|_| AuthError("plugin_auth_transport_failed"))?;
        let mut received = [0u8; 32];
        if let Ok(Ok(_)) =
            tokio::time::timeout(Duration::from_secs(1), stream.read_exact(&mut received)).await
        {
            // Compare all bytes; a local unauthenticated connection never gets credentials.
            let difference = received
                .iter()
                .zip(nonce)
                .fold(0u8, |diff, (a, b)| diff | (a ^ b));
            if difference == 0 {
                return Ok(stream);
            }
        }
    }
}

fn native_environment() -> Vec<(String, String)> {
    crate::process_environment::process_env(&[])
        .into_iter()
        .filter(|(key, _)| {
            matches!(
                key.to_ascii_uppercase().as_str(),
                "PATH"
                    | "HOME"
                    | "WEGENT_EXECUTOR_HOME"
                    | "USERPROFILE"
                    | "APPDATA"
                    | "LOCALAPPDATA"
                    | "SYSTEMROOT"
                    | "WINDIR"
                    | "TEMP"
                    | "TMP"
                    | "TMPDIR"
                    | "LANG"
                    | "LC_ALL"
                    | "USER"
                    | "LOGNAME"
                    | "DBUS_SESSION_BUS_ADDRESS"
                    | "XDG_RUNTIME_DIR"
                    | "XDG_CONFIG_HOME"
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unauthenticated_connections_receive_no_credentials() {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut socket = authenticate(&listener, &[7u8; 32]).await.unwrap();
            socket.write_all(b"private-frame").await.unwrap();
        });
        let mut wrong = TcpStream::connect(address).await.unwrap();
        wrong.write_all(&[0u8; 32]).await.unwrap();
        let mut bytes = [0; 1];
        let count = tokio::time::timeout(Duration::from_secs(2), wrong.read(&mut bytes))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(count, 0);
        let mut right = TcpStream::connect(address).await.unwrap();
        right.write_all(&[7u8; 32]).await.unwrap();
        let mut received = Vec::new();
        right.read_to_end(&mut received).await.unwrap();
        assert_eq!(received, b"private-frame");
        server.await.unwrap();
    }
}
