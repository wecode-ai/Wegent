// SPDX-License-Identifier: Apache-2.0

//! Synchronize and verify backend-managed connection packages on local disk.

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant, SystemTime},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;

use crate::{
    config::device::ConnectionConfig,
    local::{app_ipc::AppIpcError, plugin_import::PluginAccountScope},
    logging::log_executor_event,
    services::workbench::{
        archive_hash, publish_plugin_archive, verify_published_package, PackageKind,
    },
};

const CONNECT_TIMEOUT_SECS: u64 = 5;
const SYNC_TIMEOUT_SECS: u64 = 15;
const MIN_SYNC_INTERVAL: Duration = Duration::from_secs(30);
const FAILURE_COOLDOWN: Duration = Duration::from_secs(15);
const MAX_ARCHIVE_BYTES: usize = 32 * 1024 * 1024;
const MAX_STATE_BYTES: u64 = 4 * 1024 * 1024;
const STATE_SCHEMA_VERSION: u64 = 1;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedPackageItem {
    pub(crate) key: String,
    pub(crate) version: String,
    pub(crate) checksum: String,
    #[serde(default)]
    pub(crate) bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedPackagesState {
    #[serde(default)]
    pub(crate) schema_version: u64,
    #[serde(default)]
    pub(crate) revision: Option<String>,
    #[serde(default)]
    pub(crate) items: Vec<ManagedPackageItem>,
}

#[derive(Deserialize)]
struct CatalogResponse {
    #[serde(default)]
    revision: Option<String>,
    #[serde(default)]
    items: Option<Vec<CatalogItem>>,
}

#[derive(Deserialize)]
struct CatalogItem {
    name: String,
    version: String,
    sha256: String,
    #[serde(default)]
    bytes: u64,
}

type ManifestFingerprint = Vec<(String, String, String)>;

#[derive(Clone, Debug)]
struct CachedDiskState {
    modified: SystemTime,
    len: u64,
    state: ManagedPackagesState,
    by_key: HashMap<String, usize>,
}

impl CachedDiskState {
    fn new(modified: SystemTime, len: u64, state: ManagedPackagesState) -> Self {
        let mut by_key = HashMap::with_capacity(state.items.len());
        for (idx, item) in state.items.iter().enumerate() {
            by_key.insert(item.key.clone(), idx);
        }
        Self {
            modified,
            len,
            state,
            by_key,
        }
    }

    fn item(&self, key: &str, checksum: &str) -> Option<&ManagedPackageItem> {
        let &idx = self.by_key.get(key)?;
        let item = self.state.items.get(idx)?;
        (item.checksum == checksum).then_some(item)
    }
}

#[derive(Default)]
struct SlotCache {
    last_checked: Option<Instant>,
    last_failed: Option<Instant>,
    last_synced_state: Option<ManagedPackagesState>,
    disk_state: Option<Arc<CachedDiskState>>,
    verified_manifests: Option<(ManifestFingerprint, Vec<Value>)>,
}

struct AccountSyncSlot {
    in_flight: Arc<AsyncMutex<()>>,
    cache: Mutex<SlotCache>,
}

impl Default for AccountSyncSlot {
    fn default() -> Self {
        Self {
            in_flight: Arc::new(AsyncMutex::new(())),
            cache: Mutex::new(SlotCache::default()),
        }
    }
}

fn sync_slots() -> &'static Mutex<HashMap<PathBuf, Arc<AccountSyncSlot>>> {
    static SLOTS: OnceLock<Mutex<HashMap<PathBuf, Arc<AccountSyncSlot>>>> = OnceLock::new();
    SLOTS.get_or_init(Default::default)
}

fn slot_for(account_dir: &Path) -> Arc<AccountSyncSlot> {
    let mut slots = sync_slots().lock().expect("managed package sync slots");
    if slots.len() > 64 {
        slots.retain(|_, slot| Arc::strong_count(slot) > 1);
    }
    Arc::clone(slots.entry(account_dir.to_path_buf()).or_default())
}

fn fingerprint_for(state: &ManagedPackagesState) -> ManifestFingerprint {
    state
        .items
        .iter()
        .map(|item| {
            (
                item.key.clone(),
                item.version.clone(),
                item.checksum.clone(),
            )
        })
        .collect()
}

pub(crate) fn has_fresh_sync(
    base_dir: &Path,
    scope: &PluginAccountScope,
    expected_generation: u64,
) -> bool {
    let dir = account_dir(base_dir, scope);
    if !super::connection_host::is_managed_account_published(expected_generation, &dir) {
        return false;
    }
    let slot = slot_for(&dir);
    let Ok(cache) = slot.cache.lock() else {
        return false;
    };
    let recent_check = cache
        .last_checked
        .is_some_and(|at| at.elapsed() < MIN_SYNC_INTERVAL);
    let recent_failure = cache
        .last_failed
        .is_some_and(|at| at.elapsed() < FAILURE_COOLDOWN);
    recent_check || recent_failure
}

/// Return the in-memory cached revision for the account's managed connection packages
/// without performing disk or network I/O. Returns `None` before the account is loaded/synced.
pub(crate) fn cached_revision(
    base_dir: &Path,
    scope: &PluginAccountScope,
) -> Option<Option<String>> {
    let dir = account_dir(base_dir, scope);
    let slot = {
        let slots = sync_slots().lock().ok()?;
        Arc::clone(slots.get(&dir)?)
    };
    let cache = slot.cache.lock().ok()?;
    if let Some(state) = cache.last_synced_state.as_ref() {
        return Some(state.revision.clone());
    }
    cache
        .disk_state
        .as_ref()
        .map(|disk| disk.state.revision.clone())
}

pub(crate) fn default_base_dir() -> PathBuf {
    crate::config::paths::executor_home().join("connections/managed-packages")
}

pub(crate) fn account_hash(scope: &PluginAccountScope) -> String {
    format!(
        "{:x}",
        Sha256::digest(json!([scope.backend_url, scope.user_id]).to_string())
    )
}

pub(crate) fn account_dir(base_dir: &Path, scope: &PluginAccountScope) -> PathBuf {
    base_dir.join(account_hash(scope))
}

fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_valid_package_field(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 128 && !value.contains('\0')
}

fn state_path(account_dir: &Path) -> PathBuf {
    account_dir.join("state.json")
}

fn open_regular_file(path: &Path) -> std::io::Result<fs::File> {
    #[cfg(not(unix))]
    {
        let meta = fs::symlink_metadata(path)?;
        if !meta.file_type().is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "not a regular file",
            ));
        }
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path)
}

fn read_regular_file_bounded(
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<(Vec<u8>, SystemTime, u64), String> {
    let file = open_regular_file(path).map_err(|err| format!("Cannot read {label}: {err}"))?;
    let meta = file
        .metadata()
        .map_err(|err| format!("Cannot stat {label}: {err}"))?;
    if !meta.file_type().is_file() || meta.len() > max_bytes {
        return Err(format!("{label} is invalid"));
    }
    let modified = meta
        .modified()
        .map_err(|err| format!("Cannot read {label} timestamp: {err}"))?;
    let len = meta.len();
    let mut bytes = Vec::with_capacity(len as usize);
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| format!("Cannot read {label}: {err}"))?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!("{label} exceeds size limit"));
    }
    Ok((bytes, modified, len))
}

fn load_state_cached(account_dir: &Path) -> Result<Option<Arc<CachedDiskState>>, String> {
    let path = state_path(account_dir);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let slot = slot_for(account_dir);
            if let Ok(mut cache) = slot.cache.lock() {
                cache.disk_state = None;
                cache.verified_manifests = None;
            }
            return Ok(None);
        }
        Err(err) => return Err(format!("Cannot stat managed packages state: {err}")),
    };
    if !meta.file_type().is_file() || meta.len() > MAX_STATE_BYTES {
        return Err("Managed packages state file is invalid".to_owned());
    }
    let modified = meta
        .modified()
        .map_err(|err| format!("Cannot stat managed packages state timestamp: {err}"))?;
    let len = meta.len();
    let slot = slot_for(account_dir);
    if let Ok(cache) = slot.cache.lock() {
        if let Some(cached) = cache.disk_state.as_ref() {
            if cached.modified == modified && cached.len == len {
                return Ok(Some(Arc::clone(cached)));
            }
        }
    }
    let (bytes, actual_modified, actual_len) =
        read_regular_file_bounded(&path, MAX_STATE_BYTES, "managed packages state")?;
    let state: ManagedPackagesState =
        serde_json::from_slice(&bytes).map_err(|err| format!("Invalid state file: {err}"))?;
    if state.schema_version != STATE_SCHEMA_VERSION {
        return Err("Unsupported managed packages state schema".to_owned());
    }
    let cached = Arc::new(CachedDiskState::new(actual_modified, actual_len, state));
    if let Ok(mut cache) = slot.cache.lock() {
        cache.disk_state = Some(Arc::clone(&cached));
    }
    Ok(Some(cached))
}

/// Read persisted state without modifying disk. Returns `None` if absent.
pub(crate) fn load_state(account_dir: &Path) -> Result<Option<ManagedPackagesState>, String> {
    Ok(load_state_cached(account_dir)?.map(|cached| cached.state.clone()))
}

fn save_state_atomic(account_dir: &Path, state: &ManagedPackagesState) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(account_dir) {
        if !meta.file_type().is_dir() {
            return Err("Managed packages directory is not a regular directory".to_owned());
        }
    }
    fs::create_dir_all(account_dir)
        .map_err(|err| format!("Cannot create managed packages directory: {err}"))?;
    let mut temp = tempfile::NamedTempFile::new_in(account_dir)
        .map_err(|err| format!("Cannot stage managed packages state: {err}"))?;
    serde_json::to_writer(&mut temp, state)
        .map_err(|err| format!("Cannot serialize managed packages state: {err}"))?;
    temp.flush()
        .map_err(|err| format!("Cannot flush managed packages state: {err}"))?;
    temp.as_file()
        .sync_all()
        .map_err(|err| format!("Cannot sync managed packages state: {err}"))?;
    let target = state_path(account_dir);
    temp.persist(&target)
        .map_err(|err| format!("Cannot persist managed packages state: {}", err.error))?;
    #[cfg(unix)]
    if let Ok(dir) = fs::File::open(account_dir) {
        let _ = dir.sync_all();
    }
    let slot = slot_for(account_dir);
    if let Ok(mut cache) = slot.cache.lock() {
        cache.disk_state = fs::symlink_metadata(&target).ok().and_then(|meta| {
            let modified = meta.modified().ok()?;
            Some(Arc::new(CachedDiskState::new(
                modified,
                meta.len(),
                state.clone(),
            )))
        });
        cache.verified_manifests = None;
    }
    Ok(())
}

fn verify_package_manifest(
    root: &Path,
    expected_name: &str,
    expected_version: &str,
) -> Result<Value, String> {
    let manifest_path = root.join("package.json");
    let (bytes, _, _) = read_regular_file_bounded(
        &manifest_path,
        MAX_STATE_BYTES,
        "managed connection package.json",
    )?;
    let manifest: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "Managed connection package.json is not valid JSON".to_owned())?;
    if manifest["name"].as_str() != Some(expected_name)
        || manifest["version"].as_str() != Some(expected_version)
        || manifest["wework"]["connections"]["apiVersion"] != 1
    {
        return Err("Managed connection package manifest identity mismatch".to_owned());
    }
    Ok(manifest)
}

/// Load and verify all `package.json` manifests for the account's currently cached managed packages.
pub(crate) fn load_verified_manifests(base_dir: &Path, scope: &PluginAccountScope) -> Vec<Value> {
    let dir = account_dir(base_dir, scope);
    let Ok(Some(cached)) = load_state_cached(&dir) else {
        return Vec::new();
    };
    let mut manifests = Vec::with_capacity(cached.state.items.len());
    for item in &cached.state.items {
        let Ok(published) = verify_published_package(&dir, PackageKind::Plugin, &item.checksum)
        else {
            continue;
        };
        if let Ok(manifest) = verify_package_manifest(&published.path, &item.key, &item.version) {
            manifests.push(manifest);
        }
    }
    let fingerprint = fingerprint_for(&cached.state);
    let slot = slot_for(&dir);
    if let Ok(mut cache) = slot.cache.lock() {
        cache.verified_manifests = Some((fingerprint, manifests.clone()));
    }
    manifests
}

/// Return cached disk-verified manifests when the account's managed package fingerprint is unchanged.
/// Avoids O(n) disk re-hashing and exclusive package locks on 5-second heartbeats.
pub(crate) fn load_verified_manifests_cached(
    base_dir: &Path,
    scope: &PluginAccountScope,
) -> Vec<Value> {
    let dir = account_dir(base_dir, scope);
    let Ok(Some(cached)) = load_state_cached(&dir) else {
        return Vec::new();
    };
    let fingerprint = fingerprint_for(&cached.state);
    let slot = slot_for(&dir);
    if let Ok(cache) = slot.cache.lock() {
        if let Some((cached_fp, manifests)) = cache.verified_manifests.as_ref() {
            if cached_fp == &fingerprint {
                return manifests.clone();
            }
        }
    }
    load_verified_manifests(base_dir, scope)
}

/// Resolve and verify one managed connection package root for the account.
pub(crate) fn resolve_package_root(
    base_dir: &Path,
    scope: &PluginAccountScope,
    key: &str,
    checksum: &str,
) -> Result<PathBuf, AppIpcError> {
    let unavailable = |message: &str| AppIpcError::new("connection_package_unavailable", message);
    let dir = account_dir(base_dir, scope);
    let cached = load_state_cached(&dir)
        .map_err(|err| unavailable(&err))?
        .ok_or_else(|| unavailable("Managed connection package state is unavailable"))?;
    let item = cached
        .item(key, checksum)
        .ok_or_else(|| unavailable("Managed connection package is not authorized"))?;
    let published = verify_published_package(&dir, PackageKind::Plugin, &item.checksum)
        .map_err(|err| unavailable(&err))?;
    verify_package_manifest(&published.path, &item.key, &item.version)
        .map_err(|err| unavailable(&err))?;
    Ok(published.path)
}

/// Check whether `(key, checksum)` is authorized in the current managed package state in O(1).
pub(crate) fn is_package_authorized(
    base_dir: &Path,
    scope: &PluginAccountScope,
    key: &str,
    checksum: &str,
) -> bool {
    let dir = account_dir(base_dir, scope);
    load_state_cached(&dir)
        .ok()
        .flatten()
        .is_some_and(|cached| cached.item(key, checksum).is_some())
}

fn http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS))
                .timeout(Duration::from_secs(SYNC_TIMEOUT_SECS))
                .build()
                .map_err(|err| format!("Cannot build managed packages HTTP client: {err}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn catalog_url(backend_url: &str, revision: Option<&str>) -> Result<String, String> {
    let base = crate::agents::runtime_capabilities::api_url(
        backend_url,
        "/api/users/me/managed-connection-packages",
    )?;
    let Some(rev) = revision.filter(|r| !r.is_empty()) else {
        return Ok(base);
    };
    let mut parsed = url::Url::parse(&base).map_err(|err| err.to_string())?;
    parsed.query_pairs_mut().append_pair("revision", rev);
    Ok(parsed.into())
}

fn package_download_url(backend_url: &str, sha256: &str) -> Result<String, String> {
    crate::agents::runtime_capabilities::api_url(
        backend_url,
        &format!("/api/users/me/managed-connection-packages/{sha256}"),
    )
}

async fn download_bounded(response: reqwest::Response) -> Result<Vec<u8>, String> {
    if let Some(len) = response.content_length() {
        if len > MAX_ARCHIVE_BYTES as u64 {
            return Err("Managed connection package exceeds size limit".to_owned());
        }
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    use futures_util::StreamExt;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|err| format!("Package download interrupted: {err}"))?;
        if bytes.len().saturating_add(chunk.len()) > MAX_ARCHIVE_BYTES {
            return Err("Managed connection package exceeds size limit".to_owned());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn check_cooldown(slot: &AccountSyncSlot) -> Option<Result<ManagedPackagesState, String>> {
    let cache = slot.cache.lock().ok()?;
    if cache
        .last_failed
        .is_some_and(|at| at.elapsed() < FAILURE_COOLDOWN)
    {
        return Some(Err(
            "Managed connection packages sync temporarily in backoff".to_owned(),
        ));
    }
    if cache
        .last_checked
        .is_some_and(|at| at.elapsed() < MIN_SYNC_INTERVAL)
    {
        if let Some(state) = cache.last_synced_state.as_ref() {
            return Some(Ok(state.clone()));
        }
    }
    None
}

fn record_sync_failure(slot: &AccountSyncSlot) {
    if let Ok(mut cache) = slot.cache.lock() {
        cache.last_failed = Some(Instant::now());
    }
}

fn record_sync_success(slot: &AccountSyncSlot, state: &ManagedPackagesState) {
    if let Ok(mut cache) = slot.cache.lock() {
        cache.last_checked = Some(Instant::now());
        cache.last_failed = None;
        cache.last_synced_state = Some(state.clone());
    }
}

/// Synchronize managed connection packages from the connected backend into `base_dir`.
///
/// Coalesces concurrent syncs per account directory and skips network calls when checked
/// recently (unless `force` is true). On any network or backend error, existing offline
/// cached state is strictly preserved (failure != empty).
pub(crate) async fn sync_with_backend(
    base_dir: &Path,
    connection: &ConnectionConfig,
    scope: &PluginAccountScope,
    force: bool,
) -> Result<ManagedPackagesState, String> {
    let dir = account_dir(base_dir, scope);
    let slot = slot_for(&dir);
    if !force {
        if let Some(cached_outcome) = check_cooldown(&slot) {
            return cached_outcome;
        }
    }
    let _in_flight = slot.in_flight.lock().await;
    if !force {
        if let Some(cached_outcome) = check_cooldown(&slot) {
            return cached_outcome;
        }
    }

    let result = sync_with_backend_locked(&dir, &slot, connection).await;
    if result.is_err() {
        record_sync_failure(&slot);
    }
    result
}

async fn sync_with_backend_locked(
    dir: &Path,
    slot: &AccountSyncSlot,
    connection: &ConnectionConfig,
) -> Result<ManagedPackagesState, String> {
    let dir_for_state = dir.to_path_buf();
    let cached = tokio::task::spawn_blocking(move || load_state(&dir_for_state).ok().flatten())
        .await
        .ok()
        .flatten();
    let cached_revision = cached.as_ref().and_then(|s| s.revision.as_deref());
    let client = http_client()?;
    let url = catalog_url(&connection.backend_url, cached_revision)?;
    let response = client
        .get(&url)
        .bearer_auth(&connection.auth_token)
        .send()
        .await
        .map_err(|err| format!("Managed connection packages catalog request failed: {err}"))?;

    if matches!(response.status().as_u16(), 404 | 405) {
        // Older backend does not serve managed connection packages; keep existing cache.
        let preserved = cached.unwrap_or_default();
        record_sync_success(slot, &preserved);
        return Ok(preserved);
    }
    if !response.status().is_success() {
        return Err(format!(
            "Managed connection packages catalog returned HTTP {}",
            response.status()
        ));
    }
    let catalog: CatalogResponse = response
        .json()
        .await
        .map_err(|err| format!("Invalid managed connection packages catalog JSON: {err}"))?;

    if catalog.items.is_none() {
        if let Some(existing) = cached {
            if existing.revision == catalog.revision {
                let dir_check = dir.to_path_buf();
                let checksums: Vec<String> = existing
                    .items
                    .iter()
                    .map(|item| item.checksum.clone())
                    .collect();
                let all_intact = tokio::task::spawn_blocking(move || {
                    checksums.iter().all(|checksum| {
                        verify_published_package(&dir_check, PackageKind::Plugin, checksum).is_ok()
                    })
                })
                .await
                .unwrap_or(false);
                if all_intact {
                    record_sync_success(slot, &existing);
                    return Ok(existing);
                }
            }
        }
        // Server reported unchanged for a revision we no longer have intact locally; refetch full list.
        let full_url = catalog_url(&connection.backend_url, None)?;
        let full_resp = client
            .get(&full_url)
            .bearer_auth(&connection.auth_token)
            .send()
            .await
            .map_err(|err| format!("Managed connection packages refetch failed: {err}"))?;
        if !full_resp.status().is_success() {
            return Err(format!(
                "Managed connection packages refetch returned HTTP {}",
                full_resp.status()
            ));
        }
        let full: CatalogResponse = full_resp
            .json()
            .await
            .map_err(|err| format!("Invalid managed connection packages refetch JSON: {err}"))?;
        return apply_catalog(client, dir, slot, connection, full).await;
    }

    apply_catalog(client, dir, slot, connection, catalog).await
}

async fn apply_catalog(
    client: &reqwest::Client,
    dir: &Path,
    slot: &AccountSyncSlot,
    connection: &ConnectionConfig,
    catalog: CatalogResponse,
) -> Result<ManagedPackagesState, String> {
    let items = catalog
        .items
        .ok_or_else(|| "Managed connection packages catalog missing items".to_owned())?;
    let mut next_items = Vec::with_capacity(items.len());
    let mut seen_names = BTreeMap::new();

    for entry in items {
        if !is_valid_package_field(&entry.name)
            || !is_valid_package_field(&entry.version)
            || !is_valid_sha256_hex(&entry.sha256)
        {
            return Err("Managed connection package catalog entry is invalid".to_owned());
        }
        if seen_names.insert(entry.name.clone(), ()).is_some() {
            return Err("Duplicate package name in managed connection packages catalog".to_owned());
        }
        let checksum = format!("sha256:{}", entry.sha256);
        let dir_for_check = dir.to_path_buf();
        let checksum_for_check = checksum.clone();
        let already_verified = tokio::task::spawn_blocking(move || {
            verify_published_package(&dir_for_check, PackageKind::Plugin, &checksum_for_check)
        })
        .await
        .map_err(|err| format!("Package verification task failed: {err}"))?;

        let package_path = match already_verified {
            Ok(published) => published.path,
            Err(_) => {
                let download_url = package_download_url(&connection.backend_url, &entry.sha256)?;
                let resp = client
                    .get(&download_url)
                    .bearer_auth(&connection.auth_token)
                    .send()
                    .await
                    .map_err(|err| format!("Failed to download managed package: {err}"))?;
                if !resp.status().is_success() {
                    return Err(format!(
                        "Managed connection package download returned HTTP {}",
                        resp.status()
                    ));
                }
                let bytes = download_bounded(resp).await?;
                let actual = archive_hash(&bytes);
                if actual != checksum {
                    return Err("Managed connection package SHA-256 mismatch".to_owned());
                }
                let dir_clone = dir.to_path_buf();
                let checksum_clone = checksum.clone();
                let published = tokio::task::spawn_blocking(move || {
                    publish_plugin_archive(&dir_clone, &bytes, Some(&checksum_clone))
                })
                .await
                .map_err(|err| format!("Package publish task failed: {err}"))??;
                published.path
            }
        };

        let name_clone = entry.name.clone();
        let version_clone = entry.version.clone();
        tokio::task::spawn_blocking(move || {
            verify_package_manifest(&package_path, &name_clone, &version_clone)
        })
        .await
        .map_err(|err| format!("Package manifest check task failed: {err}"))??;

        next_items.push(ManagedPackageItem {
            key: entry.name,
            version: entry.version,
            checksum,
            bytes: entry.bytes,
        });
    }

    let next_state = ManagedPackagesState {
        schema_version: STATE_SCHEMA_VERSION,
        revision: catalog.revision,
        items: next_items,
    };
    let dir_clone = dir.to_path_buf();
    let state_clone = next_state.clone();
    tokio::task::spawn_blocking(move || save_state_atomic(&dir_clone, &state_clone))
        .await
        .map_err(|err| format!("State save task failed: {err}"))??;

    record_sync_success(slot, &next_state);
    log_executor_event(
        "Managed connection packages synchronized",
        &[
            ("count", next_state.items.len().to_string()),
            (
                "revision",
                next_state.revision.clone().unwrap_or_else(|| "none".into()),
            ),
        ],
    );
    Ok(next_state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::{Path as AxumPath, Query, State},
        http::StatusCode,
        response::IntoResponse,
        routing::get,
        Json, Router,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn make_connection_zip(name: &str, version: &str, provider_id: &str) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buf);
            let options = zip::write::FileOptions::default();
            zip.start_file("package.json", options).unwrap();
            let manifest = json!({
                "name": name,
                "version": version,
                "main": "index.js",
                "wework": {
                    "connections": {
                        "apiVersion": 1,
                        "dependencies": {},
                        "providers": [{
                            "id": provider_id,
                            "uses": [],
                            "channel": "email",
                            "activationMode": "ordered"
                        }]
                    }
                }
            });
            zip.write_all(manifest.to_string().as_bytes()).unwrap();
            zip.start_file("index.js", options).unwrap();
            zip.write_all(b"export default {}\n").unwrap();
            zip.finish().unwrap();
        }
        buf.into_inner()
    }

    #[derive(Clone)]
    struct MockServer {
        revision: String,
        zip_bytes: Vec<u8>,
        sha256: String,
        catalog_hits: Arc<AtomicUsize>,
        download_hits: Arc<AtomicUsize>,
        fail_requests: Arc<std::sync::atomic::AtomicBool>,
    }

    async fn mock_catalog(
        State(state): State<MockServer>,
        Query(params): Query<HashMap<String, String>>,
    ) -> impl IntoResponse {
        state.catalog_hits.fetch_add(1, Ordering::SeqCst);
        if state.fail_requests.load(Ordering::SeqCst) {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({"error": "down"})),
            );
        }
        if params.get("revision").map(String::as_str) == Some(state.revision.as_str()) {
            return (
                StatusCode::OK,
                Json(json!({
                    "user_id": 7,
                    "revision": state.revision,
                    "items": null
                })),
            );
        }
        (
            StatusCode::OK,
            Json(json!({
                "user_id": 7,
                "revision": state.revision,
                "items": [{
                    "name": "@example/managed-mail",
                    "version": "1.0.0",
                    "sha256": state.sha256,
                    "bytes": state.zip_bytes.len()
                }]
            })),
        )
    }

    async fn mock_download(
        State(state): State<MockServer>,
        AxumPath(sha): AxumPath<String>,
    ) -> impl IntoResponse {
        state.download_hits.fetch_add(1, Ordering::SeqCst);
        if sha != state.sha256 {
            return (StatusCode::NOT_FOUND, Vec::new());
        }
        (StatusCode::OK, state.zip_bytes.clone())
    }

    #[tokio::test]
    async fn sync_downloads_verifies_persists_caches_and_preserves_offline_state_on_failure() {
        let zip_bytes = make_connection_zip("@example/managed-mail", "1.0.0", "inbox");
        let sha256 = format!("{:x}", Sha256::digest(&zip_bytes));
        let revision = format!("{:x}", Sha256::digest(b"rev-1"));
        let server_state = MockServer {
            revision: revision.clone(),
            zip_bytes: zip_bytes.clone(),
            sha256: sha256.clone(),
            catalog_hits: Arc::new(AtomicUsize::new(0)),
            download_hits: Arc::new(AtomicUsize::new(0)),
            fail_requests: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        let app = Router::new()
            .route(
                "/api/users/me/managed-connection-packages",
                get(mock_catalog),
            )
            .route(
                "/api/users/me/managed-connection-packages/{sha256}",
                get(mock_download),
            )
            .with_state(server_state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let temp = tempfile::tempdir().unwrap();
        let base_dir = temp.path().join("managed-packages");
        let scope = PluginAccountScope::new(format!("http://{addr}"), 7).unwrap();
        let conn = ConnectionConfig {
            backend_url: format!("http://{addr}"),
            auth_token: "test-token".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        };

        // Before sync, cached_revision is None (no disk I/O).
        assert_eq!(cached_revision(&base_dir, &scope), None);

        // First sync downloads and verifies archive
        let synced = sync_with_backend(&base_dir, &conn, &scope, true)
            .await
            .unwrap();
        assert_eq!(synced.revision.as_deref(), Some(revision.as_str()));
        assert_eq!(
            cached_revision(&base_dir, &scope),
            Some(Some(revision.clone()))
        );
        assert_eq!(synced.items.len(), 1);
        assert_eq!(synced.items[0].key, "@example/managed-mail");
        assert_eq!(server_state.catalog_hits.load(Ordering::SeqCst), 1);
        assert_eq!(server_state.download_hits.load(Ordering::SeqCst), 1);

        // Non-forced sync within interval hits memory/disk cache with 0 network calls
        let cached = sync_with_backend(&base_dir, &conn, &scope, false)
            .await
            .unwrap();
        assert_eq!(cached, synced);
        assert_eq!(server_state.catalog_hits.load(Ordering::SeqCst), 1);

        // Forced sync with matching revision does 1 catalog call and 0 downloads
        let rechecked = sync_with_backend(&base_dir, &conn, &scope, true)
            .await
            .unwrap();
        assert_eq!(rechecked, synced);
        assert_eq!(server_state.catalog_hits.load(Ordering::SeqCst), 2);
        assert_eq!(server_state.download_hits.load(Ordering::SeqCst), 1);

        // Package root resolution & manifest loading work directly from disk
        let checksum = format!("sha256:{sha256}");
        assert!(is_package_authorized(
            &base_dir,
            &scope,
            "@example/managed-mail",
            &checksum
        ));
        let root =
            resolve_package_root(&base_dir, &scope, "@example/managed-mail", &checksum).unwrap();
        assert!(root.join("package.json").is_file());
        let manifests = load_verified_manifests(&base_dir, &scope);
        assert_eq!(manifests.len(), 1);
        assert_eq!(manifests[0]["name"], "@example/managed-mail");

        // Backend outage must fail sync WITHOUT wiping existing cached state (failure != empty)
        // and engage failure backoff for subsequent non-forced heartbeats.
        server_state.fail_requests.store(true, Ordering::SeqCst);
        let hits_before_outage = server_state.catalog_hits.load(Ordering::SeqCst);
        assert!(sync_with_backend(&base_dir, &conn, &scope, true)
            .await
            .is_err());
        assert_eq!(
            server_state.catalog_hits.load(Ordering::SeqCst),
            hits_before_outage + 1
        );
        assert!(sync_with_backend(&base_dir, &conn, &scope, false)
            .await
            .is_err());
        assert_eq!(
            server_state.catalog_hits.load(Ordering::SeqCst),
            hits_before_outage + 1
        );
        let still_cached = load_state(&account_dir(&base_dir, &scope))
            .unwrap()
            .unwrap();
        assert_eq!(still_cached, synced);
        assert_eq!(load_verified_manifests_cached(&base_dir, &scope).len(), 1);

        handle.abort();
    }

    #[tokio::test]
    async fn older_backend_404_respects_sync_cooldown_without_state_file() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_for_route = Arc::clone(&hits);
        let app = Router::new().route(
            "/api/users/me/managed-connection-packages",
            get(move || {
                let hits = Arc::clone(&hits_for_route);
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    StatusCode::NOT_FOUND
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let temp = tempfile::tempdir().unwrap();
        let base_dir = temp.path().join("managed-packages");
        let scope = PluginAccountScope::new(format!("http://{addr}"), 9).unwrap();
        let conn = ConnectionConfig {
            backend_url: format!("http://{addr}"),
            auth_token: "test-token".into(),
            authenticated_user_id: Some(9),
            ..Default::default()
        };

        let first = sync_with_backend(&base_dir, &conn, &scope, false)
            .await
            .unwrap();
        assert!(first.items.is_empty());
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // Subsequent non-forced heartbeat within cooldown must hit 0 network calls even with no state.json
        let second = sync_with_backend(&base_dir, &conn, &scope, false)
            .await
            .unwrap();
        assert!(second.items.is_empty());
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        handle.abort();
    }

    #[tokio::test]
    async fn sha256_mismatch_is_rejected_and_does_not_publish() {
        let zip_bytes = make_connection_zip("@example/tampered", "1.0.0", "inbox");
        let wrong_sha = "a".repeat(64);
        let revision = "b".repeat(64);
        let app = Router::new()
            .route(
                "/api/users/me/managed-connection-packages",
                get({
                    let wrong_sha = wrong_sha.clone();
                    let revision = revision.clone();
                    move || async move {
                        Json(json!({
                            "user_id": 7,
                            "revision": revision,
                            "items": [{
                                "name": "@example/tampered",
                                "version": "1.0.0",
                                "sha256": wrong_sha,
                                "bytes": 100
                            }]
                        }))
                    }
                }),
            )
            .route(
                "/api/users/me/managed-connection-packages/{sha256}",
                get(move || {
                    let bytes = zip_bytes.clone();
                    async move { (StatusCode::OK, bytes) }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let temp = tempfile::tempdir().unwrap();
        let base_dir = temp.path().join("managed-packages");
        let scope = PluginAccountScope::new(format!("http://{addr}"), 7).unwrap();
        let conn = ConnectionConfig {
            backend_url: format!("http://{addr}"),
            auth_token: "test-token".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        };
        let err = sync_with_backend(&base_dir, &conn, &scope, true)
            .await
            .unwrap_err();
        assert!(err.contains("SHA-256 mismatch"));
        assert!(load_state(&account_dir(&base_dir, &scope))
            .unwrap()
            .is_none());
        handle.abort();
    }

    #[test]
    fn has_fresh_sync_is_bound_to_account_generation_and_blocks_stale_publish() {
        let _lock = crate::test_env::lock();
        let temp = tempfile::tempdir().unwrap();
        let base_dir = temp.path().join("managed-packages");
        let scope = PluginAccountScope::new("https://example.test", 42).unwrap();
        let dir = account_dir(&base_dir, &scope);
        let slot = slot_for(&dir);
        record_sync_success(&slot, &ManagedPackagesState::default());

        crate::runtime_work::connection_host::clear_account_manifests();
        let gen_a = crate::runtime_work::connection_host::account_generation();
        assert!(!has_fresh_sync(&base_dir, &scope, gen_a));
        assert!(
            crate::runtime_work::connection_host::publish_managed_manifests_if_generation(
                gen_a,
                Some(dir.clone()),
                Vec::new()
            )
        );
        assert!(has_fresh_sync(&base_dir, &scope, gen_a));

        // Account switch clears manifests and bumps generation atomically.
        crate::runtime_work::connection_host::clear_account_manifests();
        let gen_b = crate::runtime_work::connection_host::account_generation();
        assert_ne!(gen_a, gen_b);
        assert!(!has_fresh_sync(&base_dir, &scope, gen_a));
        assert!(!has_fresh_sync(&base_dir, &scope, gen_b));

        // A stale worker from gen_a cannot mark gen_b fresh.
        assert!(
            !crate::runtime_work::connection_host::publish_managed_manifests_if_generation(
                gen_a,
                Some(dir.clone()),
                Vec::new()
            )
        );
        assert!(!has_fresh_sync(&base_dir, &scope, gen_b));

        // Publishing under gen_b marks gen_b fresh.
        assert!(
            crate::runtime_work::connection_host::publish_managed_manifests_if_generation(
                gen_b,
                Some(dir),
                Vec::new()
            )
        );
        assert!(has_fresh_sync(&base_dir, &scope, gen_b));
        crate::runtime_work::connection_host::clear_account_manifests();
    }
}
