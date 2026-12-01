// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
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
        let mut cache = wegent_plugin_packages::local::plugin_cache::read_codex_marketplace_cache(
            home, &market,
        )?;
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
    let path = root.join(DESCRIPTOR);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Cannot read a plugin image provider descriptor".into()),
    };
    if !path
        .canonicalize()
        .map_err(|_| "Cannot resolve image provider descriptor")?
        .starts_with(root)
        || bytes.len() > 64 * 1024
    {
        return Err("Invalid plugin image provider descriptor path or size".into());
    }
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

/// Own the pipe as well as the process: dropping either ends the plugin adapter.
pub(super) struct ProviderProcess {
    pub(super) provider: ImageProvider,
    _stdin: Option<ChildStdin>,
    _child: Child,
}

pub(super) async fn start(plugin: &PluginProvider) -> Result<ProviderProcess, String> {
    let executor = std::env::current_exe().map_err(|error| error.to_string())?;
    let expand = |value: &str| {
        value
            .replace("${PLUGIN_ROOT}", &plugin.root.to_string_lossy())
            .replace("${WEGENT_EXECUTOR_BINARY}", &executor.to_string_lossy())
    };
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
            std::env::vars(),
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
    let stdout = child
        .stdout
        .take()
        .ok_or("Image provider handshake pipe is unavailable")?;
    let mut reader = BufReader::new(stdout.take(64 * 1024));
    let mut line = String::new();
    tokio::time::timeout(
        Duration::from_secs(crate::python_runtime::PYTHON_RUNTIME_ENSURE_TIMEOUT_SECONDS + 10),
        reader.read_line(&mut line),
    )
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
            "Image provider must expose an authenticated loopback OpenAI Images endpoint".into(),
        );
    }
    Ok(ProviderProcess {
        provider: ImageProvider {
            base_url: base_url.to_owned(),
            api_key: Some(token),
            default_model: Some(plugin.default_model.clone()),
        },
        _stdin: stdin,
        _child: child,
    })
}

fn is_python_runner(program: &Path, arguments: &[String], executor: &Path) -> bool {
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
        let task = BTreeSet::from(["good@test".to_owned(), "broken@test".to_owned()]);
        let found = discover(home.path(), &task).unwrap();
        assert!(found.providers.contains_key("good"));
        assert!(found.unavailable.contains_key("broken@test"));
        package(home.path(), "collision", &descriptor("good"));
        let task = task
            .into_iter()
            .chain(["collision@test".to_owned()])
            .collect();
        let found = discover(home.path(), &task).unwrap();
        assert!(!found.providers.contains_key("good"));
        assert!(found.unavailable.contains_key("good"));
    }
}
