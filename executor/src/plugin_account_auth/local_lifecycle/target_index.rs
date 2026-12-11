//! One manifest snapshot indexes routing candidates; target validation remains authoritative.
use super::*;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

#[derive(Clone, PartialEq)]
struct Signature {
    modified: SystemTime,
    length: u64,
    scope: Option<Value>,
    shared: PathBuf,
    codex: PathBuf,
    #[cfg(unix)]
    inode: u64,
}

struct Snapshot {
    signature: Signature,
    index: OnceLock<Arc<TargetIndex>>,
}

type Snapshots = Mutex<BTreeMap<PathBuf, Arc<Snapshot>>>;

fn cached(
    cache: &Snapshots,
    path: &Path,
    signature: Signature,
    build: impl FnOnce() -> Result<Option<TargetIndex>, AuthError>,
) -> Result<Option<Arc<TargetIndex>>, AuthError> {
    // Retain removed entries until after unlocking: dropping a large index is work too.
    let (snapshot, removed, evicted) = {
        let mut entries = cache
            .lock()
            .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        if let Some(entry) = entries
            .get(path)
            .filter(|entry| entry.signature == signature)
        {
            (entry.clone(), None, None)
        } else {
            let entry = Arc::new(Snapshot {
                signature,
                index: OnceLock::new(),
            });
            let evicted = (entries.len() >= 8 && !entries.contains_key(path))
                .then(|| entries.pop_first())
                .flatten();
            let removed = entries.insert(path.to_owned(), entry.clone());
            (entry, removed, evicted)
        }
    };
    drop((removed, evicted));
    if let Some(index) = snapshot.index.get() {
        return Ok(Some(index.clone()));
    }
    let Some(index) = build()? else {
        return Ok(None);
    };
    let index = Arc::new(index);
    let entries = cache
        .lock()
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    if !entries
        .get(path)
        .is_some_and(|current| Arc::ptr_eq(current, &snapshot))
    {
        return Ok(None);
    }
    // A replaced or evicted build cannot publish into a later generation, even
    // when the file's timestamp and size happen to be equal again.
    let result = snapshot.index.get_or_init(|| index.clone()).clone();
    drop(entries);
    Ok(Some(result))
}

pub(super) struct TargetIndex {
    entries: Vec<Value>,
    roots: BTreeMap<PathBuf, Option<usize>>,
    authors: BTreeMap<(String, String), Option<usize>>,
    local_roots: BTreeSet<PathBuf>,
    local_authors: BTreeSet<(String, String)>,
    ids: BTreeMap<u64, usize>,
    codex: PathBuf,
}

fn canonical_base(path: &Path) -> PathBuf {
    if let Ok(path) = path.canonicalize() {
        return path;
    }
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => canonical_base(parent).join(name),
        _ => path.to_owned(),
    }
}

fn insert<K: Ord>(map: &mut BTreeMap<K, Option<usize>>, key: K, position: usize) {
    map.entry(key)
        .and_modify(|previous| {
            if *previous != Some(position) {
                *previous = None;
            }
        })
        .or_insert(Some(position));
}

fn normalize_path(path: &Path, aliases: &[(&Path, &Path)]) -> PathBuf {
    aliases
        .iter()
        .find_map(|(recorded, canonical)| {
            path.strip_prefix(recorded)
                .ok()
                .map(|relative| canonical.join(relative))
        })
        .unwrap_or_else(|| path.to_owned())
}

impl TargetIndex {
    fn new(
        manifest: Value,
        capabilities: &Path,
        shared: &Path,
        codex: &Path,
        scope: Option<&Value>,
        aliases: &[(&Path, &Path)],
    ) -> Result<Self, AuthError> {
        let entries = manifest["plugins"]
            .as_object()
            .ok_or(AuthError("plugin_auth_invalid_package"))?;
        let mut index = Self {
            entries: Vec::with_capacity(entries.len()),
            roots: BTreeMap::new(),
            authors: BTreeMap::new(),
            local_roots: BTreeSet::new(),
            local_authors: BTreeSet::new(),
            ids: BTreeMap::new(),
            codex: codex.to_owned(),
        };
        for entry in entries.values() {
            let position = index.entries.len();
            index.entries.push(entry.clone());
            if let Some(id) = entry["installed_plugin_id"].as_u64() {
                *index.ids.entry(id).or_default() += 1;
            }
            let managed = entry["managed"] == true;
            let author = entry["materialization"] == "author_source";
            if author && super::super::author_source::require_scope(entry, scope).is_err() {
                continue;
            }
            if let Some(recorded) = entry["store_path"].as_str() {
                let path = normalize_path(&capabilities.join(recorded), aliases);
                let legacy = capabilities.join("store/plugins");
                if path != legacy && path.starts_with(&legacy) {
                    index.add_root(path, position, managed);
                }
            }
            if let Some(digest) = entry["checksum"].as_str().and_then(|checksum| {
                let digest = checksum.strip_prefix("sha256:").unwrap_or(checksum);
                (digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))
                    .then(|| digest.to_ascii_lowercase())
            }) {
                let expected = shared.join(digest);
                if managed
                    || entry["store_path"].as_str().is_some_and(|path| {
                        normalize_path(&capabilities.join(path), aliases) == expected
                    })
                {
                    index.add_root(expected, position, managed);
                }
            }
            if author && entry["enabled"] != true {
                continue;
            }
            let Some((market, name)) = entry["marketplace"].as_str().zip(entry["name"].as_str())
            else {
                continue;
            };
            if ![market, name]
                .iter()
                .all(|value| crate::local::plugin_cache::native_cache_segment(value))
            {
                continue;
            }
            if author {
                if managed {
                    insert(&mut index.authors, (market.into(), name.into()), position);
                } else {
                    index.local_authors.insert((market.into(), name.into()));
                }
                index.add_root(
                    capabilities
                        .join("bundled-marketplaces")
                        .join(market)
                        .join("plugins")
                        .join(name),
                    position,
                    managed,
                );
            }
            if let Some(version) = entry["version"].as_str().filter(|version| {
                let mut components = Path::new(version).components();
                matches!(components.next(), Some(std::path::Component::Normal(_)))
                    && components.next().is_none()
            }) {
                let runtime = codex.join("cache").join(market).join(name).join(version);
                if entry["runtime"]["codex_link"]
                    .as_str()
                    .is_some_and(|path| normalize_path(Path::new(path), aliases) == runtime)
                {
                    index.add_root(runtime, position, managed);
                }
            }
        }
        Ok(index)
    }

    fn add_root(&mut self, path: PathBuf, position: usize, managed: bool) {
        if managed {
            insert(&mut self.roots, path, position);
        } else {
            self.local_roots.insert(path);
        }
    }

    pub(super) fn target(&self, root: &Path) -> Result<Option<&Value>, AuthError> {
        if self.local_roots.contains(root) {
            return Ok(None);
        }
        let mut selected = self.roots.get(root).copied();
        if let Ok(relative) = root.strip_prefix(self.codex.join("cache")) {
            let parts: Vec<_> = relative.components().collect();
            if parts.len() == 3 {
                if let Some((market, name)) = parts[0]
                    .as_os_str()
                    .to_str()
                    .zip(parts[1].as_os_str().to_str())
                {
                    if self.local_authors.contains(&(market.into(), name.into())) {
                        return Ok(None);
                    }
                    if let Some(author) = self.authors.get(&(market.into(), name.into())) {
                        if selected.is_some_and(|current| current != *author) {
                            return Err(AuthError("plugin_auth_invalid_package"));
                        }
                        selected = Some(*author);
                    }
                }
            }
        }
        let Some(position) = selected else {
            return Ok(None);
        };
        let position = position.ok_or(AuthError("plugin_auth_invalid_package"))?;
        let entry = &self.entries[position];
        let id = entry["installed_plugin_id"]
            .as_u64()
            .filter(|id| *id > 0)
            .ok_or(AuthError("plugin_auth_invalid_package"))?;
        if self.ids.get(&id) != Some(&1) {
            return Err(AuthError("plugin_auth_invalid_package"));
        }
        Ok(Some(entry))
    }
}

pub(super) fn load(
    path: &Path,
    shared: &Path,
    codex: &Path,
    scope: Option<&Value>,
) -> Result<Arc<TargetIndex>, AuthError> {
    static CACHE: OnceLock<Snapshots> = OnceLock::new();
    for _ in 0..3 {
        let version = signature(path, shared, codex, scope)?;
        let expected = version.clone();
        let result = cached(CACHE.get_or_init(Default::default), path, version, || {
            let capabilities = canonical_base(
                path.parent()
                    .ok_or(AuthError("plugin_auth_invalid_package"))?,
            );
            let index = TargetIndex::new(
                read_json(path)?,
                &capabilities,
                &expected.shared,
                &expected.codex,
                scope,
                &[
                    (path.parent().unwrap(), &capabilities),
                    (shared, &expected.shared),
                    (codex, &expected.codex),
                ],
            )?;
            Ok((signature(path, shared, codex, scope)? == expected).then_some(index))
        })?;
        if let Some(index) = result {
            return Ok(index);
        }
    }
    Err(AuthError("plugin_auth_source_unavailable"))
}

fn signature(
    path: &Path,
    shared: &Path,
    codex: &Path,
    scope: Option<&Value>,
) -> Result<Signature, AuthError> {
    let metadata =
        fs::symlink_metadata(path).map_err(|_| AuthError("plugin_auth_invalid_package"))?;
    if !metadata.is_file() || metadata.len() > 8 * 1024 * 1024 {
        return Err(AuthError("plugin_auth_invalid_package"));
    }
    Ok(Signature {
        modified: metadata
            .modified()
            .map_err(|_| AuthError("plugin_auth_invalid_package"))?,
        length: metadata.len(),
        scope: scope.cloned(),
        shared: canonical_base(shared),
        codex: canonical_base(codex),
        #[cfg(unix)]
        inode: {
            use std::os::unix::fs::MetadataExt;
            metadata.ino()
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    fn version(revision: u64) -> Signature {
        Signature {
            modified: SystemTime::UNIX_EPOCH + Duration::from_secs(revision),
            length: revision,
            scope: None,
            shared: "/shared".into(),
            codex: "/codex".into(),
            #[cfg(unix)]
            inode: revision,
        }
    }

    fn index(revision: u64) -> TargetIndex {
        TargetIndex::new(
            json!({"plugins":{"fixture":{"version":revision}}}),
            Path::new("/capabilities"),
            Path::new("/shared"),
            Path::new("/codex"),
            None,
            &[],
        )
        .unwrap()
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cold_build_does_not_hold_the_cache_lock_or_the_async_worker() {
        let _guard = crate::plugin_account_auth::broker::test_lock().lock().await;
        let cache = Arc::new(Snapshots::default());
        let (started, ready) = tokio::sync::oneshot::channel();
        let (release, blocked) = mpsc::channel();
        let building = cache.clone();
        let first = tokio::spawn(crate::plugin_account_auth::authorization::blocking_target(
            PathBuf::from("first-manifest"),
            move || {
                cached(&building, Path::new("first"), version(1), || {
                    started.send(()).unwrap();
                    blocked.recv_timeout(Duration::from_secs(5)).unwrap();
                    Ok(Some(index(1)))
                })
            },
        ));
        ready.await.unwrap();
        let mut waiters = Vec::new();
        for _ in 0..4 {
            let cache = cache.clone();
            let (enqueued, queued) = tokio::sync::oneshot::channel();
            waiters.push(tokio::spawn(async move {
                enqueued.send(()).unwrap();
                crate::plugin_account_auth::authorization::blocking_target(
                    PathBuf::from("first-manifest"),
                    move || {
                        cached(&cache, Path::new("first"), version(1), || {
                            panic!("same-generation cold work must be coalesced")
                        })
                    },
                )
                .await
            }));
            queued.await.unwrap();
        }
        let second = tokio::time::timeout(
            Duration::from_secs(1),
            crate::plugin_account_auth::authorization::blocking(move || {
                cached(&cache, Path::new("second"), version(1), || {
                    Ok(Some(index(2)))
                })
            }),
        )
        .await;
        release.send(()).unwrap();
        assert!(first.await.unwrap().unwrap().is_some());
        for waiter in waiters {
            assert!(waiter.await.unwrap().unwrap().is_some());
        }
        assert_eq!(
            second
                .expect("another manifest must progress during cold I/O")
                .unwrap()
                .unwrap()
                .entries[0]["version"],
            2
        );
    }

    #[test]
    fn an_old_cold_build_cannot_replace_a_newer_or_evicted_snapshot() {
        for evict in [false, true] {
            let cache = Arc::new(Snapshots::default());
            let (started, ready) = mpsc::channel();
            let (release, blocked) = mpsc::channel();
            let old_cache = cache.clone();
            let old = std::thread::spawn(move || {
                cached(&old_cache, Path::new("original"), version(1), || {
                    started.send(()).unwrap();
                    blocked.recv_timeout(Duration::from_secs(5)).unwrap();
                    Ok(Some(index(1)))
                })
            });
            ready.recv_timeout(Duration::from_secs(1)).unwrap();
            if evict {
                for id in 0..8 {
                    cached(&cache, Path::new(&format!("z-{id}")), version(1), || {
                        Ok(Some(index(1)))
                    })
                    .unwrap();
                }
            }
            let current = if evict { 1 } else { 2 };
            let new = cached(&cache, Path::new("original"), version(current), || {
                Ok(Some(index(2)))
            })
            .unwrap()
            .unwrap();
            release.send(()).unwrap();
            assert!(old.join().unwrap().unwrap().is_none());
            let hit = cached(&cache, Path::new("original"), version(current), || {
                panic!("new snapshot must remain cached")
            })
            .unwrap()
            .unwrap();
            assert!(Arc::ptr_eq(&new, &hit));
            assert_eq!(hit.entries[0]["version"], 2);
        }
    }
}
