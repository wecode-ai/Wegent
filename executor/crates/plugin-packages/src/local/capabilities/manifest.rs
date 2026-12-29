//! Capability manifest persistence.
use super::file_stamp::FileStamp;
use super::*;
use std::{
    collections::HashMap,
    io::Read,
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

const MAX_SNAPSHOT_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Default)]
struct ManifestSnapshotCache(Mutex<Option<ManifestSnapshot>>);

struct ManifestSnapshot {
    path: PathBuf,
    stamp: FileStamp,
    indexed: Arc<ManagedCapabilitySnapshot>,
}

#[derive(Eq, Hash, PartialEq)]
enum PluginLocation {
    Digest(String),
    Store(PathBuf),
    Runtime(PathBuf),
    Author(String),
}

pub struct ManagedCapabilitySnapshot {
    capabilities: PathBuf,
    locations: OnceLock<HashMap<PluginLocation, Vec<String>>>,
    manifest: Arc<Value>,
    installed: HashMap<u64, Option<String>>,
    has_enabled_managed_plugins: bool,
    pub(super) runtime_ids: Vec<u64>,
    pub(super) recovery_pending: bool,
}

impl ManagedCapabilitySnapshot {
    pub fn manifest(&self) -> &Value {
        &self.manifest
    }

    pub fn has_enabled_managed_plugins(&self) -> bool {
        self.has_enabled_managed_plugins
    }

    pub fn installed_plugin(&self, id: u64) -> Result<Option<&Value>, CapabilitySyncError> {
        let Some(key) = self.installed.get(&id) else {
            return Ok(None);
        };
        let key = key.as_ref().ok_or_else(|| {
            CapabilitySyncError::invalid_payload("Multiple plugins share the installed ID")
        })?;
        Ok(self.manifest["plugins"].get(key))
    }

    /// Narrow the search only. The caller must still verify the live package,
    /// registered runtime, author ownership, and uniqueness of the installation.
    pub fn plugin_candidates(
        &self,
        root: &Path,
        codex_plugins: &Path,
        name: Option<&str>,
    ) -> impl Iterator<Item = &Value> {
        let locations = self.locations.get_or_init(|| self.index_locations());
        let relative = |base: &Path| {
            let canonical = base.canonicalize().ok()?;
            root.strip_prefix(canonical).ok().map(Path::to_owned)
        };
        let store = relative(&self.capabilities);
        let keys = [
            root.file_name()
                .and_then(|s| s.to_str())
                .map(|s| PluginLocation::Digest(s.to_owned())),
            store.map(PluginLocation::Store),
            relative(codex_plugins).map(PluginLocation::Runtime),
            name.and_then(author_source::personal_manifest_slug)
                .map(PluginLocation::Author),
        ];
        let mut seen = BTreeSet::new();
        keys.into_iter()
            .flatten()
            .filter_map(|key| locations.get(&key))
            .flatten()
            .filter(move |key| seen.insert(key.as_str()))
            .map(|key| &self.manifest["plugins"][key])
    }

    fn index_locations(&self) -> HashMap<PluginLocation, Vec<String>> {
        let mut locations = HashMap::<PluginLocation, Vec<String>>::new();
        if let Some(plugins) = self.manifest["plugins"].as_object() {
            for (key, plugin) in plugins {
                let mut add = |route| locations.entry(route).or_default().push(key.clone());
                // A legacy store path takes precedence over the checksum, even after relocation.
                let recorded = plugin["store_path"]
                    .as_str()
                    .map(|path| self.capabilities.join(path));
                let legacy = recorded
                    .as_ref()
                    .and_then(|path| path.strip_prefix(&self.capabilities).ok())
                    .filter(|path| {
                        path.starts_with("store/plugins") && *path != Path::new("store/plugins")
                    });
                if let Some(relative) = legacy {
                    add(PluginLocation::Store(relative.to_owned()));
                } else if let Some(digest) = crate::local::plugin_catalog::plugin_digest(plugin) {
                    add(PluginLocation::Digest(digest));
                }
                if plugin["runtime"]["codex_link"].is_string() {
                    if let (Some(market), Some(name), Some(version)) = (
                        plugin["marketplace"].as_str(),
                        plugin["name"].as_str(),
                        plugin["version"].as_str(),
                    ) {
                        add(PluginLocation::Runtime(
                            Path::new("cache").join(market).join(name).join(version),
                        ));
                    }
                }
                if plugin["materialization"] == "author_source" {
                    if let Some(name) = plugin["name"].as_str() {
                        add(PluginLocation::Author(name.to_owned()));
                    }
                }
            }
        }
        locations
    }

    fn new(manifest: Value, capabilities: &Path) -> Self {
        let mut installed = HashMap::new();
        let mut has_enabled_managed_plugins = false;
        let mut runtime_ids = Vec::new();
        let mut recovery_pending = false;
        if let Some(plugins) = manifest["plugins"].as_object() {
            for (key, plugin) in plugins {
                if let Some(id) = plugin["installed_plugin_id"].as_u64().filter(|id| *id > 0) {
                    if plugin["managed"] == true {
                        if !has_enabled_managed_plugins && plugin["enabled"] == true {
                            has_enabled_managed_plugins =
                                manifest["plugin_sync"]["removals"][id.to_string()].is_null();
                        }
                        recovery_pending |= plugin.get("runtime_recovery_error").is_some();
                        if plugin["runtime"]["codex_link"].is_string()
                            && plugin["materialization"] != "author_source"
                        {
                            runtime_ids.push(id);
                        }
                    }
                    installed
                        .entry(id)
                        .and_modify(|key| *key = None)
                        .or_insert_with(|| Some(key.clone()));
                }
            }
        }
        Self {
            manifest: Arc::new(manifest),
            capabilities: capabilities.to_owned(),
            locations: OnceLock::new(),
            installed,
            has_enabled_managed_plugins,
            runtime_ids,
            recovery_pending,
        }
    }
}

impl ManifestSnapshotCache {
    fn load(
        &self,
        path: &Path,
        migrate: bool,
    ) -> Result<Arc<ManagedCapabilitySnapshot>, CapabilitySyncError> {
        // Only a missing current manifest needs the legacy migration lock.
        let mut file = match open_snapshot(path) {
            Err(error) if migrate && error.kind() == io::ErrorKind::NotFound => {
                manifest_migration::initialize(path)?;
                open_snapshot(path)?
            }
            opened => opened?,
        };
        let observed_at = SystemTime::now();
        let stamp = FileStamp::read(&file)?;
        if let Some(snapshot) = self.0.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            if snapshot.path == path && stamp.as_ref() == Some(&snapshot.stamp) {
                return Ok(Arc::clone(&snapshot.indexed));
            }
        }

        // Slow disk access and cold index construction must not hold the shared cache lock.
        let indexed = read_snapshot(&mut file, path)?;
        if stamp != FileStamp::read(&file)? {
            return Err(snapshot_changed().into());
        }
        if let Some(stamp) = stamp {
            if FileStamp::read(&open_snapshot(path)?)?.as_ref() != Some(&stamp) {
                return Err(snapshot_changed().into());
            }
            if stamp.cacheable_at(observed_at) {
                let mut cached = self.0.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(current) = cached.as_ref() {
                    if current.path == path && current.stamp == stamp {
                        return Ok(Arc::clone(&current.indexed));
                    }
                }
                let previous = cached.replace(ManifestSnapshot {
                    path: path.to_owned(),
                    stamp,
                    indexed: Arc::clone(&indexed),
                });
                drop(cached);
                drop(previous);
            }
        }
        Ok(indexed)
    }
}

fn snapshot_changed() -> io::Error {
    io::Error::other("Capability manifest changed during snapshot read")
}

fn open_snapshot(path: &Path) -> io::Result<fs::File> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(invalid_snapshot());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.len() > MAX_SNAPSHOT_BYTES
        || !independent_file(&file, &metadata)?
    {
        return Err(invalid_snapshot());
    }
    Ok(file)
}

fn invalid_snapshot() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Capability manifest must be a bounded independent regular file",
    )
}

#[cfg(unix)]
fn independent_file(_file: &fs::File, metadata: &fs::Metadata) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    Ok(metadata.nlink() == 1)
}

#[cfg(windows)]
fn independent_file(file: &fs::File, metadata: &fs::Metadata) -> io::Result<bool> {
    use std::{
        mem::MaybeUninit,
        os::windows::{fs::MetadataExt, io::AsRawHandle},
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
    };
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Ok(false);
    }
    let mut info = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: info points to writable storage of the required type.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: The system call succeeded and initialized the information.
    Ok(unsafe { info.assume_init() }.nNumberOfLinks == 1)
}

#[cfg(not(any(unix, windows)))]
fn independent_file(_file: &fs::File, metadata: &fs::Metadata) -> io::Result<bool> {
    Ok(!metadata.file_type().is_symlink())
}

fn read_snapshot(
    file: &mut fs::File,
    path: &Path,
) -> Result<Arc<ManagedCapabilitySnapshot>, CapabilitySyncError> {
    let mut bytes = Vec::new();
    file.take(MAX_SNAPSHOT_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
        return Err(CapabilitySyncError::invalid_payload(
            "Capability manifest exceeds the snapshot limit",
        ));
    }
    let manifest = serde_json::from_slice(&bytes)?;
    Ok(Arc::new(ManagedCapabilitySnapshot::new(
        manifest,
        path.parent().ok_or_else(invalid_snapshot)?,
    )))
}

fn manifest_snapshot_cache() -> &'static ManifestSnapshotCache {
    static CACHE: OnceLock<ManifestSnapshotCache> = OnceLock::new();
    CACHE.get_or_init(ManifestSnapshotCache::default)
}

impl ManagedCapabilityManifest {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn load(&self) -> Result<Value, CapabilitySyncError> {
        manifest_migration::initialize(&self.path)?;
        if !self.path.exists() {
            return Ok(default_manifest());
        }
        let mut value: Value = serde_json::from_str(&fs::read_to_string(&self.path)?)?;
        manifest_migration::validate_current(&self.path, &value)?;
        normalize_manifest(&mut value);
        Ok(value)
    }

    /// Read the current workbench manifest, sharing an immutable snapshot of an unchanged file.
    pub fn load_snapshot(&self) -> Result<Arc<Value>, CapabilitySyncError> {
        let snapshot = manifest_snapshot_cache().load(&self.path, true)?;
        manifest_migration::validate_current_value(&self.path, snapshot.manifest())?;
        Ok(Arc::clone(&snapshot.manifest))
    }

    /// Read installed plugin identities without creating or migrating the source file.
    pub fn load_installed_snapshot(
        &self,
    ) -> Result<Arc<ManagedCapabilitySnapshot>, CapabilitySyncError> {
        manifest_snapshot_cache().load(&self.path, false)
    }

    pub fn save(&self, mut value: Value) -> Result<(), CapabilitySyncError> {
        manifest_migration::prepare_save(&self.path, &mut value)?;
        normalize_manifest(&mut value);
        write_plugin_manifest_atomic(&self.path, &value)
    }

    pub(super) fn save_with_revision_bump(
        &self,
        mut value: Value,
    ) -> Result<(), CapabilitySyncError> {
        self.save_and_advance_revision(&mut value)
    }

    pub(super) fn save_and_advance_revision(
        &self,
        value: &mut Value,
    ) -> Result<(), CapabilitySyncError> {
        manifest_migration::prepare_save(&self.path, value)?;
        normalize_manifest(value);
        let revision = value
            .get("revision")
            .and_then(Value::as_i64)
            .unwrap_or_default()
            + 1;
        value["revision"] = json!(revision);
        write_plugin_manifest_atomic(&self.path, value)
    }
}

pub(super) fn write_plugin_manifest_atomic(
    path: &Path,
    manifest: &Value,
) -> Result<(), CapabilitySyncError> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer_pretty(&mut temporary, manifest)?;
    temporary.flush()?;
    temporary.as_file().sync_all()?;
    if let Ok(metadata) = fs::metadata(path) {
        fs::set_permissions(temporary.path(), metadata.permissions())?;
    }
    temporary.persist(path).map_err(|error| error.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cold_and_shared_snapshots_only_route_the_requested_package() {
        let home = tempfile::tempdir().unwrap();
        let base = home.path().canonicalize().unwrap();
        let path = base.join("manifest.json");
        let digest = "b".repeat(64);
        let mut plugins = json!({"mail":{"installed_plugin_id":42,"checksum":digest}});
        for n in 0..256 {
            plugins[format!("other-{n}")] = json!({
                "installed_plugin_id":100+n,"checksum":digest,
                "store_path":format!("store/plugins/other-{n}"),
            });
        }
        write_plugin_manifest_atomic(&path, &json!({"plugins":plugins})).unwrap();
        let cache = ManifestSnapshotCache::default();
        let snapshot = cache.load(&path, false).unwrap();
        let shared = base.join("shared").join(&digest);
        let candidates = |snapshot: &ManagedCapabilitySnapshot, root: &Path| {
            snapshot
                .plugin_candidates(root, &base.join("codex/plugins"), None)
                .map(|entry| entry["installed_plugin_id"].as_u64().unwrap())
                .collect::<Vec<_>>()
        };
        assert!(snapshot.installed_plugin(42).unwrap().is_some());
        assert!(snapshot.locations.get().is_none());
        assert_eq!(candidates(&snapshot, &shared), vec![42]);
        assert_eq!(
            candidates(&snapshot, &base.join("store/plugins/other-7")),
            vec![107]
        );
        let next = json!({"plugins":{"replacement":{"installed_plugin_id":43,"checksum":digest}}});
        write_plugin_manifest_atomic(&path, &next).unwrap();
        let replacement = cache.load(&path, false).unwrap();
        assert_eq!(candidates(&replacement, &shared), vec![43]);
        assert_eq!(candidates(&snapshot, &shared), vec![42]);
    }

    #[test]
    fn snapshot_readers_share_an_unchanged_file_and_read_replacements_immediately() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("manifest-v2.json");
        let active = json!({"version":2,"plugins":{
            "demo@wework":{"enabled":true,"installed_plugin_id":17},
        }});
        write_plugin_manifest_atomic(&path, &active).unwrap();
        // Allow the existing stamp policy to distinguish subsequent writes on coarse Unix clocks.
        #[cfg(unix)]
        std::thread::sleep(std::time::Duration::from_secs(1));
        let can_cache = FileStamp::read(&open_snapshot(&path).unwrap())
            .unwrap()
            .is_some_and(|stamp| stamp.cacheable_at(SystemTime::now()));
        let cache = ManifestSnapshotCache::default();
        let original = std::thread::scope(|scope| {
            let first = scope.spawn(|| cache.load(&path, false).unwrap());
            let second = scope.spawn(|| cache.load(&path, false).unwrap());
            let first = first.join().unwrap();
            let second = second.join().unwrap();
            assert_eq!(first.manifest(), second.manifest());
            if can_cache {
                assert!(Arc::ptr_eq(&first, &second));
            }
            first
        });
        let revoked = json!({"version":2,"plugins":{"demo@wework":{"enabled":false}}});
        write_plugin_manifest_atomic(&path, &revoked).unwrap();
        let current = cache.load(&path, false).unwrap();
        assert_eq!(
            original.manifest()["plugins"]["demo@wework"]["enabled"],
            true
        );
        assert_eq!(
            current.manifest()["plugins"]["demo@wework"]["enabled"],
            false
        );
        let duplicate = json!({"version":2,"plugins":{
            "demo@wework":{"enabled":false,"installed_plugin_id":17},
            "other@wework":{"enabled":true,"installed_plugin_id":17},
        }});
        write_plugin_manifest_atomic(&path, &duplicate).unwrap();
        let ambiguous = cache.load(&path, false).unwrap();
        assert_eq!(
            original.installed_plugin(17).unwrap().unwrap()["enabled"],
            true
        );
        assert!(ambiguous.installed_plugin(17).is_err());
        assert!(ambiguous.installed_plugin(21).unwrap().is_none());
        fs::write(&path, b"{invalid").unwrap();
        assert!(cache.load(&path, false).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_rejects_linked_manifest_paths() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("manifest-v2.json");
        let target = temp.path().join("target.json");
        fs::write(&target, br#"{"version":2}"#).unwrap();
        let cache = ManifestSnapshotCache::default();
        std::os::unix::fs::symlink(&target, &path).unwrap();
        assert!(cache.load(&path, false).is_err());
        fs::remove_file(&path).unwrap();
        fs::hard_link(&target, &path).unwrap();
        assert!(cache.load(&path, false).is_err());
    }
}
