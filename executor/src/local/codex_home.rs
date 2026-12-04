// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::BTreeSet,
    env, fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use toml_edit::{table, value, DocumentMut};

use crate::agents::replace_config;

const CODEX_HOME_ENV: &str = "WEGENT_CODEX_HOME";
const E2E_NATIVE_CODEX_HOME_ENV: &str = "WEWORK_E2E_NATIVE_CODEX_HOME";
const WEWORK_PERSONAL_MARKETPLACE_ID: &str = "wework-personal";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexHomeMigrationStatus {
    wework_codex_home: String,
    native_codex_home: String,
    wework_codex_home_exists: bool,
    native_codex_home_exists: bool,
    should_prompt_migration: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexHomeInitializeRequest {
    migrate_native_home: bool,
    #[serde(default = "default_remote_apps_enabled")]
    remote_apps_enabled: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalContentImportRequest {
    source: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalContentImportResult {
    source: String,
    source_path: String,
    destination_path: String,
    imported_entries: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexLocalConfigPatch {
    remote_apps_enabled: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct CodexLocalConfigUpdateRequest {
    pub patch: CodexLocalConfigPatch,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexLocalConfig {
    codex_home: String,
    config_path: String,
    remote_apps_enabled: bool,
    enabled_plugin_keys: Vec<String>,
    disabled_plugin_keys: Vec<String>,
}

impl CodexLocalConfig {
    pub(crate) fn plugin_enabled(&self, id: &str) -> Option<bool> {
        if self
            .enabled_plugin_keys
            .binary_search_by(|key| key.as_str().cmp(id))
            .is_ok()
        {
            Some(true)
        } else if self
            .disabled_plugin_keys
            .binary_search_by(|key| key.as_str().cmp(id))
            .is_ok()
        {
            Some(false)
        } else {
            None
        }
    }
}

fn default_remote_apps_enabled() -> bool {
    true
}

pub fn codex_home_migration_status() -> Result<CodexHomeMigrationStatus, String> {
    let wework_codex_home = wework_codex_home_path()?;
    let native_codex_home = native_codex_home_path()?;
    Ok(codex_home_migration_status_from_paths(
        &wework_codex_home,
        &native_codex_home,
    ))
}

pub fn initialize_codex_home(
    request: CodexHomeInitializeRequest,
) -> Result<CodexHomeMigrationStatus, String> {
    let wework_codex_home = wework_codex_home_path()?;
    let native_codex_home = native_codex_home_path()?;
    initialize_codex_home_from_paths(&wework_codex_home, &native_codex_home, request)
}

pub fn import_external_content(
    request: ExternalContentImportRequest,
) -> Result<ExternalContentImportResult, String> {
    let home = external_content_home_path()?;
    let destination = wework_codex_home_path()?;
    import_external_content_from_paths(&request.source, &home, &destination)
}

pub fn read_codex_local_config() -> Result<CodexLocalConfig, String> {
    let codex_home = wework_codex_home_path()?;
    read_codex_local_config_from_path(&codex_home)
}

pub fn update_codex_local_config(
    request: CodexLocalConfigUpdateRequest,
) -> Result<CodexLocalConfig, String> {
    let codex_home = wework_codex_home_path()?;
    if let Some(enabled) = request.patch.remote_apps_enabled {
        write_remote_apps_enabled(&codex_home, enabled)?;
    }
    read_codex_local_config_from_path(&codex_home)
}

fn codex_home_migration_status_from_paths(
    wework_codex_home: &Path,
    native_codex_home: &Path,
) -> CodexHomeMigrationStatus {
    let wework_codex_home_exists = wework_codex_home.exists();
    let native_codex_home_exists = native_codex_home.exists();
    CodexHomeMigrationStatus {
        wework_codex_home: wework_codex_home.display().to_string(),
        native_codex_home: native_codex_home.display().to_string(),
        wework_codex_home_exists,
        native_codex_home_exists,
        should_prompt_migration: !wework_codex_home.join("config.toml").is_file()
            && native_codex_home_exists,
    }
}

fn initialize_codex_home_from_paths(
    wework_codex_home: &Path,
    native_codex_home: &Path,
    request: CodexHomeInitializeRequest,
) -> Result<CodexHomeMigrationStatus, String> {
    let status = codex_home_migration_status_from_paths(wework_codex_home, native_codex_home);
    if request.migrate_native_home && status.should_prompt_migration {
        copy_initialization_files(native_codex_home, wework_codex_home)?;
    } else {
        fs::create_dir_all(wework_codex_home).map_err(|error| {
            format!(
                "Failed to create Codex home {}: {error}",
                wework_codex_home.display()
            )
        })?;
    }
    write_remote_apps_enabled(wework_codex_home, request.remote_apps_enabled)?;
    Ok(codex_home_migration_status_from_paths(
        wework_codex_home,
        native_codex_home,
    ))
}

fn wework_codex_home_path() -> Result<PathBuf, String> {
    if let Some(path) = non_empty_path(CODEX_HOME_ENV) {
        return Ok(path);
    }
    let executor_home = crate::config::paths::executor_home();
    Ok(executor_home.join("codex"))
}

fn native_codex_home_path() -> Result<PathBuf, String> {
    if env::var("VITE_WEWORK_E2E").as_deref() == Ok("true") {
        if let Some(path) = non_empty_path(E2E_NATIVE_CODEX_HOME_ENV) {
            return Ok(path);
        }
    }
    dirs::home_dir()
        .map(|home| home.join(".codex"))
        .ok_or_else(|| "Unable to resolve native Codex home".to_owned())
}

fn external_content_home_path() -> Result<PathBuf, String> {
    if env::var("VITE_WEWORK_E2E").as_deref() == Ok("true") {
        if let Some(path) = non_empty_path(E2E_NATIVE_CODEX_HOME_ENV) {
            return path
                .parent()
                .map(Path::to_path_buf)
                .ok_or_else(|| "Native Codex home parent is unavailable".to_owned());
        }
    }
    crate::local::command::configured_home_dir()
        .ok_or_else(|| "Unable to resolve home directory".to_owned())
}

fn read_codex_local_config_from_path(codex_home: &Path) -> Result<CodexLocalConfig, String> {
    let config_path = codex_home.join("config.toml");
    let content = read_optional_config(&config_path)?;
    let config = content.parse::<DocumentMut>().map_err(|error| {
        format!(
            "Failed to parse Codex config {}: {error}",
            config_path.display()
        )
    })?;
    Ok(CodexLocalConfig {
        codex_home: codex_home.display().to_string(),
        config_path: config_path.display().to_string(),
        remote_apps_enabled: config
            .get("features")
            .and_then(|features| features.get("apps"))
            .and_then(|apps| apps.as_bool())
            .unwrap_or_else(default_remote_apps_enabled),
        enabled_plugin_keys: read_plugin_keys(&config, true),
        disabled_plugin_keys: read_plugin_keys(&config, false),
    })
}

fn read_plugin_keys(config: &DocumentMut, enabled: bool) -> Vec<String> {
    let mut keys = config
        .get("plugins")
        .and_then(|plugins| plugins.as_table_like())
        .map(|plugins| {
            plugins
                .iter()
                .filter(|(_, plugin)| {
                    plugin.get("enabled").and_then(|value| value.as_bool()) == Some(enabled)
                })
                .map(|(key, _)| key.to_owned())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    keys.sort();
    keys
}

fn write_remote_apps_enabled(codex_home: &Path, enabled: bool) -> Result<(), String> {
    fs::create_dir_all(codex_home)
        .map_err(|error| format!("Failed to create {}: {error}", codex_home.display()))?;
    let config_path = codex_home.join("config.toml");
    let content = read_optional_config(&config_path)?;
    let updated = set_remote_apps_enabled(&content, enabled).map_err(|error| {
        format!(
            "Failed to parse Codex config {}: {error}",
            config_path.display()
        )
    })?;
    replace_config(&config_path, updated)
}

pub(crate) fn read_optional_config(config_path: &Path) -> Result<String, String> {
    match fs::read_to_string(config_path) {
        Ok(content) => Ok(content),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(format!("Failed to read {}: {error}", config_path.display())),
    }
}

fn set_remote_apps_enabled(content: &str, enabled: bool) -> Result<String, String> {
    let mut config = content
        .parse::<DocumentMut>()
        .map_err(|error| error.to_string())?;
    if !config.contains_key("features") {
        config["features"] = table();
    }
    let features = config["features"]
        .as_table_like_mut()
        .ok_or_else(|| "features must be a table".to_owned())?;
    features.insert("apps", value(enabled));
    Ok(config.to_string())
}

fn copy_initialization_files(source: &Path, destination: &Path) -> Result<(), String> {
    fs::create_dir_all(destination)
        .map_err(|error| format!("Failed to create {}: {error}", destination.display()))?;
    for entry in [
        "AGENTS.md",
        "models_cache.json",
        "plugins",
        "skills",
        "cache",
        "vendor_imports",
    ] {
        copy_entry(&source.join(entry), &destination.join(entry))?;
    }
    // The config marks initialization complete, so publish it after all content.
    copy_codex_config_for_wework(&source.join("config.toml"), destination)
}

fn import_external_content_from_paths(
    source: &str,
    home: &Path,
    destination: &Path,
) -> Result<ExternalContentImportResult, String> {
    let (source_path, entries): (PathBuf, &[(&str, &str)]) = match source {
        "codex" => (
            home.join(".codex"),
            &[
                ("config.toml", "config.toml"),
                ("AGENTS.md", "AGENTS.md"),
                ("models_cache.json", "models_cache.json"),
                ("plugins", "plugins"),
                ("skills", "skills"),
                ("cache", "cache"),
                ("vendor_imports", "vendor_imports"),
            ],
        ),
        "claude-code" => (
            home.join(".claude"),
            &[
                ("CLAUDE.md", "AGENTS.md"),
                ("settings.json", "claude/settings.json"),
                ("plugins", "claude/plugins"),
                ("skills", "skills"),
            ],
        ),
        _ => return Err(format!("Unsupported external content source: {source}")),
    };

    let mut imported_entries = Vec::new();
    for (source_entry, destination_entry) in entries {
        let entry_path = source_path.join(source_entry);
        if !import_entry_exists(&entry_path)? {
            continue;
        }
        if source == "codex" && *source_entry == "config.toml" {
            copy_codex_config_for_wework(&entry_path, destination)?;
        } else {
            copy_entry(&entry_path, &destination.join(destination_entry))?;
        }
        imported_entries.push((*source_entry).to_owned());
    }
    if imported_entries.is_empty() {
        return Err(format!(
            "No supported content was found in {}",
            source_path.display()
        ));
    }

    Ok(ExternalContentImportResult {
        source: source.to_owned(),
        source_path: source_path.display().to_string(),
        destination_path: destination.display().to_string(),
        imported_entries,
    })
}

fn copy_codex_config_for_wework(source: &Path, destination: &Path) -> Result<(), String> {
    if !import_entry_exists(source)? {
        return Ok(());
    }
    let content = fs::read_to_string(source)
        .map_err(|error| format!("Failed to read {}: {error}", source.display()))?;
    let target = destination.join("config.toml");
    match fs::canonicalize(&target) {
        Ok(target_path) => {
            let source_path = fs::canonicalize(source)
                .map_err(|error| format!("Failed to resolve {}: {error}", source.display()))?;
            if source_path == target_path {
                return Err("Cannot import Codex configuration into its source file".to_owned());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("Failed to resolve {}: {error}", target.display())),
    }
    let sanitized = sanitize_imported_codex_config(&content).map_err(|error| {
        format!(
            "Failed to parse Codex config {} before importing it: {error}",
            source.display()
        )
    })?;
    // Plugin synchronization reads and replaces this same config under this lock.
    let _lock = super::personal_marketplace_lock::acquire_personal_marketplace_lock(
        &destination.join("plugins/cache/wework-personal"),
    )?;
    fs::create_dir_all(destination)
        .map_err(|error| format!("Failed to create {}: {error}", destination.display()))?;
    replace_config(&destination.join("config.toml"), sanitized)
}

fn sanitize_imported_codex_config(content: &str) -> Result<String, String> {
    let mut config = content
        .parse::<DocumentMut>()
        .map_err(|error| error.to_string())?;
    // Let the destination runtime catalog select its default model.
    config.remove("model");
    let remove_marketplaces_table = config
        .get_mut("marketplaces")
        .and_then(|item| item.as_table_like_mut())
        .is_some_and(|marketplaces| {
            marketplaces.remove(WEWORK_PERSONAL_MARKETPLACE_ID);
            marketplaces.is_empty()
        });
    if remove_marketplaces_table {
        config.remove("marketplaces");
    }
    Ok(config.to_string())
}

fn copy_entry(source: &Path, destination: &Path) -> Result<(), String> {
    if !import_entry_exists(source)? {
        return Ok(());
    }
    copy_import_entry(source, destination, &mut BTreeSet::new())
}

fn import_entry_exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("Failed to inspect {}: {error}", path.display())),
    }
}

fn copy_import_entry(
    source: &Path,
    destination: &Path,
    ancestors: &mut BTreeSet<PathBuf>,
) -> Result<(), String> {
    // Materialize links so imported content does not depend on the native Home.
    let resolved = fs::canonicalize(source).map_err(|error| {
        format!(
            "Failed to resolve import source {}: {error}",
            source.display()
        )
    })?;
    let metadata = fs::metadata(&resolved)
        .map_err(|error| format!("Failed to inspect {}: {error}", source.display()))?;
    if !metadata.is_dir() && !metadata.is_file() {
        return Err(format!("Unsupported import source: {}", source.display()));
    }
    if fs::canonicalize(destination).ok().as_deref() == Some(resolved.as_path()) {
        return Ok(());
    }
    prepare_import_destination(source, &resolved, destination, metadata.is_dir())?;
    if metadata.is_file() {
        return fs::copy(&resolved, destination)
            .map(|_| ())
            .map_err(|error| {
                format!(
                    "Failed to copy {} to {}: {error}",
                    source.display(),
                    destination.display()
                )
            });
    }
    if !ancestors.insert(resolved.clone()) {
        return Err(format!(
            "Cyclic import directory link: {}",
            source.display()
        ));
    }
    let result = copy_import_directory(source, destination, ancestors);
    ancestors.remove(&resolved);
    result
}

fn prepare_import_destination(
    source: &Path,
    resolved: &Path,
    destination: &Path,
    is_directory: bool,
) -> Result<(), String> {
    if import_entry_exists(destination)? && destination.is_symlink() {
        return Err(format!(
            "Cannot import {} through destination symlink {}",
            source.display(),
            destination.display()
        ));
    }
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create {}: {error}", parent.display()))?;
        let parent = fs::canonicalize(parent)
            .map_err(|error| format!("Failed to resolve {}: {error}", parent.display()))?;
        if is_directory && parent.starts_with(resolved) {
            return Err(format!(
                "Cannot import {} into its source",
                source.display()
            ));
        }
    }
    Ok(())
}

fn copy_import_directory(
    source: &Path,
    destination: &Path,
    ancestors: &mut BTreeSet<PathBuf>,
) -> Result<(), String> {
    fs::create_dir_all(destination)
        .map_err(|error| format!("Failed to create {}: {error}", destination.display()))?;
    for entry in fs::read_dir(source)
        .map_err(|error| format!("Failed to read {}: {error}", source.display()))?
    {
        let entry =
            entry.map_err(|error| format!("Failed to read {}: {error}", source.display()))?;
        copy_import_entry(
            &entry.path(),
            &destination.join(entry.file_name()),
            ancestors,
        )?;
    }
    Ok(())
}

fn non_empty_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_a_blank_codex_home_without_copying_native_configuration() {
        let root = tempfile::tempdir().unwrap();
        let native_home = root.path().join("native");
        let wework_home = root.path().join("wework");
        fs::create_dir_all(&native_home).unwrap();
        fs::write(native_home.join("config.toml"), "# native marker\n").unwrap();

        let status = initialize_codex_home_from_paths(
            &wework_home,
            &native_home,
            CodexHomeInitializeRequest {
                migrate_native_home: false,
                remote_apps_enabled: true,
            },
        )
        .unwrap();

        let config = fs::read_to_string(wework_home.join("config.toml")).unwrap();
        assert!(!config.contains("native marker"));
        assert!(config.contains("[features]\napps = true"));
        assert!(!status.should_prompt_migration);
    }

    #[test]
    fn migrates_supported_native_codex_entries() {
        let root = tempfile::tempdir().unwrap();
        let native_home = root.path().join("native");
        let wework_home = root.path().join("wework");
        fs::create_dir_all(native_home.join("skills/example")).unwrap();
        fs::write(native_home.join("config.toml"), "model = \"native\"\n").unwrap();
        fs::write(native_home.join("skills/example/SKILL.md"), "example").unwrap();
        fs::write(native_home.join("auth.json"), r#"{"auth_mode":"chatgpt"}"#).unwrap();

        initialize_codex_home_from_paths(
            &wework_home,
            &native_home,
            CodexHomeInitializeRequest {
                migrate_native_home: true,
                remote_apps_enabled: false,
            },
        )
        .unwrap();

        let config = fs::read_to_string(wework_home.join("config.toml")).unwrap();
        assert!(config
            .parse::<DocumentMut>()
            .unwrap()
            .get("model")
            .is_none());
        assert_eq!(
            fs::read_to_string(native_home.join("config.toml")).unwrap(),
            "model = \"native\"\n"
        );
        assert!(config.contains("apps = false"));
        assert!(!wework_home.join("auth.json").exists());
        assert_eq!(
            fs::read_to_string(wework_home.join("skills/example/SKILL.md")).unwrap(),
            "example"
        );
    }

    #[test]
    fn migration_drops_the_wework_managed_marketplace_but_keeps_plugin_settings() {
        let root = tempfile::tempdir().unwrap();
        let native_home = root.path().join("native");
        let wework_home = root.path().join("wework");
        fs::create_dir_all(&native_home).unwrap();
        fs::write(
            native_home.join("config.toml"),
            concat!(
                "model = \"native\"\n\n",
                "[marketplaces.wework-personal]\n",
                "source = \"/old/app/capabilities/wework-personal\"\n\n",
                "[marketplaces.team]\n",
                "source = \"https://example.com/team.git\"\n\n",
                "[plugins.\"my-plugin@wework-personal\"]\n",
                "enabled = true\n",
            ),
        )
        .unwrap();

        initialize_codex_home_from_paths(
            &wework_home,
            &native_home,
            CodexHomeInitializeRequest {
                migrate_native_home: true,
                remote_apps_enabled: true,
            },
        )
        .unwrap();

        let config = fs::read_to_string(wework_home.join("config.toml")).unwrap();
        let parsed = config.parse::<DocumentMut>().unwrap();
        assert!(parsed["marketplaces"].get("wework-personal").is_none());
        assert_eq!(
            parsed["marketplaces"]["team"]["source"].as_str(),
            Some("https://example.com/team.git")
        );
        assert_eq!(
            parsed["plugins"]["my-plugin@wework-personal"]["enabled"].as_bool(),
            Some(true)
        );
    }

    #[test]
    fn rejects_invalid_codex_config_without_overwriting_it() {
        let root = tempfile::tempdir().unwrap();
        let codex_home = root.path().join("codex");
        fs::create_dir_all(&codex_home).unwrap();
        let config_path = codex_home.join("config.toml");
        let invalid_config = "[features\napps = true\n";
        fs::write(&config_path, invalid_config).unwrap();

        let error = write_remote_apps_enabled(&codex_home, false).unwrap_err();

        assert!(error.contains("Failed to parse Codex config"));
        assert_eq!(fs::read_to_string(config_path).unwrap(), invalid_config);
    }

    #[cfg(unix)]
    #[test]
    fn preserves_codex_config_permissions_when_updating() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let codex_home = root.path().join("codex");
        fs::create_dir_all(&codex_home).unwrap();
        let config_path = codex_home.join("config.toml");
        fs::write(&config_path, "[features]\napps = false\n").unwrap();
        fs::set_permissions(&config_path, fs::Permissions::from_mode(0o640)).unwrap();

        write_remote_apps_enabled(&codex_home, true).unwrap();

        let mode = fs::metadata(config_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o640);
    }

    #[test]
    fn returns_invalid_codex_config_read_errors() {
        let root = tempfile::tempdir().unwrap();
        let codex_home = root.path().join("codex");
        fs::create_dir_all(&codex_home).unwrap();
        fs::write(codex_home.join("config.toml"), "[features\napps = true\n").unwrap();

        let error = read_codex_local_config_from_path(&codex_home).unwrap_err();

        assert!(error.contains("Failed to parse Codex config"));
        assert!(error.contains("config.toml"));
    }

    #[test]
    fn returns_non_missing_config_read_errors() {
        let root = tempfile::tempdir().unwrap();
        let codex_home = root.path().join("codex");
        fs::create_dir_all(codex_home.join("config.toml")).unwrap();

        let error = read_codex_local_config_from_path(&codex_home).unwrap_err();

        assert!(error.contains("Failed to read"));
        assert!(error.contains("config.toml"));
    }

    #[test]
    fn rejects_importing_codex_config_into_its_source() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join(".codex");
        fs::create_dir_all(&source).unwrap();
        let config = "model = \"native\"\n";
        fs::write(source.join("config.toml"), config).unwrap();

        let error = import_external_content_from_paths("codex", root.path(), &source).unwrap_err();

        assert!(error.contains("Cannot import Codex configuration into its source file"));
        assert_eq!(
            fs::read_to_string(source.join("config.toml")).unwrap(),
            config
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_importing_codex_config_through_a_source_symlink() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join(".codex");
        let destination = root.path().join("destination");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&destination).unwrap();
        let config = "model = \"native\"\n";
        fs::write(source.join("config.toml"), config).unwrap();
        std::os::unix::fs::symlink(source.join("config.toml"), destination.join("config.toml"))
            .unwrap();

        let error =
            import_external_content_from_paths("codex", root.path(), &destination).unwrap_err();

        assert!(error.contains("Cannot import Codex configuration into its source file"));
        assert_eq!(
            fs::read_to_string(source.join("config.toml")).unwrap(),
            config
        );
        assert!(fs::symlink_metadata(destination.join("config.toml"))
            .unwrap()
            .file_type()
            .is_symlink());
    }

    #[test]
    fn import_waits_for_a_pending_plugin_config_write() {
        use std::{sync::mpsc, thread, time::Duration};

        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let destination = root.path().join("destination");
        fs::create_dir_all(home.join(".codex")).unwrap();
        fs::write(
            home.join(".codex/config.toml"),
            "model = \"imported\"\npersonality = \"friendly\"\n",
        )
        .unwrap();
        let plugin_lock =
            super::super::personal_marketplace_lock::acquire_personal_marketplace_lock(
                &destination.join("plugins/cache/wework-personal"),
            )
            .unwrap();
        let (started_tx, started_rx) = mpsc::channel();
        let (finished_tx, finished_rx) = mpsc::channel();
        let import_destination = destination.clone();
        let importer = thread::spawn(move || {
            started_tx.send(()).unwrap();
            finished_tx
                .send(import_external_content_from_paths(
                    "codex",
                    &home,
                    &import_destination,
                ))
                .unwrap();
        });
        started_rx.recv().unwrap();
        assert!(matches!(
            finished_rx.recv_timeout(Duration::from_millis(100)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        // Finish the stale plugin transaction before letting the import commit.
        fs::write(destination.join("config.toml"), "model = \"old\"\n").unwrap();
        drop(plugin_lock);
        finished_rx.recv().unwrap().unwrap();
        importer.join().unwrap();
        assert_eq!(
            fs::read_to_string(destination.join("config.toml")).unwrap(),
            "personality = \"friendly\"\n"
        );
    }

    #[test]
    fn importing_codex_content_drops_a_stale_wework_marketplace_registration() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let destination = root.path().join("destination");
        fs::create_dir_all(home.join(".codex")).unwrap();
        fs::create_dir_all(&destination).unwrap();
        fs::write(
            home.join(".codex/config.toml"),
            concat!(
                "[marketplaces.wework-personal]\n",
                "source = \"/another-build/wework-personal\"\n\n",
                "[plugins.\"kept@wework-personal\"]\n",
                "enabled = false\n",
            ),
        )
        .unwrap();

        import_external_content_from_paths("codex", &home, &destination).unwrap();

        let config = fs::read_to_string(destination.join("config.toml")).unwrap();
        let parsed = config.parse::<DocumentMut>().unwrap();
        assert!(parsed.get("marketplaces").is_none());
        assert_eq!(
            parsed["plugins"]["kept@wework-personal"]["enabled"].as_bool(),
            Some(false)
        );
    }

    #[test]
    fn external_content_import_skips_codex_auth() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let source_auth = home.join(".codex/auth.json");
        let destination = root.path().join("destination");
        fs::create_dir_all(source_auth.parent().unwrap()).unwrap();
        fs::write(&source_auth, r#"{"auth_mode":"chatgpt"}"#).unwrap();
        fs::write(home.join(".codex/config.toml"), "# configuration\n").unwrap();

        let result = import_external_content_from_paths("codex", &home, &destination).unwrap();

        assert_eq!(result.imported_entries, vec!["config.toml"]);
        assert!(!destination.join("auth.json").exists());
        assert!(source_auth.is_file());
    }

    #[cfg(unix)]
    #[test]
    fn native_content_import_materializes_linked_plugins_and_skills() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let source = root.path().join(".codex");
        let destination = root.path().join("destination");
        let package = root.path().join("package");
        fs::create_dir_all(source.join("plugins")).unwrap();
        fs::create_dir_all(&package).unwrap();
        fs::write(package.join("SKILL.md"), "linked content").unwrap();
        symlink("../../package", source.join("plugins/example")).unwrap();
        symlink(&package, source.join("skills")).unwrap();
        symlink("SKILL.md", package.join("README.md")).unwrap();

        let result =
            import_external_content_from_paths("codex", root.path(), &destination).unwrap();

        assert_eq!(result.source_path, source.display().to_string());
        assert_eq!(result.destination_path, destination.display().to_string());
        assert_eq!(result.imported_entries, vec!["plugins", "skills"]);
        for entry in ["plugins/example", "skills"] {
            let imported = destination.join(entry);
            assert!(!imported.is_symlink());
            assert!(!imported.join("README.md").is_symlink());
            assert_eq!(
                fs::read_to_string(imported.join("README.md")).unwrap(),
                "linked content"
            );
        }
        assert!(source.join("plugins/example").is_symlink());
        assert!(source.join("skills").is_symlink());
    }

    #[cfg(unix)]
    #[test]
    fn native_import_rejects_broken_and_cyclic_links_without_reporting_success() {
        use std::os::unix::fs::symlink;

        for cyclic in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let source = root.path().join(".codex");
            let destination = root.path().join("destination");
            fs::create_dir_all(source.join("skills")).unwrap();
            let link = source.join("skills/example");
            symlink(if cyclic { "." } else { "missing" }, &link).unwrap();

            let error =
                import_external_content_from_paths("codex", root.path(), &destination).unwrap_err();

            assert!(error.contains(&link.display().to_string()), "{error}");
            assert!(link.is_symlink());
        }
    }

    #[cfg(unix)]
    #[test]
    fn failed_initial_native_import_keeps_the_migration_prompt_retryable() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("native");
        let destination = root.path().join("destination");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("config.toml"), "# native marker\n").unwrap();
        symlink("missing", source.join("skills")).unwrap();
        let request = CodexHomeInitializeRequest {
            migrate_native_home: true,
            remote_apps_enabled: true,
        };

        let error =
            initialize_codex_home_from_paths(&destination, &source, request.clone()).unwrap_err();

        assert!(error.contains("skills"), "{error}");
        assert!(
            codex_home_migration_status_from_paths(&destination, &source).should_prompt_migration
        );
        fs::remove_file(source.join("skills")).unwrap();
        let recovered = root.path().join("recovered");
        fs::create_dir_all(&recovered).unwrap();
        fs::write(recovered.join("SKILL.md"), "recovered").unwrap();
        symlink(&recovered, source.join("skills")).unwrap();
        initialize_codex_home_from_paths(&destination, &source, request).unwrap();
        assert!(!destination.join("skills").is_symlink());
        assert_eq!(
            fs::read_to_string(destination.join("skills/SKILL.md")).unwrap(),
            "recovered"
        );
    }

    #[cfg(unix)]
    #[test]
    fn native_import_protects_destination_links_and_supports_existing_source_aliases() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        let destination = root.path().join("destination");
        let external = root.path().join("external");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("SKILL.md"), "imported").unwrap();
        fs::write(&external, "keep").unwrap();
        fs::create_dir_all(&destination).unwrap();
        symlink(&external, destination.join("SKILL.md")).unwrap();

        let error = copy_entry(&source, &destination).unwrap_err();

        assert!(error.contains("destination symlink"), "{error}");
        assert_eq!(fs::read_to_string(&external).unwrap(), "keep");
        assert!(copy_entry(&source, &source.join("nested"))
            .unwrap_err()
            .contains("into its source"));
        let alias = root.path().join("alias");
        symlink(&source, &alias).unwrap();
        copy_entry(&source, &alias).unwrap();
        assert_eq!(
            fs::read_to_string(source.join("SKILL.md")).unwrap(),
            "imported"
        );
    }
}
