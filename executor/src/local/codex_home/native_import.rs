// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::BTreeSet,
    fs,
    path::{Component, Path, PathBuf},
};
use wegent_filesystem::atomic_file::copy_atomic_file;

struct ImportDestination {
    selected: PathBuf,
    canonical: PathBuf,
}

impl ImportDestination {
    fn new(root: &Path) -> Result<Self, String> {
        Ok(Self {
            selected: root.to_path_buf(),
            canonical: resolve_destination(root)?,
        })
    }

    fn validate_ancestors(&self, destination: &Path) -> Result<(), String> {
        let relative = destination.strip_prefix(&self.selected).map_err(|_| {
            format!(
                "Import destination is outside its root: {}",
                destination.display()
            )
        })?;
        let mut current = self.selected.clone();
        let mut components = relative.components().peekable();
        while let Some(component) = components.next() {
            let Component::Normal(name) = component else {
                return Err(format!(
                    "Invalid import destination: {}",
                    destination.display()
                ));
            };
            // The leaf is checked after allowing an existing alias to this exact source.
            if components.peek().is_none() {
                break;
            }
            current.push(name);
            match fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    return Err(format!(
                        "Cannot import through destination symlink {}",
                        current.display()
                    ));
                }
                Ok(_) => {
                    if !resolve_destination(&current)?.starts_with(&self.canonical) {
                        return Err(format!(
                            "Import destination is outside its root: {}",
                            current.display()
                        ));
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                Err(error) => {
                    return Err(format!("Failed to inspect {}: {error}", current.display()))
                }
            }
        }
        Ok(())
    }
}

pub(super) fn copy_entry(source: &Path, destination: &Path, root: &Path) -> Result<(), String> {
    if !import_entry_exists(source)? {
        return Ok(());
    }
    let root = ImportDestination::new(root)?;
    root.validate_ancestors(destination)?;
    copy_import_entry(source, destination, &root, &mut BTreeSet::new())
}

pub(super) fn import_entry_exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("Failed to inspect {}: {error}", path.display())),
    }
}

fn copy_import_entry(
    source: &Path,
    destination: &Path,
    root: &ImportDestination,
    ancestors: &mut BTreeSet<PathBuf>,
) -> Result<(), String> {
    let resolved = fs::canonicalize(source).map_err(|error| {
        format!(
            "Failed to resolve import source {}: {error}",
            source.display()
        )
    })?;
    let metadata = fs::metadata(&resolved)
        .map_err(|error| format!("Failed to inspect {}: {error}", source.display()))?;
    if !metadata.is_dir() && !metadata.is_file() {
        return Err(format!("Unsupported import source: {}", source.display()));
    }
    if fs::canonicalize(destination).ok().as_deref() == Some(resolved.as_path()) {
        return Ok(());
    }
    prepare_destination(source, &resolved, destination, root, metadata.is_dir())?;
    if metadata.is_file() {
        return copy_atomic_file(&resolved, destination, metadata.permissions()).map_err(|error| {
            format!(
                "Failed to copy {} to {}: {error}",
                source.display(),
                destination.display()
            )
        });
    }
    if !ancestors.insert(resolved.clone()) {
        return Err(format!(
            "Cyclic import directory link: {}",
            source.display()
        ));
    }
    let result = copy_import_directory(source, destination, root, ancestors);
    ancestors.remove(&resolved);
    result
}

fn prepare_destination(
    source: &Path,
    resolved: &Path,
    destination: &Path,
    root: &ImportDestination,
    is_directory: bool,
) -> Result<(), String> {
    if destination != root.selected && import_entry_exists(destination)? && destination.is_symlink()
    {
        return Err(format!(
            "Cannot import {} through destination symlink {}",
            source.display(),
            destination.display()
        ));
    }
    if is_directory && resolve_destination(destination)?.starts_with(resolved) {
        return Err(format!(
            "Cannot import {} into its source",
            source.display()
        ));
    }
    if let Some(parent) = destination.parent() {
        if destination != root.selected
            && !resolve_destination(parent)?.starts_with(&root.canonical)
        {
            return Err(format!(
                "Import destination is outside its root: {}",
                destination.display()
            ));
        }
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create {}: {error}", parent.display()))?;
    }
    Ok(())
}

fn resolve_destination(path: &Path) -> Result<PathBuf, String> {
    if path.as_os_str().is_empty() {
        return fs::canonicalize(".")
            .map_err(|error| format!("Failed to resolve current directory: {error}"));
    }
    match fs::canonicalize(path) {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !path.is_symlink() => {
            let Some(parent) = path.parent() else {
                return Err(format!("Invalid import destination: {}", path.display()));
            };
            let mut resolved = resolve_destination(parent)?;
            match path.components().next_back() {
                Some(Component::Normal(name)) => resolved.push(name),
                Some(Component::ParentDir) => {
                    resolved.pop();
                }
                Some(Component::CurDir) => (),
                _ => return Err(format!("Invalid import destination: {}", path.display())),
            }
            Ok(resolved)
        }
        Err(error) => Err(format!("Failed to resolve {}: {error}", path.display())),
    }
}

fn copy_import_directory(
    source: &Path,
    destination: &Path,
    root: &ImportDestination,
    ancestors: &mut BTreeSet<PathBuf>,
) -> Result<(), String> {
    fs::create_dir_all(destination)
        .map_err(|error| format!("Failed to create {}: {error}", destination.display()))?;
    for entry in fs::read_dir(source)
        .map_err(|error| format!("Failed to read {}: {error}", source.display()))?
    {
        let entry =
            entry.map_err(|error| format!("Failed to read {}: {error}", source.display()))?;
        copy_import_entry(
            &entry.path(),
            &destination.join(entry.file_name()),
            root,
            ancestors,
        )?;
    }
    Ok(())
}
