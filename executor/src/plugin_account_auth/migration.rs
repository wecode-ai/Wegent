// SPDX-License-Identifier: Apache-2.0
//! Metadata-only migration entry point used by the native desktop host.

use super::{AuthError, ConnectionMetadata, NativeAdapter, NativeAuthGateway, OAuthOperation};
use crate::local::capabilities::{CapabilitySyncError, ManagedCapabilityManifest};
use serde::Deserialize;
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PreparedPackage {
    pub installed_plugin_id: u64,
    pub connector_slug: String,
    pub checksum: String,
    pub auth_definition: Value,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EnrollmentOperation {
    Export,
    Authorize,
    Transfer,
}

pub struct PreparedEnrollment {
    pub package: PreparedPackage,
    pub operation: EnrollmentOperation,
}

pub async fn migrate<T: super::PluginAuthTransport>(
    transport: T,
    executor_home: &Path,
    migration_id: &str,
) -> Result<ConnectionMetadata, AuthError> {
    migrate_inner(transport, executor_home, migration_id, None).await
}

pub(super) async fn migrate_prepared<T: super::PluginAuthTransport>(
    transport: T,
    executor_home: &Path,
    migration_id: &str,
    expected: &PreparedPackage,
) -> Result<ConnectionMetadata, AuthError> {
    migrate_inner(transport, executor_home, migration_id, Some(expected)).await
}

async fn migrate_inner<T: super::PluginAuthTransport>(
    transport: T,
    executor_home: &Path,
    migration_id: &str,
    expected: Option<&PreparedPackage>,
) -> Result<ConnectionMetadata, AuthError> {
    if migration_id.len() != 64
        || !migration_id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err(AuthError("plugin_auth_invalid_request"));
    }
    let transport = if expected.is_none() {
        // Pin the session before resolving the installation for a manual migration.
        transport.for_plugin(0, true)
    } else {
        transport
    };
    let gateway = NativeAuthGateway::new(transport.clone());
    let prepared = gateway.prepare(migration_id).await?;
    let package = prepared.package;
    let gateway = if expected.is_none() {
        NativeAuthGateway::new(transport.for_plugin(package.installed_plugin_id, true))
    } else {
        gateway
    };
    if expected.is_some_and(|expected| expected != &package) {
        return Err(AuthError("plugin_auth_definition_mismatch"));
    }
    let root = resolve_managed_package(executor_home, &package)?;
    let adapter = NativeAdapter::load(&root, &package.connector_slug, &package.auth_definition)?;
    let interpreter = interpreter_for(&package.auth_definition)?;
    if expected.is_none() {
        super::process::ensure_adapter_python(&adapter).await?;
    }
    if expected.is_none()
        && super::process::adapter_uses_python(&adapter)
        && crate::python_runtime::managed_python_bridge_configured()
    {
        // Provisioning must not consume an expired intent or a changed definition.
        let current = gateway.prepare(migration_id).await?;
        if current.package.installed_plugin_id != package.installed_plugin_id
            || current.package.connector_slug != package.connector_slug
            || current.package.checksum != package.checksum
            || current.package.auth_definition != package.auth_definition
            || current.operation != prepared.operation
        {
            return Err(AuthError("plugin_auth_definition_mismatch"));
        }
    }
    if matches!(prepared.operation, EnrollmentOperation::Transfer) {
        return finish_transfer(&gateway, &adapter, &interpreter, migration_id, &package).await;
    }
    let exclusive_export = adapter.requires_exclusive_transfer()
        && matches!(prepared.operation, EnrollmentOperation::Export);
    let exported = match prepared.operation {
        EnrollmentOperation::Export => {
            adapter
                .export(&interpreter, Duration::from_secs(40))
                .await?
        }
        EnrollmentOperation::Authorize => adapter
            .oauth_operation(
                &interpreter,
                OAuthOperation::Authorize,
                None,
                Duration::from_secs(240),
            )
            .await?
            .ok_or(AuthError("plugin_auth_invalid_response"))?,
        EnrollmentOperation::Transfer => unreachable!(),
    };
    if exclusive_export {
        gateway.stage_transfer(migration_id, exported).await?;
        return finish_transfer(&gateway, &adapter, &interpreter, migration_id, &package).await;
    }
    gateway.enroll(migration_id, exported).await
}

pub(super) async fn prepare_package_python(
    home: &Path,
    package: &PreparedPackage,
) -> Result<(), AuthError> {
    if package_uses_python(home, package)? {
        let ready = crate::python_runtime::managed_python_ready()
            .await
            .map_err(|_| AuthError("python_runtime_unavailable"))?;
        if !ready {
            return Err(AuthError("python_runtime_unavailable"));
        }
    }
    Ok(())
}

pub(super) fn package_uses_python(
    home: &Path,
    package: &PreparedPackage,
) -> Result<bool, AuthError> {
    let root = resolve_managed_package(home, package)?;
    let adapter = NativeAdapter::load(&root, &package.connector_slug, &package.auth_definition)?;
    interpreter_for(&package.auth_definition)?;
    Ok(super::process::adapter_uses_python(&adapter))
}

async fn finish_transfer<T: super::PluginAuthTransport>(
    gateway: &NativeAuthGateway<T>,
    adapter: &NativeAdapter,
    interpreter: &Path,
    migration_id: &str,
    expected: &PreparedPackage,
) -> Result<ConnectionMetadata, AuthError> {
    if let Some((package, credential)) = gateway.prepare_transfer(migration_id).await? {
        // The backend pins the same authoritative definition before every phase.
        if package.auth_definition != expected.auth_definition
            || package.checksum != expected.checksum
            || package.installed_plugin_id != expected.installed_plugin_id
            || package.connector_slug != expected.connector_slug
        {
            return Err(AuthError("plugin_auth_definition_mismatch"));
        }
        let detached = adapter
            .detach(
                interpreter,
                migration_id,
                credential,
                Duration::from_secs(40),
            )
            .await;
        if detached == Err(AuthError("plugin_auth_source_changed")) {
            gateway.abort_transfer(migration_id).await?;
        }
        detached?;
    }
    gateway.finish_transfer(migration_id).await
}

pub fn resolve_managed_package(
    executor_home: &Path,
    package: &PreparedPackage,
) -> Result<PathBuf, AuthError> {
    let manifest_path = manifest_path_for_home(executor_home);
    let shared_plugins = shared_plugins_for_home(executor_home)?;
    let codex_home = if is_current_executor_home(executor_home) {
        crate::agents::wework_codex_home()
    } else {
        executor_home.join("codex")
    };
    resolve_managed_package_at(&manifest_path, &shared_plugins, package, Some(&codex_home))
}

fn shared_plugins_for_home(executor_home: &Path) -> Result<PathBuf, AuthError> {
    Ok(if is_current_executor_home(executor_home) {
        crate::services::workbench::workbench_root()
            .map_err(|_| AuthError("plugin_auth_invalid_package"))?
            .join("shared/plugins")
    } else {
        executor_home.join("workbench/shared/plugins")
    })
}

/// Prepare before asking the backend to create an intent or claim a short lease.
pub(super) async fn ensure_registered_python(
    home: &Path,
    installed_ids: &[u64],
    connector_slug: Option<&str>,
) -> Result<(), AuthError> {
    if !crate::python_runtime::managed_python_bridge_configured() {
        return Ok(());
    }
    let manifest_path = manifest_path_for_home(home);
    let shared_plugins = shared_plugins_for_home(home)?;
    for root in registered_python_roots(
        &manifest_path,
        &shared_plugins,
        installed_ids,
        connector_slug,
    )? {
        crate::python_runtime::prepare_plugin_python(&root, true)
            .await
            .map_err(|_| AuthError("python_runtime_unavailable"))?;
    }
    Ok(())
}

fn registered_python_roots(
    manifest_path: &Path,
    shared_plugins: &Path,
    installed_ids: &[u64],
    connector_slug: Option<&str>,
) -> Result<Vec<PathBuf>, AuthError> {
    let manifest = ManagedCapabilityManifest::new(manifest_path)
        .load_installed_snapshot()
        .map_err(manifest_error)?;
    let capabilities = manifest_path
        .parent()
        .ok_or(AuthError("plugin_auth_invalid_package"))?;
    let entries = if installed_ids.is_empty() {
        manifest.manifest()["plugins"]
            .as_object()
            .ok_or(AuthError("plugin_auth_invalid_package"))?
            .values()
            .collect()
    } else {
        installed_ids
            .iter()
            .map(|id| manifest.installed_plugin(*id))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| AuthError("plugin_auth_package_sync_required"))?
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
    };
    let mut roots = Vec::new();
    for entry in entries.into_iter().filter(|entry| {
        entry["managed"] == true
            && entry["enabled"] == true
            && entry["installed_plugin_id"].is_u64()
    }) {
        let root =
            crate::local::plugin_catalog::managed_plugin_root(capabilities, shared_plugins, entry)
                .map_err(|_| AuthError("plugin_auth_package_sync_required"))?;
        let plugin = read_package_json(
            &root.join(".codex-plugin/plugin.json"),
            "plugin_auth_package_sync_required",
        )?;
        if plugin["connectors"].as_array().is_some_and(|connectors| {
            connectors.iter().any(|connector| {
                connector_slug.is_none_or(|slug| connector["slug"] == slug)
                    && connector["accountAuth"]["adapter"]
                        .as_str()
                        .and_then(|adapter| Path::new(adapter).extension())
                        .is_some_and(|extension| extension.eq_ignore_ascii_case("py"))
            })
        }) {
            roots.push(root);
        }
    }
    Ok(roots)
}

pub(super) fn read_package_json(
    path: &Path,
    missing_code: &'static str,
) -> Result<Value, AuthError> {
    let metadata = fs::symlink_metadata(path).map_err(|_| AuthError(missing_code))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() || metadata.len() > 8 * 1024 * 1024
    {
        return Err(AuthError("plugin_auth_invalid_package"));
    }
    serde_json::from_slice(&fs::read(path).map_err(|_| AuthError("plugin_auth_invalid_package"))?)
        .map_err(|_| AuthError("plugin_auth_invalid_package"))
}

// Explicit homes are also used by isolated executor fixtures and enrollment callers.
// Only the current executor may consume process-wide path overrides.
fn is_current_executor_home(home: &Path) -> bool {
    let configured = crate::config::paths::executor_home();
    home == configured
        || matches!((home.canonicalize(), configured.canonicalize()), (Ok(left), Ok(right)) if left == right)
}

pub(super) fn manifest_path_for_home(home: &Path) -> PathBuf {
    if is_current_executor_home(home) {
        crate::local::capabilities::default_manifest_path()
    } else {
        home.join("capabilities/manifest-v2.json")
    }
}

fn resolve_managed_package_at(
    manifest_path: &Path,
    shared_plugins: &Path,
    package: &PreparedPackage,
    codex_home: Option<&Path>,
) -> Result<PathBuf, AuthError> {
    let capabilities = manifest_path
        .parent()
        .ok_or(AuthError("plugin_auth_invalid_package"))?;
    let manifest = ManagedCapabilityManifest::new(manifest_path)
        .load_installed_snapshot()
        .map_err(manifest_error)?;
    let unavailable = AuthError("plugin_auth_package_sync_required");
    let entry = manifest
        .installed_plugin(package.installed_plugin_id)
        .map_err(|_| unavailable)?
        .ok_or(unavailable)?;
    let removals = &manifest.manifest()["plugin_sync"]["removals"];
    if entry["managed"] != true
        || entry["enabled"] != true
        || entry["checksum"] != package.checksum
        || !removals[package.installed_plugin_id.to_string()].is_null()
    {
        return Err(AuthError("plugin_auth_package_sync_required"));
    }
    if entry["materialization"] == "author_source" {
        super::author_source::validate_current(
            manifest_path,
            codex_home.ok_or(AuthError("plugin_auth_package_sync_required"))?,
            entry,
            package,
            super::broker::account_scope().as_ref(),
        )?;
    }
    crate::local::plugin_catalog::managed_plugin_root(capabilities, shared_plugins, entry).map_err(
        |error| match error {
            crate::local::plugin_catalog::ManagedPluginPathError::Unavailable(_) => {
                AuthError("plugin_auth_package_sync_required")
            }
            crate::local::plugin_catalog::ManagedPluginPathError::Invalid(_) => {
                AuthError("plugin_auth_invalid_package")
            }
        },
    )
}

fn manifest_error(error: CapabilitySyncError) -> AuthError {
    match error {
        CapabilitySyncError::Io(error) if error.kind() == std::io::ErrorKind::NotFound => {
            AuthError("plugin_auth_package_sync_required")
        }
        _ => AuthError("plugin_auth_invalid_package"),
    }
}

pub(super) fn interpreter_for(definition: &Value) -> Result<PathBuf, AuthError> {
    let adapter = definition["adapter"]
        .as_str()
        .ok_or(AuthError("plugin_auth_invalid_adapter"))?;
    let extension = Path::new(adapter)
        .extension()
        .and_then(|value| value.to_str());
    match extension {
        Some("py") => Ok(std::env::var_os("WEGENT_PYTHON_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "python" } else { "python3" }))),
        Some("mjs") => Ok(PathBuf::from("node")),
        Some("sh") if cfg!(unix) => Ok(PathBuf::from("sh")),
        // PowerShell needs invocation flags; unsupported runtimes fail explicitly.
        _ => Err(AuthError("plugin_auth_runtime_unsupported")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture(root: &Path) -> (PathBuf, PathBuf, PathBuf, PreparedPackage) {
        let capabilities = root.join("workbench/wework/test/capabilities");
        let shared = root.join("workbench/shared/plugins");
        let package_root = shared.join("a".repeat(64));
        fs::create_dir_all(&package_root).unwrap();
        fs::create_dir_all(&capabilities).unwrap();
        let package = PreparedPackage {
            installed_plugin_id: 42,
            connector_slug: "mail".into(),
            checksum: format!("sha256:{}", "a".repeat(64)),
            auth_definition: json!({}),
        };
        let manifest = capabilities.join("manifest.json");
        fs::write(
            &manifest,
            json!({"plugins":{"mail":{
                "installed_plugin_id":42,"managed":true,"enabled":true,
                "checksum":package.checksum,"store_path":package_root
            }}})
            .to_string(),
        )
        .unwrap();
        (manifest, shared, package_root, package)
    }

    #[test]
    fn enrollment_keeps_its_installation_after_home_moves_and_old_paths_disappear() {
        let temp = tempfile::tempdir().unwrap();
        let old_home = temp.path().join("old-home");
        let new_home = temp.path().join("new-home");
        let (manifest, shared, root, package) = fixture(&old_home);
        assert_eq!(
            resolve_managed_package_at(&manifest, &shared, &package, None).unwrap(),
            root.canonicalize().unwrap()
        );
        fs::rename(&old_home, &new_home).unwrap();
        assert!(!old_home.exists());
        let relocated = |path: &Path| new_home.join(path.strip_prefix(&old_home).unwrap());
        assert_eq!(
            resolve_managed_package_at(&relocated(&manifest), &relocated(&shared), &package, None)
                .unwrap(),
            relocated(&root).canonicalize().unwrap()
        );
    }

    #[test]
    fn enrollment_resolves_the_exact_shared_digest_from_relocated_manifest() {
        let temp = tempfile::tempdir().unwrap();
        let (manifest, shared, root, mut package) = fixture(temp.path());
        assert_eq!(
            resolve_managed_package_at(&manifest, &shared, &package, None).unwrap(),
            root.canonicalize().unwrap()
        );
        package.checksum = format!("sha256:{}", "b".repeat(64));
        assert_eq!(
            resolve_managed_package_at(&manifest, &shared, &package, None),
            Err(AuthError("plugin_auth_package_sync_required"))
        );
        // Matching server and local metadata must not authorize a different hash directory.
        let mut data: Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
        data["plugins"]["mail"]["checksum"] = json!(package.checksum);
        fs::write(&manifest, data.to_string()).unwrap();
        assert_eq!(
            resolve_managed_package_at(&manifest, &shared, &package, None),
            Err(AuthError("plugin_auth_invalid_package"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn enrollment_accepts_legacy_capabilities_bridge_not_manifest_or_package_symlinks() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let (manifest, shared, root, package) = fixture(temp.path());
        let bridge = temp.path().join("legacy-capabilities");
        symlink(manifest.parent().unwrap(), &bridge).unwrap();
        assert!(
            resolve_managed_package_at(&bridge.join("manifest.json"), &shared, &package, None)
                .is_ok()
        );
        let alias = temp.path().join("manifest.json");
        symlink(&manifest, &alias).unwrap();
        assert_eq!(
            resolve_managed_package_at(&alias, &shared, &package, None),
            Err(AuthError("plugin_auth_invalid_package"))
        );
        let outside = temp.path().join("outside");
        fs::rename(&root, &outside).unwrap();
        symlink(&outside, &root).unwrap();
        assert_eq!(
            resolve_managed_package_at(&manifest, &shared, &package, None),
            Err(AuthError("plugin_auth_invalid_package"))
        );
    }

    #[test]
    fn explicitly_supplied_home_keeps_its_manifest_isolated() {
        let temp = tempfile::tempdir().unwrap();
        assert_eq!(
            manifest_path_for_home(temp.path()),
            temp.path().join("capabilities/manifest-v2.json")
        );
    }

    #[test]
    fn python_preparation_is_selected_by_installed_package_and_connector() {
        let temp = tempfile::tempdir().unwrap();
        let (manifest, shared, root, _) = fixture(temp.path());
        fs::create_dir(root.join(".codex-plugin")).unwrap();
        fs::write(
            root.join(".codex-plugin/plugin.json"),
            json!({"connectors":[
                {"slug":"mail", "accountAuth":{"adapter":"scripts/auth.py"}},
                {"slug":"native", "accountAuth":{"adapter":"scripts/auth.mjs"}}
            ]})
            .to_string(),
        )
        .unwrap();

        assert!(
            !registered_python_roots(&manifest, &shared, &[42], Some("mail"))
                .unwrap()
                .is_empty()
        );
        assert!(!registered_python_roots(&manifest, &shared, &[42], None)
            .unwrap()
            .is_empty());
        assert!(
            registered_python_roots(&manifest, &shared, &[42], Some("native"))
                .unwrap()
                .is_empty()
        );
        assert!(registered_python_roots(&manifest, &shared, &[99], None)
            .unwrap()
            .is_empty());
        let mut data: Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
        data["plugins"]["mail"]["enabled"] = json!(false);
        fs::write(&manifest, data.to_string()).unwrap();
        assert!(registered_python_roots(&manifest, &shared, &[], None)
            .unwrap()
            .is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn python_preparation_rejects_an_untrusted_manifest_symlink() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let (manifest, shared, _, _) = fixture(temp.path());
        let alias = temp.path().join("manifest-alias.json");
        symlink(&manifest, &alias).unwrap();
        assert_eq!(
            registered_python_roots(&alias, &shared, &[42], None),
            Err(AuthError("plugin_auth_invalid_package"))
        );
    }

    #[test]
    fn missing_shared_package_still_requests_sync() {
        let temp = tempfile::tempdir().unwrap();
        let (manifest, shared, root, package) = fixture(temp.path());
        fs::remove_dir(&root).unwrap();
        assert_eq!(
            resolve_managed_package_at(&manifest, &shared, &package, None),
            Err(AuthError("plugin_auth_package_sync_required"))
        );
    }
}
