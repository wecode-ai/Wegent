//! Host-owned plugin configuration commands, independent of authentication.

use serde::Deserialize;
use serde_json::{Map, Value};
use std::{fs, path::Path};

pub const MAX_CONFIGURATION_TIMEOUT_SECONDS: u64 = 600;
pub const CONFIGURATION_FILENAME: &str = "wework.configuration.json";

pub fn read_configuration(root: &Path) -> Result<Option<Value>, String> {
    let filename = root.join(CONFIGURATION_FILENAME);
    match fs::symlink_metadata(&filename) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Cannot inspect plugin configuration declaration".into()),
        Ok(_) => {}
    }
    let root = root
        .canonicalize()
        .map_err(|_| "Plugin package is unavailable")?;
    let filename = filename
        .canonicalize()
        .map_err(|_| "Plugin configuration is unavailable")?;
    if !filename.starts_with(&root) {
        return Err("Plugin configuration resolves outside its package".into());
    }
    crate::local::plugin_catalog::read_json_file(&filename, 64 * 1024).map(Some)
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginConfiguration {
    pub title: Option<String>,
    pub description: Option<String>,
    pub command: Vec<String>,
    #[serde(default)]
    pub mode: PluginConfigurationMode,
    #[serde(default = "default_timeout")]
    pub timeout_seconds: u64,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PluginConfigurationMode {
    #[default]
    Command,
    Interactive,
}

const fn default_timeout() -> u64 {
    300
}

impl PluginConfiguration {
    pub fn parse(value: Value) -> Result<Self, String> {
        let configuration: Self = serde_json::from_value(value)
            .map_err(|_| "Invalid plugin configuration declaration".to_owned())?;
        if configuration.command.is_empty()
            || configuration.command[0].trim().is_empty()
            || configuration
                .command
                .iter()
                .any(|argument| argument.contains('\0'))
            || !(1..=MAX_CONFIGURATION_TIMEOUT_SECONDS).contains(&configuration.timeout_seconds)
        {
            return Err("Invalid plugin configuration command or timeout".to_owned());
        }
        Ok(configuration)
    }
}

/// Only presentation metadata crosses into renderer inventories or caches.
pub fn configuration_metadata(value: Option<&Value>) -> Option<Value> {
    let object = value?.as_object()?;
    let mut metadata = Map::new();
    for key in ["title", "description"] {
        if let Some(value) = object.get(key).filter(|value| value.is_string()) {
            metadata.insert(key.to_owned(), value.clone());
        }
    }
    Some(Value::Object(metadata))
}

pub fn package_configuration_metadata(root: &Path) -> Option<Value> {
    let result = read_configuration(root).and_then(|value| {
        if let Some(value) = &value {
            PluginConfiguration::parse(value.clone())?;
        }
        Ok(value)
    });
    match result {
        Ok(value) => configuration_metadata(value.as_ref()),
        Err(_) => {
            crate::logging::log_executor_event(
                "plugin configuration declaration unavailable",
                &[("error_code", "plugin_configuration_invalid".to_owned())],
            );
            Some(serde_json::json!({"errorCode":"plugin_configuration_invalid"}))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_commands_without_publishing_execution_fields() {
        let descriptor = json!({"title":"Image settings", "description":"Local configuration",
            "command":["scripts/settings.sh","start"]});
        let configuration = PluginConfiguration::parse(descriptor.clone()).unwrap();
        assert_eq!(configuration.timeout_seconds, 300);
        assert_eq!(configuration.mode, PluginConfigurationMode::Command);
        assert_eq!(configuration.command, ["scripts/settings.sh", "start"]);
        assert!(PluginConfiguration::parse(json!({"command":["open"],"timeoutSeconds":1})).is_ok());
        assert_eq!(
            PluginConfiguration::parse(
                json!({"command":["open"],"mode":"interactive","timeoutSeconds":30})
            )
            .unwrap()
            .mode,
            PluginConfigurationMode::Interactive
        );
        assert_eq!(
            configuration_metadata(Some(&descriptor)),
            Some(json!({
                "title":"Image settings", "description":"Local configuration"
            }))
        );
        assert_eq!(
            configuration_metadata(Some(&json!({"command":["open"]}))),
            Some(json!({}))
        );
        for descriptor in [
            json!({"command":[]}),
            json!({"command":[" "]}),
            json!({"command":["open", null]}),
            json!({"command":["open"], "timeoutSeconds":0}),
            json!({"command":["open"], "timeoutSeconds":601}),
            json!({"command":["open"], "mode":"background"}),
            json!({"command":["open"], "apiKey":"not-allowed"}),
        ] {
            assert!(PluginConfiguration::parse(descriptor).is_err());
        }
    }

    #[test]
    fn configuration_declaration_failures_remain_local_and_bounded() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("package");
        fs::create_dir(&root).unwrap();
        assert_eq!(package_configuration_metadata(&root), None);
        let declaration = root.join(CONFIGURATION_FILENAME);
        fs::write(&declaration, "invalid JSON synthetic-private-configuration").unwrap();
        assert_eq!(
            package_configuration_metadata(&root),
            Some(serde_json::json!({"errorCode":"plugin_configuration_invalid"}))
        );
        fs::write(&declaration, vec![b' '; 64 * 1024 + 1]).unwrap();
        assert!(read_configuration(&root).is_err());
        #[cfg(unix)]
        {
            fs::remove_file(&declaration).unwrap();
            let outside = temp.path().join("outside.json");
            fs::write(&outside, "{}").unwrap();
            std::os::unix::fs::symlink(outside, declaration).unwrap();
            assert!(read_configuration(&root).is_err());
        }
    }
}
