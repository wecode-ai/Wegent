//! Bounded public routing hints; Backend remains the authentication authority.
use super::{directory, write, AuthError};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

const MAX_ROOTS: usize = 3;
static WRITER: Mutex<()> = Mutex::new(());

fn key(root: &Path) -> Result<String, AuthError> {
    let root = root
        .canonicalize()
        .map_err(|_| AuthError("plugin_auth_package_sync_required"))?;
    let root = root
        .to_str()
        .ok_or(AuthError("plugin_auth_invalid_package"))?;
    Ok(root_key(root, cfg!(windows)))
}

fn root_key(root: &str, windows: bool) -> String {
    let normalized;
    let root = if windows {
        normalized = if let Some(unc) = root.strip_prefix(r"\\?\UNC\") {
            format!("//{}", unc.replace('\\', "/"))
        } else {
            root.strip_prefix(r"\\?\")
                .unwrap_or(root)
                .replace('\\', "/")
        };
        normalized.as_str()
    } else {
        root
    };
    format!("{:x}", Sha256::digest(root.as_bytes()))
}

fn read(path: &Path) -> Result<Option<Value>, AuthError> {
    if path.parent().is_some_and(Path::is_symlink) {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && metadata.len() <= 4096 => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        _ => return Err(AuthError("plugin_auth_invalid_local_configuration")),
    };
    serde_json::from_slice(
        &fs::read(path).map_err(|_| AuthError("plugin_auth_source_unavailable"))?,
    )
    .map(Some)
    .map_err(|_| AuthError("plugin_auth_invalid_local_configuration"))
}

fn changed(path: &Path, value: &Value) -> Result<usize, AuthError> {
    if read(path)?.as_ref() == Some(value) {
        return Ok(0);
    }
    write(path, value)?;
    Ok(1)
}

fn root_path(directory: &Path, key: &str) -> PathBuf {
    directory.join("roots").join(format!("{key}.json"))
}

fn owner_path(directory: &Path, id: u64) -> PathBuf {
    directory.join("root-owners").join(format!("{id}.json"))
}

#[cfg(test)]
fn installed_id(home: &Path, scope: &Value, root: &Path) -> Result<u64, AuthError> {
    let key = key(root)?;
    let directory = directory(home, scope).join("bindings");
    let value = read(&root_path(&directory, &key))?
        .ok_or(AuthError("plugin_auth_package_sync_required"))?;
    let id = value["installed_plugin_id"]
        .as_u64()
        .filter(|id| *id > 0)
        .ok_or(AuthError("plugin_auth_invalid_package"))?;
    if value.as_object().map(|value| value.len()) != Some(1)
        || !owned(&directory, id)?.contains(&key)
    {
        return Err(AuthError("plugin_auth_invalid_package"));
    }
    Ok(id)
}

fn owned(directory: &Path, id: u64) -> Result<Vec<String>, AuthError> {
    let Some(value) = read(&owner_path(directory, id))? else {
        return Ok(Vec::new());
    };
    let values = value
        .as_array()
        .filter(|values| values.len() <= MAX_ROOTS)
        .ok_or(AuthError("plugin_auth_invalid_local_configuration"))?;
    values
        .iter()
        .map(|value| {
            value
                .as_str()
                .filter(|value| {
                    value.len() == 64
                        && value
                            .bytes()
                            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                })
                .map(str::to_owned)
                .ok_or(AuthError("plugin_auth_invalid_local_configuration"))
        })
        .collect()
}

fn remove(path: &Path) -> Result<(), AuthError> {
    if path.parent().is_some_and(Path::is_symlink) {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(AuthError("plugin_auth_source_unavailable")),
    }
}

pub(in crate::plugin_account_auth) fn project_root(
    home: &Path,
    scope: &Value,
    root: &Path,
    id: u64,
) -> Result<(), AuthError> {
    let key = key(root)?;
    let directory = directory(home, scope).join("bindings");
    let _guard = WRITER
        .lock()
        .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
    let mut roots = owned(&directory, id)?;
    if !roots.contains(&key) {
        if roots.len() == MAX_ROOTS {
            let old = root_path(&directory, &roots[0]);
            // Ambiguous roots need the full current inventory to resolve ownership.
            if read(&old)?.is_some_and(|value| value["installed_plugin_id"].as_u64() != Some(id)) {
                return Err(AuthError("plugin_auth_invalid_package"));
            }
            remove(&old)?;
            roots.remove(0);
        }
        roots.push(key.clone());
        changed(&owner_path(&directory, id), &json!(roots))?;
    }
    let path = root_path(&directory, &key);
    let value = json!({"installed_plugin_id":id});
    if read(&path)?
        .as_ref()
        .is_some_and(|existing| existing != &value)
    {
        changed(&path, &json!({"ambiguous":true}))?;
        return Err(AuthError("plugin_auth_invalid_package"));
    }
    changed(&path, &value)?;
    Ok(())
}

pub(in crate::plugin_account_auth) fn project_inventory(
    home: &Path,
    scope: Option<Value>,
    inventory: &HashMap<u64, Value>,
    current: Option<&dyn Fn() -> Result<(), AuthError>>,
) -> Result<Projection, AuthError> {
    let Some(scope) = scope else {
        return Ok(Projection::default());
    };
    let (mut roots, failed) = discover_roots(home, &scope, inventory);
    let directory = directory(home, &scope).join("bindings");
    for id in &failed {
        let _guard = WRITER
            .lock()
            .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        if let Some(current) = current {
            current()?;
        }
        roots.insert(*id, owned(&directory, *id)?);
    }
    reconcile_partial(&directory, &roots, &failed, current)?;
    let mut projection = Projection::from_roots(roots);
    projection.deferred = failed;
    Ok(projection)
}

fn discover_roots(
    home: &Path,
    scope: &Value,
    inventory: &HashMap<u64, Value>,
) -> (HashMap<u64, Vec<String>>, HashSet<u64>) {
    let mut author_runtime = None;
    let mut roots = HashMap::new();
    let mut failed = HashSet::new();
    for (id, entry) in inventory {
        let result: Result<Vec<String>, AuthError> = (|| {
            let mut keys =
                super::super::migration::projection_roots(home, entry, scope, &mut author_runtime)?
                    .iter()
                    .map(|root| key(root))
                    .collect::<Result<Vec<_>, _>>()?;
            keys.sort_unstable();
            keys.dedup();
            Ok(keys)
        })();
        match result {
            Ok(keys) => {
                roots.insert(*id, keys);
            }
            Err(error) => {
                failed.insert(*id);
                crate::logging::log_executor_event(
                    "plugin auth target projection deferred",
                    &[("code", error.0.to_owned())],
                );
            }
        }
    }
    (roots, failed)
}

#[derive(Default)]
pub(in crate::plugin_account_auth) struct Projection {
    owners: HashMap<u64, Vec<String>>,
    targets: HashMap<String, BTreeSet<u64>>,
    dirty_owners: BTreeSet<u64>,
    dirty_roots: BTreeSet<String>,
    deferred: HashSet<u64>,
}

impl Projection {
    pub(in crate::plugin_account_auth) fn is_complete(&self) -> bool {
        self.deferred.is_empty()
    }

    fn from_roots(owners: HashMap<u64, Vec<String>>) -> Self {
        let mut projection = Self {
            owners,
            ..Default::default()
        };
        for (id, keys) in &projection.owners {
            for key in keys {
                projection
                    .targets
                    .entry(key.clone())
                    .or_default()
                    .insert(*id);
            }
        }
        projection
    }

    pub(in crate::plugin_account_auth) fn apply(
        &mut self,
        home: &Path,
        scope: &Value,
        changes: &BTreeMap<u64, Option<Value>>,
        current: Option<&dyn Fn() -> Result<(), AuthError>>,
    ) -> Result<(), AuthError> {
        let entries = changes
            .iter()
            .filter_map(|(id, value)| {
                value
                    .as_ref()
                    .filter(|entry| entry["managed"] == true && entry["enabled"] == true)
                    .map(|entry| (*id, entry.clone()))
            })
            .collect();
        let (mut roots, failed) = discover_roots(home, scope, &entries);
        for id in changes.keys() {
            self.deferred.remove(id);
        }
        self.deferred.extend(failed.iter().copied());
        let directory = directory(home, scope).join("bindings");
        // Compute the entire next ownership before publishing any shared root.
        for id in changes.keys() {
            let disk_roots = {
                let _guard = WRITER
                    .lock()
                    .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
                if let Some(current) = current {
                    current()?;
                }
                owned(&directory, *id)?
            };
            self.dirty_roots.extend(disk_roots.iter().cloned());
            for old in self.owners.remove(id).unwrap_or_default() {
                if let Some(owners) = self.targets.get_mut(&old) {
                    owners.remove(id);
                    if owners.is_empty() {
                        self.targets.remove(&old);
                    }
                }
                self.dirty_roots.insert(old);
            }
            // Failed reads preserve the latest disk projection, including foreground writes.
            let next = if failed.contains(id) {
                disk_roots
            } else {
                roots.remove(id).unwrap_or_default()
            };
            for root in &next {
                self.targets.entry(root.clone()).or_default().insert(*id);
                self.dirty_roots.insert(root.clone());
            }
            self.owners.insert(*id, next);
            self.dirty_owners.insert(*id);
        }
        self.flush(&directory, &failed, current)
    }

    fn flush(
        &mut self,
        directory: &Path,
        failed: &HashSet<u64>,
        current: Option<&dyn Fn() -> Result<(), AuthError>>,
    ) -> Result<(), AuthError> {
        while let Some(id) = self.dirty_owners.first().copied() {
            let _guard = WRITER
                .lock()
                .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
            if let Some(current) = current {
                current()?;
            }
            let roots = &self.owners[&id];
            if failed.contains(&id) {
                self.dirty_owners.remove(&id);
                continue;
            } else if roots.is_empty() {
                remove(&owner_path(directory, id))?;
            } else {
                changed(&owner_path(directory, id), &json!(roots))?;
            }
            if roots.is_empty() {
                self.owners.remove(&id);
            }
            self.dirty_owners.remove(&id);
        }
        while let Some(root) = self.dirty_roots.first() {
            let _guard = WRITER
                .lock()
                .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
            if let Some(current) = current {
                current()?;
            }
            let path = root_path(directory, root);
            let existing = read(&path)?;
            let preserve = existing.as_ref().is_some_and(|value| {
                value["installed_plugin_id"]
                    .as_u64()
                    .is_some_and(|id| failed.contains(&id))
                    || !failed.is_empty() && value["ambiguous"] == true
            });
            match self.targets.get(root) {
                None if !preserve => {
                    remove(&path)?;
                }
                Some(ids) if ids.len() == 1 => {
                    let id = *ids.first().unwrap();
                    if !failed.contains(&id) {
                        let value = if preserve
                            && existing
                                .as_ref()
                                .is_some_and(|value| value["installed_plugin_id"] != id)
                        {
                            json!({"ambiguous":true})
                        } else {
                            json!({"installed_plugin_id":id})
                        };
                        changed(&path, &value)?;
                    }
                }
                Some(_) => {
                    changed(&path, &json!({"ambiguous":true}))?;
                }
                None => {}
            }
            self.dirty_roots.pop_first();
        }
        Ok(())
    }
}

/// Enumerate only the durable installation registry during inventory maintenance.
fn registered(directory: &Path) -> Result<Vec<u64>, AuthError> {
    let path = directory.join("root-owners");
    if path.is_symlink() {
        return Err(AuthError("plugin_auth_invalid_local_configuration"));
    }
    let entries = match fs::read_dir(path) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(AuthError("plugin_auth_source_unavailable")),
    };
    let mut ids = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(id) = name
            .strip_suffix(".json")
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|id| *id > 0)
        else {
            continue;
        };
        if name == format!("{id}.json") {
            ids.push(id);
        }
    }
    Ok(ids)
}

#[cfg(test)]
fn reconcile(
    directory: &Path,
    owners: &HashMap<u64, Vec<String>>,
    current: Option<&dyn Fn() -> Result<(), AuthError>>,
) -> Result<usize, AuthError> {
    reconcile_partial(directory, owners, &HashSet::new(), current)
}

fn reconcile_partial(
    directory: &Path,
    owners: &HashMap<u64, Vec<String>>,
    failed: &HashSet<u64>,
    current: Option<&dyn Fn() -> Result<(), AuthError>>,
) -> Result<usize, AuthError> {
    let mut targets = HashMap::<String, Option<u64>>::new();
    for (id, keys) in owners {
        if keys.len() > MAX_ROOTS {
            return Err(AuthError("plugin_auth_invalid_package"));
        }
        for key in keys {
            targets
                .entry(key.clone())
                .and_modify(|owner| {
                    if *owner != Some(*id) {
                        *owner = None;
                    }
                })
                .or_insert(Some(*id));
        }
    }
    let ids: HashSet<_> = registered(directory)?
        .into_iter()
        .chain(owners.keys().copied())
        .collect();
    let mut writes = 0;
    for id in ids {
        let _guard = WRITER
            .lock()
            .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        if let Some(current) = current {
            current()?;
        }
        if failed.contains(&id) {
            continue;
        }
        let next = owners.get(&id).map(Vec::as_slice).unwrap_or_default();
        for old in owned(directory, id)? {
            if !targets.contains_key(&old) {
                let existing = read(&root_path(directory, &old))?;
                if existing.as_ref().is_some_and(|value| {
                    value["installed_plugin_id"]
                        .as_u64()
                        .is_some_and(|id| failed.contains(&id))
                        || !failed.is_empty() && value["ambiguous"] == true
                }) {
                    continue;
                }
                remove(&root_path(directory, &old))?;
            }
        }
        if next.is_empty() {
            remove(&owner_path(directory, id))?;
        } else {
            writes += changed(&owner_path(directory, id), &json!(next))?;
        }
    }
    for (key, owner) in targets {
        let _guard = WRITER
            .lock()
            .map_err(|_| AuthError("plugin_auth_source_unavailable"))?;
        if let Some(current) = current {
            current()?;
        }
        if owner.is_some_and(|id| failed.contains(&id)) {
            continue;
        }
        let path = root_path(directory, &key);
        let existing = read(&path)?;
        let unresolved = !failed.is_empty()
            && existing.as_ref().is_some_and(|value| {
                value["ambiguous"] == true
                    || value["installed_plugin_id"]
                        .as_u64()
                        .is_some_and(|id| failed.contains(&id) && owner != Some(id))
            });
        let value = owner.filter(|_| !unresolved).map_or_else(
            || json!({"ambiguous":true}),
            |id| json!({"installed_plugin_id":id}),
        );
        writes += changed(&path, &value)?;
    }
    Ok(writes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_keys_share_fixed_windows_vectors_with_the_python_sdk() {
        for (plain, extended, expected) in [
            (
                r"C:\plugins\gitlab",
                r"\\?\C:\plugins\gitlab",
                "4a0cf20d9ae262d41f9dfc23dba44b4133d5a12172c32f3ace0e872aa15f2118",
            ),
            (
                r"\\server\share\gitlab",
                r"\\?\UNC\server\share\gitlab",
                "fc7c45379d0f6b1a3500cad720d9c8107b8b16740e05252590643881829ad8bf",
            ),
        ] {
            assert_eq!(root_key(plain, true), expected);
            assert_eq!(root_key(extended, true), expected);
        }
    }

    #[test]
    fn local_attempt_lookup_requires_the_same_owner_and_unambiguous_canonical_root() {
        let home = tempfile::tempdir().unwrap();
        let scope = json!({"user_id":1});
        let root = home.path().join("plugin");
        fs::create_dir_all(&root).unwrap();
        assert_eq!(
            installed_id(home.path(), &scope, &root),
            Err(AuthError("plugin_auth_package_sync_required"))
        );
        project_root(home.path(), &scope, &root, 42).unwrap();
        assert_eq!(installed_id(home.path(), &scope, &root), Ok(42));
        assert_eq!(
            installed_id(home.path(), &json!({"user_id":2}), &root),
            Err(AuthError("plugin_auth_package_sync_required"))
        );
        let directory = directory(home.path(), &scope).join("bindings");
        write(&owner_path(&directory, 42), &json!([])).unwrap();
        assert_eq!(
            installed_id(home.path(), &scope, &root),
            Err(AuthError("plugin_auth_invalid_package"))
        );
        project_root(home.path(), &scope, &root, 42).unwrap();
        assert_eq!(
            project_root(home.path(), &scope, &root, 43),
            Err(AuthError("plugin_auth_invalid_package"))
        );
        assert_eq!(
            installed_id(home.path(), &scope, &root),
            Err(AuthError("plugin_auth_invalid_package"))
        );
    }

    #[test]
    fn removing_one_owner_restores_a_shared_root_without_reading_unrelated_owners() {
        let home = tempfile::tempdir().unwrap();
        let scope = json!({"user_id":1});
        let directory = directory(home.path(), &scope).join("bindings");
        let shared = "a".repeat(64);
        let unrelated = "b".repeat(64);
        let owners = HashMap::from([
            (1, vec![shared.clone()]),
            (2, vec![shared.clone()]),
            (3, vec![unrelated]),
        ]);
        reconcile(&directory, &owners, None).unwrap();
        let mut projection = Projection::from_roots(owners);
        fs::write(owner_path(&directory, 3), "unreadable unrelated owner").unwrap();
        projection
            .apply(home.path(), &scope, &BTreeMap::from([(1, None)]), None)
            .unwrap();
        assert_eq!(
            read(&root_path(&directory, &shared)).unwrap(),
            Some(json!({"installed_plugin_id":2}))
        );
        assert!(!owner_path(&directory, 1).exists());
        assert_eq!(
            fs::read_to_string(owner_path(&directory, 3)).unwrap(),
            "unreadable unrelated owner"
        );
    }

    #[test]
    fn a_changed_batch_never_publishes_a_shared_root_as_uniquely_owned() {
        let home = tempfile::tempdir().unwrap();
        let scope = json!({"userId":7});
        let root = home
            .path()
            .join("workbench/shared/plugins")
            .join("a".repeat(64));
        fs::create_dir_all(&root).unwrap();
        let path = root_path(
            &directory(home.path(), &scope).join("bindings"),
            &key(&root).unwrap(),
        );
        let entry = json!({"managed":true,"enabled":true,"checksum":format!("sha256:{}", "a".repeat(64)),"store_path":root});
        let mut projection = Projection::default();
        let current = || {
            assert_ne!(read(&path)?, Some(json!({"installed_plugin_id":1})));
            assert_ne!(read(&path)?, Some(json!({"installed_plugin_id":2})));
            Ok(())
        };
        projection
            .apply(
                home.path(),
                &scope,
                &BTreeMap::from([(1, Some(entry.clone())), (2, Some(entry))]),
                Some(&current),
            )
            .unwrap();
        assert_eq!(read(&path).unwrap(), Some(json!({"ambiguous":true})));
    }

    #[test]
    fn stale_full_and_incremental_jobs_check_the_epoch_under_the_writer_before_mutation() {
        let home = tempfile::tempdir().unwrap();
        let scope = json!({"user_id":1});
        let directory = directory(home.path(), &scope).join("bindings");
        let root = "a".repeat(64);
        let owners = HashMap::from([(1, vec![root.clone()])]);
        reconcile(&directory, &owners, None).unwrap();
        let current = || {
            assert!(
                WRITER.try_lock().is_err(),
                "the epoch must be checked after acquiring the writer"
            );
            Err(AuthError("plugin_auth_execution_cancelled"))
        };
        let mut projection = Projection::from_roots(owners);
        assert_eq!(
            projection.apply(
                home.path(),
                &scope,
                &BTreeMap::from([(1, None)]),
                Some(&current)
            ),
            Err(AuthError("plugin_auth_execution_cancelled"))
        );
        assert_eq!(
            reconcile(&directory, &HashMap::new(), Some(&current)),
            Err(AuthError("plugin_auth_execution_cancelled"))
        );
        assert_eq!(
            read(&root_path(&directory, &root)).unwrap(),
            Some(json!({"installed_plugin_id":1}))
        );
        assert!(owner_path(&directory, 1).exists());
    }

    #[test]
    fn unreadable_author_configuration_preserves_existing_root_bindings() {
        let home = tempfile::tempdir().unwrap();
        let root = home
            .path()
            .join("workbench/shared/plugins")
            .join("b".repeat(64));
        fs::create_dir_all(&root).unwrap();
        let scope = json!({"backendUrl":"https://backend.example", "userId":42});
        project_root(home.path(), &scope, &root, 42).unwrap();
        fs::create_dir_all(home.path().join("codex")).unwrap();
        fs::write(home.path().join("codex/config.toml"), "[invalid").unwrap();
        let entry = json!({"installed_plugin_id":42,"managed":true,"enabled":true,
            "materialization":"author_source","account_scope":scope,"personal_source_owner":true,
            "marketplace":"wework-personal","name":"mail",
            "checksum":format!("sha256:{}", "b".repeat(64)),"store_path":root});
        let healthy = home
            .path()
            .join("workbench/shared/plugins")
            .join("a".repeat(64));
        fs::create_dir_all(&healthy).unwrap();
        let healthy_entry = json!({"installed_plugin_id":43,"managed":true,"enabled":true,
            "checksum":format!("sha256:{}", "a".repeat(64)),"store_path":healthy});
        let missing = home
            .path()
            .join("workbench/shared/plugins")
            .join("c".repeat(64));
        fs::create_dir_all(&missing).unwrap();
        let mut missing_entry = entry.clone();
        missing_entry["installed_plugin_id"] = json!(45);
        missing_entry["checksum"] = json!(format!("sha256:{}", "c".repeat(64)));
        missing_entry["store_path"] = json!(missing);
        let inventory = HashMap::from([
            (42, entry.clone()),
            (43, healthy_entry),
            (45, missing_entry),
        ]);
        let mut projection =
            project_inventory(home.path(), Some(scope.clone()), &inventory, None).unwrap();
        assert!(!projection.is_complete());
        assert_eq!(
            installed_id(home.path(), &scope, &missing),
            Err(AuthError("plugin_auth_package_sync_required"))
        );
        assert_eq!(installed_id(home.path(), &scope, &healthy), Ok(43));
        let directory = directory(home.path(), &scope).join("bindings");
        assert_eq!(
            read(&root_path(&directory, &key(&root).unwrap())).unwrap(),
            Some(json!({"installed_plugin_id":42}))
        );
        assert_eq!(owned(&directory, 42).unwrap().len(), 1);
        projection
            .apply(
                home.path(),
                &scope,
                &BTreeMap::from([(42, Some(entry.clone()))]),
                None,
            )
            .unwrap();
        assert_eq!(installed_id(home.path(), &scope, &root), Ok(42));
        let shared_entry = json!({"installed_plugin_id":44,"managed":true,"enabled":true,
            "checksum":format!("sha256:{}", "b".repeat(64)),"store_path":root});
        project_inventory(
            home.path(),
            Some(scope.clone()),
            &HashMap::from([(42, entry), (44, shared_entry)]),
            None,
        )
        .unwrap();
        assert_eq!(
            installed_id(home.path(), &scope, &root),
            Err(AuthError("plugin_auth_invalid_package"))
        );
        assert_eq!(owned(&directory, 42).unwrap().len(), 1);
        fs::write(home.path().join("codex/config.toml"), "[plugins]\n").unwrap();
        let repaired =
            project_inventory(home.path(), Some(scope.clone()), &inventory, None).unwrap();
        assert!(repaired.is_complete());
        assert_eq!(installed_id(home.path(), &scope, &missing), Ok(45));
    }

    #[test]
    fn ambiguity_is_rejected_until_current_inventory_has_one_owner() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("plugin");
        fs::create_dir_all(&root).unwrap();
        let scope = json!({"user":1});
        project_root(home.path(), &scope, &root, 1).unwrap();
        assert!(project_root(home.path(), &scope, &root, 2).is_err());
        assert!(project_root(home.path(), &scope, &root, 1).is_err());
        let directory = directory(home.path(), &scope).join("bindings");
        let key = key(&root).unwrap();
        assert_eq!(
            read(&root_path(&directory, &key)).unwrap(),
            Some(json!({"ambiguous":true}))
        );
        reconcile(&directory, &HashMap::from([(2, vec![key.clone()])]), None).unwrap();
        assert_eq!(
            read(&root_path(&directory, &key)).unwrap(),
            Some(json!({"installed_plugin_id":2}))
        );
    }

    #[test]
    fn versions_and_removed_installations_are_cleaned_without_rewriting_unchanged_roots() {
        for count in [1, 16, 64] {
            let home = tempfile::tempdir().unwrap();
            let owners: HashMap<_, _> = (1..=count)
                .map(|id| (id, vec![format!("{id:064x}")]))
                .collect();
            assert_eq!(
                reconcile(home.path(), &owners, None).unwrap(),
                count as usize * 2
            );
            fs::write(
                home.path().join("root-owners/.tmp-crashed-writer"),
                "incomplete",
            )
            .unwrap();
            assert_eq!(reconcile(home.path(), &owners, None).unwrap(), 0);
            let old = owners[&1][0].clone();
            let mut next = owners;
            next.insert(1, vec!["e".repeat(64)]);
            assert_eq!(reconcile(home.path(), &next, None).unwrap(), 2);
            assert!(!root_path(home.path(), &old).exists());
            reconcile(home.path(), &HashMap::new(), None).unwrap();
            assert_eq!(fs::read_dir(home.path().join("roots")).unwrap().count(), 0);
            assert!(registered(home.path()).unwrap().is_empty());
        }
    }
}
