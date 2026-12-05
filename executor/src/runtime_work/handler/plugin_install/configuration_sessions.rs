use crate::{local::app_ipc::AppIpcError, runtime_work::local_connector_auth};
use std::path::Path;

pub(super) struct PreparedPluginInstall {
    target: super::LocalPluginInstallTarget,
    enable: bool,
    prepared: Option<LockedCacheReplacement>,
}

struct LockedCacheReplacement {
    replacement: crate::local::plugin_cache::PreparedCacheReplacement,
    _publication: std::fs::File,
}

impl Drop for PreparedPluginInstall {
    fn drop(&mut self) {
        let Some(prepared) = self.prepared.take() else {
            return;
        };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            // Cancellation must not remove a whole staged directory on an async worker.
            runtime.spawn_blocking(move || drop(prepared));
        } else {
            drop(prepared);
        }
    }
}

impl PreparedPluginInstall {
    pub(super) fn commit(mut self) -> Result<(bool, bool), String> {
        let target = &self.target;
        let prepared = self
            .prepared
            .take()
            .expect("Plugin installation is prepared");
        let _publication = prepared._publication;
        prepared.replacement.commit(|| {
            if self.enable {
                super::set_plugin_config_enabled(&target.codex_home, &target.plugin_key, true)
            } else {
                Ok(())
            }
        })?;
        Ok((true, true))
    }
}

pub(super) fn prepare_bundled_plugin_sync(
    target: super::LocalPluginInstallTarget,
) -> Result<Option<PreparedPluginInstall>, String> {
    let publication = crate::local::personal_marketplace_lock::acquire_personal_marketplace_lock(
        &target.codex_home.join("plugins/cache/wework-personal"),
    )?;
    let configured = bundled_plugin_is_configured(&target)?;
    if configured
        && crate::local::plugin_cache::cache_matches_source(
            &target.source_root,
            &target.cache_root,
        )?
    {
        return Ok(None);
    }
    let replacement = crate::local::plugin_cache::prepare_cache_replacement(
        &target.source_root,
        &target.cache_root,
    )?;
    // Keep the checked and staged files locked through draining and the final swap.
    Ok(Some(PreparedPluginInstall {
        target,
        enable: !configured,
        prepared: Some(LockedCacheReplacement {
            replacement,
            _publication: publication,
        }),
    }))
}

pub(super) async fn prepare_bundled_plugin_sync_async(
    target: &super::LocalPluginInstallTarget,
) -> Result<Option<PreparedPluginInstall>, String> {
    let target = target.clone();
    tokio::task::spawn_blocking(move || prepare_bundled_plugin_sync(target))
        .await
        .map_err(|error| error.to_string())?
}

pub(super) async fn bundled_plugin_cache_is_current_async(
    target: &super::LocalPluginInstallTarget,
) -> Result<bool, String> {
    let target = target.clone();
    tokio::task::spawn_blocking(move || {
        let _publication =
            crate::local::personal_marketplace_lock::acquire_personal_marketplace_lock(
                &target.codex_home.join("plugins/cache/wework-personal"),
            )?;
        Ok(bundled_plugin_is_configured(&target)?
            && crate::local::plugin_cache::cache_matches_source(
                &target.source_root,
                &target.cache_root,
            )?)
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(super) fn prepare_local_plugin_install(
    target: super::LocalPluginInstallTarget,
) -> Result<PreparedPluginInstall, String> {
    let publication = crate::local::personal_marketplace_lock::acquire_personal_marketplace_lock(
        &target.codex_home.join("plugins/cache/wework-personal"),
    )?;
    let replacement = crate::local::plugin_cache::prepare_cache_replacement(
        &target.source_root,
        &target.cache_root,
    )?;
    Ok(PreparedPluginInstall {
        target,
        enable: true,
        prepared: Some(LockedCacheReplacement {
            replacement,
            _publication: publication,
        }),
    })
}

pub(super) async fn prepare_local_plugin_install_async(
    target: &super::LocalPluginInstallTarget,
) -> Result<PreparedPluginInstall, String> {
    let target = target.clone();
    tokio::task::spawn_blocking(move || prepare_local_plugin_install(target))
        .await
        .map_err(|error| error.to_string())?
}

fn bundled_plugin_is_configured(target: &super::LocalPluginInstallTarget) -> Result<bool, String> {
    let config_path = target.codex_home.join("config.toml");
    let content = match std::fs::read_to_string(&config_path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error.to_string()),
    };
    let document = content
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| "Invalid Codex config".to_owned())?;
    Ok(document
        .get("plugins")
        .and_then(|plugins| plugins.get(&target.plugin_key))
        .is_some())
}

pub(in crate::runtime_work::handler) async fn begin_plugin_configuration_mutation(
    cache: &Path,
) -> Result<local_connector_auth::MarketplaceRemoval, AppIpcError> {
    let root = cache
        .ancestors()
        .find_map(|ancestor| {
            ancestor
                .canonicalize()
                .ok()
                .map(|root| root.join(cache.strip_prefix(ancestor).expect("Cache ancestor")))
        })
        .ok_or_else(|| {
            AppIpcError::new("plugin_configuration_failed", "Cannot resolve plugin cache")
        })?;
    let guard = local_connector_auth::MarketplaceRemoval::begin(root.clone())?;
    local_connector_auth::cancel_plugin_configuration_sessions(&root).await;
    Ok(guard)
}
