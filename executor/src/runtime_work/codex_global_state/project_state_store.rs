// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use fs2::FileExt;
use std::{
    env, fs,
    io::{self, Read},
    path::{Path, PathBuf},
    time::SystemTime,
};

use serde_json::{Map, Value};

use super::{
    migration::project_legacy_state, CODEX_GLOBAL_STATE_FILENAME, CODEX_GLOBAL_STATE_OPLOG_FILENAME,
};
use crate::runtime_work::store::{atomic_write_guarded, runtime_work_dir};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct StateVersion {
    modified: Option<SystemTime>,
    size: u64,
    #[cfg(unix)]
    inode: u64,
}

pub(super) type VersionedProjectState = (Map<String, Value>, StateVersion);

impl From<fs::Metadata> for StateVersion {
    fn from(metadata: fs::Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Self {
            modified: metadata.modified().ok(),
            size: metadata.len(),
            #[cfg(unix)]
            inode: metadata.ino(),
        }
    }
}

pub(super) fn version(path: &Path) -> Option<StateVersion> {
    fs::metadata(path).ok().map(StateVersion::from)
}

pub(super) fn path() -> PathBuf {
    runtime_work_dir().join("project-state.json")
}

pub(super) fn read(path: &Path) -> Result<VersionedProjectState, String> {
    read_or_import(path, || read_legacy(path))
}

pub(super) fn read_or_import(
    path: &Path,
    import: impl FnOnce() -> Result<Map<String, Value>, String>,
) -> Result<VersionedProjectState, String> {
    if let Some(payload) = read_payload(path, None)? {
        return Ok(payload);
    }
    let _lock = lock(path)?;
    if let Some(payload) = read_payload(path, None)? {
        return Ok(payload);
    }
    let payload = import()?;
    publish(path, &payload, || Some(()))?;
    let version = version(path).ok_or("Cannot identify the published project state")?;
    Ok((payload, version))
}

pub(super) fn update<T>(
    edit: impl FnOnce(&mut Map<String, Value>) -> Result<(T, bool), String>,
) -> Result<T, String> {
    let path = path();
    update_at(&path, None, || read_legacy(&path), edit)
}

pub(super) fn update_at<T>(
    path: &Path,
    expected: Option<&StateVersion>,
    import: impl FnOnce() -> Result<Map<String, Value>, String>,
    edit: impl FnOnce(&mut Map<String, Value>) -> Result<(T, bool), String>,
) -> Result<T, String> {
    let _lock = lock(path)?;
    let current = read_payload(path, expected)?;

    let importing = current.is_none();
    let mut payload = match current {
        Some((payload, _)) => payload,
        None => import()?,
    };
    let (result, changed) = edit(&mut payload)?;
    if importing || changed {
        publish(path, &payload, || Some(()))?;
    }
    Ok(result)
}

// Stage the snapshot without either lock. Only the atomic replacement needs
// both leases, always in task-index then project-writer order.
pub(super) fn update_guarded<G>(
    path: &Path,
    expected: &StateVersion,
    edit: impl FnOnce(&mut Map<String, Value>) -> Result<(), String>,
    guard: impl Fn() -> Option<G>,
) -> Result<(), String> {
    let (mut payload, _) = read_payload(path, Some(expected))?.ok_or("Missing sidebar state")?;
    edit(&mut payload)?;
    let writer = open_lock(path)?;
    publish(path, &payload, || loop {
        let binding = guard()?;
        match writer.try_lock_exclusive() {
            Ok(()) => {
                if version(path).as_ref() != Some(expected) {
                    return None;
                }
                return Some((writer, binding));
            }
            Err(error) if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => {
                // Never hold the global task index while waiting for another writer's fsync.
                drop(binding);
                writer.lock_exclusive().ok()?;
                if version(path).as_ref() != Some(expected) {
                    return None;
                }
                FileExt::unlock(&writer).ok()?;
            }
            Err(_) => return None,
        }
    })
}

fn lock(path: &Path) -> Result<fs::File, String> {
    let lock = open_lock(path)?;
    lock.lock_exclusive()
        .map_err(|error| format!("Cannot lock project state: {error}"))?;
    Ok(lock)
}

fn open_lock(path: &Path) -> Result<fs::File, String> {
    let parent = path.parent().ok_or("Project state directory is missing")?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Cannot create project state directory: {error}"))?;
    fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(parent.join("project-state.lock"))
        .map_err(|error| format!("Cannot open project state lock: {error}"))
}

fn read_legacy(path: &Path) -> Result<Map<String, Value>, String> {
    let codex_home = env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".codex")))
        .unwrap_or_else(|| PathBuf::from(".codex"));
    import_legacy(
        &codex_home.join(CODEX_GLOBAL_STATE_FILENAME),
        &path.with_file_name(CODEX_GLOBAL_STATE_OPLOG_FILENAME),
    )
}

pub(super) fn import_legacy(state: &Path, oplog: &Path) -> Result<Map<String, Value>, String> {
    let before = (version(state), version(oplog));
    let payload = read_payload(state, None)?
        .map(|(state, _)| state)
        .unwrap_or_default();
    let operations = read_text(oplog)?.unwrap_or_default();
    if before != (version(state), version(oplog)) {
        return Err("Legacy project state changed during import".to_owned());
    }
    project_legacy_state(payload, &operations)
}

fn read_payload(
    path: &Path,
    expected: Option<&StateVersion>,
) -> Result<Option<VersionedProjectState>, String> {
    let path_error =
        |error: io::Error| format!("Cannot read project state at {}: {error}", path.display());
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(path_error(error)),
    };
    let version = StateVersion::from(file.metadata().map_err(path_error)?);
    if expected.is_some_and(|previous| previous != &version) {
        return Err("Project state changed before writing".into());
    }
    let mut text = String::new();
    file.read_to_string(&mut text).map_err(path_error)?;
    let payload = serde_json::from_str(&text)
        .map_err(|_| format!("Invalid project state at {}", path.display()))?;
    Ok(Some((payload, version)))
}

fn read_text(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!(
            "Cannot read project state at {}: {error}",
            path.display()
        )),
    }
}

fn publish<G>(
    path: &Path,
    payload: &Map<String, Value>,
    guard: impl FnOnce() -> Option<G>,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(payload)
        .map_err(|error| format!("Cannot encode project state: {error}"))?;
    atomic_write_guarded(path, &bytes, guard)
        .map_err(|error| format!("Cannot publish project state: {error}"))
}
