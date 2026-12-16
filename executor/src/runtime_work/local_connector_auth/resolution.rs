//! Resolve authentication from the active installation, never retained caches.
use super::*;
use crate::{agents::CodexAppServerClient, local::plugin_cache::native_cache_segment};

pub(super) fn resolve_request(
    payload: &Value,
) -> futures_util::future::BoxFuture<'_, Result<(PathBuf, LocalAuthSpec), AppIpcError>> {
    // Erase the app-server startup/Runtime RPC future cycle, as tool discovery does.
    Box::pin(async move {
        let (plugin_key, marketplace) = request_identity(payload)?;
        if marketplace.is_none() {
            if let Some(explicit) =
                string_field(payload, "pluginRoot").or_else(|| string_field(payload, "plugin_root"))
            {
                return selected_auth(
                    &PathBuf::from(explicit),
                    &plugin_key,
                    payload,
                    "explicit_root",
                    None,
                );
            }
        }
        let client = CodexAppServerClient::new(crate::agents::resolve_codex_binary());
        let configuration = client
            .request("config/read", json!({"includeLayers": false}))
            .await
            .map_err(|_| unavailable("Cannot read the active Codex plugin installation"))?;
        resolve_registered_request(payload, &configuration, &crate::agents::wework_codex_home())
    })
}

fn request_identity(payload: &Value) -> Result<(String, Option<String>), AppIpcError> {
    let plugin_key = string_field(payload, "pluginKey")
        .or_else(|| string_field(payload, "plugin_key"))
        .filter(|key| native_cache_segment(key))
        .ok_or_else(|| AppIpcError::new("bad_request", "Invalid or missing pluginKey"))?;
    let marketplace = string_field(payload, "marketplaceId");
    if marketplace
        .as_ref()
        .is_some_and(|id| !native_cache_segment(id))
    {
        return Err(AppIpcError::new(
            "bad_request",
            "Invalid plugin marketplace identity",
        ));
    }
    Ok((plugin_key, marketplace))
}

pub(super) fn resolve_registered_request(
    payload: &Value,
    configuration: &Value,
    codex_home: &Path,
) -> Result<(PathBuf, LocalAuthSpec), AppIpcError> {
    let (root, market) = resolve_registered_plugin_root(payload, configuration, codex_home)?;
    let (plugin_key, _) = request_identity(payload)?;
    selected_auth(
        &root,
        &plugin_key,
        payload,
        "installed_configuration",
        Some(&market),
    )
}

fn resolve_registered_plugin_root(
    payload: &Value,
    configuration: &Value,
    codex_home: &Path,
) -> Result<(PathBuf, String), AppIpcError> {
    let (plugin_key, marketplace) = request_identity(payload)?;
    let entries = configuration["config"]["plugins"].as_object();
    let selected = if let Some(market) = marketplace.as_deref() {
        configured_root(
            entries.and_then(|entries| entries.get(&format!("{plugin_key}@{market}"))),
            codex_home,
            &plugin_key,
            market,
        )?
        .map(|root| (root, market))
    } else {
        let mut selected = None;
        for (id, entry) in entries.into_iter().flatten() {
            let Some((name, market)) = id.rsplit_once('@') else {
                continue;
            };
            if name != plugin_key || !native_cache_segment(market) {
                continue;
            }
            let Some(root) = configured_root(Some(entry), codex_home, &plugin_key, market)? else {
                continue;
            };
            if selected.replace((root, market)).is_some() {
                return Err(unavailable(
                    "The plugin installation is ambiguous; select its marketplace",
                ));
            }
        }
        selected
    };
    let (root, market) =
        selected.ok_or_else(|| unavailable("The requested plugin is not currently installed"))?;
    Ok((root, market.to_owned()))
}

pub(crate) fn resolve_installed_plugin_root(
    payload: &Value,
    configuration: &Value,
    codex_home: &Path,
) -> Result<PathBuf, AppIpcError> {
    let (root, marketplace) = resolve_registered_plugin_root(payload, configuration, codex_home)?;
    let (plugin_key, _) = request_identity(payload)?;
    let root = canonical_plugin_root(&root)?;
    selected_manifest(&root, &plugin_key, Some(&marketplace))?;
    Ok(root)
}

fn configured_root(
    entry: Option<&Value>,
    home: &Path,
    plugin: &str,
    marketplace: &str,
) -> Result<Option<PathBuf>, AppIpcError> {
    if !entry.is_some_and(Value::is_object) {
        return Ok(None);
    }
    crate::local::plugin_cache::read_active_codex_plugin_root(home, marketplace, plugin)
        .map_err(|message| unavailable(&message))
}

fn selected_auth(
    root: &Path,
    plugin_key: &str,
    payload: &Value,
    source: &str,
    marketplace: Option<&str>,
) -> Result<(PathBuf, LocalAuthSpec), AppIpcError> {
    let root = canonical_plugin_root(root)?;
    let result = (|| {
        let manifest = selected_manifest(&root, plugin_key, marketplace)?;
        let slug = string_field(payload, "connectorSlug")
            .or_else(|| string_field(payload, "connector_slug"))
            .or_else(|| string_field(payload, "slug"));
        let spec = parse_local_auth_spec(&manifest, slug.as_deref())?;
        if spec.managed_recovery_environment.is_some()
            && payload["purpose"] == "local_with_sync"
            && !health::prefers_local_login(&spec, payload)
        {
            return Err(AppIpcError::new(
                "plugin_auth_invalid_request",
                "Isolated recovery requires a managed authorization attempt",
            ));
        }
        Ok(spec)
    })();
    diagnostics::log_event(json!({
        "stage": "package_selection", "status": if result.is_ok() { "ok" } else { "failed" },
        "plugin": plugin_key, "root": root, "source": source,
        "marketplace": marketplace,
        "error_code": result.as_ref().err().map(|error| error.code.as_str()),
    }));
    result.map(|spec| (root, spec))
}

fn selected_manifest(
    root: &Path,
    plugin_key: &str,
    marketplace: Option<&str>,
) -> Result<Value, AppIpcError> {
    let manifest = read_plugin_manifest(root)?;
    if marketplace == Some("wework-personal")
        && !manifest["name"].as_str().is_some_and(|name| {
            crate::local::capabilities::personal_manifest_name_matches_slug(name, plugin_key)
        })
    {
        return Err(unavailable(
            "The installed plugin manifest identity does not match",
        ));
    }
    Ok(manifest)
}

fn unavailable(message: &str) -> AppIpcError {
    AppIpcError::new("plugin_not_installed", message)
}
