//! Open a package-owned configuration interface without an authentication flow.

use crate::{local::app_ipc::AppIpcError, runtime_work::local_connector_auth};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;
use wegent_plugin_packages::plugin_configuration::{
    read_configuration, PluginConfiguration, PluginConfigurationMode,
};

pub(crate) const REQUEST_TIMEOUT_SECONDS: u64 =
    crate::python_runtime::PYTHON_RUNTIME_ENSURE_TIMEOUT_SECONDS
        + wegent_plugin_packages::plugin_configuration::MAX_CONFIGURATION_TIMEOUT_SECONDS
        + 30;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenRequest {
    plugin_key: String,
    marketplace_id: Option<String>,
}

pub(crate) fn open(
    payload: Value,
) -> futures_util::future::BoxFuture<'static, Result<Value, AppIpcError>> {
    Box::pin(async move {
        let request: OpenRequest = serde_json::from_value(payload)
            .map_err(|_| AppIpcError::new("bad_request", "Invalid plugin configuration target"))?;
        let payload =
            json!({"pluginKey":request.plugin_key,"marketplaceId":request.marketplace_id});
        drop(crate::services::capability_activation::begin_execution().await);
        let client =
            crate::agents::CodexAppServerClient::new(crate::agents::resolve_codex_binary());
        let home = crate::agents::wework_codex_home();
        loop {
            let generation = local_connector_auth::configuration_generation();
            let configuration = client
                .request("config/read", json!({"includeLayers":false}))
                .await
                .map_err(|_| {
                    AppIpcError::new(
                        "plugin_configuration_unavailable",
                        "Cannot read installed plugins",
                    )
                })?;
            if let Some(result) =
                open_installed_at_generation(&payload, &configuration, &home, generation).await?
            {
                return Ok(result);
            }
        }
    })
}

#[cfg(test)]
async fn open_installed(
    payload: &Value,
    installation: &Value,
    home: &Path,
) -> Result<Value, AppIpcError> {
    loop {
        let generation = local_connector_auth::configuration_generation();
        if let Some(result) =
            open_installed_at_generation(payload, installation, home, generation).await?
        {
            return Ok(result);
        }
    }
}

async fn open_installed_at_generation(
    payload: &Value,
    installation: &Value,
    home: &Path,
    generation: u64,
) -> Result<Option<Value>, AppIpcError> {
    if local_connector_auth::configuration_generation() != generation {
        return Ok(None);
    }
    let selection = (|| {
        let root =
            local_connector_auth::resolve_installed_plugin_root(payload, installation, home)?;
        let declaration = read_configuration(&root)
            .map_err(|_| {
                AppIpcError::new(
                    "plugin_configuration_invalid",
                    "Cannot read plugin configuration declaration",
                )
            })?
            .ok_or_else(|| {
                AppIpcError::new(
                    "plugin_configuration_missing",
                    "This plugin has no configuration interface",
                )
            })?;
        let descriptor = PluginConfiguration::parse(declaration).map_err(|_| {
            AppIpcError::new(
                "plugin_configuration_invalid",
                "Invalid plugin configuration declaration",
            )
        })?;
        Ok::<_, AppIpcError>((root, descriptor))
    })();
    if local_connector_auth::configuration_generation() != generation {
        return Ok(None);
    }
    let (root, descriptor) = selection?;
    let result = match descriptor.mode {
        PluginConfigurationMode::Command => {
            local_connector_auth::run_configuration_command(
                &root,
                &descriptor.command,
                descriptor.timeout_seconds,
            )
            .await
        }
        PluginConfigurationMode::Interactive => {
            match local_connector_auth::open_selected_interactive_configuration(
                &root,
                &descriptor.command,
                descriptor.timeout_seconds,
                generation,
            )
            .await
            {
                Ok(Some(result)) => Ok(result),
                // Normal closure and package mutations both require a fresh declaration.
                Ok(None) => return Ok(None),
                Err(error) => Err(error),
            }
        }
    }
    .map_err(|_| {
        AppIpcError::new(
            "plugin_configuration_failed",
            "The plugin configuration interface did not complete",
        )
    })?;
    match result["status"].as_str() {
        Some("opened") if descriptor.mode == PluginConfigurationMode::Interactive => {
            Ok(Some(json!({"status":"opened"})))
        }
        Some("configured") => Ok(Some(json!({"status":"configured"}))),
        Some("cancelled") => Ok(Some(json!({"status":"cancelled"}))),
        Some("expired") => Ok(Some(json!({"status":"expired"}))),
        _ => Err(AppIpcError::new(
            "plugin_configuration_failed",
            "The plugin configuration interface returned an invalid result",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use wegent_plugin_packages::plugin_configuration::CONFIGURATION_FILENAME;

    fn installed_package(
        home: &Path,
        market: &str,
        name: &str,
        command: Value,
    ) -> std::path::PathBuf {
        let root = home
            .join("plugins/cache")
            .join(market)
            .join(name)
            .join("1.0.0");
        fs::create_dir_all(root.join(".codex-plugin")).unwrap();
        fs::write(
            root.join(".codex-plugin/plugin.json"),
            json!({"name":name,"version":"1.0.0"}).to_string(),
        )
        .unwrap();
        fs::write(
            root.join(CONFIGURATION_FILENAME),
            json!({"command":command,"timeoutSeconds":15}).to_string(),
        )
        .unwrap();
        root
    }

    #[tokio::test]
    async fn plugin_configuration_requires_an_unambiguous_installed_identity() {
        let temp = tempfile::tempdir().unwrap();
        installed_package(temp.path(), "first", "settings", json!(["missing-script"]));
        installed_package(temp.path(), "second", "settings", json!(["missing-script"]));
        for configuration in [
            json!({"config":{"plugins":{}}}),
            json!({"config":{"plugins":{"settings@first":{},"settings@second":{}}}}),
        ] {
            let result = open_installed(
                &json!({"pluginKey":"settings"}),
                &configuration,
                temp.path(),
            )
            .await;
            assert_eq!(result.unwrap_err().code, "plugin_not_installed");
        }
        assert!(serde_json::from_value::<OpenRequest>(
            json!({"pluginKey":"settings","command":["arbitrary"]})
        )
        .is_err());
        for target in [
            json!({"pluginKey":"../settings"}),
            json!({"pluginKey":"settings","marketplaceId":"../first"}),
        ] {
            assert_eq!(
                open_installed(&target, &json!({}), temp.path())
                    .await
                    .unwrap_err()
                    .code,
                "bad_request"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn plugin_configuration_repeats_without_login_and_never_returns_process_output() {
        let temp = tempfile::tempdir().unwrap();
        let root = installed_package(temp.path(), "local", "settings", json!(["settings.sh"]));
        fs::write(root.join("settings.sh"), "printf x >> counter\nprintf '{\"status\":\"configured\",\"api_key\":\"synthetic-private-output\"}'\n").unwrap();
        let installation = json!({"config":{"plugins":{"settings@local":{"enabled":false}}}});
        let target = json!({"pluginKey":"settings","marketplaceId":"local"});
        for _ in 0..2 {
            assert_eq!(
                open_installed(&target, &installation, temp.path())
                    .await
                    .unwrap(),
                json!({"status":"configured"})
            );
        }
        assert_eq!(fs::read_to_string(root.join("counter")).unwrap(), "xx");
        fs::write(
            root.join("settings.sh"),
            "printf 'synthetic-private-error' >&2\nexit 1\n",
        )
        .unwrap();
        let error = open_installed(&target, &installation, temp.path())
            .await
            .unwrap_err();
        assert_eq!(error.code, "plugin_configuration_failed");
        assert!(!error.message.contains("synthetic-private"));

        fs::write(
            root.join("settings.sh"),
            "printf '{\"status\":\"opened\"}\\n'\n",
        )
        .unwrap();
        let error = open_installed(&target, &installation, temp.path())
            .await
            .unwrap_err();
        assert_eq!(error.code, "plugin_configuration_failed");
    }

    #[cfg(unix)]
    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Serialize process-wide runtime environment across test runtimes.
    async fn plugin_configuration_timeout_reaps_its_child() {
        let _lock = crate::test_env::lock();
        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join("wait.sh"),
            "printf '%s' \"$$\" > child.pid\nexec sleep 30\n",
        )
        .unwrap();
        let error = local_connector_auth::run_configuration_command(
            temp.path(),
            &["wait.sh".to_owned()],
            1,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "plugin_configuration_failed");
        let pid = fs::read_to_string(temp.path().join("child.pid")).unwrap();
        let pid: u32 = pid.parse().unwrap();
        let status = std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(
            !status.success(),
            "The timed-out configuration child must be reaped"
        );
    }
}
