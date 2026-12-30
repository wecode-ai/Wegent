// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{HashMap, HashSet},
    env, fs,
    fs::OpenOptions,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, Weak,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use crate::{
    config::device::worktree_persistent_storage_verified,
    path_compat::strip_windows_verbatim_prefix,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{
    response::RuntimeTaskLink,
    store::{atomic_write_file, last_worktree_unlink, runtime_work_dir, RuntimeWorkStore},
};

mod cleanup;
mod diagnostics;
mod paths;
mod snapshot_retention;
use diagnostics::measure_stage;

#[cfg(test)]
#[path = "worktrees/git_lifetime_tests.rs"]
mod git_lifetime_tests;
#[cfg(test)]
mod persistence_tests;

const STATE_VERSION: u64 = 5;
const DEFAULT_KEEP_COUNT: usize = 15;
const AUTO_PRUNE_BATCH_SIZE: usize = 1;
const AUTO_PRUNE_SNAPSHOT_BATCH_SIZE: usize = 16;
const AUTO_PRUNE_RECENT_UPDATE_MS: i64 = 5 * 60 * 1_000;
const SNAPSHOT_REF_PREFIX: &str = "refs/wegent/worktree-snapshots/";
const RETIRED_CHECKOUT_PREFIX: &str = ".wegent-retired-";
pub(crate) const RUNTIME_WORKTREES_VERSION: u64 = 1;
static WORKTREE_WRITE_PROBE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

const STATE_ACTIVE: &str = "active";
const STATE_DELETED: &str = "deleted";
const STATE_FAILED: &str = "failed";
const STATE_MISSING: &str = "missing";
const STATE_PREPARING: &str = "preparing";
const STATE_RESTORABLE: &str = "restorable";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorktreeCapabilities {
    pub version: u64,
    pub managed: bool,
    pub deferred_prepare: bool,
    pub snapshots: bool,
    pub restore: bool,
    pub preflight: bool,
    pub reconcile: bool,
    pub persistent_storage_verified: bool,
}

impl Default for WorktreeCapabilities {
    fn default() -> Self {
        Self {
            version: RUNTIME_WORKTREES_VERSION,
            managed: true,
            deferred_prepare: true,
            snapshots: true,
            restore: true,
            preflight: true,
            reconcile: true,
            persistent_storage_verified: true,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorktreePreflight {
    pub supported: bool,
    pub source_path: String,
    pub source_exists: bool,
    pub source_directory: bool,
    pub git_repository: bool,
    pub git_common_dir_valid: bool,
    pub git_common_dir_writable: bool,
    pub repo_root: Option<String>,
    pub git_common_dir: Option<String>,
    pub repo_root_fingerprint: Option<String>,
    pub git_ref: Option<String>,
    pub ref_valid: Option<bool>,
    pub writable: bool,
    pub resolved_worktree_root: String,
    pub error_code: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct WorktreePlan {
    pub source_path: PathBuf,
    pub relative_subpath: PathBuf,
    pub path: PathBuf,
    pub repo_root_fingerprint: String,
    pub target_commit: String,
}

#[derive(Clone, Debug)]
pub(crate) struct PreparedWorktree {
    pub record: ManagedWorktree,
    pub created_fresh: bool,
}

pub(crate) struct PlannedWorktreePrepareSpec<'a> {
    pub source_path: &'a Path,
    pub git_ref: Option<&'a str>,
    pub permanent: bool,
    pub planned_path: &'a Path,
    pub repo_root_fingerprint: &'a str,
}

pub(crate) struct BatchPrepareFailure {
    pub error: String,
    pub created_fresh_paths: Vec<PathBuf>,
    pub failed_target_path: Option<PathBuf>,
}

impl BatchPrepareFailure {
    fn before_mutation(error: String) -> Self {
        Self {
            error,
            created_fresh_paths: Vec::new(),
            failed_target_path: None,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct WorktreeReconciliation {
    pub record: ManagedWorktree,
    pub interrupted_preparation: bool,
}

#[derive(Clone, Debug)]
struct RepositoryInfo {
    source_path: PathBuf,
    repo_root: PathBuf,
    git_common_dir: PathBuf,
    repo_root_fingerprint: String,
}

#[derive(Default)]
pub(crate) struct WorktreePruneBatch {
    pub removed: Vec<ManagedWorktree>,
    pub errors: Vec<String>,
    pub next_snapshot_expiration: Option<std::time::Duration>,
}

struct WorktreePruneCandidate {
    record: ManagedWorktree,
    target: WorktreePruneTarget,
}

#[derive(PartialEq, Eq)]
enum WorktreePruneTarget {
    ArchivedWorktree,
    OrphanedWorktree,
    ExpiredSnapshot,
    RetiredCheckout,
}

#[derive(Default)]
struct WorktreePrunePlan {
    candidates: Vec<WorktreePruneCandidate>,
    next_snapshot_expiration: Option<std::time::Duration>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct WorktreeSnapshotSource {
    pub git_common_dir: PathBuf,
    pub reference: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct WorktreeSettings {
    pub worktree_root: String,
    pub resolved_worktree_root: String,
    pub auto_cleanup_enabled: bool,
    pub keep_count: usize,
}

impl Default for WorktreeSettings {
    fn default() -> Self {
        Self {
            worktree_root: String::new(),
            resolved_worktree_root: default_worktree_root().display().to_string(),
            auto_cleanup_enabled: true,
            keep_count: DEFAULT_KEEP_COUNT,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct WorktreeSettingsPatch {
    pub worktree_root: Option<String>,
    pub auto_cleanup_enabled: Option<bool>,
    pub keep_count: Option<usize>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct ManagedWorktree {
    pub worktree_id: String,
    pub device_id: String,
    pub path: String,
    pub repository_name: String,
    pub source_path: Option<String>,
    pub permanent: bool,
    pub preparation_owned_path: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub snapshot_ref: Option<String>,
    pub snapshot_commit: Option<String>,
    pub snapshot_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_snapshot: Option<Snapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retired_checkout: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot_orphaned_since: Option<i64>,
    pub git_common_dir: Option<String>,
    pub state: String,
    pub last_error: Option<String>,
}

impl Default for ManagedWorktree {
    fn default() -> Self {
        let now = now_ms();
        Self {
            worktree_id: String::new(),
            device_id: String::new(),
            path: String::new(),
            repository_name: String::new(),
            source_path: None,
            permanent: false,
            preparation_owned_path: false,
            created_at: now,
            updated_at: now,
            snapshot_ref: None,
            snapshot_commit: None,
            snapshot_at: None,
            pending_snapshot: None,
            retired_checkout: None,
            snapshot_orphaned_since: None,
            git_common_dir: None,
            state: STATE_ACTIVE.to_owned(),
            last_error: None,
        }
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct WorktreeState {
    version: u64,
    settings: WorktreeSettings,
    known_roots: Vec<String>,
    records: HashMap<String, ManagedWorktree>,
    #[serde(skip)]
    target_identity_index: HashMap<String, String>,
}

impl WorktreeState {
    fn rebuild_target_identity_index(&mut self) {
        self.target_identity_index = self
            .records
            .iter()
            .map(|(key, record)| (target_identity_key(Path::new(&record.path)), key.clone()))
            .collect();
    }

    fn record_by_target_identity(&self, identity_key: &str) -> Option<&ManagedWorktree> {
        self.target_identity_index
            .get(identity_key)
            .and_then(|record_key| self.records.get(record_key))
    }
}

#[derive(Clone)]
pub(crate) struct WorktreeManager {
    state_path: PathBuf,
    path_index: Arc<Mutex<Option<paths::PathIndex>>>,
    device_id: String,
    persistent_storage_verified: bool,
    mutation_lock: Arc<Mutex<()>>,
    worktree_locks: Arc<Mutex<HashMap<String, Weak<Mutex<()>>>>>,
}

impl WorktreeManager {
    pub fn snapshot_source_for(&self, workspace_path: &Path) -> Option<WorktreeSnapshotSource> {
        let record = self
            .load()
            .records
            .get(&normalized_path_key(workspace_path))?
            .clone();
        Some(WorktreeSnapshotSource {
            git_common_dir: PathBuf::from(record.git_common_dir?),
            reference: record.snapshot_ref?,
        })
    }

    pub fn from_env(device_id: &str) -> Self {
        Self::new_for_device_with_storage(
            runtime_work_dir().join("worktrees.json"),
            device_id,
            worktree_persistent_storage_verified(),
        )
    }

    #[cfg(test)]
    pub(crate) fn new(state_path: PathBuf) -> Self {
        let device_id = env::var("DEVICE_ID").unwrap_or_else(|_| "local-device".to_owned());
        Self::new_for_device(state_path, &device_id)
    }

    #[cfg(test)]
    pub(crate) fn new_for_device(state_path: PathBuf, device_id: &str) -> Self {
        Self::new_for_device_with_storage(state_path, device_id, true)
    }

    #[cfg_attr(test, allow(dead_code))]
    pub(crate) fn new_for_device_with_storage(
        state_path: PathBuf,
        device_id: &str,
        persistent_storage_verified: bool,
    ) -> Self {
        Self {
            state_path,
            path_index: Arc::default(),
            device_id: normalize_device_id(device_id),
            persistent_storage_verified,
            mutation_lock: Arc::new(Mutex::new(())),
            worktree_locks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn worktree_lock(&self, path: &Path) -> Result<Arc<Mutex<()>>, String> {
        let key = target_identity_key(path);
        let mut locks = self
            .worktree_locks
            .lock()
            .map_err(|_| "Worktree operation locks are unavailable".to_owned())?;
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
            return Ok(lock);
        }
        let lock = Arc::new(Mutex::new(()));
        locks.insert(key, Arc::downgrade(&lock));
        Ok(lock)
    }

    pub fn settings(&self) -> WorktreeSettings {
        self.load().settings
    }

    pub fn capabilities(&self) -> WorktreeCapabilities {
        WorktreeCapabilities {
            persistent_storage_verified: self.persistent_storage_verified,
            ..WorktreeCapabilities::default()
        }
    }

    pub fn capabilities_from_env() -> WorktreeCapabilities {
        WorktreeCapabilities {
            persistent_storage_verified: worktree_persistent_storage_verified(),
            ..WorktreeCapabilities::default()
        }
    }

    pub fn preflight(&self, source_path: &Path, git_ref: Option<&str>) -> WorktreePreflight {
        let state = self.load();
        if !self.persistent_storage_verified {
            return persistent_storage_unverified_preflight(
                source_path,
                git_ref,
                Path::new(&state.settings.resolved_worktree_root),
            );
        }
        worktree_preflight(
            source_path,
            git_ref,
            Path::new(&state.settings.resolved_worktree_root),
        )
    }

    pub fn list_branches(&self, source_path: &Path) -> Result<Vec<String>, String> {
        let output = git_output(
            source_path,
            &crate::local::command::GIT_BRANCH_LIST_ARGV[1..],
            None,
        )?;
        Ok(output
            .lines()
            .map(str::trim)
            .filter(|branch| !branch.is_empty())
            .map(str::to_owned)
            .collect())
    }

    pub fn current_branch(&self, source_path: &Path) -> Result<Option<String>, String> {
        let output = git_workspace_command(
            source_path,
            &crate::local::command::GIT_CURRENT_BRANCH_ARGV[1..],
            None,
        )
        .output()
        .map_err(|error| error.to_string())?;
        if output.status.code() == Some(1) {
            return Ok(None);
        }
        command_result(output).map(|branch| {
            if branch.is_empty() {
                None
            } else {
                Some(branch)
            }
        })
    }

    pub fn plan(
        &self,
        source_path: &Path,
        worktree_id: &str,
        git_ref: Option<&str>,
    ) -> Result<WorktreePlan, String> {
        let mut used_dir_names = HashSet::new();
        self.plan_with_used_names(source_path, worktree_id, git_ref, &mut used_dir_names)
    }

    pub fn begin_plan_session(&self, worktree_id: &str) -> Result<WorktreePlanSession, String> {
        self.ensure_persistent_storage_verified()?;
        validate_worktree_id(worktree_id)?;
        let state = measure_stage(worktree_id, "plan_lock", || {
            let _guard = self
                .mutation_lock
                .lock()
                .map_err(|_| "Worktree mutation lock is unavailable".to_owned())?;
            Ok::<WorktreeState, String>(self.load())
        })?;
        let root = PathBuf::from(&state.settings.resolved_worktree_root);
        let root_writable = probe_directory_writable(&root)
            .map_err(|error| WorktreeValidationFailure::new("worktree_root_unwritable", error));
        Ok(WorktreePlanSession {
            worktree_id: worktree_id.to_owned(),
            state,
            root,
            root_writable,
        })
    }

    pub fn plan_with_used_names(
        &self,
        source_path: &Path,
        worktree_id: &str,
        git_ref: Option<&str>,
        used_dir_names: &mut HashSet<String>,
    ) -> Result<WorktreePlan, String> {
        self.begin_plan_session(worktree_id)?.plan_with_used_names(
            source_path,
            git_ref,
            used_dir_names,
        )
    }

    pub fn is_managed_path(&self, path: &Path) -> bool {
        ensure_managed_path(path, &self.load().known_roots).is_ok()
    }

    pub fn is_managed_path_or_descendant(&self, path: &Path) -> bool {
        ensure_managed_path_or_descendant(path, &self.load().known_roots).is_ok()
    }

    pub fn filter_managed_paths(&self, paths: &[String]) -> Vec<PathBuf> {
        if paths.is_empty() {
            return Vec::new();
        }
        let known_roots = self.load().known_roots;
        paths
            .iter()
            .filter_map(|path| {
                let trimmed = path.trim();
                if trimmed.is_empty() {
                    return None;
                }
                let candidate = PathBuf::from(trimmed);
                ensure_managed_path(&candidate, &known_roots)
                    .ok()
                    .map(|()| candidate)
            })
            .collect()
    }

    pub fn update_settings(
        &self,
        patch: WorktreeSettingsPatch,
    ) -> Result<WorktreeSettings, String> {
        let _guard = self
            .mutation_lock
            .lock()
            .map_err(|_| "Worktree settings lock is unavailable".to_owned())?;
        let mut state = self.load();
        let previous_root = PathBuf::from(&state.settings.resolved_worktree_root);
        if let Some(root) = patch.worktree_root {
            let normalized = normalize_configured_root(&root)?;
            state.settings.worktree_root = normalized;
        }
        if let Some(enabled) = patch.auto_cleanup_enabled {
            state.settings.auto_cleanup_enabled = enabled;
        }
        if let Some(keep_count) = patch.keep_count {
            if keep_count == 0 {
                return Err("keepCount must be at least 1".to_owned());
            }
            state.settings.keep_count = keep_count;
        }
        let resolved = resolve_worktree_root(&state.settings.worktree_root);
        ensure_safe_root(&resolved)?;
        fs::create_dir_all(&resolved)
            .map_err(|error| format!("Failed to create {}: {error}", resolved.display()))?;
        state.settings.resolved_worktree_root = resolved.display().to_string();
        remember_root(&mut state.known_roots, &previous_root);
        remember_root(&mut state.known_roots, &resolved);
        self.save(&state)?;
        Ok(state.settings)
    }

    pub fn prepare(
        &self,
        source_path: &Path,
        worktree_id: &str,
        git_ref: Option<&str>,
        permanent: bool,
    ) -> Result<ManagedWorktree, String> {
        self.prepare_detailed(source_path, worktree_id, git_ref, permanent)
            .map(|prepared| prepared.record)
    }

    pub fn prepare_detailed(
        &self,
        source_path: &Path,
        worktree_id: &str,
        git_ref: Option<&str>,
        permanent: bool,
    ) -> Result<PreparedWorktree, String> {
        let plan = self.plan(source_path, worktree_id, git_ref)?;
        self.prepare_with_path(
            source_path,
            worktree_id,
            git_ref,
            permanent,
            Some(&plan.path),
            Some(&plan.repo_root_fingerprint),
        )
    }

    #[cfg(test)]
    pub fn prepare_at(
        &self,
        source_path: &Path,
        worktree_id: &str,
        git_ref: Option<&str>,
        permanent: bool,
        planned_path: &Path,
    ) -> Result<ManagedWorktree, String> {
        self.prepare_at_detailed(source_path, worktree_id, git_ref, permanent, planned_path)
            .map(|prepared| prepared.record)
    }

    pub fn prepare_at_detailed(
        &self,
        source_path: &Path,
        worktree_id: &str,
        git_ref: Option<&str>,
        permanent: bool,
        planned_path: &Path,
    ) -> Result<PreparedWorktree, String> {
        self.prepare_with_path(
            source_path,
            worktree_id,
            git_ref,
            permanent,
            Some(planned_path),
            None,
        )
    }

    #[cfg(test)]
    pub fn prepare_planned(
        &self,
        source_path: &Path,
        worktree_id: &str,
        git_ref: Option<&str>,
        permanent: bool,
        planned_path: &Path,
        repo_root_fingerprint: &str,
    ) -> Result<ManagedWorktree, String> {
        self.prepare_planned_detailed(
            source_path,
            worktree_id,
            git_ref,
            permanent,
            planned_path,
            repo_root_fingerprint,
        )
        .map(|prepared| prepared.record)
    }

    pub fn prepare_planned_detailed(
        &self,
        source_path: &Path,
        worktree_id: &str,
        git_ref: Option<&str>,
        permanent: bool,
        planned_path: &Path,
        repo_root_fingerprint: &str,
    ) -> Result<PreparedWorktree, String> {
        self.prepare_with_path(
            source_path,
            worktree_id,
            git_ref,
            permanent,
            Some(planned_path),
            Some(repo_root_fingerprint),
        )
    }

    /// Prepares multiple planned worktrees for a single task with one state load and
    /// two durable state saves (`preparing` before any Git checkout, then `active`/`failed`).
    pub(crate) fn prepare_planned_batch_detailed(
        &self,
        worktree_id: &str,
        specs: &[PlannedWorktreePrepareSpec<'_>],
    ) -> Result<Vec<PreparedWorktree>, BatchPrepareFailure> {
        if specs.is_empty() {
            return Ok(Vec::new());
        }
        if specs.len() == 1 {
            let spec = &specs[0];
            return self
                .prepare_planned_detailed(
                    spec.source_path,
                    worktree_id,
                    spec.git_ref,
                    spec.permanent,
                    spec.planned_path,
                    spec.repo_root_fingerprint,
                )
                .map(|prepared| vec![prepared])
                .map_err(|error| BatchPrepareFailure {
                    error,
                    created_fresh_paths: Vec::new(),
                    failed_target_path: Some(spec.planned_path.to_path_buf()),
                });
        }
        self.ensure_persistent_storage_verified()
            .map_err(BatchPrepareFailure::before_mutation)?;
        validate_worktree_id(worktree_id).map_err(BatchPrepareFailure::before_mutation)?;

        // Acquire per-path locks in deterministic sorted key order before mutation_lock.
        let mut lock_keys: Vec<(String, PathBuf)> = specs
            .iter()
            .map(|spec| {
                (
                    target_identity_key(spec.planned_path),
                    spec.planned_path.to_path_buf(),
                )
            })
            .collect();
        lock_keys.sort_by(|a, b| a.0.cmp(&b.0));
        lock_keys.dedup_by(|a, b| a.0 == b.0);
        let mut locks = Vec::with_capacity(lock_keys.len());
        for (_, path) in &lock_keys {
            locks.push(
                self.worktree_lock(path)
                    .map_err(BatchPrepareFailure::before_mutation)?,
            );
        }
        let mut _worktree_guards = Vec::with_capacity(locks.len());
        for lock in &locks {
            let guard = measure_stage(worktree_id, "prepare_worktree_lock", || {
                lock.lock()
                    .map_err(|_| "Worktree operation lock is unavailable".to_owned())
            })
            .map_err(BatchPrepareFailure::before_mutation)?;
            _worktree_guards.push(guard);
        }
        let _mutation_guard = measure_stage(worktree_id, "prepare_mutation_lock", || {
            self.mutation_lock
                .lock()
                .map_err(|_| "Worktree mutation lock is unavailable".to_owned())
        })
        .map_err(BatchPrepareFailure::before_mutation)?;

        let mut state = self.load();
        let mut root_probes: HashMap<PathBuf, Result<(), WorktreeValidationFailure>> =
            HashMap::new();
        struct BatchEntry {
            root: PathBuf,
            source_path: PathBuf,
            git_common_dir: PathBuf,
            planned_path: PathBuf,
            git_ref: Option<String>,
            key: String,
            previous_record: Option<ManagedWorktree>,
            record: ManagedWorktree,
        }

        let now = now_ms();
        let mut entries = Vec::with_capacity(specs.len());
        let mut seen_target_keys = HashSet::with_capacity(specs.len());
        for spec in specs {
            let root = spec
                .planned_path
                .parent()
                .and_then(Path::parent)
                .map(Path::to_path_buf)
                .ok_or_else(|| {
                    BatchPrepareFailure::before_mutation(format!(
                        "Invalid planned worktree path {}",
                        spec.planned_path.display()
                    ))
                })?;
            let root_writable = root_probes.entry(root.clone()).or_insert_with(|| {
                probe_directory_writable(&root).map_err(|error| {
                    WorktreeValidationFailure::new("worktree_root_unwritable", error)
                })
            });
            let repository = measure_stage(worktree_id, "prepare_preflight", || {
                let (preflight, _) = worktree_preflight_with_options(
                    spec.source_path,
                    spec.git_ref,
                    &root,
                    Some(root_writable),
                    false,
                );
                validated_repository_from_preflight(&preflight)
            })
            .map_err(BatchPrepareFailure::before_mutation)?;
            if spec.repo_root_fingerprint != repository.repo_root_fingerprint {
                return Err(BatchPrepareFailure::before_mutation(
                    "worktree_source_changed: Source repository identity changed after planning"
                        .to_owned(),
                ));
            }
            let source_path = repository.repo_root;
            let repository_name = source_path
                .file_name()
                .and_then(|name| name.to_str())
                .filter(|name| !name.is_empty())
                .unwrap_or("repository")
                .to_owned();
            ensure_safe_root(&root).map_err(BatchPrepareFailure::before_mutation)?;
            let expected_container = root.join(worktree_id);
            let dir_name = spec.planned_path.file_name().and_then(|name| name.to_str());
            if spec.planned_path.parent() != Some(expected_container.as_path())
                || !dir_name.is_some_and(|name| {
                    target_dir_name_valid(name, &repository_name, &repository.repo_root_fingerprint)
                })
            {
                return Err(BatchPrepareFailure::before_mutation(
                    worktree_target_conflict(format!(
                        "Planned worktree path {} does not match task {worktree_id}",
                        spec.planned_path.display()
                    )),
                ));
            }
            ensure_managed_path(spec.planned_path, &state.known_roots)
                .map_err(BatchPrepareFailure::before_mutation)?;
            let key = normalized_path_key(spec.planned_path);
            let identity_key = target_identity_key(spec.planned_path);
            if !seen_target_keys.insert(identity_key) {
                return Err(BatchPrepareFailure::before_mutation(
                    worktree_target_conflict(format!(
                        "Duplicate planned worktree target {} in task {worktree_id}",
                        spec.planned_path.display()
                    )),
                ));
            }
            if let Some(existing) = state.records.get(&key) {
                validate_existing_record_identity(
                    existing,
                    spec.planned_path,
                    worktree_id,
                    &repository.git_common_dir,
                )
                .map_err(BatchPrepareFailure::before_mutation)?;
            }
            let path_preexisted = spec.planned_path.exists();
            let previous_record = state.records.get(&key).cloned();
            let mut record = previous_record.clone().unwrap_or_default();
            record.worktree_id = worktree_id.to_owned();
            record.device_id = self.device_id.clone();
            record.path = spec.planned_path.display().to_string();
            record.repository_name = repository_name;
            record.source_path = Some(source_path.display().to_string());
            record.git_common_dir = Some(repository.git_common_dir.display().to_string());
            record.permanent = spec.permanent;
            record.preparation_owned_path = !path_preexisted;
            record.updated_at = now;
            record.state = STATE_PREPARING.to_owned();
            record.last_error = None;
            entries.push(BatchEntry {
                root,
                source_path,
                git_common_dir: repository.git_common_dir,
                planned_path: spec.planned_path.to_path_buf(),
                git_ref: spec.git_ref.map(ToOwned::to_owned),
                key,
                previous_record,
                record,
            });
        }

        // Persist all planned records as `preparing` in one write before any checkout.
        for entry in &entries {
            state
                .records
                .insert(entry.key.clone(), entry.record.clone());
            remember_root(&mut state.known_roots, &entry.root);
        }
        measure_stage(worktree_id, "persist_preparing", || self.save(&state))
            .map_err(BatchPrepareFailure::before_mutation)?;

        let mut prepared_results = Vec::with_capacity(entries.len());
        let mut created_fresh_paths = Vec::new();
        for index in 0..entries.len() {
            let outcome = {
                let entry = &entries[index];
                (|| {
                    fs::create_dir_all(&entry.root).map_err(|error| {
                        format!("Failed to create {}: {error}", entry.root.display())
                    })?;
                    let created_by_attempt = if entry.planned_path.exists() {
                        validate_existing_worktree_identity(
                            &entry.source_path,
                            &entry.planned_path,
                            worktree_id,
                            &entry.git_common_dir,
                        )?;
                        false
                    } else {
                        if let Some(parent) = entry.planned_path.parent() {
                            fs::create_dir_all(parent).map_err(|error| {
                                format!("Failed to create {}: {error}", parent.display())
                            })?;
                        }
                        measure_stage(worktree_id, "git_worktree_add", || {
                            add_git_worktree(
                                &entry.source_path,
                                &entry.planned_path,
                                entry.git_ref.as_deref(),
                            )
                        })?;
                        validate_existing_worktree_identity(
                            &entry.source_path,
                            &entry.planned_path,
                            worktree_id,
                            &entry.git_common_dir,
                        )?;
                        true
                    };
                    Ok::<bool, String>(created_by_attempt)
                })()
            };

            match outcome {
                Ok(created_fresh) => {
                    let entry = &mut entries[index];
                    entry.record.state = STATE_ACTIVE.to_owned();
                    entry.record.preparation_owned_path = false;
                    entry.record.updated_at = now_ms();
                    entry.record.last_error = None;
                    state
                        .records
                        .insert(entry.key.clone(), entry.record.clone());
                    if created_fresh {
                        created_fresh_paths.push(entry.planned_path.clone());
                    }
                    prepared_results.push(PreparedWorktree {
                        record: entry.record.clone(),
                        created_fresh,
                    });
                }
                Err(error) => {
                    let failed_target_path = entries[index].planned_path.clone();
                    {
                        let failed = &mut entries[index];
                        failed.record.state = STATE_FAILED.to_owned();
                        failed.record.updated_at = now_ms();
                        failed.record.last_error = Some(error.clone());
                        state
                            .records
                            .insert(failed.key.clone(), failed.record.clone());
                    }
                    // Restore untouched subsequent targets so they do not linger in `preparing`.
                    for unstarted in &entries[index + 1..] {
                        if let Some(previous) = &unstarted.previous_record {
                            state
                                .records
                                .insert(unstarted.key.clone(), previous.clone());
                        } else {
                            state.records.remove(&unstarted.key);
                        }
                    }
                    let final_error = match self.save(&state) {
                        Ok(()) => error,
                        Err(save_error) => format!(
                            "{error}; additionally failed to persist worktree failure: {save_error}"
                        ),
                    };
                    return Err(BatchPrepareFailure {
                        error: final_error,
                        created_fresh_paths,
                        failed_target_path: Some(failed_target_path),
                    });
                }
            }
        }

        measure_stage(worktree_id, "persist_active", || self.save(&state)).map_err(|error| {
            BatchPrepareFailure {
                error,
                created_fresh_paths,
                failed_target_path: None,
            }
        })?;
        Ok(prepared_results)
    }

    fn prepare_with_path(
        &self,
        source_path: &Path,
        worktree_id: &str,
        git_ref: Option<&str>,
        permanent: bool,
        planned_path: Option<&Path>,
        expected_repo_root_fingerprint: Option<&str>,
    ) -> Result<PreparedWorktree, String> {
        self.ensure_persistent_storage_verified()?;
        let planned_path = planned_path.ok_or_else(|| {
            "worktree_target_conflict: Planned worktree path is required".to_owned()
        })?;
        let worktree_lock = self.worktree_lock(planned_path)?;
        let _worktree_guard = measure_stage(worktree_id, "prepare_worktree_lock", || {
            worktree_lock
                .lock()
                .map_err(|_| "Worktree operation lock is unavailable".to_owned())
        })?;
        let _guard = measure_stage(worktree_id, "prepare_mutation_lock", || {
            self.mutation_lock
                .lock()
                .map_err(|_| "Worktree mutation lock is unavailable".to_owned())
        })?;
        validate_worktree_id(worktree_id)?;
        let mut state = self.load();
        let root = planned_path
            .parent()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .ok_or_else(|| format!("Invalid planned worktree path {}", planned_path.display()))?;
        let repository = measure_stage(worktree_id, "prepare_preflight", || {
            validated_repository_from_preflight(&worktree_preflight(source_path, git_ref, &root))
        })?;
        if expected_repo_root_fingerprint
            .is_some_and(|expected| expected != repository.repo_root_fingerprint)
        {
            return Err(
                "worktree_source_changed: Source repository identity changed after planning"
                    .to_owned(),
            );
        }
        let source_path = repository.repo_root;
        let repository_name = source_path
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty())
            .unwrap_or("repository")
            .to_owned();
        ensure_safe_root(&root)?;
        let expected_container = root.join(worktree_id);
        let path = planned_path;
        let dir_name = path.file_name().and_then(|name| name.to_str());
        if path.parent() != Some(expected_container.as_path())
            || !dir_name.is_some_and(|name| {
                target_dir_name_valid(name, &repository_name, &repository.repo_root_fingerprint)
            })
        {
            return Err(worktree_target_conflict(format!(
                "Planned worktree path {} does not match task {worktree_id}",
                path.display()
            )));
        }
        ensure_managed_path(path, &state.known_roots)?;
        let path_preexisted = path.exists();
        let key = normalized_path_key(path);
        let now = now_ms();
        let mut record = state.records.remove(&key).unwrap_or_default();
        validate_existing_record_identity(&record, path, worktree_id, &repository.git_common_dir)?;
        record.worktree_id = worktree_id.to_owned();
        record.device_id = self.device_id.clone();
        record.path = path.display().to_string();
        record.repository_name = repository_name;
        record.source_path = Some(source_path.display().to_string());
        record.git_common_dir = Some(repository.git_common_dir.display().to_string());
        record.permanent = permanent;
        record.preparation_owned_path = !path_preexisted;
        record.updated_at = now;
        record.state = STATE_PREPARING.to_owned();
        record.last_error = None;
        state.records.insert(key.clone(), record.clone());
        remember_root(&mut state.known_roots, &root);
        measure_stage(worktree_id, "persist_preparing", || self.save(&state))?;

        let prepared = (|| {
            fs::create_dir_all(&root)
                .map_err(|error| format!("Failed to create {}: {error}", root.display()))?;
            let created_by_attempt = if path.exists() {
                validate_existing_worktree_identity(
                    &source_path,
                    path,
                    worktree_id,
                    &repository.git_common_dir,
                )?;
                false
            } else {
                if let Some(parent) = path.parent() {
                    fs::create_dir_all(parent).map_err(|error| {
                        format!("Failed to create {}: {error}", parent.display())
                    })?;
                }
                measure_stage(worktree_id, "git_worktree_add", || {
                    add_git_worktree(&source_path, path, git_ref)
                })?;
                validate_existing_worktree_identity(
                    &source_path,
                    path,
                    worktree_id,
                    &repository.git_common_dir,
                )?;
                true
            };
            Ok::<bool, String>(created_by_attempt)
        })();

        match prepared {
            Ok(created_fresh) => {
                record.state = STATE_ACTIVE.to_owned();
                record.preparation_owned_path = false;
                record.updated_at = now_ms();
                record.last_error = None;
                state.records.insert(key, record.clone());
                measure_stage(worktree_id, "persist_active", || self.save(&state))?;
                Ok(PreparedWorktree {
                    record,
                    created_fresh,
                })
            }
            Err(error) => {
                record.state = STATE_FAILED.to_owned();
                record.updated_at = now_ms();
                record.last_error = Some(error.clone());
                state.records.insert(key, record);
                if let Err(save_error) = self.save(&state) {
                    return Err(format!(
                        "{error}; additionally failed to persist worktree failure: {save_error}"
                    ));
                }
                Err(error)
            }
        }
    }

    fn ensure_persistent_storage_verified(&self) -> Result<(), String> {
        if self.persistent_storage_verified {
            return Ok(());
        }
        Err(
            "worktree_persistent_storage_unverified: Persistent Worktree storage is not verified"
                .to_owned(),
        )
    }

    pub fn worktrees_for_cleanup(&self, paths: &[String]) -> Result<Vec<ManagedWorktree>, String> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        let _guard = self
            .mutation_lock
            .lock()
            .map_err(|_| "Worktree mutation lock is unavailable".to_owned())?;
        let state = self.load();
        let mut results = Vec::new();
        let mut seen = HashSet::new();
        for raw in paths {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let raw_path = Path::new(trimmed);
            let raw_key = normalized_path_key(raw_path);
            let mut record = state.records.get(&raw_key).cloned();
            #[cfg(windows)]
            if record.is_none() {
                record = state
                    .records
                    .values()
                    .find(|record| same_path(&raw_key, &record.path))
                    .cloned();
            }
            if record.is_none() {
                let managed_root = managed_worktree_root_for_path(raw_path, &state.known_roots)
                    .unwrap_or_else(|| raw_path.to_path_buf());
                let mapped_key = normalized_path_key(&managed_root);
                if mapped_key != raw_key {
                    record = state.records.get(&mapped_key).cloned();
                    #[cfg(windows)]
                    if record.is_none() {
                        record = state
                            .records
                            .values()
                            .find(|record| same_path(&mapped_key, &record.path))
                            .cloned();
                    }
                }
                if record.is_none()
                    && ensure_managed_path(&managed_root, &state.known_roots).is_ok()
                {
                    record = discovered_worktree_record(&managed_root, &self.device_id);
                }
            }
            if let Some(record) = record {
                if seen.insert(normalized_path_key(Path::new(&record.path))) {
                    results.push(record);
                }
            }
        }
        Ok(results)
    }

    #[cfg(test)]
    pub fn worktree_for_cleanup(&self, path: &Path) -> Result<Option<ManagedWorktree>, String> {
        let _guard = self
            .mutation_lock
            .lock()
            .map_err(|_| "Worktree mutation lock is unavailable".to_owned())?;
        let state = self.load();
        let key = normalized_path_key(path);
        if let Some(record) = state.records.get(&key) {
            return Ok(Some(record.clone()));
        }
        #[cfg(windows)]
        if let Some(record) = state
            .records
            .values()
            .find(|record| same_path(&key, &record.path))
        {
            return Ok(Some(record.clone()));
        }
        if ensure_managed_path(path, &state.known_roots).is_err() {
            return Ok(None);
        }
        Ok(discovered_worktree_record(path, &self.device_id))
    }

    pub fn list(
        &self,
        tasks: &[RuntimeTaskLink],
    ) -> Result<Vec<(ManagedWorktree, Vec<RuntimeTaskLink>)>, String> {
        self.list_with_orphan_tracking(tasks, None)
    }

    fn list_with_orphan_tracking(
        &self,
        tasks: &[RuntimeTaskLink],
        observation: Option<(i64, &HashMap<String, i64>)>,
    ) -> Result<Vec<(ManagedWorktree, Vec<RuntimeTaskLink>)>, String> {
        let _guard = self
            .mutation_lock
            .lock()
            .map_err(|_| "Worktree mutation lock is unavailable".to_owned())?;
        let mut state = self.load();
        discover_worktrees(&mut state, &self.device_id);
        reconcile_worktree_state(state.records.values_mut());
        let mut tasks_by_path = HashMap::<_, Vec<_>>::new();
        for task in tasks {
            for associated in task.associated_worktree_paths() {
                tasks_by_path
                    .entry(association_path_key(&associated))
                    .or_default()
                    .push(task);
            }
        }
        let task_ids = observation.map(|_| task_ids(tasks));
        let mut result = state
            .records
            .values_mut()
            .map(|record| {
                record.state = if matches!(
                    record.state.as_str(),
                    STATE_FAILED | STATE_PREPARING | STATE_DELETED
                ) {
                    record.state.clone()
                } else {
                    if Path::new(&record.path).exists() {
                        STATE_ACTIVE
                    } else if record.snapshot_ref.is_some() && record.git_common_dir.is_some() {
                        STATE_RESTORABLE
                    } else {
                        STATE_MISSING
                    }
                    .to_owned()
                };
                let linked = tasks_by_path
                    .get(&association_path_key(&record.path))
                    .into_iter()
                    .flatten()
                    .copied()
                    .cloned()
                    .collect::<Vec<_>>();
                if let Some(((observed_at, unlink_times), task_ids)) =
                    observation.zip(task_ids.as_ref())
                {
                    let unlinked_at =
                        last_worktree_unlink(unlink_times, &record.worktree_id, &record.path);
                    snapshot_retention::observe_orphaned_snapshot(
                        record,
                        !linked.is_empty() || task_ids.contains(record.worktree_id.as_str()),
                        observed_at,
                        unlinked_at,
                    );
                }
                (record.clone(), linked)
            })
            .collect::<Vec<_>>();
        result.sort_by_key(|(record, _)| std::cmp::Reverse(record.updated_at));
        self.save(&state)?;
        Ok(result)
    }

    pub fn reconcile(&self) -> Result<Vec<WorktreeReconciliation>, String> {
        let _guard = self
            .mutation_lock
            .lock()
            .map_err(|_| "Worktree mutation lock is unavailable".to_owned())?;
        let (mut state, metadata_changed) = self.load_registry();
        // Only interrupted mutations gate turn recovery. Inventory and cleanup discover
        // and validate all checkouts separately, including unregistered directories.
        let mut interrupted = state
            .records
            .values_mut()
            .filter(|record| record.state == STATE_PREPARING || record.pending_snapshot.is_some())
            .peekable();
        if !metadata_changed && interrupted.peek().is_none() {
            return Ok(Vec::new());
        }
        let reconciled = reconcile_worktree_state(interrupted);
        self.save(&state)?;
        Ok(reconciled)
    }

    pub fn delete(&self, path: &Path, preserve_snapshot: bool) -> Result<ManagedWorktree, String> {
        self.delete_with_candidate(path, preserve_snapshot, None)?
            .ok_or_else(|| "Managed worktree was not removed".to_owned())
    }

    fn delete_with_candidate(
        &self,
        path: &Path,
        preserve_snapshot: bool,
        cleanup: Option<(&WorktreePruneCandidate, &RuntimeWorkStore)>,
    ) -> Result<Option<ManagedWorktree>, String> {
        let candidate = cleanup.map(|(candidate, _)| candidate);
        let worktree_lock = self.worktree_lock(path)?;
        let _worktree_guard = worktree_lock
            .lock()
            .map_err(|_| "Worktree operation lock is unavailable".to_owned())?;
        let key = normalized_path_key(path);
        let (mut record, known_roots) = {
            let _guard = self
                .mutation_lock
                .lock()
                .map_err(|_| "Worktree mutation lock is unavailable".to_owned())?;
            let state = self.load();
            ensure_managed_path(path, &state.known_roots)?;
            if let Some(candidate) = candidate {
                let unchanged = state.settings.auto_cleanup_enabled
                    && state.records.get(&key).is_some_and(|current| {
                        current.state == STATE_ACTIVE
                            && !current.permanent
                            && current.updated_at == candidate.record.updated_at
                    });
                if !unchanged {
                    return Ok(None);
                }
            }
            let mut record = state
                .records
                .get(&key)
                .cloned()
                .or_else(|| discovered_worktree_record(path, &self.device_id))
                .ok_or_else(|| "Managed worktree was not found".to_owned())?;
            if record.source_path.is_none() && path.exists() {
                record.source_path = source_repository_path(path);
            }
            (record, state.known_roots)
        };
        let expected_path = if path.try_exists().map_err(|error| error.to_string())? {
            Some(fs::canonicalize(path).map_err(|error| error.to_string())?)
        } else {
            None
        };
        // Wait without holding the registry lock, then validate the actual
        // directory immediately before mutation under its lifetime lock.
        let _directory = measure_stage(&record.worktree_id, "delete_directory_lock", || {
            wegent_workspace::workspace_lifetime::remove_directory(path)
        })?;
        ensure_managed_path(path, &known_roots)?;
        if path.try_exists().map_err(|error| error.to_string())? {
            let actual_path = fs::canonicalize(path).map_err(|error| error.to_string())?;
            if expected_path
                .as_ref()
                .is_some_and(|expected| expected != &actual_path)
            {
                return Err(worktree_target_conflict(
                    "Managed worktree path changed while waiting for deletion",
                ));
            }
            let removed = cleanup::remove_existing_worktree(
                &mut record,
                path,
                preserve_snapshot,
                self.state_path.parent().unwrap_or(Path::new(".")),
                candidate.is_some(),
                |record| self.save_worktree_cleanup_record(record, true),
                |record| match cleanup {
                    Some((candidate, store)) => self.retire_checkout(
                        record,
                        path,
                        store,
                        candidate.target == WorktreePruneTarget::ArchivedWorktree,
                    ),
                    None => remove_git_worktree(path).map(|()| true),
                },
            )?;
            if !removed {
                return Ok(None);
            }
        } else if candidate.is_some() {
            return Ok(None);
        }
        if !preserve_snapshot {
            record.reconcile_pending_snapshot()?;
            if !self.remove_retired_checkout(&mut record)? {
                self.save_worktree_cleanup_record(&record, true)?;
                return Err(
                    "Retired checkout changed after its snapshot and was restored".to_owned(),
                );
            }
            if let (Some(git_common_dir), Some(reference)) = (
                record.git_common_dir.as_deref(),
                record.snapshot_ref.as_deref(),
            ) {
                delete_snapshot_ref(Path::new(git_common_dir), reference)?;
            }
            record.snapshot_ref = None;
            record.snapshot_commit = None;
            record.snapshot_at = None;
        }

        record.state = if preserve_snapshot && record.snapshot_ref.is_some() {
            STATE_RESTORABLE
        } else {
            STATE_DELETED
        }
        .to_owned();
        record.updated_at = now_ms();
        record.snapshot_orphaned_since = candidate
            .filter(|candidate| candidate.target == WorktreePruneTarget::OrphanedWorktree)
            .and(record.snapshot_at);
        record.last_error = None;
        self.save_worktree_cleanup_record(&record, preserve_snapshot)?;
        remove_empty_worktree_container(path)?;
        Ok(Some(record))
    }

    fn retire_checkout(
        &self,
        record: &mut ManagedWorktree,
        path: &Path,
        store: &RuntimeWorkStore,
        allow_archived: bool,
    ) -> Result<bool, String> {
        let retired =
            path.with_file_name(format!("{RETIRED_CHECKOUT_PREFIX}{}", uuid::Uuid::new_v4()));
        let common_dir = git_common_dir(path)?;
        record.retired_checkout = Some(retired.clone());
        self.save_worktree_cleanup_record(record, true)?;
        let moved = store
            .with_reclaimable_worktree(&record.worktree_id, &record.path, allow_archived, |_| {
                let mut command = git_common_dir_command(&common_dir);
                command.args(["worktree", "move"]).arg(path).arg(&retired);
                command_result(command.output().map_err(|error| error.to_string())?).map(|_| ())
            })?
            .is_some();
        let removed = self.remove_retired_checkout(record)?;
        self.save_worktree_cleanup_record(record, true)?;
        Ok(moved && removed)
    }

    fn remove_retired_checkout(&self, record: &mut ManagedWorktree) -> Result<bool, String> {
        let Some(retired) = record.retired_checkout.as_deref() else {
            return Ok(true);
        };
        let retired_id = retired
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix(RETIRED_CHECKOUT_PREFIX));
        if retired.parent() != Path::new(&record.path).parent()
            || !retired_id.is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
        {
            return Err(worktree_target_conflict("Unexpected retired checkout path"));
        }
        ensure_managed_path(retired, &self.load().known_roots)?;
        let common_dir = Path::new(
            record
                .git_common_dir
                .as_deref()
                .ok_or("Source repository is unavailable")?,
        );
        let mut removed = true;
        if retired.try_exists().map_err(|error| error.to_string())? {
            validate_record_worktree_identity(record, retired)?;
            let registration = git_output(retired, &["rev-parse", "--absolute-git-dir"], None)?;
            let backlink = fs::read_to_string(Path::new(&registration).join("gitdir"))
                .map_err(|error| error.to_string())?;
            let registered_marker = metadata_path(
                Path::new(&registration),
                backlink.trim_end_matches(['\r', '\n']),
            )?;
            let original = Path::new(&record.path);
            if canonical_or_normalized(&registered_marker)
                != canonical_or_normalized(&retired.join(".git"))
            {
                let parent = fs::canonicalize(retired.parent().expect("validated retired parent"))
                    .map_err(|error| error.to_string())?;
                let original_name = original
                    .file_name()
                    .ok_or("Retired checkout has no original directory name")?;
                let original_marker = parent.join(original_name).join(".git");
                if original.try_exists().map_err(|error| error.to_string())?
                    || !same_path(
                        &canonical_or_normalized(&registered_marker),
                        &canonical_or_normalized(&original_marker),
                    )
                {
                    return Err(worktree_target_conflict(
                        "Retired checkout has an unexpected Git registration",
                    ));
                }
                let mut command = git_common_dir_command(common_dir);
                command.args(["worktree", "repair"]).arg(retired);
                command_result(command.output().map_err(|error| error.to_string())?)?;
            }
            let commit = record
                .snapshot_commit
                .as_deref()
                .ok_or("Retired checkout has no snapshot commit")?;
            if cleanup::checkout_matches_snapshot(
                retired,
                commit,
                self.state_path.parent().unwrap_or(Path::new(".")),
            )? {
                remove_git_worktree(retired)?;
            } else {
                let mut command = git_common_dir_command(common_dir);
                command
                    .args(["worktree", "move"])
                    .arg(retired)
                    .arg(original);
                command_result(command.output().map_err(|error| error.to_string())?)?;
                record.updated_at = now_ms();
                removed = false;
            }
        } else {
            let registered_path = retired
                .ancestors()
                .find_map(|ancestor| {
                    fs::canonicalize(ancestor).ok().and_then(|canonical| {
                        retired
                            .strip_prefix(ancestor)
                            .ok()
                            .map(|suffix| canonical.join(suffix))
                    })
                })
                .unwrap_or_else(|| retired.to_path_buf());
            let list = git_common_dir_command(common_dir)
                .args(["worktree", "list", "--porcelain", "-z"])
                .output()
                .map_err(|error| error.to_string())?;
            if command_result(list)?.split('\0').any(|line| {
                line.strip_prefix("worktree ")
                    .is_some_and(|path| same_path(path, &registered_path.to_string_lossy()))
            }) {
                remove_git_worktree_registration(common_dir, &registered_path)?;
            }
        }
        record.retired_checkout = None;
        Ok(removed)
    }

    fn save_worktree_cleanup_record(
        &self,
        record: &ManagedWorktree,
        retain_record: bool,
    ) -> Result<(), String> {
        let _guard = self
            .mutation_lock
            .lock()
            .map_err(|_| "Worktree mutation lock is unavailable".to_owned())?;
        let mut state = self.load();
        let key = normalized_path_key(Path::new(&record.path));
        if state.records.get(&key).is_some_and(|current| {
            current.worktree_id != record.worktree_id || !same_path(&current.path, &record.path)
        }) {
            return Err(worktree_target_conflict(format!(
                "Managed worktree {} changed while deletion was in progress",
                record.path
            )));
        }
        if retain_record {
            state.records.insert(key, record.clone());
        } else {
            state.records.remove(&key);
        }
        self.save(&state)
    }

    pub fn discard_failed_preparation(
        &self,
        path: &Path,
        worktree_id: &str,
    ) -> Result<Option<ManagedWorktree>, String> {
        let worktree_lock = self.worktree_lock(path)?;
        let _worktree_guard = worktree_lock
            .lock()
            .map_err(|_| "Worktree operation lock is unavailable".to_owned())?;
        let _guard = self
            .mutation_lock
            .lock()
            .map_err(|_| "Worktree mutation lock is unavailable".to_owned())?;
        let mut state = self.load();
        ensure_managed_path(path, &state.known_roots)?;
        let key = normalized_path_key(path);
        let Some(mut record) = state.records.remove(&key) else {
            if path.exists() {
                return Err(worktree_target_conflict(format!(
                    "Untracked failed preparation target {} was preserved",
                    path.display()
                )));
            }
            return Ok(None);
        };
        if record.worktree_id != worktree_id {
            state.records.insert(key, record);
            return Err(worktree_target_conflict(format!(
                "Worktree {} belongs to another task",
                path.display()
            )));
        }
        if !matches!(record.state.as_str(), STATE_PREPARING | STATE_FAILED) {
            state.records.insert(key, record);
            return Err(worktree_target_conflict(format!(
                "Worktree {} is not a failed preparation",
                path.display()
            )));
        }
        if path.exists() && !record.preparation_owned_path {
            state.records.insert(key, record);
            return Err(worktree_target_conflict(format!(
                "Pre-existing target {} was preserved",
                path.display()
            )));
        }
        if path.exists() {
            if validate_record_worktree_identity(&record, path).is_ok() {
                remove_git_worktree(path)?;
            } else {
                fs::remove_dir_all(path).map_err(|error| {
                    format!(
                        "Failed to remove interrupted Worktree preparation {}: {error}",
                        path.display()
                    )
                })?;
                if let Some(source_path) = record.source_path.as_deref() {
                    let _ = git_output(Path::new(source_path), &["worktree", "prune"], None);
                }
            }
        }
        record.state = STATE_DELETED.to_owned();
        record.preparation_owned_path = false;
        record.updated_at = now_ms();
        record.last_error = None;
        state.records.insert(key, record.clone());
        self.save(&state)?;
        remove_empty_worktree_container(path)?;
        Ok(Some(record))
    }

    pub fn restore(&self, path: &Path) -> Result<ManagedWorktree, String> {
        let worktree_lock = self.worktree_lock(path)?;
        let _worktree_guard = worktree_lock
            .lock()
            .map_err(|_| "Worktree operation lock is unavailable".to_owned())?;
        let mut state = self.load();
        ensure_managed_path(path, &state.known_roots)?;
        let mut record = state
            .records
            .remove(&normalized_path_key(path))
            .ok_or_else(|| "Managed worktree was not found".to_owned())?;
        drop(state);
        record.reconcile_pending_snapshot()?;
        self.remove_retired_checkout(&mut record)?;
        if !path.try_exists().map_err(|error| error.to_string())? {
            let reference = record
                .snapshot_ref
                .as_deref()
                .ok_or_else(|| "Worktree snapshot is unavailable".to_owned())?;
            let git_common_dir = record
                .git_common_dir
                .as_deref()
                .ok_or_else(|| "Source repository is unavailable".to_owned())?;
            restore_git_worktree(Path::new(git_common_dir), path, reference)?;
            record.updated_at = now_ms();
            record.last_error = None;
        }
        validate_record_worktree_identity(&record, path)?;
        record.state = STATE_ACTIVE.to_owned();
        record.snapshot_orphaned_since = None;
        self.save_worktree_cleanup_record(&record, true)?;
        Ok(record)
    }

    pub fn restore_if_known(&self, path: &Path) -> Result<bool, String> {
        if path.exists() {
            return Ok(false);
        }
        let state = self.load();
        if !state.records.contains_key(&normalized_path_key(path)) {
            return Ok(false);
        }
        self.restore(path).map(|_| true)
    }

    pub fn forget_if_known(&self, path: &Path) -> Result<bool, String> {
        let worktree_lock = self.worktree_lock(path)?;
        let _worktree_guard = worktree_lock
            .lock()
            .map_err(|_| "Worktree operation lock is unavailable".to_owned())?;
        let _guard = self
            .mutation_lock
            .lock()
            .map_err(|_| "Worktree mutation lock is unavailable".to_owned())?;
        let mut state = self.load();
        let Some(mut record) = state.records.remove(&normalized_path_key(path)) else {
            return Ok(false);
        };
        record.reconcile_pending_snapshot()?;
        if !self.remove_retired_checkout(&mut record)? {
            state.records.insert(normalized_path_key(path), record);
            self.save(&state)?;
            return Err("Retired checkout changed after its snapshot and was restored".to_owned());
        }
        if let (Some(git_common_dir), Some(reference)) = (
            record.git_common_dir.as_deref(),
            record.snapshot_ref.as_deref(),
        ) {
            delete_snapshot_ref(Path::new(git_common_dir), reference)?;
        }
        self.save(&state)?;
        Ok(true)
    }

    pub fn prune(&self, store: &RuntimeWorkStore) -> Result<Vec<ManagedWorktree>, String> {
        let mut removed = Vec::new();
        let mut errors = Vec::new();
        let plan = self.prune_candidates(
            &store.list_task_summaries(true),
            store.task_index_is_readable(),
            &store.worktree_unlink_times(),
        )?;
        for candidate in plan.candidates {
            match self.delete_prune_candidate(&candidate, store, &mut None) {
                Ok(Some(record)) => removed.push(record),
                Ok(None) => {}
                Err(error) => errors.push(format!("{}: {error}", candidate.record.path)),
            }
        }
        if errors.is_empty() {
            Ok(removed)
        } else {
            Err(errors.join("\n"))
        }
    }

    pub fn prune_auto_batch(
        &self,
        tasks: &[RuntimeTaskLink],
        store: &RuntimeWorkStore,
    ) -> Result<WorktreePruneBatch, String> {
        let plan = self.prune_candidates(
            tasks,
            store.task_index_is_readable(),
            &store.worktree_unlink_times(),
        )?;
        let mut next_expiration = plan.next_snapshot_expiration;
        let mut batch =
            remove_auto_prune_candidates(plan.candidates, AUTO_PRUNE_BATCH_SIZE, |candidate| {
                self.delete_prune_candidate(candidate, store, &mut next_expiration)
            });
        batch.next_snapshot_expiration = next_expiration;
        Ok(batch)
    }

    fn prune_candidates(
        &self,
        tasks: &[RuntimeTaskLink],
        track_snapshots: bool,
        unlink_times: &HashMap<String, i64>,
    ) -> Result<WorktreePrunePlan, String> {
        let state = self.load();
        if !state.settings.auto_cleanup_enabled {
            return Ok(WorktreePrunePlan::default());
        }
        if !track_snapshots {
            return if state.records.is_empty() {
                Ok(WorktreePrunePlan::default())
            } else {
                Err("Runtime task index is unreadable".to_owned())
            };
        }
        let now = now_ms();
        let listed = self.list_with_orphan_tracking(tasks, Some((now, unlink_times)))?;
        let mut plan = snapshot_retention::plan_expirations(&listed, now);
        if let Some((record, _)) = listed
            .iter()
            .rev()
            .find(|(record, _)| record.retired_checkout.is_some())
        {
            plan.candidates.push(WorktreePruneCandidate {
                record: record.clone(),
                target: WorktreePruneTarget::RetiredCheckout,
            });
        }
        plan.candidates.extend(select_auto_prune_candidates(
            listed,
            tasks,
            state.settings.keep_count,
        ));
        Ok(plan)
    }

    fn finish_retired_checkout(&self, path: &Path) -> Result<Option<ManagedWorktree>, String> {
        let lock = self.worktree_lock(path)?;
        let _guard = lock
            .lock()
            .map_err(|_| "Worktree operation lock is unavailable".to_owned())?;
        let Some(mut record) = self.load().records.remove(&normalized_path_key(path)) else {
            return Ok(None);
        };
        if record.retired_checkout.is_none() {
            return Ok(None);
        }
        let result = self.remove_retired_checkout(&mut record);
        record.updated_at = now_ms();
        record.last_error = result.as_ref().err().cloned();
        self.save_worktree_cleanup_record(&record, true)?;
        if !result? {
            return Ok(None);
        }
        remove_empty_worktree_container(path)?;
        Ok(Some(record))
    }

    fn delete_prune_candidate(
        &self,
        candidate: &WorktreePruneCandidate,
        store: &RuntimeWorkStore,
        next_expiration: &mut Option<std::time::Duration>,
    ) -> Result<Option<ManagedWorktree>, String> {
        match candidate.target {
            WorktreePruneTarget::ExpiredSnapshot => {
                self.expire_orphaned_snapshot(&candidate.record, store, next_expiration)
            }
            WorktreePruneTarget::RetiredCheckout => {
                self.finish_retired_checkout(Path::new(&candidate.record.path))
            }
            _ => self.delete_with_candidate(
                Path::new(&candidate.record.path),
                true,
                Some((candidate, store)),
            ),
        }
    }

    fn read_state(&self) -> Option<WorktreeState> {
        fs::read_to_string(&self.state_path)
            .ok()
            .and_then(|content| serde_json::from_str::<WorktreeState>(&content).ok())
    }

    fn load(&self) -> WorktreeState {
        let (mut state, _) = self.load_registry();
        state.rebuild_target_identity_index();
        state
    }

    fn load_registry(&self) -> (WorktreeState, bool) {
        let stored = self.read_state();
        let missing = stored.is_none();
        let mut state = stored.unwrap_or_else(|| initial_worktree_state(&self.state_path));
        let root = resolve_worktree_root(&state.settings.worktree_root);
        let resolved = root.display().to_string();
        let previous_roots = state.known_roots.len();
        remember_root(&mut state.known_roots, &root);
        let changed = missing
            || state.version != STATE_VERSION
            || state.settings.resolved_worktree_root != resolved
            || state.known_roots.len() != previous_roots;
        state.version = STATE_VERSION;
        state.settings.resolved_worktree_root = resolved;
        (state, changed)
    }

    fn save(&self, state: &WorktreeState) -> Result<(), String> {
        let payload = serde_json::to_vec_pretty(state).map_err(|error| error.to_string())?;
        atomic_write_file(&self.state_path, &payload).map_err(|error| error.to_string())?;
        *self.path_index.lock().unwrap_or_else(|e| e.into_inner()) = None;
        Ok(())
    }
}

#[cfg(not(test))]
fn initial_worktree_state(_state_path: &Path) -> WorktreeState {
    WorktreeState::default()
}

#[cfg(test)]
fn initial_worktree_state(state_path: &Path) -> WorktreeState {
    let mut state = WorktreeState::default();
    let root = state_path
        .parent()
        .and_then(Path::parent)
        .unwrap_or_else(|| Path::new("."))
        .join("workspace/worktrees");
    state.settings.worktree_root = root.display().to_string();
    state.settings.resolved_worktree_root = root.display().to_string();
    state
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Snapshot {
    reference: String,
    commit: String,
    git_common_dir: String,
}

impl ManagedWorktree {
    fn promote_snapshot(&mut self, snapshot: Snapshot) {
        self.snapshot_ref = Some(snapshot.reference);
        self.snapshot_commit = Some(snapshot.commit);
        self.snapshot_at = Some(now_ms());
        self.git_common_dir = Some(snapshot.git_common_dir);
        self.pending_snapshot = None;
    }

    fn reconcile_pending_snapshot(&mut self) -> Result<(), String> {
        let Some(snapshot) = self.pending_snapshot.as_ref() else {
            return Ok(());
        };
        let output = git_common_dir_command(Path::new(&snapshot.git_common_dir))
            .args(["rev-parse", "--verify", "--quiet", &snapshot.reference])
            .output()
            .map_err(|error| error.to_string())?;
        let published =
            output.status.code() != Some(1) && command_result(output)? == snapshot.commit;
        if let Some(snapshot) = self.pending_snapshot.take().filter(|_| published) {
            self.promote_snapshot(snapshot);
        }
        Ok(())
    }
}

fn snapshot_worktree(
    path: &Path,
    snapshot_dir: &Path,
    automatic: bool,
) -> Result<Option<Snapshot>, String> {
    fs::create_dir_all(snapshot_dir).map_err(|error| error.to_string())?;
    let head = git_output(path, &["rev-parse", "HEAD"], None)?;
    let common_dir = git_common_dir(path)?;
    let temporary_index_dir = tempfile::Builder::new()
        .prefix("snapshot-")
        .tempdir_in(snapshot_dir)
        .map_err(|error| error.to_string())?;
    let index = temporary_index_dir.path().join("index");
    let index_value = index.display().to_string();
    let envs = [("GIT_INDEX_FILE", index_value.as_str())];
    git_output(path, &["read-tree", &head], Some(&envs))?;
    git_output(path, &["add", "-A", "--", "."], Some(&envs))?;
    if automatic
        && git_output(path, &["ls-files", "--stage"], Some(&envs))?
            .lines()
            .any(|entry| entry.starts_with("160000 "))
    {
        return Ok(None);
    }
    let tree = git_output(path, &["write-tree"], Some(&envs))?;
    drop(temporary_index_dir);
    let commit_envs = [
        ("GIT_AUTHOR_NAME", "Wegent Worktree Snapshot"),
        ("GIT_AUTHOR_EMAIL", "snapshot@wegent.local"),
        ("GIT_COMMITTER_NAME", "Wegent Worktree Snapshot"),
        ("GIT_COMMITTER_EMAIL", "snapshot@wegent.local"),
    ];
    let commit = git_output(
        path,
        &[
            "commit-tree",
            &tree,
            "-p",
            &head,
            "-m",
            "Wegent worktree snapshot",
        ],
        Some(&commit_envs),
    )?;
    let canonical = fs::canonicalize(path).map_err(|error| error.to_string())?;
    let digest = format!(
        "{:x}",
        Sha256::digest(canonical.to_string_lossy().as_bytes())
    );
    let reference = format!("{SNAPSHOT_REF_PREFIX}{digest}");
    Ok(Some(Snapshot {
        reference,
        commit,
        git_common_dir: common_dir.display().to_string(),
    }))
}

fn add_git_worktree(source: &Path, target: &Path, git_ref: Option<&str>) -> Result<(), String> {
    let mut args = vec![
        "worktree",
        "add",
        "--detach",
        target.to_str().ok_or("Invalid target path")?,
    ];
    if let Some(git_ref) = git_ref.filter(|value| !value.trim().is_empty()) {
        args.push(git_ref);
    }
    git_output(source, &args, None).map(|_| ())
}

fn remove_git_worktree(path: &Path) -> Result<(), String> {
    remove_git_worktree_registration(&git_common_dir(path)?, path)
}

fn remove_git_worktree_registration(common_dir: &Path, path: &Path) -> Result<(), String> {
    ensure_concrete_absolute_path(path, "Worktree path")?;
    let value = path.to_str().ok_or("Invalid worktree path")?;
    cleanup::with_registry_removal_lock(common_dir, || {
        let mut command = git_common_dir_command(common_dir);
        command.args(["worktree", "remove", "--force", value]);
        let output = command.output().map_err(|error| error.to_string())?;
        command_result(output).map(|_| ())
    })
}

fn remove_empty_worktree_container(path: &Path) -> Result<(), String> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    remove_empty_directory(parent)
}

fn remove_empty_directory(path: &Path) -> Result<(), String> {
    match fs::remove_dir(path) {
        Ok(()) => Ok(()),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::DirectoryNotEmpty
            ) =>
        {
            Ok(())
        }
        Err(error) => Err(format!(
            "Failed to remove empty worktree directory {}: {error}",
            path.display()
        )),
    }
}

fn restore_git_worktree(git_common_dir: &Path, path: &Path, reference: &str) -> Result<(), String> {
    ensure_concrete_absolute_path(path, "Worktree path")?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut command = git_common_dir_command(git_common_dir);
    command
        .args(["worktree", "add", "--detach"])
        .arg(path)
        .arg(reference);
    let output = command.output().map_err(|error| error.to_string())?;
    command_result(output).map(|_| ())
}

fn delete_snapshot_ref(git_common_dir: &Path, reference: &str) -> Result<(), String> {
    let mut command = git_common_dir_command(git_common_dir);
    command.args(["update-ref", "-d", reference]);
    let output = command.output().map_err(|error| error.to_string())?;
    command_result(output).map(|_| ())
}

fn git_common_dir_command(common_dir: &Path) -> Command {
    let mut command = git_command();
    // Git rejects an explicit GIT_DIR longer than PATH_MAX - 40 before loading
    // core.longpaths. Enter the directory and identify it with a short name.
    command.current_dir(common_dir).args(["--git-dir", "."]);
    command
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_COMMON_DIR");
    #[cfg(windows)]
    command.env("GIT_COMMON_DIR", strip_windows_verbatim_prefix(common_dir));
    command
}

fn git_command() -> Command {
    let mut command = Command::new("git");
    #[cfg(windows)]
    command.args(["-c", "core.longpaths=true"]);
    crate::process::hide_windows_console(&mut command);
    command
}

fn git_output(path: &Path, args: &[&str], envs: Option<&[(&str, &str)]>) -> Result<String, String> {
    let output = git_workspace_command(path, args, envs)
        .output()
        .map_err(|error| error.to_string())?;
    command_result(output)
}

fn git_workspace_command(path: &Path, args: &[&str], envs: Option<&[(&str, &str)]>) -> Command {
    let mut command = git_command();
    configure_git_common_dir(&mut command, path);
    command
        .arg("-c")
        .arg("core.bare=false")
        .arg("-C")
        .arg(path)
        .args(args);
    command.env_remove("GIT_DIR").env_remove("GIT_WORK_TREE");
    if let Some(envs) = envs {
        command.envs(envs.iter().copied());
    }
    command
}

fn configure_git_common_dir(command: &mut Command, _path: &Path) {
    command.env_remove("GIT_COMMON_DIR");
    #[cfg(windows)]
    if let Some((_, _, common_dir)) = super::util::git_metadata_directories(_path) {
        // Git for Windows disables long paths until repository config is loaded.
        // Its checkout child must find shared objects before reading commondir.
        // Git appends slash-separated config paths, which verbatim Windows
        // paths do not normalize. Pass the ordinary path to its path layer.
        command.env("GIT_COMMON_DIR", strip_windows_verbatim_prefix(&common_dir));
    }
}

fn command_result(output: std::process::Output) -> Result<String, String> {
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    crate::logging::log_executor_event(
        "runtime worktree git command failed",
        &[
            ("exit_code", output.status.to_string()),
            (
                "stderr",
                crate::agents::git_workspace::git_output_summary(&stderr),
            ),
        ],
    );
    Err(stderr.trim().to_owned())
}

#[derive(Clone, Debug)]
struct WorktreeValidationFailure {
    code: &'static str,
    message: String,
}

impl WorktreeValidationFailure {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

pub struct WorktreePlanSession {
    worktree_id: String,
    state: WorktreeState,
    root: PathBuf,
    root_writable: Result<(), WorktreeValidationFailure>,
}

impl WorktreePlanSession {
    pub fn plan_with_used_names(
        &self,
        source_path: &Path,
        git_ref: Option<&str>,
        used_dir_names: &mut HashSet<String>,
    ) -> Result<WorktreePlan, String> {
        let (repository, target_commit) =
            measure_stage(&self.worktree_id, "plan_preflight", || {
                let (preflight, resolved_commit) = worktree_preflight_with_options(
                    source_path,
                    git_ref,
                    &self.root,
                    Some(&self.root_writable),
                    true,
                );
                let repository = validated_repository_from_preflight(&preflight)?;
                let target_commit = match resolved_commit {
                    Some(commit) => commit,
                    None => resolve_git_commit(&repository.repo_root, git_ref)?,
                };
                Ok::<(RepositoryInfo, String), String>((repository, target_commit))
            })?;
        let relative_subpath = compute_relative_subpath(source_path, &repository.repo_root)?;
        let repository_name = repository
            .repo_root
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty())
            .unwrap_or("repository");
        ensure_safe_root(&self.root)?;
        let dir_name = allocate_worktree_dir_name(
            &self.root,
            &self.worktree_id,
            repository_name,
            &repository.repo_root_fingerprint,
            used_dir_names,
            &self.state,
            &repository.git_common_dir,
        )?;
        let path = self.root.join(&self.worktree_id).join(dir_name);
        ensure_managed_path(&path, &self.state.known_roots)?;
        Ok(WorktreePlan {
            source_path: repository.repo_root,
            relative_subpath,
            path,
            repo_root_fingerprint: repository.repo_root_fingerprint,
            target_commit,
        })
    }
}

pub(crate) fn is_git_repository(path: &Path) -> bool {
    repository_info(path).is_ok()
}

pub(crate) fn repo_root_and_fingerprint(path: &Path) -> Option<(PathBuf, String)> {
    repository_info(path)
        .ok()
        .map(|info| (info.repo_root, info.repo_root_fingerprint))
}

fn worktree_preflight(
    source_path: &Path,
    git_ref: Option<&str>,
    worktree_root: &Path,
) -> WorktreePreflight {
    worktree_preflight_with_options(source_path, git_ref, worktree_root, None, false).0
}

fn worktree_preflight_with_options(
    source_path: &Path,
    git_ref: Option<&str>,
    worktree_root: &Path,
    prechecked_root_writable: Option<&Result<(), WorktreeValidationFailure>>,
    resolve_commit: bool,
) -> (WorktreePreflight, Option<String>) {
    let git_ref = git_ref
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    let source_metadata = fs::metadata(source_path);
    let source_exists = source_metadata.is_ok();
    let source_directory = source_metadata
        .as_ref()
        .map(|metadata| metadata.is_dir())
        .unwrap_or(false);
    let owned_root_writable;
    let root_writable = match prechecked_root_writable {
        Some(checked) => checked,
        None => {
            owned_root_writable = probe_directory_writable(worktree_root)
                .map_err(|error| WorktreeValidationFailure::new("worktree_root_unwritable", error));
            &owned_root_writable
        }
    };
    let mut response = WorktreePreflight {
        supported: true,
        source_path: source_path.display().to_string(),
        source_exists,
        source_directory,
        git_repository: false,
        git_common_dir_valid: false,
        git_common_dir_writable: false,
        repo_root: None,
        git_common_dir: None,
        repo_root_fingerprint: None,
        git_ref: git_ref.clone(),
        ref_valid: git_ref.as_ref().map(|_| false),
        writable: false,
        resolved_worktree_root: worktree_root.display().to_string(),
        error_code: None,
        error: None,
    };

    let repository = repository_info(source_path).map_err(|error| {
        if !source_exists {
            WorktreeValidationFailure::new(
                "worktree_source_missing",
                format!("Source path {} does not exist", source_path.display()),
            )
        } else if !source_directory {
            WorktreeValidationFailure::new(
                "worktree_source_missing",
                format!("Source path {} is not a directory", source_path.display()),
            )
        } else {
            error
        }
    });

    let mut validation_error = None;
    let mut resolved_commit = None;
    match repository {
        Ok(repository) => {
            response.source_path = repository.source_path.display().to_string();
            response.git_repository = true;
            response.git_common_dir_valid = true;
            response.repo_root = Some(repository.repo_root.display().to_string());
            response.git_common_dir = Some(repository.git_common_dir.display().to_string());
            response.repo_root_fingerprint = Some(repository.repo_root_fingerprint);

            let common_dir_writable =
                probe_directory_writable(&repository.git_common_dir).map_err(|error| {
                    WorktreeValidationFailure::new(
                        "worktree_git_common_dir_unwritable",
                        format!(
                            "Git common directory {} is not writable: {error}",
                            repository.git_common_dir.display()
                        ),
                    )
                });
            response.git_common_dir_writable = common_dir_writable.is_ok();
            if let Err(error) = common_dir_writable {
                validation_error = Some(error);
            }

            if let Some(git_ref) = git_ref.as_deref() {
                match resolve_git_commit(&repository.repo_root, Some(git_ref)) {
                    Ok(commit) => {
                        response.ref_valid = Some(true);
                        resolved_commit = Some(commit);
                    }
                    Err(error) if error.starts_with("worktree_invalid_ref:") => {
                        validation_error.get_or_insert_with(|| {
                            WorktreeValidationFailure::new(
                                "worktree_ref_not_found",
                                format!("Git ref {git_ref} was not found"),
                            )
                        });
                    }
                    Err(error) => {
                        validation_error.get_or_insert_with(|| {
                            WorktreeValidationFailure::new("worktree_ref_not_found", error)
                        });
                    }
                }
            } else if resolve_commit {
                match resolve_git_commit(&repository.repo_root, None) {
                    Ok(commit) => resolved_commit = Some(commit),
                    Err(error) => {
                        validation_error.get_or_insert_with(|| {
                            WorktreeValidationFailure::new("worktree_invalid_ref", error)
                        });
                    }
                }
            }
        }
        Err(error) => validation_error = Some(error),
    }

    if let Err(error) = root_writable.as_ref() {
        validation_error.get_or_insert_with(|| error.clone());
    }
    response.writable =
        root_writable.is_ok() && response.git_common_dir_writable && validation_error.is_none();
    if let Some(error) = validation_error {
        response.error_code = Some(error.code.to_owned());
        response.error = Some(error.message);
    }
    (response, resolved_commit)
}

fn persistent_storage_unverified_preflight(
    source_path: &Path,
    git_ref: Option<&str>,
    worktree_root: &Path,
) -> WorktreePreflight {
    let source_metadata = fs::metadata(source_path);
    WorktreePreflight {
        supported: false,
        source_path: source_path.display().to_string(),
        source_exists: source_metadata.is_ok(),
        source_directory: source_metadata
            .as_ref()
            .map(|metadata| metadata.is_dir())
            .unwrap_or(false),
        git_repository: false,
        git_common_dir_valid: false,
        git_common_dir_writable: false,
        repo_root: None,
        git_common_dir: None,
        repo_root_fingerprint: None,
        git_ref: git_ref
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned),
        ref_valid: None,
        writable: false,
        resolved_worktree_root: worktree_root.display().to_string(),
        error_code: Some("worktree_persistent_storage_unverified".to_owned()),
        error: Some("Persistent Worktree storage is not verified".to_owned()),
    }
}

fn validated_repository_from_preflight(
    preflight: &WorktreePreflight,
) -> Result<RepositoryInfo, String> {
    if let Some(code) = preflight.error_code.as_deref() {
        return Err(format!(
            "{code}: {}",
            preflight
                .error
                .as_deref()
                .unwrap_or("Worktree preflight failed")
        ));
    }
    let repo_root = preflight
        .repo_root
        .as_deref()
        .map(PathBuf::from)
        .ok_or_else(|| "worktree_source_not_git: Repository root is unavailable".to_owned())?;
    let git_common_dir = preflight
        .git_common_dir
        .as_deref()
        .map(PathBuf::from)
        .ok_or_else(|| "worktree_source_not_git: Git common directory is unavailable".to_owned())?;
    let repo_root_fingerprint = preflight.repo_root_fingerprint.clone().ok_or_else(|| {
        "worktree_source_not_git: Repository fingerprint is unavailable".to_owned()
    })?;
    Ok(RepositoryInfo {
        source_path: PathBuf::from(&preflight.source_path),
        repo_root,
        git_common_dir,
        repo_root_fingerprint,
    })
}

fn repository_fingerprint(git_common_dir: &Path) -> Result<String, WorktreeValidationFailure> {
    let metadata = fs::metadata(git_common_dir).map_err(|error| {
        WorktreeValidationFailure::new(
            "worktree_source_not_git",
            format!(
                "Failed to read Git common directory identity {}: {error}",
                git_common_dir.display()
            ),
        )
    })?;
    let mut hasher = Sha256::new();
    hasher.update(normalized_path_key(git_common_dir).as_bytes());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        hasher.update(metadata.dev().to_le_bytes());
        hasher.update(metadata.ino().to_le_bytes());
    }
    #[cfg(not(unix))]
    {
        let created = metadata
            .created()
            .ok()
            .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
            .map(|value| value.as_nanos())
            .unwrap_or_default();
        hasher.update(created.to_le_bytes());
        hasher.update(metadata.len().to_le_bytes());
    }
    Ok(format!("sha256:{:x}", hasher.finalize()))
}

fn repository_info(source_path: &Path) -> Result<RepositoryInfo, WorktreeValidationFailure> {
    let source_path = canonical_existing_dir(source_path)
        .map_err(|error| WorktreeValidationFailure::new("worktree_source_missing", error))?;
    let inside_work_tree = git_output(&source_path, &["rev-parse", "--is-inside-work-tree"], None)
        .map_err(|error| {
            WorktreeValidationFailure::new(
                "worktree_source_not_git",
                format!("Source path is not a Git working tree: {error}"),
            )
        })?;
    if inside_work_tree != "true" {
        return Err(WorktreeValidationFailure::new(
            "worktree_source_not_git",
            "Source path is not inside a Git working tree",
        ));
    }
    let repo_root = PathBuf::from(
        git_output(&source_path, &["rev-parse", "--show-toplevel"], None).map_err(|error| {
            WorktreeValidationFailure::new(
                "worktree_source_not_git",
                format!("Failed to resolve Git repository root: {error}"),
            )
        })?,
    );
    let repo_root = fs::canonicalize(&repo_root).map_err(|error| {
        WorktreeValidationFailure::new(
            "worktree_source_not_git",
            format!("Failed to canonicalize {}: {error}", repo_root.display()),
        )
    })?;
    if source_path != repo_root && !source_path.starts_with(&repo_root) {
        return Err(WorktreeValidationFailure::new(
            "worktree_source_changed",
            format!(
                "Source path {} is outside repository root {}",
                source_path.display(),
                repo_root.display()
            ),
        ));
    }
    let git_common_dir = git_common_dir(&repo_root).map_err(|error| {
        WorktreeValidationFailure::new(
            "worktree_source_not_git",
            format!("Failed to resolve Git common directory: {error}"),
        )
    })?;
    if !git_common_dir.is_dir() {
        return Err(WorktreeValidationFailure::new(
            "worktree_source_not_git",
            format!(
                "Git common directory {} is unavailable",
                git_common_dir.display()
            ),
        ));
    }
    let repo_root_fingerprint = repository_fingerprint(&git_common_dir)?;
    Ok(RepositoryInfo {
        source_path,
        repo_root,
        git_common_dir,
        repo_root_fingerprint,
    })
}

#[cfg(test)]
fn git_ref_exists(repo_root: &Path, git_ref: &str) -> Result<bool, String> {
    resolve_git_commit(repo_root, Some(git_ref))
        .map(|_| true)
        .or_else(|error| {
            if error.starts_with("worktree_invalid_ref:") {
                Ok(false)
            } else {
                Err(error)
            }
        })
}

pub(crate) fn resolve_git_commit(
    repo_root: &Path,
    git_ref: Option<&str>,
) -> Result<String, String> {
    let target = match git_ref.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => {
            if value.starts_with('-') || value.chars().any(char::is_control) {
                return Err(format!("worktree_invalid_ref: Invalid Git ref {value}"));
            }
            value
        }
        None => "HEAD",
    };
    let commit = format!("{target}^{{commit}}");
    let mut command = git_command();
    command
        .arg("-c")
        .arg("core.bare=false")
        .arg("-C")
        .arg(repo_root)
        .args(["rev-parse", "--verify", "--quiet", "--end-of-options"])
        .arg(commit)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE");
    let output = command.output().map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(format!(
            "worktree_invalid_ref: Git ref {target} is unavailable"
        ));
    }
    let oid = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if oid.is_empty() {
        return Err(format!(
            "worktree_invalid_ref: Git ref {target} is unavailable"
        ));
    }
    Ok(oid)
}

fn fingerprint_hex(fingerprint: &str) -> &str {
    fingerprint.strip_prefix("sha256:").unwrap_or(fingerprint)
}

pub(crate) fn target_dir_name_valid(
    dir_name: &str,
    repository_name: &str,
    fingerprint: &str,
) -> bool {
    if dir_name.is_empty()
        || dir_name == "."
        || dir_name == ".."
        || dir_name.contains('/')
        || dir_name.contains('\\')
    {
        return false;
    }
    if dir_name == repository_name {
        return true;
    }
    let Some(suffix) = dir_name
        .strip_prefix(repository_name)
        .and_then(|rest| rest.strip_prefix('-'))
    else {
        return false;
    };
    let hex = fingerprint_hex(fingerprint);
    (8..=64).contains(&suffix.len())
        && suffix.len() <= hex.len()
        && suffix
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        && hex.starts_with(suffix)
}

fn dir_candidate_conflicts(
    candidate_path: &Path,
    state: &WorktreeState,
    git_common_dir: &Path,
) -> bool {
    let key = target_identity_key(candidate_path);
    let expected_common = canonical_or_normalized(git_common_dir);
    if let Some(existing) = state.record_by_target_identity(&key) {
        if existing
            .git_common_dir
            .as_deref()
            .is_some_and(|dir| canonical_or_normalized(Path::new(dir)) != expected_common)
        {
            return true;
        }
    }
    if candidate_path.exists() {
        // Only disambiguate when the existing path is a Git repository belonging to
        // a different repo. Unknown plain directories must still reach prepare() and
        // fail closed with worktree_target_conflict.
        if let Ok(info) = repository_info(candidate_path) {
            if canonical_or_normalized(&info.git_common_dir) != expected_common {
                return true;
            }
        }
    }
    false
}

fn dir_name_identity_key(name: &str) -> String {
    name.to_lowercase()
}

fn allocate_worktree_dir_name(
    root: &Path,
    worktree_id: &str,
    repository_name: &str,
    fingerprint: &str,
    used_dir_names: &mut HashSet<String>,
    state: &WorktreeState,
    git_common_dir: &Path,
) -> Result<String, String> {
    let container = root.join(worktree_id);
    let base_key = dir_name_identity_key(repository_name);
    if !used_dir_names.contains(&base_key)
        && !dir_candidate_conflicts(&container.join(repository_name), state, git_common_dir)
    {
        used_dir_names.insert(base_key);
        return Ok(repository_name.to_owned());
    }
    let hex = fingerprint_hex(fingerprint);
    for prefix_len in [8_usize, 12, 16, 20, 24, 32, 48, 64] {
        let len = prefix_len.min(hex.len());
        if len < 8 {
            continue;
        }
        let candidate = format!("{repository_name}-{}", &hex[..len]);
        let candidate_key = dir_name_identity_key(&candidate);
        if !used_dir_names.contains(&candidate_key)
            && !dir_candidate_conflicts(&container.join(&candidate), state, git_common_dir)
        {
            used_dir_names.insert(candidate_key);
            return Ok(candidate);
        }
        if len == hex.len() {
            break;
        }
    }
    Err(worktree_target_conflict(format!(
        "Cannot allocate unique worktree directory name for {repository_name} in task {worktree_id}"
    )))
}

pub(crate) fn compute_relative_subpath(
    source_path: &Path,
    repo_root: &Path,
) -> Result<PathBuf, String> {
    let canonical_source = canonical_or_normalized(source_path);
    let canonical_repo = canonical_or_normalized(repo_root);
    let relative = Path::new(&canonical_source)
        .strip_prefix(Path::new(&canonical_repo))
        .map_err(|_| {
            format!(
                "worktree_source_invalid: Source path {} is outside repository root {}",
                source_path.display(),
                repo_root.display()
            )
        })?;
    for component in relative.components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err(format!(
                "worktree_source_invalid: Invalid repository subpath {}",
                relative.display()
            ));
        }
    }
    Ok(relative.to_path_buf())
}

pub(crate) fn resolve_scoped_worktree_path(
    worktree_root: &Path,
    relative_subpath: &Path,
) -> Result<PathBuf, String> {
    if relative_subpath.as_os_str().is_empty() {
        return Ok(worktree_root.to_path_buf());
    }
    for component in relative_subpath.components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err(format!(
                "worktree_subpath_invalid: Invalid worktree subpath {}",
                relative_subpath.display()
            ));
        }
    }
    let scoped = worktree_root.join(relative_subpath);
    if !scoped.is_dir() {
        return Err(format!(
            "worktree_subpath_missing: Directory {} does not exist in the selected worktree branch",
            relative_subpath.display()
        ));
    }
    let canonical_root = fs::canonicalize(worktree_root).map_err(|error| error.to_string())?;
    let canonical_scoped = fs::canonicalize(&scoped).map_err(|error| error.to_string())?;
    if !canonical_scoped.starts_with(&canonical_root) {
        return Err(format!(
            "worktree_subpath_invalid: Directory {} escapes worktree root",
            relative_subpath.display()
        ));
    }
    Ok(scoped)
}

fn probe_directory_writable(path: &Path) -> Result<(), String> {
    ensure_safe_root(path)?;
    let probe_parent = if path.exists() {
        let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(format!("{} is not a regular directory", path.display()));
        }
        path.to_path_buf()
    } else {
        let mut ancestor = path.parent();
        loop {
            let Some(candidate) = ancestor else {
                return Err(format!(
                    "No existing parent is available for {}",
                    path.display()
                ));
            };
            if candidate.exists() {
                let metadata =
                    fs::symlink_metadata(candidate).map_err(|error| error.to_string())?;
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(format!(
                        "{} is not a regular directory",
                        candidate.display()
                    ));
                }
                break candidate.to_path_buf();
            }
            ancestor = candidate.parent();
        }
    };
    let probe_sequence = WORKTREE_WRITE_PROBE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let probe = probe_parent.join(format!(
        ".wegent-worktree-write-probe-{}-{}-{probe_sequence}",
        std::process::id(),
        now_ms()
    ));
    let result = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&probe)
        .and_then(|mut file| file.write_all(b"wegent"));
    let _ = fs::remove_file(&probe);
    result.map_err(|error| format!("{} is not writable: {error}", path.display()))
}

fn validate_existing_record_identity(
    record: &ManagedWorktree,
    path: &Path,
    worktree_id: &str,
    git_common_dir: &Path,
) -> Result<(), String> {
    if !record.worktree_id.is_empty() && record.worktree_id != worktree_id {
        return Err(worktree_target_conflict(format!(
            "Existing managed record belongs to worktree {}",
            record.worktree_id
        )));
    }
    if !record.path.is_empty() && !same_path(&record.path, &path.display().to_string()) {
        return Err(worktree_target_conflict(
            "Existing managed record points to a different path",
        ));
    }
    if let Some(record_common_dir) = record.git_common_dir.as_deref() {
        if canonical_or_normalized(Path::new(record_common_dir))
            != canonical_or_normalized(git_common_dir)
        {
            return Err(worktree_target_conflict(
                "Existing managed record belongs to another repository",
            ));
        }
    } else if let Some(record_source) = record.source_path.as_deref() {
        let record_repository = repository_info(Path::new(record_source))
            .map_err(|error| format!("{}: {}", error.code, error.message))?;
        if canonical_or_normalized(&record_repository.git_common_dir)
            != canonical_or_normalized(git_common_dir)
        {
            return Err(worktree_target_conflict(
                "Existing managed record belongs to another repository",
            ));
        }
    }
    Ok(())
}

fn validate_existing_worktree_identity(
    source_path: &Path,
    path: &Path,
    worktree_id: &str,
    expected_git_common_dir: &Path,
) -> Result<(), String> {
    if path
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        != Some(worktree_id)
    {
        return Err(worktree_target_conflict(format!(
            "Existing path {} does not belong to worktree {worktree_id}",
            path.display()
        )));
    }
    let git_marker = fs::symlink_metadata(path.join(".git")).map_err(|error| {
        worktree_target_conflict(format!(
            "Existing path {} is not a linked Git worktree: {error}",
            path.display()
        ))
    })?;
    if git_marker.file_type().is_symlink() || !git_marker.is_file() {
        return Err(worktree_target_conflict(format!(
            "Existing path {} is not a linked Git worktree",
            path.display()
        )));
    }
    let target_repository = repository_info(path).map_err(|error| {
        worktree_target_conflict(format!(
            "Existing path {} is not a valid Git worktree: {}: {}",
            path.display(),
            error.code,
            error.message
        ))
    })?;
    let canonical_path = fs::canonicalize(path).map_err(|error| error.to_string())?;
    if target_repository.repo_root != canonical_path {
        return Err(worktree_target_conflict(format!(
            "Existing path {} is not a Git worktree root",
            path.display()
        )));
    }
    if canonical_or_normalized(&target_repository.git_common_dir)
        != canonical_or_normalized(expected_git_common_dir)
    {
        return Err(worktree_target_conflict(format!(
            "Existing path {} belongs to another repository",
            path.display()
        )));
    }
    // Record validation uses the checkout itself as its source.
    if source_path == path {
        return Ok(());
    }
    let source_repository = repository_info(source_path)
        .map_err(|error| format!("{}: {}", error.code, error.message))?;
    if canonical_or_normalized(&source_repository.git_common_dir)
        != canonical_or_normalized(expected_git_common_dir)
    {
        return Err(
            "worktree_source_changed: Source repository identity changed during preparation"
                .to_owned(),
        );
    }
    Ok(())
}

fn worktree_target_conflict(message: impl AsRef<str>) -> String {
    format!("worktree_target_conflict: {}", message.as_ref())
}

fn normalize_device_id(device_id: &str) -> String {
    let device_id = device_id.trim();
    if device_id.is_empty() {
        "local-device".to_owned()
    } else {
        device_id.to_owned()
    }
}

fn validate_record_worktree_identity(record: &ManagedWorktree, path: &Path) -> Result<(), String> {
    let expected_git_common_dir = if let Some(git_common_dir) = record.git_common_dir.as_deref() {
        PathBuf::from(git_common_dir)
    } else if let Some(source_path) = record.source_path.as_deref() {
        repository_info(Path::new(source_path))
            .map_err(|error| format!("{}: {}", error.code, error.message))?
            .git_common_dir
    } else {
        return Err("Managed worktree repository identity is unavailable".to_owned());
    };
    // An established worktree is independent of the directory it was created from.
    // Keep validating its recorded repository identity, without requiring that
    // original source worktree to still exist.
    validate_existing_worktree_identity(path, path, &record.worktree_id, &expected_git_common_dir)
}

fn reconcile_worktree_state<'a>(
    records: impl Iterator<Item = &'a mut ManagedWorktree>,
) -> Vec<WorktreeReconciliation> {
    let mut reconciled = Vec::new();
    for record in records {
        let path = PathBuf::from(&record.path);
        if record.source_path.is_none() && path.exists() {
            record.source_path = source_repository_path(&path);
        }
        if record.pending_snapshot.is_some() && !path.exists() {
            if let Err(error) = record.reconcile_pending_snapshot() {
                record.last_error = Some(error);
            }
        }
        if record.state == STATE_PREPARING {
            let result = if path.exists() {
                validate_record_worktree_identity(record, &path)
            } else {
                Err("Worktree preparation was interrupted before the path was created".to_owned())
            };
            match result {
                Ok(()) => {
                    record.state = STATE_ACTIVE.to_owned();
                    record.preparation_owned_path = false;
                    record.last_error = Some(
                        "Recovered a worktree created before Executor interruption; runtime was not resumed"
                            .to_owned(),
                    );
                }
                Err(error) => {
                    record.state = STATE_FAILED.to_owned();
                    record.last_error = Some(error);
                }
            }
            record.updated_at = now_ms();
            reconciled.push(WorktreeReconciliation {
                record: record.clone(),
                interrupted_preparation: true,
            });
            continue;
        }
        if matches!(record.state.as_str(), STATE_ACTIVE | STATE_FAILED)
            && !record.preparation_owned_path
            && path.exists()
        {
            match validate_record_worktree_identity(record, &path) {
                Ok(()) if record.state == STATE_FAILED => {
                    record.state = STATE_ACTIVE.to_owned();
                    record.last_error = None;
                    record.updated_at = now_ms();
                }
                Err(error) => {
                    record.state = STATE_FAILED.to_owned();
                    record.last_error = Some(error);
                    record.updated_at = now_ms();
                }
                _ => {}
            }
        }
    }
    reconciled
}

fn canonical_or_normalized(path: &Path) -> String {
    fs::canonicalize(path)
        .map(|path| normalized_path_key(&path))
        .unwrap_or_else(|_| normalized_path_key(path))
}

fn metadata_path(directory: &Path, value: &str) -> Result<PathBuf, String> {
    let absolute = fs::canonicalize(directory)
        .map_err(|error| error.to_string())?
        .join(value);
    let mut resolved = PathBuf::new();
    for component in absolute.components() {
        if component == std::path::Component::ParentDir {
            resolved.pop();
        } else {
            resolved.push(component);
        }
    }
    Ok(resolved)
}

fn discover_worktrees(state: &mut WorktreeState, device_id: &str) {
    let retired = state
        .records
        .values()
        .filter_map(|record| record.retired_checkout.as_deref())
        .map(normalized_path_key)
        .collect::<HashSet<_>>();
    let roots = state.known_roots.clone();
    for root in roots {
        let root = PathBuf::from(root);
        let Ok(ids) = fs::read_dir(&root) else {
            continue;
        };
        for id in ids.flatten().filter(|entry| entry.path().is_dir()) {
            let id_path = id.path();
            let Ok(repositories) = fs::read_dir(&id_path) else {
                continue;
            };
            for repository in repositories.flatten().filter(|entry| entry.path().is_dir()) {
                let path = repository.path();
                let key = normalized_path_key(&path);
                if retired.contains(&key) {
                    continue;
                }
                if let std::collections::hash_map::Entry::Vacant(entry) = state.records.entry(key) {
                    if let Some(record) = discovered_worktree_record(&path, device_id) {
                        entry.insert(record);
                    }
                }
            }
            let _ = remove_empty_directory(&id_path);
        }
    }
}

fn discovered_worktree_record(path: &Path, device_id: &str) -> Option<ManagedWorktree> {
    if !path.join(".git").is_file() {
        return None;
    }
    Some(ManagedWorktree {
        worktree_id: path.parent()?.file_name()?.to_string_lossy().into_owned(),
        device_id: device_id.to_owned(),
        path: path.display().to_string(),
        repository_name: path.file_name()?.to_string_lossy().into_owned(),
        ..ManagedWorktree::default()
    })
}

fn source_repository_path(worktree_path: &Path) -> Option<String> {
    let common_dir = git_common_dir(worktree_path).ok()?;
    if common_dir.file_name()?.to_str()? != ".git" {
        return None;
    }
    let repository = common_dir.parent()?;
    Some(
        fs::canonicalize(repository)
            .unwrap_or_else(|_| repository.to_path_buf())
            .display()
            .to_string(),
    )
}

fn git_common_dir(worktree_path: &Path) -> Result<PathBuf, String> {
    let common_dir = PathBuf::from(git_output(
        worktree_path,
        &["rev-parse", "--git-common-dir"],
        None,
    )?);
    let absolute = if common_dir.is_absolute() {
        common_dir
    } else {
        worktree_path.join(common_dir)
    };
    Ok(strip_windows_verbatim_prefix(
        &fs::canonicalize(&absolute).unwrap_or(absolute),
    ))
}

fn normalize_configured_root(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    let expanded = expand_home(value);
    if !expanded.is_absolute() {
        return Err("worktreeRoot must be an absolute path".to_owned());
    }
    ensure_safe_root(&expanded)?;
    Ok(expanded.display().to_string())
}

fn ensure_safe_root(root: &Path) -> Result<(), String> {
    ensure_concrete_absolute_path(root, "Worktree root")?;
    if root.parent().is_none() {
        return Err("Worktree root must be an absolute non-root directory".to_owned());
    }
    Ok(())
}

fn ensure_managed_path(path: &Path, roots: &[String]) -> Result<(), String> {
    ensure_managed_path_depth(path, roots, false)
}

fn ensure_managed_path_or_descendant(path: &Path, roots: &[String]) -> Result<(), String> {
    ensure_managed_path_depth(path, roots, true)
}

fn managed_worktree_root_for_path(path: &Path, roots: &[String]) -> Option<PathBuf> {
    ensure_concrete_absolute_path(path, "Worktree path").ok()?;
    roots.iter().find_map(|root| {
        let root_path = Path::new(root);
        ensure_safe_root(root_path).ok()?;
        let relative = path.strip_prefix(root_path).ok()?;
        let mut components = relative.components();
        let task_dir = components.next()?;
        let repo_dir = components.next()?;
        Some(root_path.join(task_dir).join(repo_dir))
    })
}

fn ensure_managed_path_depth(
    path: &Path,
    roots: &[String],
    allow_descendant: bool,
) -> Result<(), String> {
    ensure_concrete_absolute_path(path, "Worktree path")?;
    let matching_root = roots.iter().find_map(|root| {
        let root_path = Path::new(root);
        if ensure_safe_root(root_path).is_err() {
            return None;
        }
        let relative = path.strip_prefix(root_path).ok()?;
        let depth = relative.components().count();
        let depth_ok = if allow_descendant {
            depth >= 2
        } else {
            depth == 2
        };
        depth_ok.then_some(root_path)
    });
    let Some(matching_root) = matching_root else {
        return Err("Worktree path is outside managed roots".to_owned());
    };
    if path.exists() {
        let canonical = fs::canonicalize(path).map_err(|error| error.to_string())?;
        let canonical_root = fs::canonicalize(matching_root).map_err(|error| error.to_string())?;
        if !canonical.starts_with(&canonical_root)
            || contains_symlink_below_root(matching_root, path)?
        {
            return Err("Worktree path resolves outside managed roots".to_owned());
        }
    }
    Ok(())
}

fn ensure_concrete_absolute_path(path: &Path, label: &str) -> Result<(), String> {
    let has_placeholder = path.components().any(|component| {
        let value = component.as_os_str().to_string_lossy();
        value.starts_with('~')
            || value.starts_with('$')
            || (value.len() > 2 && value.starts_with('%') && value.ends_with('%'))
    });
    let has_parent_component = path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir));
    if !path.is_absolute() || has_placeholder || has_parent_component {
        return Err(format!(
            "{label} must be an expanded absolute path without placeholders"
        ));
    }
    Ok(())
}

fn contains_symlink_below_root(root: &Path, path: &Path) -> Result<bool, String> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| "Worktree path is outside managed roots".to_owned())?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        current.push(component.as_os_str());
        let metadata = fs::symlink_metadata(&current).map_err(|error| error.to_string())?;
        if metadata.file_type().is_symlink() {
            return Ok(true);
        }
    }
    Ok(false)
}

fn canonical_existing_dir(path: &Path) -> Result<PathBuf, String> {
    let canonical =
        fs::canonicalize(path).map_err(|error| format!("Invalid source path: {error}"))?;
    if !canonical.is_dir() {
        return Err("Source path must be a directory".to_owned());
    }
    Ok(canonical)
}

fn validate_worktree_id(value: &str) -> Result<(), String> {
    if value.is_empty()
        || !value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
    {
        return Err("worktreeId contains unsupported characters".to_owned());
    }
    Ok(())
}

fn remember_root(roots: &mut Vec<String>, root: &Path) {
    let value = normalized_path_key(root);
    if !roots
        .iter()
        .any(|item| normalized_path_key(Path::new(item)) == value)
    {
        roots.push(root.display().to_string());
    }
}

fn resolve_worktree_root(configured: &str) -> PathBuf {
    if !configured.trim().is_empty() {
        return expand_home(configured);
    }
    default_worktree_root()
}

fn default_worktree_root() -> PathBuf {
    crate::workspace_paths::worktrees_root()
}

fn expand_home(value: &str) -> PathBuf {
    if value == "~" {
        return home_dir();
    }
    value
        .strip_prefix("~/")
        .map(|rest| home_dir().join(rest))
        .unwrap_or_else(|| PathBuf::from(value))
}

fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(env::temp_dir)
}

fn target_identity_key(path: &Path) -> String {
    let key = normalized_path_key(path);
    if cfg!(any(windows, target_os = "macos")) {
        key.to_lowercase()
    } else {
        key
    }
}

fn normalized_path_key(path: &Path) -> String {
    let value = path.to_string_lossy();
    let value = if cfg!(windows) {
        value.replace('\\', "/")
    } else {
        value.into_owned()
    };
    value.trim_end_matches('/').to_owned()
}

pub(super) fn same_path(left: &str, right: &str) -> bool {
    association_path_key(left) == association_path_key(right)
}

pub(super) fn association_path_key(path: &str) -> String {
    if cfg!(windows) {
        return normalized_path_key(&crate::path_compat::strip_windows_verbatim_prefix(
            Path::new(path),
        ));
    }
    normalized_path_key(Path::new(path))
}

fn task_ids(tasks: &[RuntimeTaskLink]) -> HashSet<&str> {
    tasks
        .iter()
        .map(|task| task.local_task_id.as_str())
        .collect()
}

fn select_auto_prune_candidates(
    listed: Vec<(ManagedWorktree, Vec<RuntimeTaskLink>)>,
    tasks: &[RuntimeTaskLink],
    keep_count: usize,
) -> Vec<WorktreePruneCandidate> {
    let cutoff = now_ms().saturating_sub(AUTO_PRUNE_RECENT_UPDATE_MS);
    let task_ids = task_ids(tasks);
    let protected = tasks
        .iter()
        .filter(|task| task.running || task.updated_at > cutoff)
        .flat_map(|task| {
            task.associated_worktree_paths()
                .into_iter()
                .map(|path| association_path_key(&path))
        })
        .collect::<HashSet<_>>();
    let mut busy_repositories = listed
        .iter()
        .filter(|(_, linked_tasks)| linked_tasks.iter().any(|task| task.running))
        .filter_map(|(record, _)| repository_identity(record))
        .collect::<HashSet<_>>();
    busy_repositories.extend(tasks.iter().filter(|task| task.running).flat_map(|task| {
        task.associated_worktree_paths()
            .into_iter()
            .map(|path| association_path_key(&path))
    }));
    let mut orphaned = Vec::new();
    let mut archived = Vec::new();
    for (record, linked_tasks) in listed {
        if record.state != STATE_ACTIVE || record.permanent || record.retired_checkout.is_some() {
            continue;
        }
        if linked_tasks.is_empty() {
            // Discovery alone does not establish ownership. A prepared worktree
            // also gets time for its task to publish the resolved workspace path.
            if record.git_common_dir.is_some()
                && record.updated_at <= cutoff
                && !task_ids.contains(record.worktree_id.as_str())
            {
                orphaned.push(WorktreePruneCandidate {
                    record,
                    target: WorktreePruneTarget::OrphanedWorktree,
                });
            }
        } else if linked_tasks.iter().all(|task| task.status == "archived") {
            archived.push(WorktreePruneCandidate {
                record,
                target: WorktreePruneTarget::ArchivedWorktree,
            });
        }
    }
    orphaned
        .into_iter()
        .chain(archived.into_iter().skip(keep_count))
        .filter(|candidate| !protected.contains(&association_path_key(&candidate.record.path)))
        .filter(|candidate| {
            !repository_identity(&candidate.record)
                .is_some_and(|repository| busy_repositories.contains(&repository))
        })
        .collect()
}

fn remove_auto_prune_candidates<F>(
    candidates: Vec<WorktreePruneCandidate>,
    max_removals: usize,
    mut remove: F,
) -> WorktreePruneBatch
where
    F: FnMut(&WorktreePruneCandidate) -> Result<Option<ManagedWorktree>, String>,
{
    let mut batch = WorktreePruneBatch::default();
    let mut worktrees_removed = 0;
    let mut snapshots_removed = 0;
    let mut retirements_finished = 0;
    for candidate in candidates {
        let (removed_count, limit) = match candidate.target {
            WorktreePruneTarget::ExpiredSnapshot => {
                (&mut snapshots_removed, AUTO_PRUNE_SNAPSHOT_BATCH_SIZE)
            }
            WorktreePruneTarget::RetiredCheckout => {
                (&mut retirements_finished, AUTO_PRUNE_BATCH_SIZE)
            }
            _ => (&mut worktrees_removed, max_removals),
        };
        if *removed_count >= limit {
            continue;
        }
        match remove(&candidate) {
            Ok(Some(removed)) => {
                batch.removed.push(removed);
                *removed_count += 1;
            }
            Ok(None) => {}
            Err(error) => batch
                .errors
                .push(format!("{}: {error}", candidate.record.path)),
        }
    }
    batch
}

fn repository_identity(record: &ManagedWorktree) -> Option<String> {
    record
        .source_path
        .as_deref()
        .or(record.git_common_dir.as_deref())
        .map(association_path_key)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {

    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;
    use serde_json::Value;

    static TEST_DIRECTORY_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn default_settings_match_codex() {
        let settings = WorktreeSettings::default();
        assert!(settings.auto_cleanup_enabled);
        assert_eq!(settings.keep_count, 15);
        assert!(settings.worktree_root.is_empty());
    }

    #[test]
    fn capabilities_use_the_frozen_runtime_contract() {
        let root = test_directory("wegent-worktree-capabilities-test");
        let manager = WorktreeManager::new_for_device_with_storage(
            root.join("runtime-work/worktrees.json"),
            "device-local",
            true,
        );
        let capabilities = serde_json::to_value(manager.capabilities()).unwrap();

        assert_eq!(capabilities["version"], RUNTIME_WORKTREES_VERSION);
        assert_eq!(capabilities["managed"], true);
        assert_eq!(capabilities["deferredPrepare"], true);
        assert_eq!(capabilities["snapshots"], true);
        assert_eq!(capabilities["restore"], true);
        assert_eq!(capabilities["preflight"], true);
        assert_eq!(capabilities["reconcile"], true);
        assert_eq!(capabilities["persistentStorageVerified"], true);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn configured_root_must_be_absolute() {
        assert!(normalize_configured_root("relative/worktrees").is_err());
        assert!(normalize_configured_root("/").is_err());
        assert_eq!(normalize_configured_root("").unwrap(), "");
    }

    #[test]
    fn managed_path_requires_exact_worktree_depth() {
        let root = std::env::temp_dir().join("wegent-worktrees");
        let roots = vec![root.display().to_string()];
        assert!(ensure_managed_path(&root.join("id/repo"), &roots).is_ok());
        assert!(ensure_managed_path(&root.join("id"), &roots).is_err());
        assert!(
            ensure_managed_path(&std::env::temp_dir().join("outside/id/repo"), &roots).is_err()
        );
    }

    #[test]
    fn normalized_path_key_unifies_separators() {
        if cfg!(windows) {
            assert_eq!(
                normalized_path_key(Path::new(r"C:\wegent\worktrees\task-1\repository")),
                "C:/wegent/worktrees/task-1/repository"
            );
            assert_eq!(
                normalized_path_key(Path::new(r"C:\wegent\worktrees\")),
                "C:/wegent/worktrees"
            );
        } else {
            // On POSIX, backslash is a literal filename character and must not
            // be conflated with the path separator.
            assert_eq!(
                normalized_path_key(Path::new(r"/tmp/wegent-worktrees/task-1\repository")),
                r"/tmp/wegent-worktrees/task-1\repository"
            );
        }
        assert_eq!(
            normalized_path_key(Path::new("/tmp/wegent-worktrees/task-1/repository/")),
            "/tmp/wegent-worktrees/task-1/repository"
        );
    }

    #[test]
    fn managed_path_rejects_unexpanded_or_ambiguous_paths() {
        let root = std::env::temp_dir().join("wegent-worktrees");
        let roots = vec![root.display().to_string()];

        for path in [
            "/tmp/wegent-worktrees/$TASK/repo",
            "/tmp/wegent-worktrees/${TASK}/repo",
            "/tmp/wegent-worktrees/%TASK%/repo",
            "/tmp/wegent-worktrees/../outside/repo",
            "relative/worktrees/task/repo",
        ] {
            let path = if let Some(suffix) = path.strip_prefix("/tmp/wegent-worktrees/") {
                root.join(suffix)
            } else {
                PathBuf::from(path)
            };
            assert!(
                ensure_managed_path(&path, &roots).is_err(),
                "{} must not be accepted as a deletion target",
                path.display()
            );
        }
        for path in [
            "/tmp/wegent-worktrees/cost$analysis/repo",
            "/tmp/wegent-worktrees/100%done/repo",
        ] {
            assert!(
                ensure_managed_path(
                    &root.join(
                        Path::new(path)
                            .strip_prefix("/tmp/wegent-worktrees")
                            .unwrap()
                    ),
                    &roots
                )
                .is_ok(),
                "{path} is a concrete deletion target"
            );
        }
    }

    #[test]
    fn planned_path_does_not_create_the_worktree() {
        let root = test_directory("wegent-worktree-planned-path-test");
        let source = root.join("source");
        let managed_root = root.join("managed");
        initialize_repository(&source);
        fs::create_dir_all(&managed_root).unwrap();
        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        manager
            .save(&WorktreeState {
                version: STATE_VERSION,
                settings: WorktreeSettings {
                    worktree_root: managed_root.display().to_string(),
                    resolved_worktree_root: managed_root.display().to_string(),
                    ..WorktreeSettings::default()
                },
                known_roots: vec![managed_root.display().to_string()],
                records: HashMap::new(),
                ..WorktreeState::default()
            })
            .unwrap();

        let planned = manager.plan(&source, "task-1", None).unwrap().path;

        assert_eq!(planned, managed_root.join("task-1/source"));
        assert!(!planned.exists());
        assert!(manager.list(&[]).unwrap().is_empty());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn prepare_at_keeps_the_path_planned_before_settings_change() {
        let root = test_directory("wegent-worktree-stable-planned-path-test");
        let source = root.join("source");
        initialize_repository(&source);

        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        let original_root = root.join("original");
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(original_root.display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let planned = manager.plan(&source, "task-1", None).unwrap().path;
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(root.join("updated").display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();

        let record = manager
            .prepare_at(&source, "task-1", None, false, &planned)
            .unwrap();

        assert_eq!(PathBuf::from(record.path), planned);
        assert!(planned.exists());
        let _ = manager.delete(&planned, false);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn planned_prepare_rejects_a_repository_replaced_at_the_same_path() {
        let root = test_directory("wegent-worktree-source-replaced-test");
        let source = root.join("source");
        let replacement = root.join("replacement");
        initialize_repository(&source);
        initialize_repository(&replacement);
        let manager =
            WorktreeManager::new_for_device(root.join("runtime-work/worktrees.json"), "device-a");
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(root.join("managed").display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let plan = manager.plan(&source, "task-1", None).unwrap();
        fs::remove_dir_all(&source).unwrap();
        fs::rename(&replacement, &source).unwrap();

        let error = manager
            .prepare_planned(
                &source,
                "task-1",
                None,
                false,
                &plan.path,
                &plan.repo_root_fingerprint,
            )
            .unwrap_err();

        assert_eq!(
            error,
            "worktree_source_changed: Source repository identity changed after planning"
        );
        assert!(!plan.path.exists());
        assert!(manager.load().records.is_empty());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn unverified_persistent_storage_blocks_preflight_plan_and_prepare() {
        let root = test_directory("wegent-worktree-unverified-storage-test");
        let source = root.join("source");
        initialize_repository(&source);
        let manager = WorktreeManager::new_for_device_with_storage(
            root.join("runtime-work/worktrees.json"),
            "device-cloud",
            false,
        );
        let preflight = manager.preflight(&source, None);

        assert!(!manager.capabilities().persistent_storage_verified);
        assert!(!preflight.supported);
        assert!(!preflight.writable);
        assert_eq!(
            preflight.error_code.as_deref(),
            Some("worktree_persistent_storage_unverified")
        );
        for error in [
            manager.plan(&source, "task-1", None).unwrap_err(),
            manager.prepare(&source, "task-1", None, false).unwrap_err(),
        ] {
            assert_eq!(
                error,
                "worktree_persistent_storage_unverified: Persistent Worktree storage is not verified"
            );
        }
        assert!(!root.join("workspace/worktrees/task-1/source").exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn preflight_reports_repository_identity_without_creating_a_worktree() {
        let root = test_directory("wegent-worktree-preflight-test");
        let source = root.join("source");
        let managed_root = root.join("managed");
        initialize_repository(&source);
        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(managed_root.display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();

        let preflight = manager.preflight(&source, Some("HEAD"));

        assert!(preflight.supported);
        assert!(preflight.source_exists);
        assert!(preflight.source_directory);
        assert!(preflight.git_repository);
        assert!(preflight.git_common_dir_valid);
        assert!(preflight.git_common_dir_writable);
        assert_eq!(preflight.ref_valid, Some(true));
        assert!(preflight.writable);
        assert_eq!(preflight.error_code, None);
        let fingerprint = preflight.repo_root_fingerprint.unwrap();
        let digest = fingerprint
            .strip_prefix("sha256:")
            .expect("fingerprint must use the sha256 prefix");
        assert_eq!(digest.len(), 64);
        assert!(digest
            .chars()
            .all(|character| character.is_ascii_hexdigit()));
        assert!(manager.load().records.is_empty());
        assert_eq!(fs::read_dir(&managed_root).unwrap().count(), 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn preflight_rejects_an_unknown_git_ref() {
        let root = test_directory("wegent-worktree-preflight-ref-test");
        let source = root.join("source");
        initialize_repository(&source);
        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(root.join("managed").display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();

        let preflight = manager.preflight(&source, Some("refs/heads/missing"));

        assert!(preflight.git_repository);
        assert_eq!(preflight.ref_valid, Some(false));
        assert!(!preflight.writable);
        assert_eq!(
            preflight.error_code.as_deref(),
            Some("worktree_ref_not_found")
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn prepare_rejects_an_existing_plain_directory_and_persists_failure() {
        let root = test_directory("wegent-worktree-existing-directory-test");
        let source = root.join("source");
        initialize_repository(&source);
        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(root.join("managed").display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let planned = manager.plan(&source, "task-1", None).unwrap().path;
        fs::create_dir_all(&planned).unwrap();

        let error = manager
            .prepare_at(&source, "task-1", None, false, &planned)
            .unwrap_err();

        assert!(error.starts_with("worktree_target_conflict:"));
        let record = manager
            .load()
            .records
            .remove(&normalized_path_key(&planned))
            .expect("failed preparation must remain diagnosable");
        assert_eq!(record.state, STATE_FAILED);
        assert!(!record.preparation_owned_path);
        assert_eq!(record.last_error.as_deref(), Some(error.as_str()));
        assert!(manager
            .discard_failed_preparation(&planned, "task-1")
            .unwrap_err()
            .contains("Pre-existing target"));
        assert!(planned.exists(), "unknown directories must not be removed");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn discard_failed_preparation_removes_only_the_owned_partial_target() {
        let root = test_directory("wegent-worktree-owned-failed-preparation-test");
        let source = root.join("source");
        let managed_root = root.join("managed");
        let planned = managed_root.join("task-1/source");
        initialize_repository(&source);
        fs::create_dir_all(&planned).unwrap();
        fs::write(planned.join("partial.txt"), "partial\n").unwrap();
        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        let record = ManagedWorktree {
            worktree_id: "task-1".to_owned(),
            path: planned.display().to_string(),
            repository_name: "source".to_owned(),
            source_path: Some(source.display().to_string()),
            preparation_owned_path: true,
            state: STATE_FAILED.to_owned(),
            last_error: Some("interrupted".to_owned()),
            ..ManagedWorktree::default()
        };
        manager
            .save(&WorktreeState {
                version: STATE_VERSION,
                settings: WorktreeSettings {
                    worktree_root: managed_root.display().to_string(),
                    resolved_worktree_root: managed_root.display().to_string(),
                    ..WorktreeSettings::default()
                },
                known_roots: vec![managed_root.display().to_string()],
                records: HashMap::from([(normalized_path_key(&planned), record)]),
                ..WorktreeState::default()
            })
            .unwrap();

        let discarded = manager
            .discard_failed_preparation(&planned, "task-1")
            .unwrap()
            .expect("owned failed preparation should be discarded");

        assert_eq!(discarded.state, STATE_DELETED);
        assert!(!discarded.preparation_owned_path);
        assert!(!planned.exists());
        assert!(!planned.parent().unwrap().exists());
        let persisted = manager
            .load()
            .records
            .remove(&normalized_path_key(&planned))
            .unwrap();
        assert_eq!(persisted.state, STATE_DELETED);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn prepare_rejects_an_existing_worktree_from_another_repository() {
        let root = test_directory("wegent-worktree-wrong-repository-test");
        let source = root.join("source");
        let other = root.join("other");
        initialize_repository(&source);
        initialize_repository(&other);
        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(root.join("managed").display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let planned = manager.plan(&source, "task-1", None).unwrap().path;
        run_git(
            &other,
            &["worktree", "add", "--detach", planned.to_str().unwrap()],
        );

        let error = manager
            .prepare_at(&source, "task-1", None, false, &planned)
            .unwrap_err();

        assert!(error.contains("another repository"));
        let record = manager
            .load()
            .records
            .remove(&normalized_path_key(&planned))
            .expect("failed preparation must remain diagnosable");
        assert_eq!(record.state, STATE_FAILED);
        run_git(
            &other,
            &["worktree", "remove", "--force", planned.to_str().unwrap()],
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn reconcile_recovers_a_valid_preparing_worktree_without_resuming_runtime() {
        let root = test_directory("wegent-worktree-reconcile-valid-test");
        let source = root.join("source");
        initialize_repository(&source);
        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(root.join("managed").display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let plan = manager.plan(&source, "task-1", None).unwrap();
        run_git(
            &source,
            &["worktree", "add", "--detach", plan.path.to_str().unwrap()],
        );
        let repository = repository_info(&source).unwrap();
        let mut state = manager.load();
        state.records.insert(
            normalized_path_key(&plan.path),
            ManagedWorktree {
                worktree_id: "task-1".to_owned(),
                path: plan.path.display().to_string(),
                repository_name: "source".to_owned(),
                source_path: Some(repository.repo_root.display().to_string()),
                git_common_dir: Some(repository.git_common_dir.display().to_string()),
                state: STATE_PREPARING.to_owned(),
                ..ManagedWorktree::default()
            },
        );
        // A damaged, unrelated checkout must be diagnosed by inventory, without
        // adding its repository checks to interrupted turn recovery.
        let unrelated = root.join("managed/task-2/source");
        fs::create_dir_all(&unrelated).unwrap();
        let unrelated_key = normalized_path_key(&unrelated);
        state.records.insert(
            unrelated_key.clone(),
            ManagedWorktree {
                worktree_id: "task-2".to_owned(),
                path: unrelated.display().to_string(),
                source_path: Some(source.display().to_string()),
                git_common_dir: Some(repository.git_common_dir.display().to_string()),
                ..ManagedWorktree::default()
            },
        );
        manager.save(&state).unwrap();

        let reconciled = manager.reconcile().unwrap();

        assert_eq!(manager.load().records[&unrelated_key].state, STATE_ACTIVE);
        let inventory = manager.list(&[]).unwrap();
        assert!(inventory
            .iter()
            .any(|(record, _)| { record.worktree_id == "task-2" && record.state == STATE_FAILED }));
        assert_eq!(reconciled.len(), 1);
        assert!(reconciled[0].interrupted_preparation);
        assert_eq!(reconciled[0].record.state, STATE_ACTIVE);
        assert!(reconciled[0]
            .record
            .last_error
            .as_deref()
            .unwrap()
            .contains("runtime was not resumed"));
        run_git(
            &source,
            &["worktree", "remove", "--force", plan.path.to_str().unwrap()],
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn reconcile_marks_a_missing_preparing_worktree_failed() {
        let root = test_directory("wegent-worktree-reconcile-missing-test");
        let source = root.join("source");
        initialize_repository(&source);
        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(root.join("managed").display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let plan = manager.plan(&source, "task-1", None).unwrap();
        let repository = repository_info(&source).unwrap();
        let mut state = manager.load();
        state.records.insert(
            normalized_path_key(&plan.path),
            ManagedWorktree {
                worktree_id: "task-1".to_owned(),
                path: plan.path.display().to_string(),
                repository_name: "source".to_owned(),
                source_path: Some(repository.repo_root.display().to_string()),
                git_common_dir: Some(repository.git_common_dir.display().to_string()),
                state: STATE_PREPARING.to_owned(),
                ..ManagedWorktree::default()
            },
        );
        manager.save(&state).unwrap();

        let reconciled = manager.reconcile().unwrap();

        assert_eq!(reconciled.len(), 1);
        assert_eq!(reconciled[0].record.state, STATE_FAILED);
        assert!(reconciled[0]
            .record
            .last_error
            .as_deref()
            .unwrap()
            .contains("before the path was created"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn different_device_id_does_not_block_managed_worktree_operations() {
        let root = test_directory("wegent-worktree-device-id-metadata-test");
        let source = root.join("source");
        initialize_repository(&source);
        let state_path = root.join("runtime-work/worktrees.json");
        let manager = WorktreeManager::new_for_device(state_path.clone(), "device-a");
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(root.join("managed").display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let record = manager.prepare(&source, "task-1", None, false).unwrap();
        let key = normalized_path_key(Path::new(&record.path));
        let mut persisted: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        persisted["records"][&key]["deviceId"] = Value::String("legacy-device".to_owned());
        fs::write(&state_path, serde_json::to_vec_pretty(&persisted).unwrap()).unwrap();

        let restarted = WorktreeManager::new_for_device(state_path.clone(), "device-b");
        restarted.reconcile().unwrap();

        let persisted: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        assert_eq!(persisted["records"][&key]["deviceId"], "legacy-device");
        let deleted = restarted.delete(Path::new(&record.path), true).unwrap();
        assert_eq!(deleted.device_id, "legacy-device");
        let restored = restarted.restore(Path::new(&record.path)).unwrap();
        assert_eq!(restored.device_id, "legacy-device");
        restarted.delete(Path::new(&record.path), false).unwrap();
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn managed_path_rejects_symlinks_below_the_managed_root() {
        let root = test_directory("wegent-worktree-symlink-test");
        let managed_root = root.join("managed");
        let target = managed_root.join("target/repo");
        fs::create_dir_all(&managed_root).unwrap();
        fs::create_dir_all(&target).unwrap();
        std::os::unix::fs::symlink(managed_root.join("target"), managed_root.join("task")).unwrap();
        let roots = vec![managed_root.display().to_string()];

        assert!(ensure_managed_path(&managed_root.join("task/repo"), &roots).is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn snapshot_delete_and_restore_preserve_uncommitted_files() {
        let root = test_directory("wegent-worktree-test");
        let source = root.join("source");
        fs::create_dir_all(&source).unwrap();
        run_git(&source, &["init"]);
        run_git(&source, &["config", "core.autocrlf", "false"]);
        run_git(&source, &["config", "user.name", "Wegent Test"]);
        run_git(&source, &["config", "user.email", "test@wegent.local"]);
        fs::write(source.join("tracked.txt"), "base\n").unwrap();
        run_git(&source, &["add", "."]);
        run_git(&source, &["commit", "-m", "base"]);

        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(root.join("managed").display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let record = manager.prepare(&source, "task-1", None, false).unwrap();
        let path = PathBuf::from(&record.path);
        fs::write(path.join("tracked.txt"), "changed\n").unwrap();
        fs::write(path.join("untracked.txt"), "new\n").unwrap();

        let deleted = manager.delete(&path, true).unwrap();
        assert_eq!(deleted.state, "restorable");
        assert!(!path.exists());
        assert_eq!(
            manager.snapshot_source_for(&path),
            Some(WorktreeSnapshotSource {
                git_common_dir: PathBuf::from(
                    deleted
                        .git_common_dir
                        .clone()
                        .expect("snapshot must retain its Git common directory")
                ),
                reference: deleted
                    .snapshot_ref
                    .clone()
                    .expect("snapshot must retain its reference"),
            })
        );
        assert!(
            !path.parent().unwrap().exists(),
            "deleting a worktree must remove its empty runtime container"
        );

        manager.restore(&path).unwrap();
        assert_eq!(
            fs::read_to_string(path.join("tracked.txt")).unwrap(),
            "changed\n"
        );
        assert_eq!(
            fs::read_to_string(path.join("untracked.txt")).unwrap(),
            "new\n"
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn delete_without_snapshot_forgets_record_and_existing_snapshot_ref() {
        let root = test_directory("wegent-worktree-terminal-cleanup-test");
        let source = root.join("source");
        initialize_repository(&source);
        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(root.join("managed").display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let record = manager.prepare(&source, "task-1", None, false).unwrap();
        let path = PathBuf::from(&record.path);
        fs::write(path.join("untracked.txt"), "new\n").unwrap();

        let snapshotted = manager.delete(&path, true).unwrap();
        let snapshot_ref = snapshotted
            .snapshot_ref
            .clone()
            .expect("snapshot deletion must retain a restorable reference");
        manager.restore(&path).unwrap();
        let git_dir = Path::new(snapshotted.git_common_dir.as_deref().unwrap());
        let ref_lock = git_dir.join(format!("{snapshot_ref}.lock"));
        fs::write(&ref_lock, "").unwrap();
        fs::write(path.join("untracked.txt"), "replacement\n").unwrap();
        assert!(manager.delete(&path, true).is_err());
        let registered = &manager.load().records[&normalized_path_key(&path)];
        assert_eq!(registered.snapshot_commit, snapshotted.snapshot_commit);
        assert!(registered.pending_snapshot.is_some());
        assert!(path.exists());
        fs::remove_file(ref_lock).unwrap();

        let deleted = manager.delete(&path, false).unwrap();

        assert_eq!(deleted.state, STATE_DELETED);
        assert_eq!(deleted.snapshot_ref, None);
        assert_eq!(deleted.snapshot_commit, None);
        assert_eq!(deleted.snapshot_at, None);
        assert!(!path.exists());
        assert!(!manager
            .load()
            .records
            .contains_key(&normalized_path_key(&path)));
        assert!(manager.list(&[]).unwrap().is_empty());
        assert!(git_output(&source, &["rev-parse", "--verify", &snapshot_ref], None).is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn discovery_removes_legacy_empty_worktree_containers() {
        let root = test_directory("wegent-empty-worktree-container-test");
        let managed_root = root.join("managed");
        let empty_container = managed_root.join("stale-task");
        fs::create_dir_all(&empty_container).unwrap();
        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(managed_root.display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();

        manager.list(&[]).unwrap();

        assert!(
            !empty_container.exists(),
            "discovering worktrees must remove legacy empty runtime containers"
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn auto_prune_recovers_registered_orphans_without_a_task_record() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        initialize_repository(&source);
        let manager = WorktreeManager::new(root.path().join("runtime-work/worktrees.json"));
        let worktree_root = root.path().join("managed");
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(worktree_root.display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let orphan = manager.prepare(&source, "orphan", None, false).unwrap();
        let permanent = manager.prepare(&source, "permanent", None, true).unwrap();
        let recent = manager.prepare(&source, "recent", None, false).unwrap();
        let relocated = manager.prepare(&source, "relocated", None, false).unwrap();
        let ignored = manager.prepare(&source, "ignored", None, false).unwrap();
        let staged = manager.prepare(&source, "staged", None, false).unwrap();
        let nested = manager.prepare(&source, "nested", None, false).unwrap();
        let nested_repository = Path::new(&nested.path).join("repository");
        initialize_repository(&nested_repository);
        let interrupted = manager
            .prepare(&source, "interrupted", None, false)
            .unwrap();
        let interrupted_path = Path::new(&interrupted.path);
        let interrupted_snapshot = snapshot_worktree(interrupted_path, root.path(), false)
            .unwrap()
            .unwrap();
        git_output(
            interrupted_path,
            &[
                "update-ref",
                &interrupted_snapshot.reference,
                &interrupted_snapshot.commit,
            ],
            None,
        )
        .unwrap();
        let retired = interrupted_path
            .with_file_name(format!("{RETIRED_CHECKOUT_PREFIX}{}", uuid::Uuid::new_v4()));
        fs::rename(interrupted_path, &retired).unwrap();
        let staged_path = Path::new(&staged.path);
        fs::write(staged_path.join("tracked.txt"), "only staged\n").unwrap();
        git_output(staged_path, &["add", "tracked.txt"], None).unwrap();
        fs::write(staged_path.join("tracked.txt"), "base\n").unwrap();
        let ignored_path = Path::new(&ignored.path);
        fs::write(ignored_path.join(".gitignore"), "local-data\n").unwrap();
        fs::write(ignored_path.join("local-data"), "not in the snapshot\n").unwrap();
        let discovered = worktree_root.join("discovered/source");
        fs::create_dir_all(discovered.parent().unwrap()).unwrap();
        add_git_worktree(&source, &discovered, None).unwrap();
        let mut state = manager.load();
        let interrupted_record = state
            .records
            .get_mut(&normalized_path_key(interrupted_path))
            .unwrap();
        interrupted_record.promote_snapshot(interrupted_snapshot);
        interrupted_record.retired_checkout = Some(retired.clone());
        for record in [&orphan, &permanent, &relocated, &ignored, &staged, &nested] {
            let key = normalized_path_key(Path::new(&record.path));
            state.records.get_mut(&key).unwrap().updated_at = 1;
        }
        manager.save(&state).unwrap();
        let path = Path::new(&orphan.path);
        fs::write(path.join("tracked.txt"), "uncommitted change\n").unwrap();
        let mut owner = task_link("relocated");
        owner.workspace_path = source.display().to_string();
        let store = RuntimeWorkStore::new(root.path().join("runtime-work/index.json"));
        store.upsert_task(owner);
        let tasks = &store.list_task_summaries(true);
        let stale_candidate = manager
            .prune_candidates(tasks, true, &HashMap::new())
            .unwrap()
            .candidates
            .into_iter()
            .find(|candidate| candidate.record.path == orphan.path)
            .unwrap();
        let mut late_owner = task_link("late-owner");
        late_owner.workspace_path = orphan.path.clone();
        store.upsert_task(late_owner);
        assert!(manager
            .delete_prune_candidate(&stale_candidate, &store, &mut None)
            .unwrap()
            .is_none());
        let stale_archive = WorktreePruneCandidate {
            record: stale_candidate.record.clone(),
            target: WorktreePruneTarget::ArchivedWorktree,
        };
        assert!(manager
            .delete_prune_candidate(&stale_archive, &store, &mut None)
            .unwrap()
            .is_none());
        assert!(path.exists());
        store.delete_task("late-owner");
        let batch = manager.prune_auto_batch(tasks, &store).unwrap();
        assert!(batch.errors.is_empty(), "{:?}", batch.errors);
        assert_eq!(batch.removed.len(), 2);
        assert!(batch
            .removed
            .iter()
            .any(|record| record.path == orphan.path));
        assert!(batch
            .removed
            .iter()
            .any(|record| record.path == interrupted.path));
        assert!(!path.parent().unwrap().exists());
        assert!(!retired.exists());
        for retained in [
            Path::new(&permanent.path),
            Path::new(&recent.path),
            Path::new(&relocated.path),
            ignored_path,
            staged_path,
            Path::new(&nested.path),
            discovered.as_path(),
        ] {
            assert!(retained.exists(), "{}", retained.display());
        }
        manager.restore(path).unwrap();
        assert!(manager
            .delete_prune_candidate(&stale_candidate, &store, &mut None)
            .unwrap()
            .is_none());
        assert_eq!(
            fs::read_to_string(path.join("tracked.txt")).unwrap(),
            "uncommitted change\n"
        );
        let batch = manager.prune_auto_batch(tasks, &store).unwrap();
        assert!(batch.removed.is_empty());
        assert!(batch.errors.is_empty(), "{:?}", batch.errors);
        assert!(ignored_path.join("local-data").exists());
        assert!(nested_repository.join(".git").is_dir());
        assert_eq!(
            git_output(staged_path, &["show", ":tracked.txt"], None).unwrap(),
            "only staged"
        );
    }

    #[test]
    fn retired_checkout_keeps_late_edits_and_clears_missing_git_registration() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        initialize_repository(&source);
        let manager = WorktreeManager::new(root.path().join("runtime-work/worktrees.json"));
        manager
            .update_settings(WorktreeSettingsPatch {
                worktree_root: Some(root.path().join("managed").display().to_string()),
                ..WorktreeSettingsPatch::default()
            })
            .unwrap();
        let mut record = manager.prepare(&source, "task", None, false).unwrap();
        let path = PathBuf::from(&record.path);
        let retired =
            path.with_file_name(format!("{RETIRED_CHECKOUT_PREFIX}{}", uuid::Uuid::new_v4()));
        let target = retired.to_str().unwrap();
        git_output(
            &path,
            &["config", "filter.wgtest.clean", "printf filtered"],
            None,
        )
        .unwrap();
        fs::write(path.join(".gitattributes"), "tracked.txt filter=wgtest\n").unwrap();
        let filtered = snapshot_worktree(&path, root.path(), true)
            .unwrap()
            .unwrap();
        assert!(!cleanup::checkout_matches_snapshot(&path, &filtered.commit, root.path()).unwrap());
        git_output(&path, &["config", "--unset", "filter.wgtest.clean"], None).unwrap();
        git_output(
            &path,
            &["config", "filter.wgtest.smudge", "printf rewritten"],
            None,
        )
        .unwrap();
        let smudged = snapshot_worktree(&path, root.path(), true)
            .unwrap()
            .unwrap();
        assert!(!cleanup::checkout_matches_snapshot(&path, &smudged.commit, root.path()).unwrap());
        fs::remove_file(path.join(".gitattributes")).unwrap();
        let snapshot = snapshot_worktree(&path, root.path(), true)
            .unwrap()
            .unwrap();
        let captured_head = git_output(&path, &["rev-parse", "HEAD"], None).unwrap();
        run_git(&path, &["commit", "--allow-empty", "-m", "new head"]);
        assert!(!cleanup::checkout_matches_snapshot(&path, &snapshot.commit, root.path()).unwrap());
        run_git(&path, &["reset", "--soft", &captured_head]);

        run_git(&source, &["config", "core.autocrlf", "true"]);
        assert!(!cleanup::checkout_matches_snapshot(&path, &snapshot.commit, root.path()).unwrap());
        run_git(&source, &["config", "core.autocrlf", "false"]);

        #[cfg(unix)]
        {
            fs::write(path.join(" "), "staged only").unwrap();
            run_git(&path, &["add", "--", " "]);
            fs::remove_file(path.join(" ")).unwrap();
            assert!(
                !cleanup::checkout_matches_snapshot(&path, &snapshot.commit, root.path()).unwrap()
            );
            run_git(&path, &["reset", "HEAD", "--", " "]);
        }

        record.promote_snapshot(snapshot);
        record.retired_checkout = Some(retired.clone());
        manager.save_worktree_cleanup_record(&record, true).unwrap();
        git_output(&source, &["worktree", "move", &record.path, target], None).unwrap();
        fs::write(retired.join("tracked.txt"), "late change\n").unwrap();
        record = manager.restore(&path).unwrap();
        assert!(record.retired_checkout.is_none());
        assert_eq!(
            fs::read_to_string(path.join("tracked.txt")).unwrap(),
            "late change\n"
        );
        record.retired_checkout = Some(retired.clone());
        git_output(&source, &["worktree", "move", &record.path, target], None).unwrap();
        fs::remove_dir_all(&retired).unwrap();
        assert!(manager.remove_retired_checkout(&mut record).unwrap());
        assert!(
            !git_output(&source, &["worktree", "list", "--porcelain"], None)
                .unwrap()
                .contains(target)
        );
    }

    #[test]
    fn auto_prune_runs_with_active_tasks_and_avoids_their_repository() {
        let source_a = "/tmp/source-a";
        let source_b = "/tmp/source-b";
        let newest_a = worktree_record("newest-a", source_a, 30);
        let old_a = worktree_record("old-a", source_a, 20);
        let old_b = worktree_record("old-b", source_b, 10);
        let running_b = worktree_record("running-b", source_b, 40);
        let archived = |id: &str, path: &str| {
            let mut task = task_link(id);
            task.status = "archived".to_owned();
            task.workspace_path = path.to_owned();
            task
        };
        let mut running_task = task_link("running");
        running_task.running = true;
        running_task.workspace_path = running_b.path.clone();
        let listed = vec![
            (
                newest_a.clone(),
                vec![archived("archived-newest-a", &newest_a.path)],
            ),
            (old_a.clone(), vec![archived("archived-old-a", &old_a.path)]),
            (old_b.clone(), vec![archived("archived-old-b", &old_b.path)]),
            (running_b, vec![running_task.clone()]),
        ];

        let selected = select_auto_prune_candidates(listed, &[running_task], 1);

        assert_eq!(
            selected
                .iter()
                .map(|candidate| candidate.record.path.as_str())
                .collect::<Vec<_>>(),
            vec![old_a.path.as_str()]
        );
    }

    #[test]
    fn auto_prune_avoids_source_repository_used_by_a_running_task() {
        let source_a = "/tmp/source-a";
        let source_b = "/tmp/source-b";
        let newest_a = worktree_record("newest-a", source_a, 30);
        let old_a = worktree_record("old-a", source_a, 20);
        let old_b = worktree_record("old-b", source_b, 10);
        let archived = |id: &str, path: &str| {
            let mut task = task_link(id);
            task.status = "archived".to_owned();
            task.workspace_path = path.to_owned();
            task
        };
        let listed = vec![
            (
                newest_a.clone(),
                vec![archived("archived-newest-a", &newest_a.path)],
            ),
            (old_a.clone(), vec![archived("archived-old-a", &old_a.path)]),
            (old_b.clone(), vec![archived("archived-old-b", &old_b.path)]),
        ];
        let mut running = task_link("running");
        running.running = true;
        running.workspace_path = source_a.to_owned();

        let selected = select_auto_prune_candidates(listed, &[running], 1);

        assert_eq!(
            selected
                .iter()
                .map(|candidate| candidate.record.path.as_str())
                .collect::<Vec<_>>(),
            vec![old_b.path.as_str()]
        );
    }

    #[test]
    fn auto_prune_skips_failed_candidate_and_removes_the_next_one() {
        let failed = worktree_record("failed", "/tmp/source-a", 20);
        let removable = worktree_record("removable", "/tmp/source-b", 10);

        let candidates = [failed.clone(), removable.clone()]
            .into_iter()
            .map(|record| WorktreePruneCandidate {
                record,
                target: WorktreePruneTarget::ArchivedWorktree,
            })
            .collect();
        let batch = remove_auto_prune_candidates(candidates, 1, |candidate| {
            if candidate.record.path == failed.path {
                Err("simulated delete failure".to_owned())
            } else {
                Ok(Some(candidate.record.clone()))
            }
        });

        assert_eq!(batch.removed.len(), 1);
        assert_eq!(batch.removed[0].path, removable.path);
        assert_eq!(batch.errors.len(), 1);
        assert!(batch.errors[0].contains(&failed.path));
    }

    #[test]
    fn discovered_worktree_includes_source_repository_path() {
        let root = test_directory("wegent-worktree-discovery-test");
        let source = root.join("source");
        fs::create_dir_all(&source).unwrap();
        run_git(&source, &["init"]);
        run_git(&source, &["config", "user.name", "Wegent Test"]);
        run_git(&source, &["config", "user.email", "test@wegent.local"]);
        fs::write(source.join("tracked.txt"), "base\n").unwrap();
        run_git(&source, &["add", "."]);
        run_git(&source, &["commit", "-m", "base"]);

        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        let managed_root = root.join("managed");
        fs::create_dir_all(&managed_root).unwrap();
        manager
            .save(&WorktreeState {
                version: STATE_VERSION,
                settings: WorktreeSettings {
                    worktree_root: managed_root.display().to_string(),
                    resolved_worktree_root: managed_root.display().to_string(),
                    ..WorktreeSettings::default()
                },
                known_roots: vec![managed_root.display().to_string()],
                records: HashMap::new(),
                ..WorktreeState::default()
            })
            .unwrap();
        let managed = managed_root.join("task-1/source");
        run_git(
            &source,
            &[
                "worktree",
                "add",
                "-b",
                "discovery-test",
                managed.to_str().unwrap(),
            ],
        );

        let discovered = manager.list(&[]).unwrap();
        assert_eq!(discovered.len(), 1);
        assert_eq!(
            discovered[0].0.source_path.as_deref(),
            Some(fs::canonicalize(&source).unwrap().to_str().unwrap())
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn source_path_lookup_survives_missing_worktree_git_metadata() {
        let root = test_directory("wegent-worktree-source-lookup-test");
        let manager = WorktreeManager::new(root.join("runtime-work/worktrees.json"));
        let worktree_path = root.join("managed/task-1/project");
        let source_path = root.join("source/project");
        let main_repo = root.join("main/project");
        let mut records = HashMap::new();
        records.insert(
            normalized_path_key(&worktree_path),
            ManagedWorktree {
                path: worktree_path.display().to_string(),
                source_path: Some(source_path.display().to_string()),
                git_common_dir: Some(main_repo.join(".git").display().to_string()),
                ..ManagedWorktree::default()
            },
        );
        manager
            .save(&WorktreeState {
                version: STATE_VERSION,
                records,
                ..WorktreeState::default()
            })
            .unwrap();

        assert_eq!(
            manager.source_path_resolver()(&worktree_path.display().to_string()),
            Some(source_path.display().to_string())
        );
        assert_eq!(
            manager.archive_root_resolver()(&worktree_path.display().to_string()),
            Some(main_repo.display().to_string())
        );
        let snapshot = manager.path_records();
        assert!(Arc::ptr_eq(&snapshot, &manager.clone().path_records()));
        // With an external Git directory the active checkout is its own group.
        #[cfg(unix)]
        let modified = fs::metadata(&manager.state_path)
            .unwrap()
            .modified()
            .unwrap();
        let mut updated = manager.read_state().unwrap();
        updated
            .records
            .get_mut(&normalized_path_key(&worktree_path))
            .unwrap()
            .git_common_dir = Some(main_repo.join("data").display().to_string());
        WorktreeManager::new(manager.state_path.clone())
            .save(&updated)
            .unwrap();
        // Simulate an atomic replacement with the same size and timestamp.
        #[cfg(unix)]
        fs::File::open(&manager.state_path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(
            manager.archive_root_resolver()(&format!("{}/", worktree_path.display())),
            Some(worktree_path.display().to_string())
        );
        updated.records.clear();
        manager.save(&updated).unwrap();
        assert!(manager.path_records().is_empty());
        let _ = fs::remove_dir_all(root);
    }

    fn test_directory(prefix: &str) -> PathBuf {
        env::temp_dir().join(format!(
            "{prefix}-{}-{}",
            std::process::id(),
            TEST_DIRECTORY_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ))
    }

    pub(super) fn run_git(path: &Path, args: &[&str]) {
        let mut command = git_command();
        configure_git_common_dir(&mut command, path);
        command
            .arg("-c")
            .arg("core.bare=false")
            .arg("-C")
            .arg(path)
            .args(args)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE");
        let output = command.output().unwrap();
        assert!(
            output.status.success(),
            "git -C {} {} failed: {}",
            path.display(),
            args.join(" "),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn worktree_metadata_can_exceed_the_windows_max_path_limit() {
        let root = tempfile::tempdir().unwrap();
        // Match the CI boundary: HEAD fits MAX_PATH but commondir does not.
        let source = root
            .path()
            .join("r".repeat(226 - root.path().to_string_lossy().len() - 1));
        initialize_repository(&source);
        run_git(&source, &["config", "core.longpaths", "true"]);
        let worktree = root.path().join("managed/workspace");
        fs::create_dir_all(worktree.parent().unwrap()).unwrap();

        // Production preflight canonicalizes paths, adding a verbatim prefix
        // on Windows. Exercise that path through repository config discovery.
        let repository = repository_info(&source).unwrap();
        add_git_worktree(&repository.repo_root, &worktree, None).unwrap();

        assert!(
            source
                .join(".git/worktrees/workspace/commondir")
                .to_string_lossy()
                .len()
                > 260
        );
        assert_eq!(
            fs::read_to_string(worktree.join("tracked.txt")).unwrap(),
            "base\n"
        );
        git_output(&worktree, &["status", "--porcelain"], None).unwrap();
        assert_eq!(
            repository_info(&worktree).unwrap().git_common_dir,
            repository.git_common_dir
        );
        remove_git_worktree(&worktree).unwrap();
        assert!(!worktree.exists());

        let reference = "refs/wegent/long-path-regression";
        git_output(&source, &["update-ref", reference, "HEAD"], None).unwrap();
        restore_git_worktree(&repository.git_common_dir, &worktree, reference).unwrap();
        assert_eq!(
            fs::read_to_string(worktree.join("tracked.txt")).unwrap(),
            "base\n"
        );
        delete_snapshot_ref(&repository.git_common_dir, reference).unwrap();
        assert!(!git_ref_exists(&source, reference).unwrap());
        remove_git_worktree(&worktree).unwrap();
        assert!(!worktree.exists());
    }

    pub(super) fn initialize_repository(path: &Path) {
        fs::create_dir_all(path).unwrap();
        run_git(path, &["init"]);
        run_git(path, &["config", "core.autocrlf", "false"]);
        run_git(path, &["config", "user.name", "Wegent Test"]);
        run_git(path, &["config", "user.email", "test@wegent.local"]);
        fs::write(path.join("tracked.txt"), "base\n").unwrap();
        run_git(path, &["add", "."]);
        run_git(path, &["commit", "-m", "base"]);
    }

    fn task_link(id: &str) -> RuntimeTaskLink {
        RuntimeTaskLink {
            task_list_connection_events: Default::default(),
            snapshot_revision: None,
            pending_archive_deletion_at: None,
            local_task_id: id.to_owned(),
            thread_id: None,
            workspace_path: format!("/tmp/{id}"),
            title: id.to_owned(),
            runtime: "codex".to_owned(),
            status: "active".to_owned(),
            running: false,
            continuable: true,
            thread_status: "notLoaded".to_owned(),
            turn_status: None,
            goal_status: None,
            goal_execution_status: None,
            interaction_status: None,
            supervisor: None,
            supervisor_config_revision: 0,
            active_segment_id: None,
            active_segment_seq: None,
            handoff_count: 0,
            git_info: None,
            created_at: 0,
            updated_at: 0,
            recency_at: 0,
            completed_at: None,
            execution_state: None,
            gateway_binding: None,
            execution_backend: None,
            runtime_handle: Value::Null,
            parent: None,
            ephemeral: false,
            runtime_project_key: None,
            runtime_workspace_roots: Vec::new(),
            managed_worktree_paths: Vec::new(),
            project_instructions: String::new(),
            project_plugin_ids: Vec::new(),
            list_order: None,
            sidebar_order: None,
            group_workspace_path: None,
            group_project_key: None,
            preserve_execution_path: false,
            pinned: false,
            pinned_order: None,
        }
    }

    fn worktree_record(id: &str, source_path: &str, updated_at: i64) -> ManagedWorktree {
        ManagedWorktree {
            worktree_id: id.to_owned(),
            path: format!("/tmp/worktrees/{id}/repository"),
            repository_name: "repository".to_owned(),
            source_path: Some(source_path.to_owned()),
            updated_at,
            state: "active".to_owned(),
            ..ManagedWorktree::default()
        }
    }
}
