// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Older selections allocated a random UUID on each downgrade. Only retire
//! duplicates of a still-referenced, content-addressed archive.
use super::*;
use crate::logging::log_executor_event;

struct Duplicate<'a> {
    path: &'a Path,
    peer: PathBuf,
    key: &'a str,
}

impl GlobalCapabilityStore {
    pub async fn compact_retained_plugin_cache(&self) {
        let store = self.clone();
        let candidates = tokio::task::spawn_blocking(move || store.legacy_archives()).await;
        let paths = match candidates {
            Ok(Ok(paths)) => paths,
            Ok(Err(error)) => return report(error),
            Err(error) => return report(error),
        };
        for batch in paths.chunks(8) {
            let batch = batch.to_vec();
            // Yield between batches and allow cancellation during desktop shutdown.
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            let store = self.clone();
            match tokio::task::spawn_blocking(move || store.compact_archives(&batch)).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => report(error),
                Err(error) => report(error),
            }
        }
    }

    fn legacy_archives(&self) -> Result<Vec<PathBuf>, CapabilitySyncError> {
        let snapshot = self.manifest.load_snapshot()?;
        Ok(snapshot["plugin_runtime_owners"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(path, owner)| {
                let path = Path::new(path);
                let (_, id) = path.file_name()?.to_str()?.rsplit_once('@')?;
                (uuid::Uuid::parse_str(id).ok()?.get_version_num() == 4
                    && self
                        .retained_peer(&snapshot, path, owner.as_str()?)
                        .is_some())
                .then(|| path.to_owned())
            })
            .collect())
    }

    fn retained_peer(&self, manifest: &Value, path: &Path, key: &str) -> Option<PathBuf> {
        let version = archived_version(path)?;
        let (name, market) = key.split_once('@')?;
        if ![name, market, version].into_iter().all(native_version) {
            return None;
        }
        let root = self
            .codex_plugins_dir
            .join(RETAINED_CACHE)
            .join(market)
            .join(name);
        if path.parent()? != root
            || manifest["plugin_runtime_owners"][path.to_str()?] != key
            || !manifest["plugin_runtime_relocated_owners"][path.to_str()?].is_null()
        {
            return None;
        }
        let mut peer = None;
        for entry in entries(manifest, key) {
            let Some(link) = entry["runtime"]["codex_link"].as_str().map(Path::new) else {
                continue;
            };
            if shared_packages::same_entry(link, path) {
                return None;
            }
            if link.parent() == Some(&root)
                && archived_version(link) == Some(version)
                && manifest["plugin_runtime_owners"][link.to_str()?] == key
            {
                peer = Some(link.to_owned());
            }
        }
        peer
    }

    fn compact_archives(&self, paths: &[PathBuf]) -> Result<(), CapabilitySyncError> {
        let snapshot = self.manifest.load_snapshot()?;

        let mut duplicates = Vec::new();
        for path in paths {
            let Some(key) =
                snapshot["plugin_runtime_owners"][path.to_string_lossy().as_ref()].as_str()
            else {
                continue;
            };
            let Some(peer) = self.retained_peer(&snapshot, path, key) else {
                continue;
            };
            if self.busy(key)? {
                continue;
            }
            self.ensure_runtime_path(path, false)?;
            self.ensure_runtime_path(&peer, false)?;
            if !path.is_dir() || !peer.is_dir() {
                continue;
            }

            duplicates.push(Duplicate { path, peer, key });
        }
        if !duplicates.is_empty() {
            self.retire_duplicates(&snapshot, duplicates)?;
        }
        Ok(())
    }

    fn busy(&self, key: &str) -> Result<bool, CapabilitySyncError> {
        Ok(
            journal_path(self, key).try_exists()?
                || self.recovery_journal_path(key).try_exists()?,
        )
    }

    fn retire_duplicates(
        &self,
        snapshot: &Value,
        duplicates: Vec<Duplicate<'_>>,
    ) -> Result<(), CapabilitySyncError> {
        let root = self.codex_plugins_dir.join(RETAINED_CACHE);
        self.ensure_runtime_path(&root, false)?;
        let mut staged = Vec::new();
        {
            let _activation = crate::services::capability_activation::maintenance_guard();
            let _publication = self.lock_shared_manifest()?;
            if self.manifest.load()? != *snapshot {
                return Ok(());
            }
            for duplicate in duplicates {
                self.ensure_runtime_path(duplicate.path, false)?;
                if self.busy(duplicate.key)? {
                    continue;
                }
                staged.push(Staged::move_into(&root, duplicate)?);
            }
        }

        // Both trees are writable. Verify the actual staged bytes and permissions
        // outside the publication lock, even if the directory timestamp is unchanged.
        let mut verified = Vec::new();
        let mut peers = BTreeMap::new();
        for item in staged {
            let peer = &item.original.peer;
            self.ensure_runtime_path(peer, false)?;
            if !peers.contains_key(peer) {
                peers.insert(peer.clone(), archive_fingerprint(peer)?);
            }
            let fingerprint = archive_fingerprint(&item.path())?;
            let path = item.original.path;
            if fingerprint == peers[peer]
                && *peer == content_path(path, archived_version(path).unwrap(), &fingerprint.0)?
            {
                verified.push(item);
            }
        }
        if verified.is_empty() {
            return Ok(());
        }
        let _activation = crate::services::capability_activation::maintenance_guard();
        let _publication = self.lock_shared_manifest()?;
        let mut current = self.manifest.load()?;
        if &current != snapshot {
            return Ok(());
        }
        let owners = ensure_object_field(&mut current, "plugin_runtime_owners");
        for item in &verified {
            let original = &item.original;
            self.ensure_runtime_path(&original.peer, false)?;
            if self.busy(original.key)? || !original.peer.is_dir() || original.path.try_exists()? {
                return Ok(());
            }
            owners.remove(original.path.to_str().unwrap());
        }
        self.manifest.save(current)?;
        for item in &mut verified {
            item.committed = true;
        }
        Ok(())
    }
}

struct Staged<'a> {
    original: Duplicate<'a>,
    directory: PathBuf,
    committed: bool,
}

impl<'a> Staged<'a> {
    fn move_into(root: &Path, original: Duplicate<'a>) -> io::Result<Self> {
        let directory = tempfile::tempdir_in(root)?;
        fs::rename(original.path, directory.path().join("archive"))?;
        Ok(Self {
            original,
            directory: directory.keep(),
            committed: false,
        })
    }

    fn path(&self) -> PathBuf {
        self.directory.join("archive")
    }
}

impl Drop for Staged<'_> {
    fn drop(&mut self) {
        let result = if self.committed {
            fs::remove_dir_all(&self.directory)
        } else if self.original.path.try_exists().unwrap_or(true) {
            Err(io::Error::other(format!(
                "Archive destination occupied, preserved at {:?}",
                self.directory
            )))
        } else {
            fs::rename(self.path(), self.original.path)
                .and_then(|_| fs::remove_dir(&self.directory))
        };
        if let Err(error) = result {
            report(error);
        }
    }
}

fn report(error: impl std::fmt::Display) {
    log_executor_event(
        "plugin archive maintenance deferred",
        &[("error", error.to_string())],
    );
}

#[cfg(test)]
mod tests {
    use super::super::super::tests::store;
    use super::*;

    #[test]
    fn only_unreferenced_identical_managed_archives_are_retired() {
        let temp = tempfile::tempdir().unwrap();
        let store = store(temp.path(), true);
        let root = store
            .codex_plugins_dir
            .join(RETAINED_CACHE)
            .join("wegent/demo");
        let duplicate = root.join(format!("2@{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&duplicate).unwrap();
        fs::write(duplicate.join("data"), "original").unwrap();
        let peer = content_path(&duplicate, "2", &tree_fingerprint(&duplicate).unwrap()).unwrap();
        copy_dir_atomic(&duplicate, &peer).unwrap();
        let mut manifest = store.manifest.load().unwrap();
        let key = "demo@wegent";
        manifest["plugins"][key] = json!({"previous":{"runtime":{"codex_link":peer}}});
        for path in [&duplicate, &peer] {
            manifest["plugin_runtime_owners"][path.to_str().unwrap()] = json!(key);
        }
        store.manifest.save(manifest.clone()).unwrap();
        assert_eq!(store.legacy_archives().unwrap(), vec![duplicate.clone()]);
        fs::write(duplicate.join("data"), "modified").unwrap();
        store
            .compact_archives(std::slice::from_ref(&duplicate))
            .unwrap();
        assert_eq!(fs::read(duplicate.join("data")).unwrap(), b"modified");
        fs::write(duplicate.join("data"), "original").unwrap();
        manifest["plugin_retained_sources"][key] = json!({"runtime":{"codex_link":duplicate}});
        store.manifest.save(manifest.clone()).unwrap();
        store
            .compact_archives(std::slice::from_ref(&duplicate))
            .unwrap();
        assert!(duplicate.exists());
        manifest["plugin_retained_sources"] = json!({});
        let other = root.join(format!("2@{}", uuid::Uuid::new_v4()));
        copy_dir_atomic(&duplicate, &other).unwrap();
        manifest["plugin_runtime_owners"][other.to_str().unwrap()] = json!(key);
        store.manifest.save(manifest).unwrap();
        store
            .compact_archives(&store.legacy_archives().unwrap())
            .unwrap();
        assert!(!duplicate.exists() && !other.exists());
        assert!(peer.is_dir());
        assert!(store.manifest.load().unwrap()["plugin_runtime_owners"]
            [duplicate.to_str().unwrap()]
        .is_null());
    }
}
