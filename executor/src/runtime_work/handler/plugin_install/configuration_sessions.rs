use crate::{local::app_ipc::AppIpcError, runtime_work::local_connector_auth};
use std::path::Path;

pub(super) struct PreparedPluginInstall {
    target: super::LocalPluginInstallTarget,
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
        discard_preparation(prepared);
    }
}

fn discard_preparation(prepared: impl Send + 'static) {
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        // Cancellation must not remove a whole staged directory on an async worker.
        runtime.spawn_blocking(move || drop(prepared));
    } else {
        drop(prepared);
    }
}

impl PreparedPluginInstall {
    pub(super) fn commit(mut self) -> Result<(), String> {
        let target = &self.target;
        let prepared = self
            .prepared
            .take()
            .expect("Plugin installation is prepared");
        let _publication = prepared._publication;
        prepared.replacement.commit(|| {
            super::set_plugin_config_enabled(&target.codex_home, &target.plugin_key, true)
        })
    }
}

/// Staging does not hold the marketplace publication lock while waiting for
/// Codex idleness. Codex startup takes that lock while holding its state lock.
pub(super) struct StagedBundledPlugin {
    pub(super) target: super::LocalPluginInstallTarget,
    replacement: Option<crate::local::plugin_cache::PreparedCacheReplacement>,
}

impl Drop for StagedBundledPlugin {
    fn drop(&mut self) {
        if let Some(replacement) = self.replacement.take() {
            discard_preparation(replacement);
        }
    }
}

impl StagedBundledPlugin {
    pub(super) fn commit(
        mut self,
    ) -> Result<crate::local::plugin_cache::CommittedCacheReplacement, String> {
        let target = &self.target;
        let _publication = lock_plugin_publication(target)?;
        let enable = !bundled_plugin_is_configured(target)?;
        self.replacement
            .take()
            .expect("Bundled plugin is staged")
            .activate(|| {
                if enable {
                    super::set_plugin_config_enabled(&target.codex_home, &target.plugin_key, true)
                } else {
                    Ok(())
                }
            })
    }
}

pub(super) fn prepare_bundled_plugin_sync(
    target: super::LocalPluginInstallTarget,
) -> Result<Option<StagedBundledPlugin>, String> {
    // A queued sync may already have been completed by another transaction.
    if bundled_plugin_cache_is_current(&target)? {
        return Ok(None);
    }
    let replacement = crate::local::plugin_cache::prepare_cache_replacement_in(
        &target.source_root,
        &target.cache_root,
        &target
            .codex_home
            .join("plugins/cache/.wework-bundled-staging"),
    )?;
    Ok(Some(StagedBundledPlugin {
        target,
        replacement: Some(replacement),
    }))
}

pub(super) async fn stage_bundled_plugin_sync(
    target: super::LocalPluginInstallTarget,
) -> Result<Option<StagedBundledPlugin>, String> {
    tokio::task::spawn_blocking(move || prepare_bundled_plugin_sync(target))
        .await
        .map_err(|error| error.to_string())?
}

pub(super) async fn bundled_plugin_cache_is_current_async(
    target: &super::LocalPluginInstallTarget,
) -> Result<bool, String> {
    let target = target.clone();
    tokio::task::spawn_blocking(move || bundled_plugin_cache_is_current(&target))
        .await
        .map_err(|error| error.to_string())?
}

fn bundled_plugin_cache_is_current(
    target: &super::LocalPluginInstallTarget,
) -> Result<bool, String> {
    let _publication = lock_plugin_publication(target)?;
    Ok(bundled_plugin_is_configured(target)?
        && crate::local::plugin_cache::cache_matches_source(
            &target.source_root,
            &target.cache_root,
        )?)
}

fn lock_plugin_publication(
    target: &super::LocalPluginInstallTarget,
) -> Result<std::fs::File, String> {
    crate::local::personal_marketplace_lock::acquire_personal_marketplace_lock(
        &target.codex_home.join("plugins/cache/wework-personal"),
    )
}

pub(super) fn prepare_local_plugin_install(
    target: super::LocalPluginInstallTarget,
) -> Result<PreparedPluginInstall, String> {
    let publication = lock_plugin_publication(&target)?;
    let replacement = crate::local::plugin_cache::prepare_cache_replacement(
        &target.source_root,
        &target.cache_root,
    )?;
    Ok(PreparedPluginInstall {
        target,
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
