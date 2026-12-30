// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{cell::OnceCell, collections::HashMap, fs, path::Path, sync::Arc, time::SystemTime};

use super::{normalized_path_key, ManagedWorktree, WorktreeManager};
use crate::runtime_work::util::{git_workspace_root, normalize_workspace_path};

type Records = Arc<HashMap<String, ManagedWorktree>>;

pub(super) struct PathIndex {
    signature: RegistryVersion,
    records: Records,
}

// Registry files are atomically replaced. Equal size and mtime alone do not
// distinguish consecutive writes, particularly on coarse-grained filesystems.
#[derive(PartialEq)]
struct RegistryVersion {
    modified: SystemTime,
    size: u64,
    #[cfg(unix)]
    identity: (u64, u64),
    #[cfg(not(unix))]
    created: Option<SystemTime>,
}

fn registry_version(path: &Path) -> Option<RegistryVersion> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    let metadata = fs::metadata(path).ok()?;
    Some(RegistryVersion {
        modified: metadata.modified().ok()?,
        size: metadata.len(),
        #[cfg(unix)]
        identity: (metadata.dev(), metadata.ino()),
        #[cfg(not(unix))]
        created: metadata.created().ok(),
    })
}

impl WorktreeManager {
    // Share one read-only snapshot across manager clones. Local saves invalidate
    // it immediately. Check the on-disk signature for other registry writers.
    pub(super) fn path_records(&self) -> Records {
        let mut cached = self.path_index.lock().unwrap_or_else(|e| e.into_inner());
        let Some(signature) = registry_version(&self.state_path) else {
            *cached = None;
            return Arc::default();
        };
        if let Some(index) = cached.as_ref().filter(|index| index.signature == signature) {
            return Arc::clone(&index.records);
        }
        let Some(state) = self.read_state() else {
            *cached = None;
            return Arc::default();
        };
        let records = Arc::new(state.records);
        *cached = Some(PathIndex {
            signature,
            records: Arc::clone(&records),
        });
        records
    }

    pub(in crate::runtime_work) fn source_path_resolver(&self) -> impl Fn(&str) -> Option<String> {
        let records = self.path_records();
        move |path| {
            records
                .get(&normalized_path_key(Path::new(path)))?
                .source_path
                .clone()
        }
    }

    pub(in crate::runtime_work) fn archive_root_resolver(
        &self,
    ) -> impl Fn(&str) -> Option<String> + '_ {
        // Pin one snapshot per list, and only if a checkout has disappeared.
        let records = OnceCell::new();
        move |path| {
            if Path::new(path).is_dir() {
                return None;
            }
            let normalized = normalize_workspace_path(path);
            let workspace = Path::new(&normalized);
            let record = records
                .get_or_init(|| self.path_records())
                .get(&normalized_path_key(workspace))?;
            match record.git_common_dir.as_deref() {
                Some(common) => Some(
                    git_workspace_root(workspace, Path::new(common))
                        .to_string_lossy()
                        .into_owned(),
                ),
                None => record.source_path.clone(),
            }
        }
    }
}
