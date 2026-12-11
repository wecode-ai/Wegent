// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Isolated package and runtime preparation. No active configuration is written here.

use super::runtime_recovery::validate_package_identity;
use super::*;
use crate::services::workbench::{
    prepare_plugin_archive, read_plugin_package, LeasedPluginPackage, PackageRecoveryError,
};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Instant;
use tokio::sync::{OwnedMutexGuard, OwnedSemaphorePermit, Semaphore};

pub(super) const MAX_PLUGIN_PREPARATIONS: usize = 2;
type Coordinators = Mutex<BTreeMap<PathBuf, Weak<PreparationCoordinator>>>;
static COORDINATORS: OnceLock<Coordinators> = OnceLock::new();

pub(super) struct PreparationCoordinator {
    pub slots: Arc<Semaphore>,
    pub protocol: tokio::sync::RwLock<()>,
    plugins: Mutex<BTreeMap<String, Weak<AsyncMutex<()>>>>,
}

impl PreparationCoordinator {
    pub fn for_store(store: &GlobalCapabilityStore) -> Arc<Self> {
        let mut stores = COORDINATORS.get_or_init(Default::default).lock().unwrap();
        stores.retain(|_, entry| entry.strong_count() > 0);
        if let Some(coordinator) = stores.get(&store.manifest.path).and_then(Weak::upgrade) {
            return coordinator;
        }
        let coordinator = Arc::new(Self {
            slots: Arc::new(Semaphore::new(MAX_PLUGIN_PREPARATIONS)),
            protocol: tokio::sync::RwLock::new(()),
            plugins: Mutex::new(BTreeMap::new()),
        });
        stores.insert(store.manifest.path.clone(), Arc::downgrade(&coordinator));
        coordinator
    }

    pub fn plugin(&self, key: &str) -> Arc<AsyncMutex<()>> {
        let mut plugins = self.plugins.lock().unwrap();
        plugins.retain(|_, entry| entry.strong_count() > 0);
        if let Some(lock) = plugins.get(key).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(AsyncMutex::new(()));
        plugins.insert(key.to_owned(), Arc::downgrade(&lock));
        lock
    }
}

pub(super) struct PreparationLease {
    pub _lane: Option<OwnedMutexGuard<()>>,
    pub _slot: OwnedSemaphorePermit,
}

pub(super) struct PreparedRuntime {
    pub reused: BTreeSet<PathBuf>,
    staged: Vec<(PathBuf, tempfile::TempDir)>,
}

impl PreparedRuntime {
    fn prepare(
        store: &GlobalCapabilityStore,
        spec: &PluginSyncSpec,
        source: &Path,
        reused: BTreeSet<PathBuf>,
    ) -> Result<Self, CapabilitySyncError> {
        let mut result = Self {
            reused,
            staged: Vec::new(),
        };
        for (runtime, field) in store.plugin_runtime_targets(spec) {
            let claude = field == "claude_link";
            let market = if claude {
                store.claude_marketplace_dir(&spec.marketplace)
            } else {
                store.codex_marketplace_dir(&spec.marketplace)
            };
            let link = market
                .join("plugins")
                .join(store.marketplace_plugin_name(spec, claude));
            let runtime_stage = if result.reused.contains(&runtime) {
                None
            } else {
                let stage = result.stage(store, &runtime)?;
                copy_dir_atomic(source, &stage.path().join("entry"))?;
                store.prepare_runtime_copy(&stage.path().join("entry"))?;
                Some(stage)
            };
            // Personal marketplaces share one entry between Codex and Claude.
            // Codex is prepared first and owns that entry, as in metadata publication.
            if !result.reused.contains(&link)
                && !result.staged.iter().any(|(target, _)| target == &link)
            {
                let stage = result.stage(store, &link)?;
                let copy_source = runtime_stage
                    .as_ref()
                    .map(|stage| stage.path().join("entry"))
                    .unwrap_or_else(|| runtime.clone());
                link_or_copy_dir_from(&runtime, &copy_source, &stage.path().join("entry"))?;
                result.staged.push((link, stage));
            }
            if let Some(stage) = runtime_stage {
                result.staged.push((runtime, stage));
            }
        }
        Ok(result)
    }

    fn stage(
        &self,
        store: &GlobalCapabilityStore,
        target: &Path,
    ) -> Result<tempfile::TempDir, CapabilitySyncError> {
        store.ensure_state_path(target, true)?;
        let parent = target
            .parent()
            .ok_or_else(|| CapabilitySyncError::invalid_payload("Runtime has no parent"))?;
        fs::create_dir_all(parent)?;
        // Siblings guarantee atomic publication even when runtime roots are on another volume.
        Ok(tempfile::Builder::new()
            .prefix(".plugin-prepare-")
            .tempdir_in(parent)?)
    }

    pub fn paths(&self) -> BTreeSet<PathBuf> {
        self.reused
            .iter()
            .cloned()
            .chain(self.staged.iter().map(|(target, _)| target.clone()))
            .collect()
    }

    pub fn publish(&mut self, store: &GlobalCapabilityStore) -> Result<(), CapabilitySyncError> {
        for (target, stage) in &self.staged {
            store.ensure_state_path(target, true)?;
            if target.exists() || target.is_symlink() {
                return Err(CapabilitySyncError::invalid_payload(
                    "Prepared runtime target was not reserved by the publication transaction",
                ));
            }
            fs::rename(stage.path().join("entry"), target)?;
        }
        Ok(())
    }
}

pub(super) struct PreparedPlugin {
    pub spec: PluginSyncSpec,
    pub unchanged: bool,
    pub author_source: Option<Value>,
    path: Option<PathBuf>,
    private_package: Option<tempfile::TempDir>,
    runtime: Option<PreparedRuntime>,
    _shared_package: Option<LeasedPluginPackage>,
}

impl PreparedPlugin {
    fn finish(
        store: &GlobalCapabilityStore,
        mut spec: PluginSyncSpec,
        manifest: &Value,
        metadata_lock: Option<&AsyncMutex<()>>,
        package: Option<LeasedPluginPackage>,
        private_package: Option<tempfile::TempDir>,
        path: Option<PathBuf>,
    ) -> Result<Self, PluginSyncFailure> {
        let started = Instant::now();
        let source = package
            .as_ref()
            .map(|package| package.path.clone())
            .or_else(|| {
                private_package
                    .as_ref()
                    .map(|stage| stage.path().join("package"))
            })
            .or_else(|| path.clone());
        if let Some(package) = &package {
            spec.checksum = Some(package.archive_hash.clone());
        }
        let mut result = Self {
            spec,
            unchanged: false,
            author_source: None,
            path,
            private_package,
            runtime: None,
            _shared_package: package,
        };
        if let Some(source) = source {
            validate_package_identity(&source, &result.spec)
                .map_err(PluginSyncFailure::runtime_metadata)?;
            if result.spec.connection_bundle {
                result.path = Some(source);
                return Ok(result);
            }
            result.author_source = store
                .personal_author_source(&result.spec)
                .map_err(PluginSyncFailure::runtime_metadata)?;
            if result.author_source.is_some() {
                result.path = Some(source);
                return Ok(result);
            }
            if store.shared_packages {
                // Directory-copy ownership needs the verified package as evidence.
                // Recover that package before checking the active destination.
                store
                    .validate_marketplace_occupancy(
                        &result.spec,
                        &manifest["plugins"][&result.spec.key],
                        manifest,
                    )
                    .map_err(PluginSyncFailure::runtime_metadata)?;
            }
            let reused = store
                .unchanged_plugin_runtime_paths(&result.spec, &source)
                .map_err(PluginSyncFailure::runtime_metadata)?;
            result.unchanged = {
                // Native files are shared by all plugins. Read and compare one
                // coherent publication, while payload verification stays parallel.
                let _metadata = metadata_lock.map(AsyncMutex::blocking_lock);
                store
                    .plugin_metadata_matches(&result.spec, manifest, &source, &reused)
                    .unwrap_or(false)
            };
            if !result.unchanged {
                result.runtime = Some(
                    PreparedRuntime::prepare(store, &result.spec, &source, reused)
                        .map_err(PluginSyncFailure::runtime_metadata)?,
                );
            }
            if store.shared_packages {
                result.path = Some(source);
            }
        }
        crate::logging::log_executor_event(
            "plugin_runtime_prepared",
            &[
                ("plugin", result.spec.key.clone()),
                ("unchanged", result.unchanged.to_string()),
                ("runtime_ms", started.elapsed().as_millis().to_string()),
            ],
        );
        Ok(result)
    }

    pub fn publish(
        &mut self,
        store: &GlobalCapabilityStore,
        manifest: &mut Value,
    ) -> Result<(), PluginSyncFailure> {
        let spec = &self.spec;
        if spec.connection_bundle {
            if self._shared_package.is_none() {
                return Err(PluginSyncFailure::runtime_metadata(
                    CapabilitySyncError::invalid_payload(
                        "Connection bundle needs a verified shared package",
                    ),
                ));
            }
            let account_scope = store.account_scope.lock().unwrap().clone().ok_or_else(|| {
                PluginSyncFailure::runtime_metadata(CapabilitySyncError::invalid_payload(
                    "Connection bundle needs a bound plugin account",
                ))
            })?;
            ensure_object_field(manifest, "plugins").insert(spec.key.clone(), json!({
                "managed":true, "connection_bundle":true, "name":spec.name, "marketplace":spec.marketplace,
                "version":spec.version, "checksum":spec.checksum, "enabled":spec.enabled,
                "installed_plugin_id":spec.installed_plugin_id, "cloud_plugin_id":spec.cloud_plugin_id,
                "account_scope":account_scope,
                "updated_at":now_rfc3339_like(),
            }));
            return Ok(());
        }
        if self.author_source.is_some() {
            let path = self
                .path
                .as_ref()
                .expect("Author preservation has a verified package");
            self.author_source = Some(
                store
                    .preserve_personal_author_source(spec, path, manifest)
                    .map_err(PluginSyncFailure::runtime_metadata)?,
            );
            return Ok(());
        }
        let Some(path) = &self.path else {
            ensure_object_field(manifest, "plugins").insert(spec.key.clone(), json!({"managed":true,
                "name":spec.name,"key":spec.key,"marketplace":spec.marketplace,"version":spec.version,"updated_at":now_rfc3339_like()}));
            return Ok(());
        };
        if store.shared_packages {
            store
                .prepare_relocated_runtime_ownership(spec, path, manifest)
                .map_err(PluginSyncFailure::runtime_metadata)?;
        }
        // Private packages join the same rollback transaction as native metadata.
        let mut package_transaction = if let Some(stage) = &self.private_package {
            let mut transaction = LocalPluginStateTransaction::begin([], [path.clone()])
                .map_err(PluginSyncFailure::runtime_metadata)?;
            if let Err(error) = fs::rename(stage.path().join("package"), path) {
                return Err(PluginSyncFailure::runtime_metadata(
                    transaction.add_rollback_context(error.into()),
                ));
            }
            Some(transaction)
        } else {
            None
        };
        let result =
            store.install_prepared_plugin_runtime(spec, path, manifest, self.runtime.as_mut());
        match result {
            Ok(()) => {
                if let Some(transaction) = package_transaction {
                    transaction.commit();
                }
                Ok(())
            }
            Err(error) => Err(PluginSyncFailure::runtime_metadata(
                match package_transaction.as_mut() {
                    Some(transaction) => transaction.add_rollback_context(error),
                    None => error,
                },
            )),
        }
    }
}

impl<P: CapabilityPackageProvider> CapabilitySyncHandler<P> {
    /// Legacy callers retain an owned publication guard. Versioned callers
    /// acquire the same mutex only for the shared metadata comparison.
    pub(super) async fn prepare_plugin(
        &self,
        spec: &PluginSyncSpec,
        manifest: &Value,
        lease: Arc<PreparationLease>,
        held_publication: Option<Arc<OwnedMutexGuard<()>>>,
    ) -> Result<PreparedPlugin, PluginSyncFailure> {
        let verify_started = Instant::now();
        let store = self.store.clone();
        let spec = spec.clone();
        let manifest = manifest.clone();
        let root = if store.shared_packages {
            Some(
                store
                    .shared_root()
                    .map_err(PluginSyncFailure::runtime_metadata)?,
            )
        } else {
            None
        };
        let expected = spec.checksum.clone().or_else(|| {
            spec.download_path
                .is_none()
                .then(|| {
                    manifest["plugins"][&spec.key]["checksum"]
                        .as_str()
                        .map(str::to_owned)
                })
                .flatten()
        });
        let verify_root = root.clone();
        let verifying_lease = lease.clone();
        let verifying_store = store.clone();
        let verifying_spec = spec.clone();
        let verifying_manifest = manifest.clone();
        let cached = tokio::task::spawn_blocking(move || {
            let _lease = verifying_lease;
            if verifying_store.shared_packages && !verifying_spec.connection_bundle {
                verifying_store
                    .validate_marketplace_preparation(
                        &verifying_spec,
                        &verifying_manifest["plugins"][&verifying_spec.key],
                    )
                    .map_err(PluginSyncFailure::runtime_metadata)?;
            }
            let cached = match verify_root.as_ref().zip(expected.as_deref()) {
                Some((root, checksum)) => match read_plugin_package(root, checksum) {
                    Ok(package) => Some(package),
                    Err(PackageRecoveryError::Busy) => {
                        return Err(package_failure(PackageRecoveryError::Busy));
                    }
                    Err(error) => {
                        let digest = checksum.strip_prefix("sha256:").unwrap_or(checksum);
                        if digest.len() == 64
                            && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
                            && root.join("shared/plugins").join(digest).exists()
                        {
                            crate::logging::log_executor_event(
                                "plugin_package_cache_rejected",
                                &[
                                    ("plugin", verifying_spec.key.clone()),
                                    ("checksum", checksum.to_owned()),
                                    ("reason", error.to_string()),
                                ],
                            );
                        }
                        None
                    }
                },
                None => None,
            };
            Ok::<_, PluginSyncFailure>(cached)
        })
        .await
        .map_err(preparation_task_failure)??;
        let verify_ms = verify_started.elapsed().as_millis();
        let cache_hit = cached.is_some();
        self.plugin_sync_binding
            .check()
            .map_err(PluginSyncFailure::runtime_metadata)?;
        let path = store.plugin_store_path(&spec);
        let needs_download = if root.is_some() {
            cached.is_none()
        } else {
            path.as_ref().is_some_and(|path| {
                !has_plugin_manifest(path)
                    || spec.checksum.as_ref().is_some_and(|checksum| {
                        manifest["plugins"][&spec.key]["checksum"].as_str() != Some(checksum)
                    })
            })
        };
        let download_started = Instant::now();
        let bytes = if needs_download {
            match &spec.download_path {
                Some(download) => Some(
                    self.package_provider
                        .download_plugin(download)
                        .await
                        .map_err(|error| {
                            PluginSyncFailure::new(
                                "download",
                                "PLUGIN_DOWNLOAD_FAILED",
                                true,
                                error,
                            )
                        })?,
                ),
                None => None,
            }
        } else {
            None
        };
        crate::logging::log_executor_event(
            "plugin_package_prepared",
            &[
                ("plugin", spec.key.clone()),
                ("cache_hit", cache_hit.to_string()),
                ("verify_ms", verify_ms.to_string()),
                (
                    "download_ms",
                    download_started.elapsed().as_millis().to_string(),
                ),
                (
                    "download_bytes",
                    bytes.as_ref().map_or(0, Vec::len).to_string(),
                ),
            ],
        );
        self.plugin_sync_binding
            .check()
            .map_err(PluginSyncFailure::runtime_metadata)?;
        let metadata_lock = held_publication.is_none().then(|| self.sync_lock.clone());
        tokio::task::spawn_blocking(move || {
            // Keep both bounds alive in the worker if its async caller is cancelled.
            let _lease = lease;
            // Legacy synchronization already owns this mutex. Retain its guard
            // through cancellation rather than trying to acquire it again.
            let _publication = held_publication;
            if let Some(root) = root {
                let package = prepare_shared_package(&root, &spec, cached, bytes)?;
                PreparedPlugin::finish(
                    &store,
                    spec,
                    &manifest,
                    metadata_lock.as_deref(),
                    Some(package),
                    None,
                    None,
                )
            } else {
                let staged = prepare_private_package(path.as_deref(), &spec, bytes)?;
                PreparedPlugin::finish(
                    &store,
                    spec,
                    &manifest,
                    metadata_lock.as_deref(),
                    None,
                    staged,
                    path,
                )
            }
        })
        .await
        .map_err(preparation_task_failure)?
    }
}

fn prepare_shared_package(
    root: &Path,
    spec: &PluginSyncSpec,
    cached: Option<LeasedPluginPackage>,
    bytes: Option<Vec<u8>>,
) -> Result<LeasedPluginPackage, PluginSyncFailure> {
    if let Some(package) = cached {
        return Ok(package);
    }
    let bytes = bytes.ok_or_else(|| {
        PluginSyncFailure::new(
            "package",
            "PLUGIN_PACKAGE_UNAVAILABLE",
            true,
            CapabilitySyncError::invalid_payload("Plugin has no verified package or download URL"),
        )
    })?;
    prepare_plugin_archive(root, &bytes, spec.checksum.as_deref(), |staged| {
        validate_package_identity(staged, spec).map_err(|error| error.to_string())
    })
    .map_err(package_failure)
}

fn package_failure(error: PackageRecoveryError) -> PluginSyncFailure {
    let busy = matches!(error, PackageRecoveryError::Busy);
    PluginSyncFailure::new(
        "package",
        if busy {
            "PLUGIN_PACKAGE_BUSY"
        } else {
            "PLUGIN_PACKAGE_INTEGRITY_FAILED"
        },
        busy,
        CapabilitySyncError::from(error),
    )
}

fn prepare_private_package(
    path: Option<&Path>,
    spec: &PluginSyncSpec,
    bytes: Option<Vec<u8>>,
) -> Result<Option<tempfile::TempDir>, PluginSyncFailure> {
    let Some(path) = path else {
        return Ok(None);
    };
    let Some(bytes) = bytes else {
        return if has_plugin_manifest(path) {
            Ok(None)
        } else {
            Err(PluginSyncFailure::new(
                "package",
                "PLUGIN_PACKAGE_UNAVAILABLE",
                true,
                CapabilitySyncError::invalid_payload("Plugin package is not available"),
            ))
        };
    };
    if let Some(expected) = &spec.checksum {
        let actual = sha256_digest(&bytes);
        if &actual != expected {
            return Err(PluginSyncFailure::new(
                "checksum",
                "PLUGIN_CHECKSUM_MISMATCH",
                false,
                CapabilitySyncError::ChecksumMismatch {
                    expected: expected.clone(),
                    actual,
                },
            ));
        }
    }
    let parent = path.parent().unwrap();
    fs::create_dir_all(parent)
        .map_err(|error| PluginSyncFailure::runtime_metadata(error.into()))?;
    let stage = tempfile::Builder::new()
        .prefix(".plugin-prepare-")
        .tempdir_in(parent)
        .map_err(|error| PluginSyncFailure::runtime_metadata(error.into()))?;
    extract_plugin_zip(&bytes, &stage.path().join("package")).map_err(|error| {
        PluginSyncFailure::new("extract", "PLUGIN_PACKAGE_EXTRACT_FAILED", false, error)
    })?;
    Ok(Some(stage))
}

fn preparation_task_failure(error: tokio::task::JoinError) -> PluginSyncFailure {
    PluginSyncFailure::new(
        "prepare",
        "PLUGIN_PACKAGE_PREPARE_FAILED",
        true,
        CapabilitySyncError::invalid_payload(error.to_string()),
    )
}
