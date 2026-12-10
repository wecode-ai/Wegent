//! One manifest snapshot indexes routing candidates; target validation remains authoritative.
use super::*;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

#[derive(PartialEq)]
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
    index: Arc<TargetIndex>,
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
    static CACHE: OnceLock<Mutex<BTreeMap<PathBuf, Snapshot>>> = OnceLock::new();
    let metadata =
        fs::symlink_metadata(path).map_err(|_| AuthError("plugin_auth_invalid_package"))?;
    if !metadata.is_file() || metadata.len() > 8 * 1024 * 1024 {
        return Err(AuthError("plugin_auth_invalid_package"));
    }
    let signature = Signature {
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
    };
    let mut cache = CACHE
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    if let Some(snapshot) = cache
        .get(path)
        .filter(|snapshot| snapshot.signature == signature)
    {
        return Ok(snapshot.index.clone());
    }
    let capabilities = canonical_base(
        path.parent()
            .ok_or(AuthError("plugin_auth_invalid_package"))?,
    );
    let index = Arc::new(TargetIndex::new(
        read_json(path)?,
        &capabilities,
        &signature.shared,
        &signature.codex,
        scope,
        &[
            (path.parent().unwrap(), &capabilities),
            (shared, &signature.shared),
            (codex, &signature.codex),
        ],
    )?);
    if cache.len() >= 8 && !cache.contains_key(path) {
        cache.pop_first();
    }
    cache.insert(
        path.to_owned(),
        Snapshot {
            signature,
            index: index.clone(),
        },
    );
    Ok(index)
}
