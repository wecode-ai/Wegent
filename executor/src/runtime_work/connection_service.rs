//! A remote Runtime supervises isolated collection and coordination workers.
use crate::local::app_ipc::AppIpcServer;
use crate::local::plugin_import::PluginAccountScope;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    env,
    path::{Component, Path, PathBuf},
    process::{ExitStatus, Stdio},
};
use tokio::process::Command;

#[derive(Clone, Copy)]
pub(crate) enum Worker {
    Reader,
    Coordinator,
}

struct Delivery {
    manifest: PathBuf,
    node: PathBuf,
    entry: PathBuf,
    providers: Vec<Value>,
    coordinator: Option<PathBuf>,
    executor_client: Option<PathBuf>,
    runtime_root: PathBuf,
}

impl Delivery {
    fn load(manifest: PathBuf) -> Result<Self, String> {
        let read = |path: &Path| -> Result<Value, String> {
            serde_json::from_slice(
                &std::fs::read(path).map_err(|_| "Connection runtime package is unavailable")?,
            )
            .map_err(|_| "Connection runtime package metadata is invalid".to_owned())
        };
        let value = read(&manifest)?;
        if value["schemaVersion"] != 1 {
            return Err("Connection runtime package schema is invalid".to_owned());
        }
        let path = |value: &Value| -> Result<PathBuf, String> {
            let path = value
                .as_str()
                .filter(|path| !path.is_empty())
                .map(PathBuf::from)
                .filter(|path| {
                    !path
                        .components()
                        .any(|part| matches!(part, Component::ParentDir))
                })
                .ok_or_else(|| "Connection runtime delivery path is invalid".to_owned())?;
            if path.is_absolute() {
                Ok(path)
            } else {
                Ok(manifest
                    .parent()
                    .ok_or("Connection runtime delivery directory is unavailable")?
                    .join(path))
            }
        };
        let node = path(&value["nodeExecutable"])?;
        let runtime_root = path(&value["runtimeRoot"])?;
        if !node.is_file() || !runtime_root.join("runtime.json").is_file() {
            return Err("Connection runtime package is incomplete".to_owned());
        }
        let mut entry = None;
        let mut providers = Vec::new();
        let mut coordinator = None;
        let mut executor_client = None;
        for root in value["packageRoots"]
            .as_array()
            .ok_or("Connection package roots are invalid")?
        {
            let root = path(root)?;
            let package = read(&root.join("package.json"))?;
            if package["name"] == "@wegent/dsh-connection-host"
                && entry.replace(root.join("remote-service.js")).is_some()
            {
                return Err("Connection runtime host is duplicated".to_owned());
            }
            match package["name"].as_str() {
                Some("@wegent/dsh-coordination-runtime") => {
                    coordinator = Some(root.join("remote-worker.js"));
                }
                Some("@wegent/dsh-executor-runtime") => {
                    executor_client = Some(root.join("executor-runtime-client.js"));
                }
                _ => {}
            }
            if package["wework"]["connections"].is_object() {
                providers.push(package);
            }
        }
        let entry = entry
            .filter(|path| path.is_file())
            .ok_or("Connection runtime host is unavailable")?;
        Ok(Self {
            manifest,
            node,
            entry,
            providers,
            coordinator,
            executor_client,
            runtime_root,
        })
    }

    fn command(
        &self,
        executable: &Path,
        data: &Path,
        owner: i64,
        worker: Worker,
    ) -> Result<Command, String> {
        let mut command = isolated_node(&self.node);
        let home = data.join("accounts").join(owner.to_string());
        match worker {
            Worker::Reader => {
                command
                    .args([self.entry.as_path(), self.manifest.as_path(), data])
                    .arg(owner.to_string());
            }
            Worker::Coordinator => {
                let entry = self
                    .coordinator
                    .as_deref()
                    .filter(|path| path.is_file())
                    .ok_or("Personal coordination worker is unavailable in the delivery")?;
                let client = self
                    .executor_client
                    .as_deref()
                    .filter(|path| path.is_file())
                    .ok_or("Personal coordination worker requires the delivered Executor client")?;
                command
                    .args([entry, client])
                    .arg(self.entry.with_file_name("remote-lifecycle.js"))
                    .arg(home.join(".personal-coordination.lock"));
            }
        }
        command
            .env("WEWORK_CONNECTION_LOCK_EXECUTABLE", executable)
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);
        Ok(command)
    }
}

/// Run the delivered, first-party program service on a private pipe. It does not
/// inherit the general Executor endpoint or the connection plugin read endpoint.
pub(super) fn collector_command(root: &Path, account: &str, owner: i64) -> Result<Command, String> {
    let executable = env::current_exe().map_err(|_| "Runtime executable is unavailable")?;
    let dir = executable
        .parent()
        .ok_or("Runtime directory is unavailable")?
        .join("connection-runtime");
    let delivery = Delivery::load(dir.join("connection-runtime.json"))?;
    let entry = dir.join("collectors/collector-service.mjs");
    if !entry.is_file() || !dir.join("collectors/collector-isolate.mjs").is_file() {
        return Err("Project collector service is unavailable".into());
    }
    let mut command = isolated_node(&delivery.node);
    command
        .arg(entry)
        .arg(root)
        .arg(account)
        .arg(owner.to_string())
        .arg(&executable)
        .env("WEWORK_CONNECTION_RUNTIME_ROOT", &delivery.runtime_root)
        .env("HOME", root)
        .env("USERPROFILE", root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    crate::process::hide_windows_console(&mut command);
    Ok(command)
}

fn isolated_node(node: &Path) -> Command {
    let mut command = Command::new(node);
    command.env_clear();
    // Clear before Node starts; NODE_OPTIONS can execute code before any JS scrubber.
    for name in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TZ",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "NODE_EXTRA_CA_CERTS",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
    ] {
        if let Some(value) = env::var_os(name) {
            command.env(name, value);
        }
    }
    command
}

fn managed_mcp_home(root: &Path, account: &PluginAccountScope) -> PathBuf {
    let backend = format!("{:x}", Sha256::digest(account.backend_url.as_bytes()));
    root.join("connections/mcp-accounts")
        .join(backend)
        .join(account.user_id.to_string())
}

#[derive(Clone)]
struct ManagedMcpDelivery {
    node: PathBuf,
    worker: PathBuf,
    runtime: PathBuf,
    electron: bool,
}

impl ManagedMcpDelivery {
    fn load() -> Result<Self, String> {
        if let Some(node) = env::var_os("WEWORK_MANAGED_MCP_NODE") {
            let worker = env::var_os("WEWORK_MANAGED_MCP_WORKER")
                .ok_or("Managed MCP worker path is unavailable")?;
            let runtime = env::var_os("WEWORK_MANAGED_MCP_RUNTIME")
                .ok_or("Managed MCP runtime path is unavailable")?;
            return Ok(Self {
                node: PathBuf::from(node),
                worker: PathBuf::from(worker),
                runtime: PathBuf::from(runtime),
                electron: env::var("WEWORK_MANAGED_MCP_ELECTRON_NODE").as_deref() == Ok("1"),
            });
        }
        static DEVICE_DELIVERY: std::sync::OnceLock<ManagedMcpDelivery> =
            std::sync::OnceLock::new();
        if let Some(delivery) = DEVICE_DELIVERY.get() {
            return Ok(delivery.clone());
        }
        let executable = env::current_exe().map_err(|_| "Runtime executable is unavailable")?;
        let path = executable
            .parent()
            .ok_or("Runtime directory is unavailable")?;
        let delivery = Delivery::load(path.join("connection-runtime/connection-runtime.json"))?;
        let delivery = Self {
            node: delivery.node,
            worker: delivery.entry.with_file_name("managed-mcp-worker.js"),
            runtime: delivery.runtime_root,
            electron: false,
        };
        Ok(DEVICE_DELIVERY.get_or_init(|| delivery).clone())
    }

    fn ready(&self) -> bool {
        self.node.is_absolute()
            && self.node.is_file()
            && self.worker.is_absolute()
            && self.worker.is_file()
            && self.runtime.is_absolute()
            && self.runtime.join("runtime.json").is_file()
            && self
                .runtime
                .join("node_modules/@modelcontextprotocol/client/package.json")
                .is_file()
    }
}

pub(super) fn managed_mcp_available() -> bool {
    ManagedMcpDelivery::load().is_ok_and(|delivery| delivery.ready())
}

pub(super) fn managed_mcp_command(account: &PluginAccountScope) -> Result<Command, String> {
    let delivery = ManagedMcpDelivery::load()?;
    if !delivery.ready() || account.user_id <= 0 {
        return Err("Managed MCP runtime is incomplete".to_owned());
    }
    let home = managed_mcp_home(&crate::config::paths::executor_home(), account);
    std::fs::create_dir_all(&home).map_err(|_| "Managed MCP account directory is unavailable")?;
    let mut command = isolated_node(&delivery.node);
    if delivery.electron {
        command.env("ELECTRON_RUN_AS_NODE", "1");
    }
    command
        .args([&delivery.worker, &delivery.runtime])
        .current_dir(&home)
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::process::hide_windows_console(&mut command);
    Ok(command)
}

pub(crate) async fn run(server: &AppIpcServer, owner: i64, worker: Worker) -> Result<(), String> {
    let executable = env::current_exe().map_err(|_| "Runtime executable is unavailable")?;
    let data = crate::config::paths::executor_home().join("connections");
    run_delivery(server, &executable, &data, owner, worker).await
}

pub(super) async fn run_delivery(
    server: &AppIpcServer,
    executable: &Path,
    data: &Path,
    owner: i64,
    worker: Worker,
) -> Result<(), String> {
    let delivery = Delivery::load(
        executable
            .parent()
            .ok_or("Runtime directory is unavailable")?
            .join("connection-runtime/connection-runtime.json"),
    )?;
    if owner <= 0 {
        return Err("Connected account is unavailable".into());
    }
    let command = delivery.command(executable, data, owner, worker)?;
    match worker {
        Worker::Reader => {
            super::connection_host::set_static_manifests(delivery.providers.clone());
            let server = server
                .clone()
                .with_connection_read_only()
                .with_connection_provider_manifests(&delivery.providers)
                .map_err(|_| "Delivered connection provider declarations are invalid")?;
            run_reader(&server, command).await
        }
        Worker::Coordinator => {
            let server = server.clone().with_personal_coordination_owner(owner);
            run_coordinator(&server, command).await
        }
    }
}

async fn run_reader(server: &AppIpcServer, mut command: Command) -> Result<(), String> {
    let token = format!("{}{}", uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
    let owner_token = uuid::Uuid::new_v4().to_string();
    #[cfg(unix)]
    let endpoint_directory = tempfile::Builder::new()
        .prefix("wconn-")
        .tempdir()
        .map_err(|_| "Connection service socket directory is unavailable")?;
    #[cfg(unix)]
    let endpoint = endpoint_directory
        .path()
        .join("read.sock")
        .to_string_lossy()
        .into_owned();
    #[cfg(windows)]
    let endpoint = format!(
        r"\\.\pipe\wegent-connection-{}",
        uuid::Uuid::new_v4().simple()
    );
    command
        .env("WEWORK_EXECUTOR_ENDPOINT", &endpoint)
        .env("WEWORK_EXECUTOR_TOKEN", &token);
    tokio::select! {
        biased;
        // Poll the server first: binding precedes the first accept await, before Node starts.
        result = server.serve_local_endpoint(&endpoint, &token, &owner_token) => result,
        result = async {
            let status = wait_service(command).await?;
            Err(format!("Connection service exited with {status}"))
        } => result,
    }
}

async fn run_coordinator(server: &AppIpcServer, mut command: Command) -> Result<(), String> {
    let mut child = command
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| "Personal coordination worker could not start")?;
    let requests = child
        .stdout
        .take()
        .ok_or("Coordination request pipe is unavailable")?;
    let responses = child
        .stdin
        .take()
        .ok_or("Coordination response pipe is unavailable")?;
    tokio::select! {
        result = server.serve_io(requests, responses) => {
            result?;
            Err("Personal coordination pipe closed".to_owned())
        }
        result = child.wait() => {
            let status = result.map_err(|_| "Personal coordination worker process failed")?;
            Err(format!("Personal coordination worker exited with {status}"))
        }
    }
}

async fn wait_service(mut command: Command) -> Result<ExitStatus, String> {
    let mut child = command
        .spawn()
        .map_err(|_| "Connection service could not start")?;
    // Child::wait closes an owned stdin handle. Keep the parent-liveness pipe
    // outside Child so awaiting its exit cannot stop a healthy service.
    let _parent_lifetime = child
        .stdin
        .take()
        .ok_or("Connection service lifetime pipe is unavailable")?;
    child
        .wait()
        .await
        .map_err(|_| "Connection service process failed".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    // Inside the project's own Electron runtime host, `node` on PATH can be
    // the host's Electron helper (or a shim execing it), which cannot run as a
    // plain child process under the synthetic authority below. Resolve a real
    // Node.js binary by probing candidates for an empty
    // process.versions.electron (#4740). Keep the probe environment untouched:
    // stripping ELECTRON_RUN_AS_NODE would boot a helper candidate as a full
    // application.
    async fn real_node_executable() -> PathBuf {
        let mut directories: Vec<PathBuf> =
            std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
        #[cfg(target_os = "macos")]
        for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            directories.push(PathBuf::from(dir));
        }
        #[cfg(target_os = "linux")]
        for dir in ["/usr/bin", "/usr/local/bin"] {
            directories.push(PathBuf::from(dir));
        }
        #[cfg(target_os = "windows")]
        if let Some(program_files) = std::env::var_os("ProgramFiles") {
            directories.push(PathBuf::from(program_files).join("nodejs"));
        }
        let names: &[&str] = if cfg!(windows) {
            &["node.exe"]
        } else {
            &["node"]
        };
        for directory in directories {
            for name in names {
                let candidate = directory.join(name);
                if !candidate.is_file() {
                    continue;
                }
                let candidate = std::path::absolute(&candidate).unwrap_or(candidate);
                let mut command = tokio::process::Command::new(&candidate);
                command
                    .args([
                        "-p",
                        "JSON.stringify([process.versions.electron ?? \"\", process.versions.node, process.execPath])",
                    ])
                    .kill_on_drop(true);
                let output =
                    match tokio::time::timeout(Duration::from_secs(10), command.output()).await {
                        Ok(Ok(output)) if output.status.success() => output,
                        _ => continue,
                    };
                let response: Option<Vec<String>> = serde_json::from_slice(&output.stdout).ok();
                if let Some([electron, _node, executable]) = response.and_then(|value| {
                    let mut iterator = value.into_iter();
                    Some([iterator.next()?, iterator.next()?, iterator.next()?])
                }) {
                    if electron.is_empty() && !executable.is_empty() {
                        return PathBuf::from(executable);
                    }
                }
            }
        }
        panic!("a real Node.js executable is required for this test")
    }

    #[tokio::test]
    async fn native_wait_preserves_the_parent_pipe_and_starts_node_with_only_reader_authority() {
        let root = tempfile::tempdir().unwrap();
        let node = real_node_executable().await;
        let entry = root.path().join("service.js");
        // A positive checkpoint requires the real child to remain alive while Native awaits it.
        std::fs::write(
            &entry,
            r#"
          const expectedHome = require('node:path').join(process.argv[3], 'accounts', '7')
          if (process.env.HOME !== expectedHome || process.env.USERPROFILE !== expectedHome ||
              process.env.WEWORK_EXECUTOR_TOKEN !== 'synthetic-reader' ||
              process.env.WEWORK_EXECUTOR_ENDPOINT !== 'synthetic-endpoint' ||
              ['NODE_OPTIONS','WEGENT_AUTH_TOKEN','BACKEND_INTERNAL_TOKEN','OPENAI_API_KEY']
                .some(name => process.env[name] !== undefined)) process.exit(43)
          process.stdin.on('end', () => process.exit(42))
          process.stdin.resume()
          setTimeout(() => process.exit(17), 100)
        "#,
        )
        .unwrap();
        let delivery = Delivery {
            manifest: root.path().join("manifest.json"),
            node,
            entry,
            providers: vec![],
            coordinator: None,
            executor_client: None,
            runtime_root: root.path().join("runtime"),
        };
        let mut command = delivery
            .command(&env::current_exe().unwrap(), root.path(), 7, Worker::Reader)
            .unwrap();
        command
            .env("WEWORK_EXECUTOR_ENDPOINT", "synthetic-endpoint")
            .env("WEWORK_EXECUTOR_TOKEN", "synthetic-reader");
        let status = tokio::time::timeout(Duration::from_secs(10), wait_service(command))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            status.code(),
            Some(17),
            "Native must keep the parent pipe open through the child checkpoint"
        );
    }

    #[test]
    fn managed_mcp_home_isolated_by_backend_and_user() {
        let root = tempfile::tempdir().unwrap();
        let home = |backend, user| {
            managed_mcp_home(
                root.path(),
                &PluginAccountScope::new(backend, user).unwrap(),
            )
        };
        assert_ne!(
            home("https://backend.example", 7),
            home("https://other.example", 7)
        );
        assert_ne!(
            home("https://backend.example", 7),
            home("https://backend.example", 8)
        );
        assert_eq!(
            home("https://backend.example", 7),
            home("https://backend.example/", 7)
        );
    }

    #[test]
    fn missing_or_corrupt_delivery_cannot_supply_provider_authority() {
        let root = tempfile::tempdir().unwrap();
        let manifest = root.path().join("connection-runtime.json");
        assert!(Delivery::load(manifest.clone()).is_err());
        std::fs::write(
            &manifest,
            r#"{"schemaVersion":1,"runtimeRoot":"relative","packageRoots":[]}"#,
        )
        .unwrap();
        assert!(Delivery::load(manifest.clone()).is_err());
        assert_eq!(
            std::fs::read_to_string(manifest).unwrap(),
            r#"{"schemaVersion":1,"runtimeRoot":"relative","packageRoots":[]}"#
        );
    }

    #[test]
    fn delivered_relative_paths_follow_the_package_after_relocation() {
        let root = tempfile::tempdir().unwrap();
        let original = root.path().join("original");
        for path in ["runtime", "node", "packages/host"] {
            std::fs::create_dir_all(original.join(path)).unwrap();
        }
        for path in [
            "runtime/runtime.json",
            "node/node",
            "packages/host/remote-service.js",
        ] {
            std::fs::write(original.join(path), "delivery fixture").unwrap();
        }
        std::fs::write(
            original.join("packages/host/package.json"),
            r#"{"name":"@wegent/dsh-connection-host"}"#,
        )
        .unwrap();
        let manifest = json!({"schemaVersion":1,"runtimeRoot":"runtime","nodeExecutable":"node/node","packageRoots":["packages/host"]});
        std::fs::write(
            original.join("connection-runtime.json"),
            manifest.to_string(),
        )
        .unwrap();
        let moved = root.path().join("moved");
        std::fs::rename(original, &moved).unwrap();
        let delivery = Delivery::load(moved.join("connection-runtime.json")).unwrap();
        assert_eq!(delivery.node, moved.join("node/node"));
        assert_eq!(
            delivery.entry,
            moved.join("packages/host/remote-service.js")
        );
        for invalid in ["../outside", "packages/../../outside", ""] {
            let mut rejected = manifest.clone();
            rejected["packageRoots"] = json!([invalid]);
            std::fs::write(moved.join("connection-runtime.json"), rejected.to_string()).unwrap();
            assert!(Delivery::load(moved.join("connection-runtime.json")).is_err());
        }
    }
}
