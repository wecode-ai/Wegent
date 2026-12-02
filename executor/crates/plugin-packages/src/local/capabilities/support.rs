// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::BTreeMap,
    fs,
    io::{self, Cursor, Read},
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use super::{CapabilitySyncError, PluginSyncSpec, DEFAULT_PLUGIN_MARKETPLACE, MANIFEST_VERSION};

pub(super) const CLAUDE_PLUGIN_MANIFEST_PATH: &str = ".claude-plugin/plugin.json";
pub(super) const CODEX_PLUGIN_MANIFEST_PATH: &str = ".codex-plugin/plugin.json";
pub(super) const PLUGIN_MANIFEST_PATHS: [&str; 2] =
    [CODEX_PLUGIN_MANIFEST_PATH, CLAUDE_PLUGIN_MANIFEST_PATH];
const MAX_PACKAGE_ENTRY_COUNT: usize = 10_000;
const MAX_EXPANDED_PACKAGE_SIZE_BYTES: u64 = 200 * 1024 * 1024;
const UNIX_FILE_TYPE_MASK: u32 = 0o170_000;
const UNIX_MODE_SYMLINK: u32 = 0o120_000;
const CODEX_MANIFEST_FIELDS: [&str; 11] = [
    "name",
    "version",
    "description",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
    "skills",
    "mcpServers",
    "connectors",
];
// Claude Code supports displayName only from 2.1.143; Wegent still supports 2.1.140.
const CLAUDE_MANIFEST_FIELDS: [&str; 22] = [
    "name",
    "version",
    "description",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
    "skills",
    "mcpServers",
    "commands",
    "agents",
    "hooks",
    "outputStyles",
    "lspServers",
    "experimental",
    "dependencies",
    "userConfig",
    "channels",
    "themes",
    "monitors",
    "connectors",
];

pub(super) fn extract_plugin_zip(
    package: &[u8],
    install_path: &Path,
) -> Result<(), CapabilitySyncError> {
    let mut archive = ZipArchive::new(Cursor::new(package))?;
    if archive.len() > MAX_PACKAGE_ENTRY_COUNT {
        return Err(CapabilitySyncError::invalid_payload(
            "Plugin package contains too many files",
        ));
    }

    let mut normalized_paths = BTreeMap::<String, ()>::new();
    let mut expanded_size = 0_u64;
    for index in 0..archive.len() {
        let file = archive.by_index(index)?;
        validate_plugin_zip_entry(&file)?;
        if file.is_dir() {
            continue;
        }
        expanded_size = expanded_size.saturating_add(file.size());
        if expanded_size > MAX_EXPANDED_PACKAGE_SIZE_BYTES {
            return Err(CapabilitySyncError::invalid_payload(
                "Expanded plugin package is too large",
            ));
        }
        let normalized = normalize_zip_entry_path(file.name())?;
        if normalized_paths.insert(normalized, ()).is_some() {
            return Err(CapabilitySyncError::invalid_payload(format!(
                "Duplicate path in plugin ZIP: {}",
                file.name()
            )));
        }
    }

    let mut entries = Vec::new();
    let mut directories = Vec::new();
    let mut executable_modes = BTreeMap::new();
    for index in 0..archive.len() {
        let mut file = archive.by_index(index)?;
        let Some(path) = file.enclosed_name().map(Path::to_path_buf) else {
            return Err(CapabilitySyncError::invalid_payload(format!(
                "Unsafe path in plugin ZIP: {}",
                file.name()
            )));
        };
        if is_macos_metadata_path(&path) {
            continue;
        }
        if file.is_dir() {
            directories.push(path);
            continue;
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(map_zip_read_error)?;
        executable_modes.insert(path.clone(), file.unix_mode().unwrap_or(0) & 0o111);
        entries.push((path, bytes));
    }
    let manifest_prefix = plugin_manifest_prefix(&entries).ok_or_else(|| {
        CapabilitySyncError::invalid_payload(
            "Plugin package is missing .codex-plugin/plugin.json or \
             .claude-plugin/plugin.json",
        )
    })?;

    let temp_path = sibling_temp_path(install_path);
    remove_existing_path(&temp_path)?;
    fs::create_dir_all(&temp_path)?;
    let extraction_result = (|| -> Result<(), CapabilitySyncError> {
        let paths = directories
            .iter()
            .filter(|path| !executable_modes.contains_key(*path))
            .map(|path| (path, None))
            .chain(entries.iter().map(|(path, bytes)| (path, Some(bytes))));
        for (path, bytes) in paths {
            if !manifest_prefix.as_os_str().is_empty() && !path.starts_with(&manifest_prefix) {
                continue;
            }
            let relative = path.strip_prefix(&manifest_prefix).unwrap_or(path);
            if relative.as_os_str().is_empty() {
                continue;
            }
            let target = temp_path.join(relative);
            let Some(bytes) = bytes else {
                // These paths are reserved for real or synthesized manifest files.
                if !PLUGIN_MANIFEST_PATHS
                    .iter()
                    .any(|path| relative == Path::new(path))
                {
                    fs::create_dir_all(&target)?;
                }
                continue;
            };
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(&target, bytes)?;
            restore_archive_execute_bits(&target, executable_modes[path])?;
            ensure_plugin_hook_executable(relative, &target)?;
        }
        ensure_dual_plugin_manifests(&temp_path).map(|_| ())
    })();
    if let Err(error) = extraction_result {
        let _ = remove_existing_path(&temp_path);
        return Err(error);
    }

    remove_existing_path(install_path)?;
    if let Some(parent) = install_path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(&temp_path, install_path)?;
    Ok(())
}

fn validate_plugin_zip_entry(file: &zip::read::ZipFile<'_>) -> Result<(), CapabilitySyncError> {
    if let Some(mode) = file.unix_mode() {
        if mode & UNIX_FILE_TYPE_MASK == UNIX_MODE_SYMLINK {
            return Err(CapabilitySyncError::invalid_payload(format!(
                "Symbolic links are not allowed: {}",
                file.name()
            )));
        }
    }
    normalize_zip_entry_path(file.name())?;
    Ok(())
}

fn normalize_zip_entry_path(name: &str) -> Result<String, CapabilitySyncError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(CapabilitySyncError::invalid_payload(
            "Plugin package contains an empty path",
        ));
    }
    if trimmed.starts_with('/') || trimmed.contains('\\') {
        return Err(CapabilitySyncError::invalid_payload(format!(
            "Unsafe path in plugin ZIP: {name}"
        )));
    }
    for component in Path::new(trimmed).components() {
        if matches!(component, Component::ParentDir) {
            return Err(CapabilitySyncError::invalid_payload(format!(
                "Unsafe path in plugin ZIP: {name}"
            )));
        }
    }
    Ok(trimmed.trim_end_matches('/').to_owned())
}

fn map_zip_read_error(error: io::Error) -> CapabilitySyncError {
    if error.to_string().to_ascii_lowercase().contains("encrypted") {
        return CapabilitySyncError::invalid_payload("Encrypted files are not allowed");
    }
    CapabilitySyncError::Io(error)
}

pub(super) fn has_plugin_manifest(plugin_path: &Path) -> bool {
    PLUGIN_MANIFEST_PATHS
        .iter()
        .any(|manifest_path| plugin_path.join(manifest_path).is_file())
}

pub(super) fn ensure_dual_plugin_manifests(
    plugin_path: &Path,
) -> Result<bool, CapabilitySyncError> {
    let codex_path = plugin_path.join(CODEX_PLUGIN_MANIFEST_PATH);
    let claude_path = plugin_path.join(CLAUDE_PLUGIN_MANIFEST_PATH);
    let codex_manifest = read_plugin_manifest(&codex_path)?;
    let claude_manifest = read_plugin_manifest(&claude_path)?;
    let codex_missing = codex_manifest.is_none();
    let [codex_manifest, normalized_claude_manifest] =
        normalized_plugin_manifests(codex_manifest.as_ref(), claude_manifest.as_ref())?;
    let claude_changed = claude_manifest.as_ref() != Some(&normalized_claude_manifest);
    if codex_missing {
        write_json(&codex_path, &codex_manifest)?;
    }
    if claude_changed {
        write_json(&claude_path, &normalized_claude_manifest)?;
    }
    Ok(codex_missing || claude_changed)
}

pub(super) fn normalized_plugin_manifests(
    codex: Option<&Value>,
    claude: Option<&Value>,
) -> Result<[Value; 2], CapabilitySyncError> {
    validate_plugin_manifest_names(codex, claude)?;
    let codex = codex
        .cloned()
        .or_else(|| claude.map(|manifest| convert_plugin_manifest(manifest, false)))
        .ok_or_else(|| {
            CapabilitySyncError::invalid_payload(
                "Plugin package is missing .codex-plugin/plugin.json or \
                 .claude-plugin/plugin.json",
            )
        })?;
    let claude = convert_plugin_manifest(claude.unwrap_or(&codex), true);
    Ok([codex, claude])
}

pub(super) fn read_plugin_manifest(path: &Path) -> Result<Option<Value>, CapabilitySyncError> {
    if !path.is_file() {
        return Ok(None);
    }
    let manifest: Value = serde_json::from_str(&fs::read_to_string(path)?)?;
    if !manifest.is_object() {
        return Err(CapabilitySyncError::invalid_payload(format!(
            "{} must contain a JSON object",
            path.display()
        )));
    }
    Ok(Some(manifest))
}

fn validate_plugin_manifest_names(
    codex_manifest: Option<&Value>,
    claude_manifest: Option<&Value>,
) -> Result<(), CapabilitySyncError> {
    let codex_name = plugin_manifest_name(codex_manifest, CODEX_PLUGIN_MANIFEST_PATH)?;
    let claude_name = plugin_manifest_name(claude_manifest, CLAUDE_PLUGIN_MANIFEST_PATH)?;
    if codex_name
        .as_ref()
        .zip(claude_name.as_ref())
        .is_some_and(|(codex, claude)| codex != claude)
    {
        return Err(CapabilitySyncError::invalid_payload(
            "Codex and Claude Code plugin manifest names must match",
        ));
    }
    Ok(())
}

fn plugin_manifest_name(
    manifest: Option<&Value>,
    manifest_path: &str,
) -> Result<Option<String>, CapabilitySyncError> {
    let Some(manifest) = manifest else {
        return Ok(None);
    };
    let name = value_string(manifest.get("name")).filter(|name| !name.is_empty());
    name.map(Some).ok_or_else(|| {
        CapabilitySyncError::invalid_payload(format!(
            "{manifest_path} must include a non-empty name"
        ))
    })
}

fn convert_plugin_manifest(manifest: &Value, for_claude: bool) -> Value {
    let fields = if for_claude {
        CLAUDE_MANIFEST_FIELDS.as_slice()
    } else {
        CODEX_MANIFEST_FIELDS.as_slice()
    };
    let mut converted = Map::new();
    let source = manifest.as_object().expect("plugin manifest object");
    for field in fields {
        if let Some(value) = source.get(*field) {
            converted.insert((*field).to_owned(), value.clone());
        }
    }
    if for_claude {
        copy_codex_interface_metadata(source, &mut converted);
    } else {
        copy_claude_interface_metadata(source, &mut converted);
    }
    Value::Object(converted)
}

fn copy_codex_interface_metadata(source: &Map<String, Value>, target: &mut Map<String, Value>) {
    let Some(interface) = source.get("interface").and_then(Value::as_object) else {
        return;
    };
    if !target.contains_key("description") {
        if let Some(description) = interface
            .get("shortDescription")
            .or_else(|| interface.get("longDescription"))
        {
            target.insert("description".to_owned(), description.clone());
        }
    }
}

fn copy_claude_interface_metadata(source: &Map<String, Value>, target: &mut Map<String, Value>) {
    let mut interface = Map::new();
    if let Some(display_name) = source.get("displayName") {
        interface.insert("displayName".to_owned(), display_name.clone());
    }
    if let Some(description) = source.get("description") {
        interface.insert("shortDescription".to_owned(), description.clone());
    }
    if !interface.is_empty() {
        target.insert("interface".to_owned(), Value::Object(interface));
    }
}

pub(super) fn ensure_plugin_hook_permissions(
    plugin_path: &Path,
) -> Result<(), CapabilitySyncError> {
    if !plugin_path.is_dir() {
        return Ok(());
    }

    let mut pending = vec![PathBuf::new()];
    while let Some(relative_dir) = pending.pop() {
        for entry in fs::read_dir(plugin_path.join(&relative_dir))? {
            let entry = entry?;
            let relative = relative_dir.join(entry.file_name());
            let target = entry.path();
            let metadata = fs::metadata(&target)?;
            if metadata.is_dir() {
                pending.push(relative);
            } else if metadata.is_file() {
                ensure_plugin_hook_executable(&relative, &target)?;
            }
        }
    }

    Ok(())
}

fn restore_archive_execute_bits(
    target: &Path,
    execute_bits: u32,
) -> Result<(), CapabilitySyncError> {
    #[cfg(unix)]
    if execute_bits != 0 {
        use std::os::unix::fs::PermissionsExt;

        // Keep creation/umask permissions; archive write and special bits are untrusted.
        let mut permissions = fs::metadata(target)?.permissions();
        permissions.set_mode(permissions.mode() | (execute_bits & 0o111));
        fs::set_permissions(target, permissions)?;
    }
    #[cfg(not(unix))]
    let _ = (target, execute_bits);
    Ok(())
}

fn ensure_plugin_hook_executable(
    relative: &Path,
    target: &Path,
) -> Result<(), CapabilitySyncError> {
    #[cfg(unix)]
    {
        if is_plugin_hook_path(relative) {
            use std::os::unix::fs::PermissionsExt;

            let mut permissions = fs::metadata(target)?.permissions();
            permissions.set_mode(permissions.mode() | 0o111);
            fs::set_permissions(target, permissions)?;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = relative;
        let _ = target;
    }
    Ok(())
}

#[cfg(unix)]
pub(super) fn is_plugin_hook_path(path: &Path) -> bool {
    path.components().next().is_some_and(|component| {
        component
            .as_os_str()
            .to_str()
            .is_some_and(|name| matches!(name, "hooks" | "hooks-handlers" | "hook-handlers"))
    })
}

fn plugin_manifest_prefix(entries: &[(PathBuf, Vec<u8>)]) -> Option<PathBuf> {
    entries
        .iter()
        .flat_map(|(path, _)| {
            PLUGIN_MANIFEST_PATHS
                .iter()
                .filter(move |manifest_path| path.ends_with(manifest_path))
                .map(move |_| {
                    path.parent()
                        .and_then(Path::parent)
                        .map(Path::to_path_buf)
                        .unwrap_or_default()
                })
        })
        .min_by_key(|path| path.components().count())
}

fn is_macos_metadata_path(path: &Path) -> bool {
    path.components().any(|component| match component {
        Component::Normal(value) => value
            .to_str()
            .is_some_and(|value| value == "__MACOSX" || value.starts_with("._")),
        _ => false,
    })
}

pub(super) fn is_manifest_managed_skill(manifest: &Value, name: &str) -> bool {
    manifest
        .get("skills")
        .and_then(|skills| skills.get(name))
        .and_then(|skill| skill.get("managed"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

pub(super) fn remove_runtime_link_from_value(
    runtime: Option<&Value>,
    key: &str,
) -> Result<(), CapabilitySyncError> {
    if let Some(path) = runtime.and_then(|runtime| value_string(runtime.get(key))) {
        remove_managed_runtime_path(Path::new(&path))?;
    }
    Ok(())
}

pub(super) fn remove_managed_runtime_path(path: &Path) -> Result<(), CapabilitySyncError> {
    if path.is_symlink() || path.is_file() {
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    } else {
        Ok(())
    }
}

pub(super) fn upsert_installed_plugin(
    plugins_dir: &Path,
    spec: &PluginSyncSpec,
    runtime_link: &Path,
) -> Result<(), CapabilitySyncError> {
    upsert_installed_plugin_at(plugins_dir, spec, runtime_link, &now_rfc3339_like())
}

pub(super) fn upsert_installed_plugin_at(
    plugins_dir: &Path,
    spec: &PluginSyncSpec,
    runtime_link: &Path,
    timestamp: &str,
) -> Result<(), CapabilitySyncError> {
    let path = plugins_dir.join("installed_plugins.json");
    let mut installed = read_installed_plugins(plugins_dir)?;
    installed["version"] = json!(2);
    let mut entry = Map::new();
    entry.insert("scope".to_owned(), json!("user"));
    entry.insert(
        "installPath".to_owned(),
        json!(runtime_link.display().to_string()),
    );
    if let Some(id) = spec.installed_plugin_id {
        entry.insert("installedPluginId".to_owned(), json!(id));
    }
    if let Some(checksum) = &spec.checksum {
        entry.insert("checksum".to_owned(), json!(checksum));
    }
    entry.insert("version".to_owned(), json!(spec.version));
    entry.insert("installedAt".to_owned(), json!(timestamp));
    entry.insert("lastUpdated".to_owned(), json!(timestamp));
    if !spec.component_states.as_object().is_some_and(Map::is_empty) {
        entry.insert("componentStates".to_owned(), spec.component_states.clone());
    }
    ensure_object_field(&mut installed, "plugins")
        .insert(spec.key.clone(), Value::Array(vec![Value::Object(entry)]));
    write_json(&path, &installed)
}

pub(super) fn set_plugin_enabled(
    plugins_dir: &Path,
    key: &str,
    enabled: bool,
) -> Result<(), CapabilitySyncError> {
    let settings_path = plugins_dir
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("settings.json");
    let mut settings = read_json_or_default(&settings_path, || json!({}))?;
    ensure_object_field(&mut settings, "enabledPlugins").insert(key.to_owned(), json!(enabled));
    write_json(&settings_path, &settings)
}

pub(super) fn plugin_manifest_entry(
    spec: &PluginSyncSpec,
    store_path: &Path,
    runtime_link: &Path,
    codex_link: &Path,
) -> Value {
    let mut entry = Map::new();
    entry.insert("managed".to_owned(), json!(true));
    entry.insert("name".to_owned(), json!(spec.name));
    entry.insert("key".to_owned(), json!(spec.key));
    if spec.personal_source_owner {
        entry.insert("personal_source_owner".to_owned(), json!(true));
    }
    if let Some(id) = spec.installed_plugin_id {
        entry.insert("installed_plugin_id".to_owned(), json!(id));
    }
    if let Some(id) = spec.cloud_plugin_id {
        entry.insert("cloud_plugin_id".to_owned(), json!(id));
    }
    if let Some(generation) = spec.sync_generation {
        entry.insert("plugin_sync_generation".to_owned(), json!(generation));
    }
    entry.insert("marketplace".to_owned(), json!(spec.marketplace));
    entry.insert("enabled".to_owned(), json!(spec.enabled));
    entry.insert("version".to_owned(), json!(spec.version));
    if let Some(checksum) = &spec.checksum {
        entry.insert("checksum".to_owned(), json!(checksum));
    }
    if !spec.component_states.as_object().is_some_and(Map::is_empty) {
        entry.insert("component_states".to_owned(), spec.component_states.clone());
    }
    entry.insert(
        "store_path".to_owned(),
        json!(store_path.display().to_string()),
    );
    entry.insert(
        "runtime".to_owned(),
        json!({
            "claude_link": runtime_link.display().to_string(),
            "codex_link": codex_link.display().to_string(),
        }),
    );
    entry.insert("updated_at".to_owned(), json!(now_rfc3339_like()));
    Value::Object(entry)
}

pub(super) fn read_installed_plugins(plugins_dir: &Path) -> Result<Value, CapabilitySyncError> {
    read_json_or_default(
        &plugins_dir.join("installed_plugins.json"),
        || json!({"version": 2, "plugins": {}}),
    )
}

pub(super) fn sorted_dir_entries(path: &Path) -> Result<Vec<fs::DirEntry>, CapabilitySyncError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    if metadata.file_type().is_symlink() {
        return Err(CapabilitySyncError::invalid_payload(format!(
            "Refusing to traverse managed directory symlink: {}",
            path.display()
        )));
    }
    if !metadata.is_dir() {
        return Ok(Vec::new());
    }
    let mut entries = fs::read_dir(path)?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    Ok(entries)
}

pub(super) fn read_json_or_default<F>(path: &Path, default: F) -> Result<Value, CapabilitySyncError>
where
    F: FnOnce() -> Value,
{
    if !path.exists() {
        return Ok(default());
    }
    Ok(serde_json::from_str(&fs::read_to_string(path)?)?)
}

pub(super) fn write_json(path: &Path, value: &Value) -> Result<(), CapabilitySyncError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, serde_json::to_vec_pretty(value)?)?;
    Ok(())
}

pub(super) fn ensure_root_object(value: &mut Value) -> &mut Map<String, Value> {
    if !value.is_object() {
        *value = Value::Object(Map::new());
    }
    value.as_object_mut().expect("manifest object")
}

pub(super) fn upsert_marketplace_plugin(
    marketplace: &mut Value,
    plugin_name: &str,
    plugin: Value,
) -> Result<(), CapabilitySyncError> {
    let plugins = ensure_root_object(marketplace)
        .entry("plugins")
        .or_insert_with(|| Value::Array(Vec::new()));
    let plugins = plugins.as_array_mut().ok_or_else(|| {
        CapabilitySyncError::invalid_payload("Marketplace plugins must be an array")
    })?;
    plugins.retain(|candidate| candidate.get("name").and_then(Value::as_str) != Some(plugin_name));
    plugins.push(plugin);
    Ok(())
}

pub(super) fn ensure_object_field<'a>(
    value: &'a mut Value,
    field: &str,
) -> &'a mut Map<String, Value> {
    let object = ensure_root_object(value);
    if !object.get(field).is_some_and(Value::is_object) {
        object.insert(field.to_owned(), Value::Object(Map::new()));
    }
    object
        .get_mut(field)
        .and_then(Value::as_object_mut)
        .expect("object field")
}

pub(super) fn normalize_manifest(value: &mut Value) {
    let object = ensure_root_object(value);
    object
        .entry("version")
        .or_insert_with(|| json!(MANIFEST_VERSION));
    object.entry("revision").or_insert_with(|| json!(0));
    for field in ["skills", "plugins", "mcps"] {
        if !object.get(field).is_some_and(Value::is_object) {
            object.insert(field.to_owned(), Value::Object(Map::new()));
        }
    }
}

pub(super) fn default_manifest() -> Value {
    json!({
        "version": MANIFEST_VERSION,
        "revision": 0,
        "skills": {},
        "plugins": {},
        "mcps": {},
    })
}

pub(super) fn object_map(value: Option<&Value>) -> Option<BTreeMap<String, Value>> {
    value.and_then(Value::as_object).map(|object| {
        object
            .iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect()
    })
}

pub(super) fn value_array(value: Option<&Value>) -> Vec<Value> {
    value.and_then(Value::as_array).cloned().unwrap_or_default()
}

pub(super) fn value_i64(value: Option<&Value>) -> Option<i64> {
    value.and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_u64().and_then(|number| i64::try_from(number).ok()))
            .or_else(|| {
                value
                    .as_str()
                    .and_then(|raw| raw.trim().parse::<i64>().ok())
            })
    })
}

pub(super) fn value_string(value: Option<&Value>) -> Option<String> {
    value.and_then(|value| match value {
        Value::String(value) => Some(value.trim().to_owned()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    })
}

pub(super) fn value_path_string(map: &Map<String, Value>, path: &[&str]) -> Option<String> {
    let mut current = map.get(*path.first()?)?;
    for part in &path[1..] {
        current = current.get(*part)?;
    }
    value_string(Some(current))
}

pub(super) fn infer_home_from_runtime_dir(path: &Path, leaf: &str) -> PathBuf {
    if path.file_name().and_then(|name| name.to_str()) == Some(leaf)
        && path
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            == Some(".claude")
    {
        return path
            .parent()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
    }
    path.parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub(super) fn split_plugin_key(key: &str) -> (String, String) {
    key.split_once('@')
        .map(|(name, marketplace)| (name.to_owned(), marketplace.to_owned()))
        .unwrap_or_else(|| (key.to_owned(), DEFAULT_PLUGIN_MARKETPLACE.to_owned()))
}

pub(super) fn plugin_codex_link_name(spec: &PluginSyncSpec) -> String {
    format!("{}-{}", spec.name, spec.marketplace)
}

pub(super) fn link_or_copy_dir(target: &Path, link: &Path) -> Result<(), CapabilitySyncError> {
    link_or_copy_dir_from(target, target, link)
}

pub(super) fn link_or_copy_dir_from(
    target: &Path,
    source: &Path,
    link: &Path,
) -> Result<(), CapabilitySyncError> {
    if link.exists() || link.is_symlink() {
        if link.is_symlink() || link.is_file() {
            crate::directory_link::remove(link)?;
        } else {
            fs::remove_dir_all(link)?;
        }
    }
    if let Some(parent) = link.parent() {
        fs::create_dir_all(parent)?;
    }
    match symlink_dir(target, link) {
        Ok(()) => Ok(()),
        Err(_) => copy_dir_recursive(source, link),
    }
}

pub(super) fn copy_dir_atomic(source: &Path, target: &Path) -> Result<(), CapabilitySyncError> {
    let temporary = sibling_temp_path(target);
    remove_existing_path(&temporary)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    if let Err(error) = copy_dir_recursive(source, &temporary) {
        let _ = remove_existing_path(&temporary);
        return Err(error);
    }
    remove_existing_path(target)?;
    fs::rename(&temporary, target)?;
    Ok(())
}

#[cfg(unix)]
fn symlink_dir(target: &Path, link: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
fn symlink_dir(target: &Path, link: &Path) -> io::Result<()> {
    crate::directory_link::create(target, link)
}

pub(super) fn copy_dir_recursive(source: &Path, target: &Path) -> Result<(), CapabilitySyncError> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let source_path = entry.path();
        let target_path = target.join(entry.file_name());
        if source_path.is_dir() {
            copy_dir_recursive(&source_path, &target_path)?;
        } else {
            fs::copy(&source_path, &target_path)?;
        }
    }
    Ok(())
}

pub(super) fn remove_existing_path(path: &Path) -> Result<(), CapabilitySyncError> {
    if path.is_symlink() || path.is_file() {
        match crate::directory_link::remove(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    } else if path.is_dir() {
        match fs::remove_dir_all(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    } else {
        Ok(())
    }
}

pub(super) fn sibling_temp_path(path: &Path) -> PathBuf {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("plugin");
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    parent.join(format!(".{name}.tmp-{}-{millis}", std::process::id()))
}

pub(super) fn sha256_json_digest(value: &Value) -> String {
    sha256_digest(&serde_json::to_vec(value).unwrap_or_default())
}

pub(super) fn sha256_digest(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut output = String::with_capacity("sha256:".len() + digest.len() * 2);
    output.push_str("sha256:");
    for byte in digest {
        output.push_str(&format!("{byte:02x}"));
    }
    output
}

pub(super) fn now_rfc3339_like() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    format!("{millis}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extraction_preserves_empty_directories_within_selected_plugin_root() {
        use std::io::Write;

        let temporary = tempfile::tempdir().unwrap();
        let installed = temporary.path().join("installed");
        let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::FileOptions::default();
        for directory in [
            "package/skills/",
            "package/assets/empty/",
            "package/.codex-plugin/plugin.json/",
            "package/.claude-plugin/plugin.json/",
            "outside/",
            "package/__MACOSX/empty/",
        ] {
            archive.add_directory(directory, options).unwrap();
        }
        archive
            .start_file("package/.codex-plugin/plugin.json", options)
            .unwrap();
        archive.write_all(b"{\"name\":\"example\"}").unwrap();
        archive
            .start_file("package/.claude-plugin/plugin.json", options)
            .unwrap();
        archive.write_all(b"{\"name\":\"example\"}").unwrap();
        let bytes = archive.finish().unwrap().into_inner();

        extract_plugin_zip(&bytes, &installed).unwrap();

        assert!(installed.join("skills").is_dir());
        assert!(installed.join("assets/empty").is_dir());
        assert!(installed.join(CODEX_PLUGIN_MANIFEST_PATH).is_file());
        assert!(installed.join(CLAUDE_PLUGIN_MANIFEST_PATH).is_file());
        assert!(!installed.join("outside").exists());
        assert!(!installed.join("__MACOSX").exists());
    }

    #[cfg(unix)]
    #[test]
    fn extraction_preserves_native_execution_without_archive_write_permissions() {
        use std::{io::Write, os::unix::fs::PermissionsExt, process::Command};

        let temporary = tempfile::tempdir().unwrap();
        let installed = temporary.path().join("installed");
        let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (path, content, mode) in [
            (
                "plugin/.codex-plugin/plugin.json",
                "{\"name\":\"native\"}",
                0o644,
            ),
            (
                "plugin/scripts/native/companion",
                "#!/bin/sh\nprintf native-ok",
                0o777,
            ),
            ("plugin/scripts/data.json", "{}", 0o644),
        ] {
            archive
                .start_file(
                    path,
                    zip::write::FileOptions::default().unix_permissions(mode),
                )
                .unwrap();
            archive.write_all(content.as_bytes()).unwrap();
        }
        let bytes = archive.finish().unwrap().into_inner();
        extract_plugin_zip(&bytes, &installed).unwrap();
        let companion = installed.join("scripts/native/companion");
        let mode = fs::metadata(&companion).unwrap().permissions().mode();
        let data_mode = fs::metadata(installed.join("scripts/data.json"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o111, 0o111);
        assert_eq!(mode & 0o7000, 0);
        assert_eq!(mode & 0o666, data_mode & 0o666);
        assert_eq!(data_mode & 0o111, 0);
        let result = Command::new(companion).output().unwrap();
        assert!(result.status.success());
        assert_eq!(result.stdout, b"native-ok");
    }

    #[test]
    fn dual_manifest_conversion_preserves_connector_auth_contracts() {
        let connectors = json!([{
            "slug": "gitlab-intra",
            "authPolicy": "on_install",
            "localAuth": {
                "kind": "browser_oauth",
                "health": ["scripts/local-auth.sh", "health"],
                "start": ["scripts/local-auth.sh", "login"]
            }
        }]);
        let manifest = json!({
            "name": "gitlab-intra",
            "version": "1.0.0",
            "connectors": connectors,
        });

        assert_eq!(
            convert_plugin_manifest(&manifest, false)["connectors"],
            manifest["connectors"]
        );
        assert_eq!(
            convert_plugin_manifest(&manifest, true)["connectors"],
            manifest["connectors"]
        );
    }
}
