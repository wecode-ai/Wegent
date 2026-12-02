// SPDX-License-Identifier: Apache-2.0

use super::*;
use regex::bytes::Regex;
use std::sync::LazyLock;

// Links can contain a bare UUID, a prefixed runtime task ID, or a rollout path.
pub(crate) fn exclude_archive_references(candidates: &mut HashMap<String, String>, bytes: &[u8]) {
    static ID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}").unwrap());
    for found in ID.find_iter(bytes) {
        if let Ok(id) = std::str::from_utf8(found.as_bytes()) {
            candidates.remove(&id.to_ascii_lowercase());
        }
    }
}

impl RuntimeWorkStore {
    pub(crate) fn with_unreferenced_archive_ids<T>(
        &self,
        mut candidates: HashMap<String, String>,
        collect: impl FnOnce(&HashMap<String, String>) -> io::Result<T>,
    ) -> io::Result<T> {
        let poisoned = || io::Error::other("Runtime index lock is poisoned");
        let _write_guard = self.write_lock.lock().map_err(|_| poisoned())?;
        let index = self.index.lock().map_err(|_| poisoned())?;
        // The usual startup reader tolerates an unreadable file. Collection needs
        // positive evidence from both the on-disk index and unpublished live links.
        match fs::read(self.index_path()) {
            Ok(bytes) => {
                let _: PersistedRuntimeWorkIndex = serde_json::from_slice(&bytes)?;
                exclude_archive_references(&mut candidates, &bytes);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound && index.tasks.is_empty() => {}
            Err(e) => return Err(e),
        }
        exclude_archive_references(&mut candidates, &serde_json::to_vec(&*index)?);
        collect(&candidates)
    }
}
