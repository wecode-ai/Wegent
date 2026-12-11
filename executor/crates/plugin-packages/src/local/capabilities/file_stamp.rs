// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{fs::File, io};

#[cfg(windows)]
#[path = "activation_revision/file_digests/windows.rs"]
mod windows;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct FileStamp {
    identity: [u64; 3],
    length: u64,
    modified: [i64; 2],
    changed: [i64; 2],
}

impl FileStamp {
    #[cfg(unix)]
    pub(super) fn cacheable_at(&self, observed_at: std::time::SystemTime) -> bool {
        use std::time::{Duration, UNIX_EPOCH};

        // A nonzero nanosecond field can still come from a coarse kernel
        // clock. A later write in that same tick may leave ctime unchanged.
        // Only cache files whose recorded change precedes this read by at
        // least a full second, so a write after the read leaves that tick.
        let Ok(seconds) = u64::try_from(self.changed[0]) else {
            return false;
        };
        let changed = UNIX_EPOCH.checked_add(Duration::new(seconds, self.changed[1] as u32));
        changed
            .and_then(|changed| observed_at.duration_since(changed).ok())
            .is_some_and(|elapsed| elapsed >= Duration::from_secs(1))
    }

    #[cfg(not(unix))]
    pub(super) fn cacheable_at(&self, _observed_at: std::time::SystemTime) -> bool {
        true
    }

    #[cfg(unix)]
    pub(super) fn read(file: &File) -> io::Result<Option<Self>> {
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata()?;
        // Second-resolution timestamps cannot fence same-length edits within a second.
        if metadata.ctime_nsec() == 0 {
            return Ok(None);
        }
        Ok(Some(Self {
            identity: [metadata.dev(), metadata.ino(), 0],
            length: metadata.len(),
            modified: [metadata.mtime(), metadata.mtime_nsec()],
            changed: [metadata.ctime(), metadata.ctime_nsec()],
        }))
    }

    #[cfg(windows)]
    pub(super) fn read(file: &File) -> io::Result<Option<Self>> {
        windows::stamp(file)
    }

    #[cfg(not(any(unix, windows)))]
    fn read(_file: &File) -> io::Result<Option<Self>> {
        Ok(None)
    }
}
