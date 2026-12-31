// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Project plugin-owned Python stdio commands into the desktop runtime copy.

use super::*;
use std::io::Read;

/// Read the connection's MCP declarations from the verified package, never from a runtime copy.
pub fn managed_plugin_mcp_config(root: &Path) -> Result<Value, CapabilitySyncError> {
    let codex = read_managed_mcp_json(root, Path::new(CODEX_PLUGIN_MANIFEST_PATH), false)?;
    let claude = read_managed_mcp_json(root, Path::new(CLAUDE_PLUGIN_MANIFEST_PATH), false)?;
    let [manifest, _] = normalized_plugin_manifests(codex.as_ref(), claude.as_ref())?;
    let document = match &manifest["mcpServers"] {
        servers @ Value::Object(_) => servers.clone(),
        Value::String(path) => {
            read_managed_mcp_json(root, Path::new(path), true)?.expect("required MCP configuration")
        }
        Value::Null => {
            let mut config = None;
            for path in [".mcp.json", "mcp.json"] {
                config = read_managed_mcp_json(root, Path::new(path), false)?;
                if config.is_some() {
                    break;
                }
            }
            return config.map_or(Ok(Value::Null), managed_mcp_server_map);
        }
        _ => return Err(invalid_managed_mcp()),
    };
    managed_mcp_server_map(document)
}

pub fn is_managed_plugin_python_mcp(
    root: &Path,
    server: &Value,
) -> Result<bool, CapabilitySyncError> {
    is_plugin_python_stdio(server, root, true)
}

/// Resolve a file or a working directory inside the verified package.
pub fn managed_plugin_mcp_path(
    root: &Path,
    path: &Path,
    directory: bool,
) -> Result<PathBuf, CapabilitySyncError> {
    let relative = if path.is_absolute() {
        path.strip_prefix(root).map_err(|_| invalid_managed_mcp())?
    } else {
        path
    };
    package_path(root, relative, true, directory)?.ok_or_else(invalid_managed_mcp)
}

fn managed_mcp_server_map(mut document: Value) -> Result<Value, CapabilitySyncError> {
    if let Some(key) = mcp_wrapper(&document) {
        document = document[key].take();
    }
    if !document.is_object() {
        return Err(invalid_managed_mcp());
    }
    Ok(document)
}

fn mcp_wrapper(document: &Value) -> Option<&'static str> {
    // A bare server may share a wrapper's name.
    ["mcpServers", "mcp_servers"].into_iter().find(|key| {
        document.get(key).is_some_and(|value| {
            value.is_object() && !value["command"].is_string() && !value["url"].is_string()
        })
    })
}

fn read_managed_mcp_json(
    root: &Path,
    relative: &Path,
    required: bool,
) -> Result<Option<Value>, CapabilitySyncError> {
    if relative.is_absolute() {
        return Err(invalid_managed_mcp());
    }
    if !required {
        match fs::symlink_metadata(root.join(relative)) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
            Ok(_) => {}
        }
    }
    let path = managed_plugin_mcp_path(root, relative, false)?;
    const MAX_BYTES: u64 = 8 * 1024 * 1024;
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(invalid_managed_mcp());
    }
    Ok(Some(serde_json::from_slice(&bytes)?))
}

fn invalid_managed_mcp() -> CapabilitySyncError {
    CapabilitySyncError::invalid_payload("Invalid managed MCP configuration")
}

impl GlobalCapabilityStore {
    pub(super) fn prepare_runtime_copy(&self, root: &Path) -> Result<(), CapabilitySyncError> {
        ensure_dual_plugin_manifests(root)?;
        ensure_plugin_hook_permissions(root)?;
        for (path, config) in self.managed_python_configs(root, root)? {
            write_json(&root.join(path), &config)?;
        }
        Ok(())
    }

    pub(super) fn managed_python_configs(
        &self,
        root: &Path,
        manifests: &Path,
    ) -> Result<BTreeMap<PathBuf, Value>, CapabilitySyncError> {
        let Some(python) = self.managed_mcp_python.as_deref() else {
            return Ok(BTreeMap::new());
        };
        projected_configs(root, manifests, python, false)
    }

    pub(super) fn managed_python_configs_current(
        &self,
        source: &Path,
        runtime: &Path,
        was_projected: bool,
    ) -> Result<bool, CapabilitySyncError> {
        let Some(python) = self.managed_mcp_python.as_deref() else {
            return Ok(true);
        };
        if was_projected {
            validate_default_mcp_sources(source, runtime)?;
        }
        let configs = projected_configs(source, source, python, was_projected)?;
        // A recorded Python MCP cannot be proved current from an empty projection.
        if was_projected && configs.is_empty() {
            return Err(CapabilitySyncError::invalid_payload(
                "Plugin Python MCP sources are unavailable; preserving the cached runtime",
            ));
        }
        Ok(configs.into_iter().all(|(path, expected)| {
            let Ok(Some(actual)) = read_json(runtime, &path, false) else {
                return false;
            };
            if PLUGIN_MANIFEST_PATHS
                .iter()
                .any(|manifest| path == Path::new(manifest))
            {
                actual.get("mcpServers") == expected.get("mcpServers")
            } else {
                actual == expected
            }
        }))
    }
}

fn validate_default_mcp_sources(source: &Path, runtime: &Path) -> Result<(), CapabilitySyncError> {
    for path in [".mcp.json", "mcp.json"].map(Path::new) {
        if package_file(source, path, false)?.is_some() {
            continue;
        }
        if read_json(runtime, path, false)
            .ok()
            .flatten()
            .as_ref()
            .is_some_and(contains_projected_mcp)
        {
            return Err(CapabilitySyncError::invalid_payload(format!(
                "Plugin Python MCP source {} is unavailable; preserving the cached runtime",
                path.display()
            )));
        }
    }
    Ok(())
}

fn contains_projected_mcp(config: &Value) -> bool {
    (config["args"][0] == "plugin-python" && config["args"][1] == "--mcp")
        || config
            .as_object()
            .is_some_and(|object| object.values().any(contains_projected_mcp))
}

fn projected_configs(
    root: &Path,
    manifests: &Path,
    python: &Path,
    require_source_files: bool,
) -> Result<BTreeMap<PathBuf, Value>, CapabilitySyncError> {
    let mut configs = BTreeMap::new();
    let codex = read_json(manifests, Path::new(CODEX_PLUGIN_MANIFEST_PATH), false)?;
    let claude = read_json(manifests, Path::new(CLAUDE_PLUGIN_MANIFEST_PATH), false)?;
    let normalized = normalized_plugin_manifests(codex.as_ref(), claude.as_ref())?;
    let mut default_config = [".mcp.json", "mcp.json"]
        .into_iter()
        .find(|path| root.join(path).is_file());
    for (path, mut manifest) in PLUGIN_MANIFEST_PATHS.into_iter().zip(normalized) {
        match manifest.get_mut("mcpServers") {
            Some(Value::String(path)) => project_file(
                root,
                Path::new(path),
                python,
                &mut configs,
                require_source_files,
            )?,
            Some(servers @ Value::Object(_)) => {
                if update_config(servers, root, python, require_source_files)? {
                    configs.insert(PathBuf::from(path), manifest);
                }
            }
            _ => {
                if let Some(path) = default_config.take() {
                    project_file(
                        root,
                        Path::new(path),
                        python,
                        &mut configs,
                        require_source_files,
                    )?;
                }
            }
        }
    }
    Ok(configs)
}

fn project_file(
    root: &Path,
    path: &Path,
    python: &Path,
    configs: &mut BTreeMap<PathBuf, Value>,
    require_source_files: bool,
) -> Result<(), CapabilitySyncError> {
    if let Some(file) = package_file(root, path, require_source_files)? {
        let path = file
            .strip_prefix(root)
            .expect("validated package file")
            .to_owned();
        // The manifest can supply an arbitrary path. Only report the document type.
        let mut config: Value = serde_json::from_slice(&fs::read(file)?).map_err(|source| {
            CapabilitySyncError::MetadataJson {
                document: "MCP configuration",
                source,
            }
        })?;
        let changed = if let Some(key) = mcp_wrapper(&config) {
            update_config(&mut config[key], root, python, require_source_files)?
        } else {
            update_config(&mut config, root, python, require_source_files)?
        };
        if changed {
            configs.insert(path, config);
        }
    }
    Ok(())
}

fn read_json(
    root: &Path,
    relative: &Path,
    required: bool,
) -> Result<Option<Value>, CapabilitySyncError> {
    let Some(path) = package_file(root, relative, required)? else {
        return Ok(None);
    };
    Ok(Some(serde_json::from_slice(&fs::read(path)?)?))
}

fn package_file(
    root: &Path,
    relative: &Path,
    required: bool,
) -> Result<Option<PathBuf>, CapabilitySyncError> {
    package_path(root, relative, required, false)
}

fn package_path(
    root: &Path,
    relative: &Path,
    required: bool,
    directory: bool,
) -> Result<Option<PathBuf>, CapabilitySyncError> {
    let mut normalized = PathBuf::new();
    for component in relative.components() {
        match component {
            std::path::Component::CurDir => (),
            std::path::Component::Normal(name) => normalized.push(name),
            std::path::Component::ParentDir if normalized.pop() => (),
            _ => return Ok(None),
        }
    }
    let mut path = root.to_owned();
    // Inspect the original traversal so '..' cannot conceal a symbolic link.
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        match component {
            std::path::Component::CurDir => continue,
            std::path::Component::ParentDir => {
                path.pop();
                continue;
            }
            std::path::Component::Normal(name) => path.push(name),
            _ => return Ok(None),
        }
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if required => {
                return Err(CapabilitySyncError::invalid_payload(format!(
                    "Plugin Python MCP source {} is unavailable: {error}",
                    relative.display()
                )))
            }
            Err(_) => return Ok(None),
        };
        if metadata.file_type().is_symlink() {
            if required {
                return Err(CapabilitySyncError::invalid_payload(format!(
                    "Plugin Python MCP source {} cannot traverse a symbolic link",
                    relative.display()
                )));
            }
            return Ok(None);
        }
        if components.peek().is_some() && !metadata.is_dir() {
            if required {
                return Err(CapabilitySyncError::invalid_payload(format!(
                    "Plugin Python MCP source {} traverses a non-directory",
                    relative.display()
                )));
            }
            return Ok(None);
        }
    }
    if (directory && path.is_dir()) || (!directory && path.is_file()) {
        Ok(Some(path))
    } else if required {
        Err(CapabilitySyncError::invalid_payload(format!(
            "Plugin Python MCP source {} is not a regular file",
            relative.display()
        )))
    } else {
        Ok(None)
    }
}

fn update_config(
    config: &mut Value,
    root: &Path,
    python: &Path,
    require_source_files: bool,
) -> Result<bool, CapabilitySyncError> {
    let mut changed = false;
    if let Some(servers) = config.as_object_mut() {
        for server in servers.values_mut() {
            if is_plugin_python_stdio(server, root, require_source_files)? {
                let args = server["args"].as_array_mut().expect("validated MCP args");
                // The plugin launcher joins host preparation before opening MCP stdio.
                args.splice(0..0, [json!("plugin-python"), json!("--mcp")]);
                server["command"] = json!(python);
                // Native MCP children receive these host capabilities by name.
                // The launcher removes them before starting plugin code.
                let environment = server
                    .as_object_mut()
                    .unwrap()
                    .entry("env_vars")
                    .or_insert_with(|| json!([]));
                if let Some(environment) = environment.as_array_mut() {
                    environment.extend([
                        json!("WEWORK_PYTHON_RUNTIME_URL"),
                        json!("WEWORK_PYTHON_RUNTIME_TOKEN"),
                        json!("WEGENT_PYTHON_PATH"),
                    ]);
                }
                // Scope the download budget to this managed connector, including
                // configurations that express the native timeout in milliseconds.
                let timeout = server["startup_timeout_sec"]
                    .as_f64()
                    .or_else(|| server["startup_timeout_ms"].as_f64().map(|ms| ms / 1000.0))
                    .unwrap_or_default()
                    .max(16.0 * 60.0 + 10.0);
                server.as_object_mut().unwrap().remove("startup_timeout_ms");
                server["startup_timeout_sec"] = json!(timeout);
                changed = true;
            }
        }
    }
    Ok(changed)
}

fn is_plugin_python_stdio(
    server: &Value,
    root: &Path,
    require_source_files: bool,
) -> Result<bool, CapabilitySyncError> {
    if !matches!(
        server["command"].as_str(),
        Some("python" | "python3" | "python.exe" | "python3.exe")
    ) || !matches!(server["type"].as_str(), None | Some("stdio"))
        || server.get("url").is_some()
        || has_explicit_python_environment(server)
    {
        return Ok(false);
    }
    let Some(args) = server["args"]
        .as_array()
        .filter(|args| args.iter().all(Value::is_string))
    else {
        return Ok(false);
    };
    let Some(script) = args.first().and_then(Value::as_str).map(Path::new) else {
        return Ok(false);
    };
    // With no cwd, Codex can resolve a relative argument in the task workspace.
    let Some(cwd) = server["cwd"].as_str().map(Path::new) else {
        return Ok(false);
    };
    if !script
        .extension()
        .is_some_and(|extension| extension == "py")
        || script.is_absolute()
    {
        return Ok(false);
    }
    Ok(package_file(root, &cwd.join(script), require_source_files)?.is_some())
}

fn has_explicit_python_environment(server: &Value) -> bool {
    // PATH can select a plugin's own interpreter even for an unqualified command.
    let python_key = |name: &str| {
        name.eq_ignore_ascii_case("PATH") || name.to_ascii_uppercase().starts_with("PYTHON")
    };
    server["env"]
        .as_object()
        .is_some_and(|env| env.keys().any(|name| python_key(name)))
        || server["env_vars"].as_array().is_some_and(|env| {
            env.iter().any(|entry| {
                entry
                    .as_str()
                    .or_else(|| entry["name"].as_str())
                    .is_some_and(python_key)
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contained_parent_components_preserve_plugin_mcp_projection() {
        let package = tempfile::tempdir().unwrap();
        let root = package.path().join("plugin");
        fs::create_dir_all(root.join(".codex-plugin")).unwrap();
        fs::create_dir(root.join("scripts")).unwrap();
        fs::write(root.join("server.py"), "pass\n").unwrap();
        fs::write(package.path().join("outside.py"), "pass\n").unwrap();
        let launcher = root.join("executor-bin");
        for config in [".mcp.json", "scripts/../.mcp.json"] {
            write_json(
                &root.join(CODEX_PLUGIN_MANIFEST_PATH),
                &json!({"name":"demo", "mcpServers":config}),
            )
            .unwrap();
            for (cwd, script, managed) in [
                (".", "server.py", true),
                ("scripts", "../server.py", true),
                (".", "../outside.py", false),
                ("scripts", "../../outside.py", false),
            ] {
                write_json(
                    &root.join(".mcp.json"),
                    &json!({"service":{"command":"python3", "cwd":cwd, "args":[script]}}),
                )
                .unwrap();
                for required in [false, true] {
                    let projected = projected_configs(&root, &root, &launcher, required).unwrap();
                    assert_eq!(!projected.is_empty(), managed, "{config}: {cwd}: {script}");
                    if managed {
                        assert_eq!(
                            projected[Path::new(".mcp.json")]["service"]["command"],
                            json!(launcher)
                        );
                        assert_eq!(
                            projected[Path::new(".mcp.json")]["service"]["args"],
                            json!(["plugin-python", "--mcp", script])
                        );
                    }
                }
            }
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(package.path(), root.join("linked")).unwrap();
            write_json(
                &root.join(".mcp.json"),
                &json!({"service":{"command":"python3", "cwd":"linked", "args":["../server.py"]}}),
            )
            .unwrap();
            assert!(projected_configs(&root, &root, &launcher, false)
                .unwrap()
                .is_empty());
            assert!(projected_configs(&root, &root, &launcher, true).is_err());
        }
    }

    #[test]
    fn external_mcp_wrappers_preserve_services_named_after_wrappers() {
        for wrapper in [None, Some("mcpServers"), Some("mcp_servers")] {
            let root = tempfile::tempdir().unwrap();
            fs::create_dir(root.path().join(".codex-plugin")).unwrap();
            write_json(
                &root.path().join(CODEX_PLUGIN_MANIFEST_PATH),
                &json!({
                    "name":"demo", "mcpServers":"./.mcp.json"
                }),
            )
            .unwrap();
            fs::write(root.path().join("server.py"), "pass\n").unwrap();
            let service = json!({"command":"python3", "cwd":"./", "args":["server.py"]});
            let servers = json!({"service":service, "mcpServers":service, "mcp_servers":service});
            let config = wrapper.map_or_else(|| servers.clone(), |key| json!({key:servers}));
            write_json(&root.path().join(".mcp.json"), &config).unwrap();
            let launcher = root.path().join("executor-bin");
            let projected = projected_configs(root.path(), root.path(), &launcher, false).unwrap();
            let mut result = projected[Path::new(".mcp.json")].clone();
            if let Some(key) = wrapper {
                result = result[key].clone();
            }
            for name in ["service", "mcpServers", "mcp_servers"] {
                assert_eq!(
                    result[name]["command"],
                    json!(launcher),
                    "{wrapper:?}: {name}"
                );
                assert_eq!(
                    result[name]["args"],
                    json!(["plugin-python", "--mcp", "server.py"])
                );
            }
        }
    }
}
