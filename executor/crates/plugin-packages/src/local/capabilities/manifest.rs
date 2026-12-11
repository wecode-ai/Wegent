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

pub struct ManagedCapabilitySnapshot {
    manifest: Arc<Value>,
    installed: HashMap<u64, Option<String>>,
}

impl ManagedCapabilitySnapshot {
    pub fn manifest(&self) -> &Value {
        &self.manifest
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

    fn new(manifest: Value) -> Self {
        let mut installed = HashMap::new();
        if let Some(plugins) = manifest["plugins"].as_object() {
            for (key, plugin) in plugins {
                if let Some(id) = plugin["installed_plugin_id"].as_u64().filter(|id| *id > 0) {
                    installed
                        .entry(id)
                        .and_modify(|key| *key = None)
                        .or_insert_with(|| Some(key.clone()));
                }
            }
        }
        Self {
            manifest: Arc::new(manifest),
            installed,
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
        let mut cached = self.0.lock().unwrap_or_else(|error| error.into_inner());
        let mut file = match open_snapshot(path) {
            Err(error) if migrate && error.kind() == io::ErrorKind::NotFound => {
                *cached = None;
                manifest_migration::initialize(path)?;
                open_snapshot(path)?
            }
            opened => opened?,
        };
        let observed_at = SystemTime::now();
        let stamp = FileStamp::read(&file)?;
        if let Some(snapshot) = cached.as_ref() {
            if snapshot.path == path && stamp.as_ref() == Some(&snapshot.stamp) {
                return Ok(Arc::clone(&snapshot.indexed));
            }
        }

        *cached = None;
        let indexed = read_snapshot(&mut file)?;
        if stamp != FileStamp::read(&file)? {
            return Err(snapshot_changed().into());
        }
        if let Some(stamp) = stamp {
            if FileStamp::read(&open_snapshot(path)?)?.as_ref() != Some(&stamp) {
                return Err(snapshot_changed().into());
            }
            if stamp.cacheable_at(observed_at) {
                *cached = Some(ManifestSnapshot {
                    path: path.to_owned(),
                    stamp,
                    indexed: Arc::clone(&indexed),
                });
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
) -> Result<Arc<ManagedCapabilitySnapshot>, CapabilitySyncError> {
    let mut bytes = Vec::new();
    file.take(MAX_SNAPSHOT_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
        return Err(CapabilitySyncError::invalid_payload(
            "Capability manifest exceeds the snapshot limit",
        ));
    }
    let manifest = serde_json::from_slice(&bytes)?;
    Ok(Arc::new(ManagedCapabilitySnapshot::new(manifest)))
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
        manifest_migration::prepare_save(&self.path, &mut value)?;
        normalize_manifest(&mut value);
        let revision = value
            .get("revision")
            .and_then(Value::as_i64)
            .unwrap_or_default()
            + 1;
        value["revision"] = json!(revision);
        write_plugin_manifest_atomic(&self.path, &value)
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
