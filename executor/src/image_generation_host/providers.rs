// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use serde::Deserialize;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    process::{Child, ChildStdin, Command},
};

use crate::image_generation::ImageProvider;

const DESCRIPTOR: &str = "wework.image-provider.json";
const MAX_DESCRIPTOR_BYTES: u64 = 64 * 1024;
pub(super) const HANDSHAKE_TIMEOUT: Duration =
    Duration::from_secs(crate::python_runtime::PYTHON_RUNTIME_ENSURE_TIMEOUT_SECONDS + 10);

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PluginProvider {
    version: u32,
    pub(super) id: String,
    pub(super) display_name: String,
    default_model: String,
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    pub(super) env_vars: Vec<String>,
    #[serde(skip)]
    root: PathBuf,
}

#[derive(Default)]
pub(super) struct Discovery {
    pub(super) providers: BTreeMap<String, PluginProvider>,
    pub(super) unavailable: BTreeMap<String, String>,
}

pub(super) fn discover(
    home: &Path,
    project_plugins: &BTreeSet<String>,
) -> Result<Discovery, String> {
    let content = match fs::read_to_string(home.join("config.toml")) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(_) => return Err("Cannot read image provider plugin configuration".into()),
    };
    let config: serde_json::Value = toml_edit::de::from_str(&content)
        .map_err(|_| "Cannot parse image provider plugin configuration")?;
    let mut markets = BTreeMap::<String, Vec<String>>::new();
    for (key, entry) in config["plugins"].as_object().into_iter().flatten() {
        if entry["enabled"] != true {
            continue;
        }
        if let Some((name, market)) = key.rsplit_once('@') {
            markets
                .entry(market.to_owned())
                .or_default()
                .push(name.to_owned());
        }
    }
    for key in project_plugins {
        if let Some((name, market)) = key.rsplit_once('@') {
            markets
                .entry(market.to_owned())
                .or_default()
                .push(name.to_owned());
        }
    }
    let mut discovery = Discovery::default();
    for (market, enabled) in markets {
        let mut cache =
            match wegent_plugin_packages::local::plugin_cache::read_codex_marketplace_cache(
                home, &market,
            ) {
                Ok(cache) => cache,
                Err(error) => {
                    for name in enabled {
                        discovery
                            .unavailable
                            .insert(format!("{name}@{market}"), error.clone());
                    }
                    continue;
                }
            };
        for name in enabled {
            let Some(Some(package)) = cache.remove(&name) else {
                continue;
            };
            match read_descriptor(&package.root) {
                Ok(Some(provider)) => {
                    let id = provider.id.clone();
                    if id == "openai"
                        || discovery.providers.contains_key(&id)
                        || discovery.unavailable.contains_key(&id)
                    {
                        discovery.providers.remove(&id);
                        discovery.unavailable.insert(
                            id,
                            "Image provider identities must be unique; openai is reserved".into(),
                        );
                    } else {
                        discovery.providers.insert(id, provider);
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    discovery
                        .unavailable
                        .insert(format!("{name}@{market}"), error);
                }
            }
        }
    }
    Ok(discovery)
}

fn read_descriptor(root: &Path) -> Result<Option<PluginProvider>, String> {
    let Some(bytes) = read_descriptor_bytes(root)? else {
        return Ok(None);
    };
    let mut provider: PluginProvider =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid plugin image provider descriptor")?;
    super::environment::validate_names(&provider.env_vars)?;
    if provider.version != 1
        || provider.id.is_empty()
        || provider.display_name.trim().is_empty()
        || provider.id.trim() != provider.id
        || provider.command.trim().is_empty()
        || provider.default_model.trim().is_empty()
    {
        return Err("Invalid plugin image provider identity or launch configuration".into());
    }
    provider.root = root.to_owned();
    Ok(Some(provider))
}

fn read_descriptor_bytes(root: &Path) -> Result<Option<Vec<u8>>, String> {
    let path = match root.join(DESCRIPTOR).canonicalize() {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Cannot resolve image provider descriptor".into()),
    };
    let root = root
        .canonicalize()
        .map_err(|_| "Cannot resolve image provider root")?;
    if !path.starts_with(root) {
        return Err("Image provider descriptor escapes its plugin root".into());
    }
    let metadata = path
        .metadata()
        .map_err(|_| "Cannot inspect image provider descriptor")?;
    validate_descriptor_file(&metadata)?;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = options
        .open(path)
        .map_err(|_| "Cannot open image provider descriptor")?;
    validate_descriptor_file(
        &file
            .metadata()
            .map_err(|_| "Cannot inspect opened image provider descriptor")?,
    )?;
    let mut bytes = Vec::new();
    file.take(MAX_DESCRIPTOR_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Cannot read image provider descriptor")?;
    if bytes.len() as u64 > MAX_DESCRIPTOR_BYTES {
        return Err("Image provider descriptor exceeds the 64 KiB size limit".into());
    }
    Ok(Some(bytes))
}

fn validate_descriptor_file(metadata: &fs::Metadata) -> Result<(), String> {
    if !metadata.is_file() {
        return Err("Image provider descriptor must be a regular file".into());
    }
    if metadata.len() > MAX_DESCRIPTOR_BYTES {
        return Err("Image provider descriptor exceeds the 64 KiB size limit".into());
    }
    Ok(())
}

/// Own the adapter until awaited teardown; dropping it still terminates cancelled work.
pub(super) struct ProviderProcess {
    pub(super) provider: ImageProvider,
    _stdin: Option<ChildStdin>,
    _child: Child,
}

impl ProviderProcess {
    pub(super) async fn shutdown(mut self) -> Result<(), String> {
        shutdown_process(&mut self._child, self._stdin.take()).await
    }
}

async fn shutdown_process(child: &mut Child, stdin: Option<ChildStdin>) -> Result<(), String> {
    drop(stdin);
    let failure = || "Could not terminate and reap the image provider plugin".to_owned();
    if child.try_wait().map_err(|_| failure())?.is_some() {
        return Ok(());
    }
    match child.kill().await {
        Ok(()) => Ok(()),
        Err(_) if matches!(child.try_wait(), Ok(Some(_))) => Ok(()),
        Err(_) => Err(failure()),
    }
}

pub(super) async fn start(plugin: &PluginProvider) -> Result<ProviderProcess, String> {
    let executor = std::env::current_exe().map_err(|error| error.to_string())?;
    let expand = |value: &str| expand_launch_value(value, &plugin.root, &executor);
    let token = uuid::Uuid::new_v4().to_string();
    let program = expand(&plugin.command);
    let arguments: Vec<_> = plugin.args.iter().map(|arg| expand(arg)).collect();
    let python_runner = is_python_runner(Path::new(&program), &arguments, &executor);
    let mut command = Command::new(&program);
    command
        .args(arguments)
        .current_dir(&plugin.root)
        .env_clear()
        .envs(super::environment::provider_environment(
            &plugin.env_vars,
            python_runner,
            std::env::vars_os(),
        ))
        .env("WEWORK_IMAGE_PROVIDER_TOKEN", &token)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|_| "Could not start the image provider plugin")?;
    let stdin = child.stdin.take();
    let ready: Result<String, String> = async {
        let stdout = child
            .stdout
            .take()
            .ok_or("Image provider handshake pipe is unavailable")?;
        let mut reader = BufReader::new(stdout.take(64 * 1024));
        let mut line = String::new();
        tokio::time::timeout(HANDSHAKE_TIMEOUT, reader.read_line(&mut line))
            .await
            .map_err(|_| "Timed out waiting for the image provider ready handshake")?
            .map_err(|_| "Image provider handshake failed")?;
        let ready: serde_json::Value =
            serde_json::from_str(&line).map_err(|_| "Invalid image provider handshake")?;
        let base_url = ready["baseUrl"]
            .as_str()
            .ok_or("Image provider handshake requires baseUrl")?;
        let url = reqwest::Url::parse(base_url).map_err(|_| "Invalid image provider baseUrl")?;
        if ready["type"] != "wework.image-provider.ready"
            || ready["protocol"] != "openai-images"
            || url.scheme() != "http"
            || url.host_str() != Some("127.0.0.1")
            || url.port().is_none()
            || url.path().trim_end_matches('/') != "/v1"
            || url.query().is_some()
            || url.fragment().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(
                "Image provider must expose an authenticated loopback OpenAI Images endpoint"
                    .into(),
            );
        }
        Ok(base_url.to_owned())
    }
    .await;
    let base_url = match ready {
        Ok(base_url) => base_url,
        Err(error) => {
            if shutdown_process(&mut child, stdin).await.is_err() {
                crate::logging::log_executor_event("image provider process cleanup failed", &[]);
            }
            return Err(error);
        }
    };
    Ok(ProviderProcess {
        provider: ImageProvider {
            base_url,
            api_key: Some(token),
            default_model: Some(plugin.default_model.clone()),
        },
        _stdin: stdin,
        _child: child,
    })
}

fn expand_launch_value(value: &str, root: &Path, executor: &Path) -> OsString {
    if value == "${WEGENT_EXECUTOR_BINARY}" {
        return executor.as_os_str().to_owned();
    }
    if let Some(suffix) = value.strip_prefix("${PLUGIN_ROOT}") {
        if suffix.is_empty() || suffix.starts_with(std::path::is_separator) {
            let mut path = root.to_path_buf();
            for component in suffix
                .split(std::path::is_separator)
                .filter(|part| !part.is_empty())
            {
                path.push(component);
            }
            return path.into_os_string();
        }
    }
    value
        .replace(
            "${PLUGIN_ROOT}",
            &crate::path_compat::strip_windows_verbatim_prefix(root).to_string_lossy(),
        )
        .replace("${WEGENT_EXECUTOR_BINARY}", &executor.to_string_lossy())
        .into()
}

fn is_python_runner(program: &Path, arguments: &[OsString], executor: &Path) -> bool {
    arguments.first().is_some_and(|arg| arg == "plugin-python")
        && program
            .canonicalize()
            .ok()
            .zip(executor.canonicalize().ok())
            .is_some_and(|(program, executor)| program == executor)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[cfg(unix)]
    #[tokio::test]
    async fn image_generation_adapter_shutdown_reaps_running_and_exited_children() {
        let root = tempfile::tempdir().unwrap();
        let ready = json!({"type":"wework.image-provider.ready","protocol":"openai-images",
            "baseUrl":"http://127.0.0.1:12345/v1"})
        .to_string();
        for (handshake, exits, valid) in [
            (ready.as_str(), false, true),
            (ready.as_str(), true, true),
            ("{}", false, false),
        ] {
            let pid_file = root.path().join("adapter.pid");
            let plugin = PluginProvider {
                version: 1,
                id: "fixture".to_owned(),
                display_name: "Fixture".to_owned(),
                default_model: "fixture-image".to_owned(),
                command: "/bin/sh".to_owned(),
                args: vec![
                    "-c".to_owned(),
                    format!(
                        "printf '%s' \"$$\" > \"$1\"; printf '%s\\n' '{handshake}'; {}",
                        if exits {
                            "exit 0"
                        } else {
                            "read -r input || :"
                        },
                    ),
                    "adapter".to_owned(),
                    pid_file.to_str().unwrap().to_owned(),
                ],
                env_vars: vec![],
                root: root.path().to_path_buf(),
            };
            let process = start(&plugin).await;
            let pid: u32 = fs::read_to_string(&pid_file).unwrap().parse().unwrap();
            if valid {
                let process = process.unwrap();
                if exits {
                    tokio::time::timeout(Duration::from_secs(2), async {
                        loop {
                            // Observe an exited child without reaping it before shutdown.
                            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
                            assert_eq!(
                                unsafe {
                                    libc::waitid(
                                        libc::P_PID,
                                        pid,
                                        &mut info,
                                        libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                                    )
                                },
                                0
                            );
                            if unsafe { info.si_pid() } == pid as libc::pid_t {
                                break;
                            }
                            tokio::task::yield_now().await;
                        }
                    })
                    .await
                    .unwrap();
                }
                process.shutdown().await.unwrap();
            } else {
                assert!(process.is_err());
            }
            assert_eq!(unsafe { libc::kill(pid as libc::pid_t, 0) }, -1);
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ESRCH)
            );
        }
    }

    #[test]
    fn image_generation_preparation_capability_only_reaches_the_host_runner() {
        let executor = std::env::current_exe().unwrap();
        let arguments = vec![
            "plugin-python".into(),
            "--mcp".into(),
            "plugin/script.py".into(),
        ];
        assert!(is_python_runner(&executor, &arguments, &executor));
        assert!(!is_python_runner(Path::new("node"), &arguments, &executor));
        assert!(!is_python_runner(
            &executor,
            &["other-command".into()],
            &executor
        ));
        let root = if cfg!(windows) {
            Path::new(r"\\?\C:\plugin root")
        } else {
            Path::new("/plugin root")
        };
        assert_eq!(
            expand_launch_value(
                "${PLUGIN_ROOT}/scripts/openai_image_adapter.py",
                root,
                &executor
            ),
            root.join("scripts")
                .join("openai_image_adapter.py")
                .into_os_string(),
        );
        assert_eq!(
            expand_launch_value("${WEGENT_EXECUTOR_BINARY}", root, &executor),
            executor.as_os_str(),
        );
    }

    fn package(home: &Path, name: &str, descriptor: &str) -> PathBuf {
        let root = home.join("plugins/cache/test").join(name).join("1.0.0");
        fs::create_dir_all(root.join(".codex-plugin")).unwrap();
        fs::write(
            root.join(".codex-plugin/plugin.json"),
            json!({"name":name,"version":"1.0.0"}).to_string(),
        )
        .unwrap();
        fs::write(root.join(DESCRIPTOR), descriptor).unwrap();
        root
    }

    fn descriptor(id: &str) -> String {
        json!({"version":1,"id":id,"displayName":id,"defaultModel":"default","command":"node","args":["${PLUGIN_ROOT}/adapter.mjs"]}).to_string()
    }

    #[test]
    fn image_generation_discovery_honors_task_selection_and_revocation() {
        let home = tempfile::tempdir().unwrap();
        package(home.path(), "image", &descriptor("vendor.image"));
        fs::write(
            home.path().join("config.toml"),
            "[plugins.'image@test']\nenabled = false\n",
        )
        .unwrap();
        assert!(discover(home.path(), &BTreeSet::new())
            .unwrap()
            .providers
            .is_empty());
        let task = BTreeSet::from(["image@test".to_owned()]);
        assert!(discover(home.path(), &task)
            .unwrap()
            .providers
            .contains_key("vendor.image"));
        fs::write(
            home.path().join("config.toml"),
            "[plugins.'image@test']\nenabled = true\n",
        )
        .unwrap();
        assert_eq!(discover(home.path(), &task).unwrap().providers.len(), 1);
        fs::write(
            home.path().join("config.toml"),
            "[plugins.'image@test']\nenabled = false\n",
        )
        .unwrap();
        assert!(discover(home.path(), &BTreeSet::new())
            .unwrap()
            .providers
            .is_empty());
    }

    #[test]
    fn image_generation_discovery_isolates_bad_and_conflicting_plugins() {
        let home = tempfile::tempdir().unwrap();
        package(home.path(), "good", &descriptor("good"));
        package(home.path(), "broken", "{");
        fs::write(
            home.path().join("plugins/cache/bad-market"),
            "not a directory",
        )
        .unwrap();
        let task = BTreeSet::from([
            "good@test".to_owned(),
            "broken@test".to_owned(),
            "missing@bad-market".to_owned(),
        ]);
        let found = discover(home.path(), &task).unwrap();
        assert!(found.providers.contains_key("good"));
        assert!(found.unavailable.contains_key("broken@test"));
        assert_eq!(
            found.unavailable["missing@bad-market"],
            "Invalid Codex marketplace cache directory"
        );
        package(home.path(), "collision", &descriptor("good"));
        let task = task
            .into_iter()
            .chain(["collision@test".to_owned()])
            .collect();
        let found = discover(home.path(), &task).unwrap();
        assert!(!found.providers.contains_key("good"));
        assert!(found.unavailable.contains_key("good"));
    }

    #[test]
    fn image_generation_descriptor_reads_are_bounded_regular_and_contained() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(DESCRIPTOR);
        let mut bytes = descriptor("bounded").into_bytes();
        bytes.resize(MAX_DESCRIPTOR_BYTES as usize, b' ');
        fs::write(&path, &bytes).unwrap();
        assert!(read_descriptor(root.path()).unwrap().is_some());
        bytes.push(b' ');
        fs::write(&path, &bytes).unwrap();
        assert!(read_descriptor(root.path())
            .err()
            .unwrap()
            .contains("size limit"));
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(read_descriptor(root.path())
            .err()
            .unwrap()
            .contains("regular file"));
        #[cfg(unix)]
        {
            fs::remove_dir(&path).unwrap();
            let outside = tempfile::NamedTempFile::new().unwrap();
            std::os::unix::fs::symlink(outside.path(), &path).unwrap();
            assert!(read_descriptor(root.path())
                .err()
                .unwrap()
                .contains("escapes"));
        }
    }
}
