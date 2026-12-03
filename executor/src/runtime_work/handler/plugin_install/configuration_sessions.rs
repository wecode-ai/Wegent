use crate::{local::app_ipc::AppIpcError, runtime_work::local_connector_auth};
use std::path::Path;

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
