// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, OnceLock, RwLock},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::{
    remote_projects::{remote_project_items, upsert_remote_projects_payload},
    util::{normalize_workspace_path, now_ms, workspace_label},
};

pub(crate) use super::remote_projects::CodexGlobalRemoteProject;

use wegent_runtime_logging::project_index_diagnostics as diagnostics;
mod migration;
mod project_order;
mod project_state_store;
pub use migration::run_project_state_query;

const CODEX_GLOBAL_STATE_FILENAME: &str = ".codex-global-state.json";
const CODEX_GLOBAL_STATE_OPLOG_FILENAME: &str = ".codex-global-state.oplog.jsonl";
const CODEX_GLOBAL_STATE_OPLOG_VERSION: u64 = 1;
const SAVED_WORKSPACE_ROOTS_KEY: &str = "electron-saved-workspace-roots";
const WORKSPACE_ROOT_LABELS_KEY: &str = "electron-workspace-root-labels";
const LOCAL_PROJECTS_KEY: &str = "local-projects";
const PROJECT_WRITABLE_ROOTS_KEY: &str = "project-writable-roots";
const PROJECT_APPEARANCES_KEY: &str = "project-appearances";
const PROJECT_ORDER_KEY: &str = "project-order";
const ACTIVE_WORKSPACE_ROOTS_KEY: &str = "active-workspace-roots";
const ACTIVE_REMOTE_PROJECT_ID_KEY: &str = "active-remote-project-id";
const SELECTED_REMOTE_HOST_ID_KEY: &str = "selected-remote-host-id";
const PINNED_PROJECT_IDS_KEY: &str = "pinned-project-ids";
const PINNED_THREAD_IDS_KEY: &str = "pinned-thread-ids";
const SIDEBAR_PROJECT_THREAD_ORDERS_KEY: &str = "sidebar-project-thread-orders";
const THREAD_PROJECT_ASSIGNMENTS_KEY: &str = "thread-project-assignments";
const REMOTE_PROJECTS_KEY: &str = "remote-projects";
const PROJECTLESS_THREAD_IDS_KEY: &str = "projectless-thread-ids";
const THREAD_WORKSPACE_ROOT_HINTS_KEY: &str = "thread-workspace-root-hints";
const OPLOG_KIND_UPSERT: &str = "upsert";
const OPLOG_KIND_RENAME: &str = "rename";
const OPLOG_KIND_REMOVE: &str = "remove";
const OPLOG_KIND_REORDER_PROJECT: &str = "reorder_project";
const OPLOG_KIND_PIN_PROJECT: &str = "pin_project";
const OPLOG_KIND_UPSERT_REMOTE_PROJECT: &str = "upsert_remote_project";
const OPLOG_KIND_UPSERT_REMOTE_PROJECTS: &str = "upsert_remote_projects";
const OPLOG_KIND_UPSERT_LOCAL_PROJECT: &str = "upsert_local_project";
const OPLOG_KIND_ACTIVATE_PROJECT: &str = "activate_project";
const OPLOG_KIND_PROJECT_APPEARANCE: &str = "project_appearance";
const OPLOG_KIND_REORDER_THREAD: &str = "reorder_thread";
const OPLOG_KIND_PIN_THREAD: &str = "pin_thread";
fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CodexGlobalProject {
    pub key: String,
    pub workspace_path: String,
    pub roots: Vec<String>,
    pub name: String,
    pub source: String,
    pub kind: String,
    pub remote_host_id: Option<String>,
    pub remote_account_scope: Option<String>,
    pub owner_project_key: Option<String>,
    pub pinned: bool,
    pub pinned_order: Option<usize>,
    pub active: bool,
    pub appearance: Option<Value>,
    pub default_project_space: Option<Value>,
    pub ai_settings: Option<Value>,
}

#[derive(Debug, Default)]
pub(crate) struct CodexGlobalProjectIndex {
    source: Option<CodexGlobalProjectSourceSignature>,
    projects: Vec<CodexGlobalProject>,
    projects_by_key: HashMap<String, usize>,
    projects_by_root: HashMap<String, usize>,
    projectless_thread_ids: HashSet<String>,
    thread_workspace_root_hints: HashMap<String, String>,
    thread_project_assignments: HashMap<String, String>,
    pinned_thread_ids: IndexedOrder,
    project_thread_orders: HashMap<String, IndexedOrder>,
    manual_ordered_thread_ids: HashSet<String>,
    project_state_loaded: bool,
    canonical_active_local_roots: OnceLock<HashSet<PathBuf>>,
}

#[derive(Debug, Default)]
struct IndexedOrder {
    positions: HashMap<String, usize>,
    len: usize,
}

impl IndexedOrder {
    fn from_payload(value: Option<&Value>) -> Self {
        let ids = text_list(value);
        let len = ids.len();
        let mut positions = HashMap::with_capacity(len);
        for (index, id) in ids.into_iter().enumerate() {
            positions.entry(id).or_insert(index);
        }
        Self { positions, len }
    }

    fn position(&self, id: &str) -> Option<usize> {
        self.positions.get(id).copied()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CodexGlobalProjectSourceSignature {
    state_path: PathBuf,
    version: Option<project_state_store::StateVersion>,
}

#[derive(Clone, Default)]
struct CodexGlobalProjectCache {
    signature: Option<CodexGlobalProjectSourceSignature>,
    index: Arc<CodexGlobalProjectIndex>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
struct CodexGlobalStateOplogRecord {
    version: u64,
    kind: String,
    #[serde(rename = "workspacePath")]
    workspace_path: String,
    #[serde(rename = "projectKey", skip_serializing_if = "Option::is_none")]
    project_key: Option<String>,
    #[serde(rename = "threadId", skip_serializing_if = "Option::is_none")]
    thread_id: Option<String>,
    #[serde(rename = "remoteHostId", skip_serializing_if = "Option::is_none")]
    remote_host_id: Option<String>,
    #[serde(rename = "beforeId", skip_serializing_if = "Option::is_none")]
    before_id: Option<String>,
    #[serde(rename = "insertAtEnd", skip_serializing_if = "Option::is_none")]
    insert_at_end: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pinned: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    appearance: Option<Value>,
    #[serde(
        rename = "defaultProjectSpace",
        skip_serializing_if = "Option::is_none"
    )]
    default_project_space: Option<Value>,
    #[serde(rename = "clearDefaultProjectSpace", skip_serializing_if = "is_false")]
    clear_default_project_space: bool,
    #[serde(rename = "aiSettings", skip_serializing_if = "Option::is_none")]
    ai_settings: Option<Value>,
    #[serde(rename = "clearAiSettings", skip_serializing_if = "is_false")]
    clear_ai_settings: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    roots: Vec<String>,
    #[serde(
        rename = "remoteProjects",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    remote_projects: Vec<CodexGlobalRemoteProject>,
    #[serde(default, skip_serializing_if = "is_false")]
    incremental: bool,
    #[serde(
        rename = "removedProjectIds",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    removed_project_ids: Vec<String>,
    #[serde(
        rename = "accountScope",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    account_scope: Option<String>,
    #[serde(
        rename = "retainedHostIds",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    retained_host_ids: Option<Vec<String>>,
    #[serde(
        rename = "removedHostIds",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    removed_host_ids: Vec<String>,
    #[serde(rename = "updatedAt")]
    updated_at: i64,
}

impl Default for CodexGlobalStateOplogRecord {
    fn default() -> Self {
        Self {
            version: CODEX_GLOBAL_STATE_OPLOG_VERSION,
            kind: String::new(),
            workspace_path: String::new(),
            project_key: None,
            thread_id: None,
            remote_host_id: None,
            before_id: None,
            insert_at_end: None,
            pinned: None,
            appearance: None,
            default_project_space: None,
            clear_default_project_space: false,
            ai_settings: None,
            clear_ai_settings: false,
            label: None,
            roots: Vec::new(),
            remote_projects: Vec::new(),
            incremental: false,
            removed_project_ids: Vec::new(),
            account_scope: None,
            retained_host_ids: None,
            removed_host_ids: Vec::new(),
            updated_at: 0,
        }
    }
}

impl CodexGlobalProjectIndex {
    #[cfg(test)]
    pub(crate) fn from_test_payload(payload: &Map<String, Value>) -> Self {
        index_from_payload(payload)
    }

    pub fn load() -> Arc<Self> {
        Self::load_shared()
    }

    pub fn load_shared() -> Arc<Self> {
        let _stage = diagnostics::Stage::start("load");
        cached_codex_global_project_index()
    }

    pub(crate) fn project_position(&self, key: &str) -> Option<usize> {
        self.projects_by_key.get(key).copied()
    }

    pub fn projects(&self) -> &[CodexGlobalProject] {
        &self.projects
    }

    pub fn contains_active_local_root(&self, canonical_root: &std::path::Path) -> bool {
        let roots = self.canonical_active_local_roots.get_or_init(|| {
            self.projects
                .iter()
                .filter(|project| project.active && project.source != "remote_project")
                .flat_map(|project| {
                    std::iter::once(project.workspace_path.as_str())
                        .chain(project.roots.iter().map(String::as_str))
                })
                .filter_map(|path| std::fs::canonicalize(path).ok())
                .collect()
        });
        canonical_root
            .ancestors()
            .any(|ancestor| roots.contains(ancestor))
    }

    pub fn has_projects(&self) -> bool {
        !self.projects.is_empty()
    }

    pub fn has_project_state(&self) -> bool {
        self.project_state_loaded
    }

    pub fn is_projectless_thread(&self, thread_id: &str) -> bool {
        self.projectless_thread_ids.contains(thread_id)
    }

    pub fn thread_workspace_hint(&self, thread_id: &str) -> Option<&str> {
        self.thread_workspace_root_hints
            .get(thread_id)
            .map(String::as_str)
    }

    pub fn project_for_path(&self, workspace_path: &str) -> Option<&CodexGlobalProject> {
        let normalized = normalize_workspace_path(workspace_path);
        let path = normalized.trim_end_matches(['/', '\\']);
        let roots = std::iter::once(path).chain(
            path.rmatch_indices(['/', '\\'])
                .map(|(index, _)| path[..index].trim_end_matches(['/', '\\'])),
        );
        let mut remote = None;
        for root in roots {
            let Some(project) = self
                .projects_by_root
                .get(root)
                .map(|index| &self.projects[*index])
            else {
                continue;
            };
            if project.remote_host_id.is_none() {
                return Some(project);
            }
            remote.get_or_insert(project);
        }
        remote
    }

    pub fn project_for_thread(
        &self,
        thread_id: Option<&str>,
        workspace_path: &str,
    ) -> Option<&CodexGlobalProject> {
        if let Some(thread_id) = thread_id {
            if self.projectless_thread_ids.contains(thread_id) {
                return None;
            }
            if let Some(project_key) = self.thread_project_assignments.get(thread_id) {
                if let Some(project) = self.project_for_key(project_key) {
                    return Some(project);
                }
            }
            if let Some(hinted_root) = self.thread_workspace_root_hints.get(thread_id) {
                if let Some(project) = self.project_by_key_or_path(hinted_root) {
                    return Some(project);
                }
            }
        }
        self.project_for_path(workspace_path)
    }

    pub fn pinned_thread_order(&self, thread_id: &str) -> Option<usize> {
        self.pinned_thread_ids.position(thread_id)
    }

    pub fn has_manual_thread_orders(&self) -> bool {
        !self.project_thread_orders.is_empty()
    }

    pub fn has_manual_thread_order(&self, project_key: &str) -> bool {
        self.project_thread_orders.contains_key(project_key)
    }

    pub fn is_thread_in_manual_order(&self, project_key: &str, thread_id: &str) -> bool {
        self.project_thread_orders
            .get(project_key)
            .is_some_and(|order| order.position(thread_id).is_some())
    }

    pub fn thread_sort_order(&self, project_key: &str, thread_id: &str, fallback: usize) -> usize {
        let Some(order) = self.project_thread_orders.get(project_key) else {
            return fallback;
        };
        order.position(thread_id).unwrap_or(order.len + fallback)
    }

    pub fn sidebar_project_key_for_thread(&self, thread_id: &str) -> Option<&str> {
        self.thread_project_assignments
            .get(thread_id)
            .map(String::as_str)
    }

    pub fn has_sidebar_state_for_thread(&self, thread_id: &str) -> bool {
        self.pinned_thread_ids.position(thread_id).is_some()
            || self.manual_ordered_thread_ids.contains(thread_id)
            || self.thread_project_assignments.contains_key(thread_id)
            || self.projectless_thread_ids.contains(thread_id)
            || self.thread_workspace_root_hints.contains_key(thread_id)
    }

    pub fn project_for_key(&self, value: &str) -> Option<&CodexGlobalProject> {
        self.project_by_key_or_path(value)
    }

    pub(crate) fn project_for_sidebar_key(&self, key: &str) -> Option<&CodexGlobalProject> {
        self.project_for_key(key).or_else(|| {
            key.strip_prefix("local:")
                .and_then(|path| self.project_for_key(path))
        })
    }

    pub fn project_for_ui_id(
        &self,
        state_device_id: &str,
        project_id: u64,
    ) -> Option<&CodexGlobalProject> {
        self.projects
            .iter()
            .find(|project| runtime_project_ui_id(state_device_id, &project.key) == project_id)
    }

    fn project_by_key_or_path(&self, value: &str) -> Option<&CodexGlobalProject> {
        let normalized = normalize_path_or_raw(value);
        self.projects_by_key
            .get(&normalized)
            .and_then(|index| self.projects.get(*index))
            .or_else(|| self.project_for_path(&normalized))
    }
}

fn runtime_project_ui_id(state_device_id: &str, project_key: &str) -> u64 {
    let mut hash = 0_u32;
    for code_unit in format!("{state_device_id}\0{project_key}").encode_utf16() {
        hash = hash.wrapping_mul(31).wrapping_add(u32::from(code_unit));
    }
    u64::from(hash % 1_000_000_000) + 1
}

pub(crate) fn reorder_codex_global_projects(
    project_key: &str,
    before_project_key: Option<&str>,
    insert_at_end: bool,
) -> Result<(), String> {
    record_sidebar_op(CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_REORDER_PROJECT.to_owned(),
        project_key: clean_text(project_key),
        before_id: before_project_key.and_then(clean_text),
        insert_at_end: Some(insert_at_end),
        updated_at: now_ms(),
        ..Default::default()
    })
}

pub(crate) fn set_codex_global_project_pinned(
    project_key: &str,
    pinned: bool,
    before_project_key: Option<&str>,
) -> Result<(), String> {
    record_sidebar_op(CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_PIN_PROJECT.to_owned(),
        project_key: clean_text(project_key),
        before_id: before_project_key.and_then(clean_text),
        pinned: Some(pinned),
        updated_at: now_ms(),
        ..Default::default()
    })
}

pub(crate) fn set_codex_global_project_appearance(
    project_key: &str,
    appearance: Option<Value>,
) -> Result<(), String> {
    record_sidebar_op(CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_PROJECT_APPEARANCE.to_owned(),
        project_key: clean_text(project_key),
        appearance,
        updated_at: now_ms(),
        ..Default::default()
    })
}

pub(crate) struct RemoteProjectsSyncOptions<'a> {
    pub account_scope: Option<&'a str>,
    pub retained_host_ids: Option<&'a [String]>,
    pub removed_host_ids: &'a [String],
    pub incremental: bool,
    pub removed_project_ids: &'a [String],
}

pub(crate) fn sync_codex_global_remote_projects(
    projects: &[CodexGlobalRemoteProject],
    options: RemoteProjectsSyncOptions<'_>,
) -> Result<(), String> {
    let account_scope = options.account_scope.and_then(clean_text);
    let retained_host_ids = options.retained_host_ids.map(|host_ids| {
        host_ids
            .iter()
            .filter_map(|host_id| clean_text(host_id))
            .collect::<Vec<_>>()
    });
    let retained_host_set = retained_host_ids
        .as_ref()
        .map(|host_ids| host_ids.iter().map(String::as_str).collect::<HashSet<_>>());
    let remote_projects = projects
        .iter()
        .filter_map(|project| {
            let id = clean_text(&project.id)?;
            let host_id = clean_text(&project.host_id)?;
            let remote_path = normalize_workspace_path(&project.remote_path);
            if remote_path.is_empty() {
                return None;
            }
            let verified_scope = project
                .account_scope
                .as_deref()
                .and_then(clean_text)
                .or_else(|| {
                    retained_host_set
                        .as_ref()
                        .is_some_and(|hosts| hosts.contains(host_id.as_str()))
                        .then(|| account_scope.clone())
                        .flatten()
                });
            Some(CodexGlobalRemoteProject {
                id,
                host_id,
                remote_path: remote_path.clone(),
                label: project.label.as_deref().and_then(clean_text),
                project_key: project.project_key.clone(),
                roots: if project.roots.is_empty() {
                    vec![remote_path.clone()]
                } else {
                    project.roots.clone()
                },
                default_project_space: project.default_project_space.clone(),
                ai_settings: project.ai_settings.clone(),
                account_scope: verified_scope,
            })
        })
        .collect::<Vec<_>>();
    let removed_host_ids = options
        .removed_host_ids
        .iter()
        .filter_map(|host_id| clean_text(host_id))
        .collect::<Vec<_>>();
    let removed_project_ids = options
        .removed_project_ids
        .iter()
        .filter_map(|project_id| clean_text(project_id))
        .collect::<Vec<_>>();
    if remote_projects.is_empty()
        && (!options.incremental || removed_project_ids.is_empty())
        && retained_host_ids.is_none()
    {
        return Ok(());
    }
    apply_project_state_record(&CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_UPSERT_REMOTE_PROJECTS.to_owned(),
        remote_projects,
        incremental: options.incremental,
        removed_project_ids,
        account_scope,
        retained_host_ids,
        removed_host_ids,
        updated_at: now_ms(),
        ..Default::default()
    })?;
    Ok(())
}

pub(crate) fn activate_codex_global_project(
    project_key: &str,
    workspace_path: &str,
    remote_host_id: Option<&str>,
) -> Result<(), String> {
    let project_key = clean_text(project_key).ok_or_else(|| "projectKey is required".to_owned())?;
    let workspace_path = normalize_workspace_path(workspace_path);
    if workspace_path.is_empty() {
        return Err("workspacePath is required".to_owned());
    }
    record_sidebar_op(CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_ACTIVATE_PROJECT.to_owned(),
        workspace_path,
        project_key: Some(project_key),
        remote_host_id: remote_host_id.and_then(clean_text),
        updated_at: now_ms(),
        ..Default::default()
    })
}

pub(crate) fn reorder_codex_global_project_thread(
    project_key: &str,
    thread_id: &str,
    before_thread_id: Option<&str>,
    insert_at_end: bool,
) -> Result<(), String> {
    let project_key = canonical_sidebar_project_key(&CodexGlobalProjectIndex::load(), project_key);
    record_sidebar_op(CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_REORDER_THREAD.to_owned(),
        project_key: clean_text(&project_key),
        thread_id: clean_text(thread_id),
        before_id: before_thread_id.and_then(clean_text),
        insert_at_end: Some(insert_at_end),
        updated_at: now_ms(),
        ..Default::default()
    })
}

fn canonical_sidebar_project_key(index: &CodexGlobalProjectIndex, project_key: &str) -> String {
    index
        .project_for_sidebar_key(project_key)
        .map(|project| project.key.clone())
        .unwrap_or_else(|| project_key.to_owned())
}

pub(crate) fn set_codex_global_thread_pinned(
    thread_id: &str,
    pinned: bool,
    before_thread_id: Option<&str>,
) -> Result<(), String> {
    record_sidebar_op(CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_PIN_THREAD.to_owned(),
        thread_id: clean_text(thread_id),
        before_id: before_thread_id.and_then(clean_text),
        pinned: Some(pinned),
        updated_at: now_ms(),
        ..Default::default()
    })
}

pub(crate) fn set_codex_global_thread_pinned_with_cleanup(
    thread_id: &str,
    pinned: bool,
    before_thread_id: Option<&str>,
    also_unpin: Option<&str>,
) -> Result<(), String> {
    let Some(target) = clean_text(thread_id) else {
        return Err("threadId is required".to_owned());
    };
    let extra = if pinned {
        None
    } else {
        also_unpin
            .and_then(clean_text)
            .filter(|extra| extra != &target)
    };
    let Some(extra) = extra else {
        return set_codex_global_thread_pinned(&target, pinned, before_thread_id);
    };
    project_state_store::update(|payload| {
        let before = payload.get(PINNED_THREAD_IDS_KEY).cloned();
        remove_text_list_item(payload, PINNED_THREAD_IDS_KEY, &target);
        remove_text_list_item(payload, PINNED_THREAD_IDS_KEY, &extra);
        let changed = payload.get(PINNED_THREAD_IDS_KEY) != before.as_ref();
        Ok(((), changed))
    })
}

pub(crate) fn migrate_codex_global_thread_keys(
    from_thread_ids: &[&str],
    to_thread_id: &str,
) -> Result<bool, String> {
    let Some(to) = clean_text(to_thread_id) else {
        return Ok(false);
    };
    let remaps: Vec<(String, String)> = from_thread_ids
        .iter()
        .filter_map(|candidate| clean_text(candidate))
        .filter(|from| from != &to)
        .map(|from| (from, to.clone()))
        .collect();
    migrate_codex_global_thread_keys_batch(&remaps)
}

pub(crate) fn migrate_codex_global_thread_keys_batch(
    remaps: &[(String, String)],
) -> Result<bool, String> {
    if remaps.is_empty() {
        return Ok(false);
    }
    let mut cleaned: Vec<(String, String)> = Vec::with_capacity(remaps.len());
    let mut seen_from: HashSet<String> = HashSet::with_capacity(remaps.len());
    for (raw_from, raw_to) in remaps {
        let (Some(from), Some(to)) = (clean_text(raw_from), clean_text(raw_to)) else {
            continue;
        };
        if from != to && seen_from.insert(from.clone()) {
            cleaned.push((from, to));
        }
    }
    if cleaned.is_empty() {
        return Ok(false);
    }
    let index = CodexGlobalProjectIndex::load();
    cleaned.retain(|(from, _)| index.has_sidebar_state_for_thread(from));
    if cleaned.is_empty() {
        return Ok(false);
    }
    let remap_map: HashMap<&str, &str> = cleaned
        .iter()
        .map(|(from, to)| (from.as_str(), to.as_str()))
        .collect();
    project_state_store::update(|payload| {
        let changed = migrate_thread_keys_payload_batch(payload, &remap_map);
        Ok((changed, changed))
    })
}

fn record_sidebar_op(record: CodexGlobalStateOplogRecord) -> Result<(), String> {
    if record.project_key.is_none() && record.thread_id.is_none() {
        return Err("projectKey or threadId is required".to_owned());
    }
    apply_project_state_record(&record)?;
    Ok(())
}

pub(crate) fn open_codex_global_project(
    workspace_path: &str,
    label: Option<&str>,
) -> Result<CodexGlobalProject, String> {
    let normalized_workspace = normalize_workspace_path(workspace_path);
    record_codex_global_state_op(OPLOG_KIND_UPSERT, &normalized_workspace, label)?;
    Ok(local_project_from_label(&normalized_workspace, label))
}

pub(crate) fn upsert_codex_global_local_project(
    project_key: &str,
    name: &str,
    roots: &[String],
    default_project_space: Option<Value>,
    ai_settings: Option<Value>,
    expected: Option<&Value>,
) -> Result<CodexGlobalProject, String> {
    let project_key = clean_text(project_key).ok_or_else(|| "projectKey is required".to_owned())?;
    let name = clean_text(name).ok_or_else(|| "name is required".to_owned())?;
    let mut seen_roots = HashSet::new();
    let roots = roots
        .iter()
        .map(|root| normalize_workspace_path(root))
        .filter(|root| !root.is_empty())
        .filter(|root| seen_roots.insert(root.clone()))
        .collect::<Vec<_>>();
    if roots.is_empty() {
        return Err("roots must contain at least one workspace path".to_owned());
    }
    let clear_default_project_space = default_project_space.as_ref().is_some_and(Value::is_null);
    let clear_ai_settings = ai_settings.as_ref().is_some_and(Value::is_null);
    let record = CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_UPSERT_LOCAL_PROJECT.to_owned(),
        workspace_path: roots[0].clone(),
        project_key: Some(project_key.clone()),
        label: Some(name.clone()),
        roots: roots.clone(),
        default_project_space: default_project_space.filter(|value| !value.is_null()),
        clear_default_project_space,
        ai_settings: ai_settings.filter(|value| !value.is_null()),
        clear_ai_settings,
        updated_at: now_ms(),
        ..Default::default()
    };
    project_state_store::update(|payload| {
        if let Some(expected) = expected {
            let project = payload
                .get(LOCAL_PROJECTS_KEY)
                .and_then(|v| v.get(&project_key))
                .ok_or_else(|| "Project no longer exists".to_owned())?;
            let (key, name, roots) = local_project_fields(
                &project_key,
                project,
                payload
                    .get(PROJECT_WRITABLE_ROOTS_KEY)
                    .and_then(Value::as_object),
            );
            let expected_roots = expected["roots"]
                .as_array()
                .ok_or_else(|| "Missing expected roots".to_owned())?;
            if key != project_key
                || expected["name"] != name
                || expected_roots.is_empty()
                || !roots.eq(expected_roots
                    .iter()
                    .map(|v| v.as_str().unwrap_or_default()))
                || (expected.get("defaultProjectSpace").is_some()
                    && project["defaultProjectSpace"] != expected["defaultProjectSpace"])
            {
                return Err("Project changed. Reload before editing.".to_owned());
            }
        }
        apply_codex_global_state_ops(payload, std::slice::from_ref(&record));
        Ok(((), true))
    })?;
    CodexGlobalProjectIndex::load()
        .project_for_key(&project_key)
        .cloned()
        .ok_or_else(|| "local project was not persisted".to_owned())
}

pub(crate) fn register_codex_global_thread_workspace_root(
    thread_id: &str,
    workspace_path: &str,
    project_key: Option<&str>,
    is_new_thread: bool,
) -> Result<Option<String>, String> {
    let thread_id = thread_id.trim();
    if thread_id.is_empty() {
        return Ok(None);
    }
    let normalized_workspace = normalize_workspace_path(workspace_path);
    if normalized_workspace.is_empty() {
        return Ok(None);
    }

    let project_index = CodexGlobalProjectIndex::load();
    // Only a newly created thread can replace a stale projectless marker.
    if !is_new_thread && project_index.is_projectless_thread(thread_id) {
        return Ok(None);
    }
    let resolve_root = |project_key: Option<&str>| {
        project_key
            .and_then(|key| project_index.project_for_key(key))
            .or_else(|| project_index.project_for_path(&normalized_workspace))
            .map(|project| project.workspace_path.as_str())
            .unwrap_or(&normalized_workspace)
    };
    let current_project_key = project_index.sidebar_project_key_for_thread(thread_id);
    if project_index.thread_workspace_hint(thread_id)
        == Some(resolve_root(current_project_key.or(project_key)))
        && (project_key.is_none() || current_project_key.is_some())
        && !project_index.is_projectless_thread(thread_id)
    {
        return Ok(None);
    }

    project_state_store::update(|payload| {
        let was_projectless = payload
            .get(PROJECTLESS_THREAD_IDS_KEY)
            .and_then(Value::as_array)
            .is_some_and(|ids| {
                ids.iter()
                    .any(|id| id.as_str().is_some_and(|id| id.trim() == thread_id))
            });
        if was_projectless && !is_new_thread {
            return Ok((None, false));
        }
        // A concurrent sidebar move takes precedence over the turn's initial project.
        let existing_key = payload
            .get(THREAD_PROJECT_ASSIGNMENTS_KEY)
            .and_then(|assignments| assignments.get(thread_id))
            .and_then(|assignment| assignment.get("projectId"))
            .and_then(clean_string);
        let project_key = existing_key
            .as_deref()
            .or_else(|| project_key.map(str::trim).filter(|key| !key.is_empty()));
        let workspace_root = resolve_root(project_key);
        let hints = payload
            .entry(THREAD_WORKSPACE_ROOT_HINTS_KEY.to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        let Some(hints) = hints.as_object_mut() else {
            return Err("Thread workspace hints must be an object".to_owned());
        };
        if hints
            .get(thread_id)
            .and_then(Value::as_str)
            .map(normalize_workspace_path)
            .as_deref()
            == Some(workspace_root)
            && existing_key.as_deref() == project_key
            && !was_projectless
        {
            return Ok((None, false));
        }
        hints.insert(
            thread_id.to_owned(),
            Value::String(workspace_root.to_owned()),
        );
        if let Some(project_key) = project_key {
            let assignments = payload
                .entry(THREAD_PROJECT_ASSIGNMENTS_KEY.to_owned())
                .or_insert_with(|| Value::Object(Map::new()));
            let Some(assignments) = assignments.as_object_mut() else {
                return Err("Thread project assignments must be an object".to_owned());
            };
            assignments.insert(thread_id.to_owned(), json!({"projectId": project_key}));
        }
        if was_projectless {
            remove_text_list_item(payload, PROJECTLESS_THREAD_IDS_KEY, thread_id);
        }
        Ok((Some(workspace_root.to_owned()), true))
    })
}

pub(crate) fn rename_codex_global_project(
    project_key: Option<&str>,
    workspace_path: &str,
    label: &str,
) -> Result<CodexGlobalProject, String> {
    let normalized_label = label.trim();
    if normalized_label.is_empty() {
        return Err("label is required".to_owned());
    }
    let normalized_workspace = normalize_workspace_path(workspace_path);
    let project_key = project_key.and_then(clean_text);
    apply_project_state_record(&CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_RENAME.to_owned(),
        workspace_path: normalized_workspace.clone(),
        project_key: project_key.clone(),
        label: Some(normalized_label.to_owned()),
        updated_at: now_ms(),
        ..Default::default()
    })?;
    let index = CodexGlobalProjectIndex::load();
    Ok(project_key
        .as_deref()
        .and_then(|key| index.project_for_key(key))
        .cloned()
        .unwrap_or_else(|| local_project_from_label(&normalized_workspace, Some(normalized_label))))
}

pub(crate) fn remove_codex_global_project(
    project_key: Option<&str>,
    workspace_path: &str,
) -> Result<String, String> {
    let normalized_workspace = normalize_workspace_path(workspace_path);
    apply_project_state_record(&CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_REMOVE.to_owned(),
        workspace_path: normalized_workspace.clone(),
        project_key: project_key.and_then(clean_text),
        updated_at: now_ms(),
        ..Default::default()
    })?;
    Ok(normalized_workspace)
}

fn record_codex_global_state_op(
    kind: &str,
    workspace_path: &str,
    label: Option<&str>,
) -> Result<(), String> {
    let normalized_workspace = normalize_workspace_path(workspace_path);
    if normalized_workspace.is_empty() {
        return Err("workspacePath is required".to_owned());
    }
    let record = CodexGlobalStateOplogRecord {
        version: CODEX_GLOBAL_STATE_OPLOG_VERSION,
        kind: kind.to_owned(),
        workspace_path: normalized_workspace,
        label: label
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned),
        updated_at: now_ms(),
        ..Default::default()
    };
    apply_project_state_record(&record)
}

fn apply_project_state_record(record: &CodexGlobalStateOplogRecord) -> Result<(), String> {
    project_state_store::update(|payload| {
        apply_codex_global_state_ops(payload, std::slice::from_ref(record));
        Ok(((), true))
    })
}

fn apply_codex_global_state_ops(
    payload: &mut Map<String, Value>,
    ops: &[CodexGlobalStateOplogRecord],
) {
    for op in ops {
        match op.kind.as_str() {
            OPLOG_KIND_UPSERT => {
                upsert_codex_global_project_payload(
                    payload,
                    &op.workspace_path,
                    op.label.as_deref(),
                );
            }
            OPLOG_KIND_UPSERT_LOCAL_PROJECT => {
                if let (Some(project_key), Some(name)) =
                    (op.project_key.as_deref(), op.label.as_deref())
                {
                    upsert_local_project_payload(payload, project_key, name, &op.roots);
                    if op.clear_default_project_space {
                        set_local_project_default_space_payload(payload, project_key, Value::Null);
                    } else if let Some(default_project_space) = op.default_project_space.clone() {
                        set_local_project_default_space_payload(
                            payload,
                            project_key,
                            default_project_space,
                        );
                    }
                    if op.clear_ai_settings {
                        set_local_project_ai_settings_payload(payload, project_key, Value::Null);
                    } else if let Some(ai_settings) = op.ai_settings.clone() {
                        set_local_project_ai_settings_payload(payload, project_key, ai_settings);
                    }
                }
            }
            OPLOG_KIND_UPSERT_REMOTE_PROJECT => {
                if let (Some(project_key), Some(remote_host_id)) =
                    (op.project_key.as_deref(), op.remote_host_id.as_deref())
                {
                    upsert_remote_projects_payload(
                        payload,
                        [&CodexGlobalRemoteProject {
                            id: project_key.to_owned(),
                            host_id: remote_host_id.to_owned(),
                            remote_path: op.workspace_path.clone(),
                            label: op.label.clone(),
                            project_key: None,
                            roots: vec![op.workspace_path.clone()],
                            default_project_space: None,
                            ai_settings: None,
                            account_scope: None,
                        }],
                    );
                    project_order::include(payload, [project_key]);
                }
            }
            OPLOG_KIND_UPSERT_REMOTE_PROJECTS => {
                let op_scope = op.account_scope.as_deref().and_then(clean_text);
                let (synchronized_hosts, synchronized_project_ids) = if op.incremental {
                    (HashSet::new(), HashSet::new())
                } else {
                    (
                        op.remote_projects
                            .iter()
                            .map(|project| project.host_id.as_str())
                            .collect::<HashSet<_>>(),
                        op.remote_projects
                            .iter()
                            .map(|project| project.id.as_str())
                            .collect::<HashSet<_>>(),
                    )
                };
                let retained_hosts = op
                    .retained_host_ids
                    .as_ref()
                    .map(|host_ids| host_ids.iter().map(String::as_str).collect::<HashSet<_>>());
                let removed_hosts = op
                    .removed_host_ids
                    .iter()
                    .map(String::as_str)
                    .collect::<HashSet<_>>();
                let explicit_removed_projects = op
                    .removed_project_ids
                    .iter()
                    .map(String::as_str)
                    .collect::<HashSet<_>>();
                let mut removed_keys = HashSet::new();
                let mut pruned_hosts = HashSet::new();
                for item in payload
                    .get(REMOTE_PROJECTS_KEY)
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let Some(key) = item.get("id").and_then(Value::as_str).map(str::trim) else {
                        continue;
                    };
                    let Some(host_id) = item
                        .get("hostId")
                        .or_else(|| item.get("host_id"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                    else {
                        continue;
                    };
                    if key.is_empty() || host_id.is_empty() {
                        continue;
                    }
                    let item_scope = item
                        .get("accountScope")
                        .or_else(|| item.get("account_scope"))
                        .and_then(Value::as_str)
                        .and_then(clean_text);
                    let pruned_host = retained_hosts.as_ref().is_some_and(|hosts| {
                        if hosts.contains(host_id) {
                            return false;
                        }
                        match (&op_scope, &item_scope) {
                            (Some(scope), Some(existing_scope)) => {
                                existing_scope == scope && removed_hosts.contains(host_id)
                            }
                            (Some(_), None) => removed_hosts.contains(host_id),
                            (None, None) => {
                                removed_hosts.is_empty() || removed_hosts.contains(host_id)
                            }
                            (None, Some(_)) => false,
                        }
                    });
                    let scope_compatible = match (&op_scope, &item_scope) {
                        (Some(scope), Some(existing_scope)) => existing_scope == scope,
                        _ => true,
                    };
                    let removed_from_host = if op.incremental {
                        scope_compatible && explicit_removed_projects.contains(key)
                    } else {
                        scope_compatible
                            && synchronized_hosts.contains(host_id)
                            && !synchronized_project_ids.contains(key)
                    };
                    if pruned_host {
                        pruned_hosts.insert(host_id.to_owned());
                    }
                    if pruned_host || removed_from_host {
                        removed_keys.insert(key.to_owned());
                    }
                }
                if !removed_keys.is_empty() {
                    remove_codex_global_remote_projects_payload(payload, &removed_keys);
                }
                if let (Some(scope), Some(retained_hosts)) = (&op_scope, &retained_hosts) {
                    if let Some(items) = payload
                        .get_mut(REMOTE_PROJECTS_KEY)
                        .and_then(Value::as_array_mut)
                    {
                        for item in items {
                            let Some(object) = item.as_object_mut() else {
                                continue;
                            };
                            let has_scope = object
                                .get("accountScope")
                                .or_else(|| object.get("account_scope"))
                                .and_then(Value::as_str)
                                .and_then(clean_text)
                                .is_some();
                            if has_scope {
                                continue;
                            }
                            let host_id = object
                                .get("hostId")
                                .or_else(|| object.get("host_id"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .unwrap_or("");
                            if !host_id.is_empty() && retained_hosts.contains(host_id) {
                                object.insert(
                                    "accountScope".to_owned(),
                                    Value::String(scope.clone()),
                                );
                            }
                        }
                    }
                }
                if let Some(retained_hosts) = retained_hosts {
                    if let Some(selected_host_id) = payload
                        .get(SELECTED_REMOTE_HOST_ID_KEY)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|host_id| !host_id.is_empty())
                        .filter(|host_id| {
                            !retained_hosts.contains(*host_id)
                                && (op_scope.is_none()
                                    || pruned_hosts.contains(*host_id)
                                    || removed_hosts.contains(*host_id))
                        })
                    {
                        let still_present = payload
                            .get(REMOTE_PROJECTS_KEY)
                            .and_then(Value::as_array)
                            .is_some_and(|items| {
                                items.iter().any(|item| {
                                    item.get("hostId")
                                        .or_else(|| item.get("host_id"))
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        == Some(selected_host_id)
                                })
                            });
                        if !still_present {
                            payload.remove(SELECTED_REMOTE_HOST_ID_KEY);
                        }
                    }
                }
                if op.remote_projects.is_empty() {
                    continue;
                }
                let foreign_project_ids = if let Some(scope) = op_scope.as_deref() {
                    payload
                        .get(REMOTE_PROJECTS_KEY)
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(|item| {
                            let id = item.get("id")?.as_str()?.trim();
                            let existing_scope = item
                                .get("accountScope")
                                .or_else(|| item.get("account_scope"))
                                .and_then(Value::as_str)
                                .and_then(clean_text)?;
                            (!id.is_empty() && existing_scope != scope).then(|| id.to_owned())
                        })
                        .collect::<HashSet<_>>()
                } else {
                    HashSet::new()
                };
                let updates = op
                    .remote_projects
                    .iter()
                    .filter(|project| !foreign_project_ids.contains(&project.id))
                    .collect::<Vec<_>>();
                if updates.is_empty() {
                    continue;
                }
                project_order::include(payload, updates.iter().map(|project| project.id.as_str()));
                upsert_remote_projects_payload(payload, updates);
            }
            OPLOG_KIND_RENAME => {
                if let Some(label) = op.label.as_deref() {
                    rename_codex_global_project_payload(
                        payload,
                        op.project_key.as_deref().unwrap_or(&op.workspace_path),
                        label,
                    );
                }
            }
            OPLOG_KIND_REMOVE => {
                remove_codex_global_project_payload(
                    payload,
                    op.project_key.as_deref().unwrap_or(&op.workspace_path),
                    &op.workspace_path,
                );
            }
            OPLOG_KIND_REORDER_PROJECT => {
                if let Some(project_key) = op.project_key.as_deref() {
                    project_order::reorder(
                        payload,
                        project_key,
                        op.before_id.as_deref(),
                        op.insert_at_end.unwrap_or(false),
                    );
                }
            }
            OPLOG_KIND_PIN_PROJECT => {
                if let (Some(project_key), Some(pinned)) = (op.project_key.as_deref(), op.pinned) {
                    set_text_list_item_pinned(
                        payload,
                        PINNED_PROJECT_IDS_KEY,
                        project_key,
                        pinned,
                        op.before_id.as_deref(),
                    );
                }
            }
            OPLOG_KIND_PROJECT_APPEARANCE => {
                if let Some(project_key) = op.project_key.as_deref() {
                    set_project_appearance_payload(payload, project_key, op.appearance.clone());
                }
            }
            OPLOG_KIND_ACTIVATE_PROJECT => {
                if let Some(project_key) = op.project_key.as_deref() {
                    activate_project_payload(
                        payload,
                        project_key,
                        &op.workspace_path,
                        op.remote_host_id.as_deref(),
                    );
                }
            }
            OPLOG_KIND_REORDER_THREAD => {
                if let (Some(project_key), Some(thread_id)) =
                    (op.project_key.as_deref(), op.thread_id.as_deref())
                {
                    assign_thread_to_project_payload(payload, thread_id, project_key);
                    if let Some(before_thread_id) = op.before_id.as_deref() {
                        assign_thread_to_project_payload(payload, before_thread_id, project_key);
                    }
                    reorder_project_thread_payload(
                        payload,
                        project_key,
                        thread_id,
                        op.before_id.as_deref(),
                        op.insert_at_end.unwrap_or(false),
                    );
                }
            }
            OPLOG_KIND_PIN_THREAD => {
                if let (Some(thread_id), Some(pinned)) = (op.thread_id.as_deref(), op.pinned) {
                    set_text_list_item_pinned(
                        payload,
                        PINNED_THREAD_IDS_KEY,
                        thread_id,
                        pinned,
                        op.before_id.as_deref(),
                    );
                }
            }
            _ => {}
        }
    }
}

fn cached_codex_global_project_index() -> Arc<CodexGlobalProjectIndex> {
    let _stage = diagnostics::Stage::start("cached_index");
    let signature = codex_global_project_source_signature();
    if let Ok(cache) = diagnostics::trace("cache_read_lock", || codex_global_project_cache().read())
    {
        if cache.signature.as_ref() == Some(&signature) {
            return Arc::clone(&cache.index);
        }
    }
    refresh_codex_global_project_cache_with_signature(signature)
}

fn refresh_codex_global_project_cache_with_signature(
    signature: CodexGlobalProjectSourceSignature,
) -> Arc<CodexGlobalProjectIndex> {
    let mut cache = diagnostics::trace("cache_write_lock", || codex_global_project_cache().write())
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // Another reader may have populated the cache while this caller waited.
    let signature = CodexGlobalProjectSourceSignature {
        version: project_state_store::version(&signature.state_path),
        ..signature
    };
    if cache.signature.as_ref() == Some(&signature) {
        return Arc::clone(&cache.index);
    }
    let (payload, version) = match project_state_store::read(&signature.state_path) {
        Ok(payload) => payload,
        Err(error) => {
            crate::logging::log_executor_event("Project state unavailable", &[("error", error)]);
            return Arc::new(CodexGlobalProjectIndex::default());
        }
    };
    let signature = CodexGlobalProjectSourceSignature {
        version: Some(version),
        ..signature
    };
    let index = Arc::new(CodexGlobalProjectIndex {
        source: Some(signature.clone()),
        ..index_from_payload(&payload)
    });
    if codex_global_project_source_signature() == signature {
        cache.signature = Some(signature);
        cache.index = Arc::clone(&index);
    }
    index
}

fn codex_global_project_cache() -> &'static RwLock<CodexGlobalProjectCache> {
    static CACHE: OnceLock<RwLock<CodexGlobalProjectCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(CodexGlobalProjectCache::default()))
}

fn codex_global_project_source_signature() -> CodexGlobalProjectSourceSignature {
    let _stage = diagnostics::Stage::start("source_signature");
    let state_path = project_state_store::path();
    CodexGlobalProjectSourceSignature {
        version: project_state_store::version(&state_path),
        state_path,
    }
}

fn index_from_payload(payload: &Map<String, Value>) -> CodexGlobalProjectIndex {
    let _stage = diagnostics::Stage::start("index_payload");
    let mut candidates = HashMap::<String, CodexGlobalProject>::new();
    let pinned_project_ids = IndexedOrder::from_payload(payload.get(PINNED_PROJECT_IDS_KEY));
    let active_workspace_roots = normalized_text_list(payload.get(ACTIVE_WORKSPACE_ROOTS_KEY));
    let active_remote_project_id = payload
        .get(ACTIVE_REMOTE_PROJECT_ID_KEY)
        .and_then(clean_string);
    let appearances = payload
        .get(PROJECT_APPEARANCES_KEY)
        .and_then(Value::as_object);

    let roots = normalized_text_list(payload.get(SAVED_WORKSPACE_ROOTS_KEY));
    for workspace_path in &roots {
        let mut project = local_project_from_path(workspace_path, payload);
        apply_project_ui_state(
            &mut project,
            &pinned_project_ids,
            &active_workspace_roots,
            active_remote_project_id.as_deref(),
            appearances,
        );
        candidates.insert(project.key.clone(), project);
    }
    for mut project in local_projects_from_payload(payload) {
        apply_project_ui_state(
            &mut project,
            &pinned_project_ids,
            &active_workspace_roots,
            active_remote_project_id.as_deref(),
            appearances,
        );
        candidates.insert(project.key.clone(), project);
    }
    for mut project in remote_projects_from_payload(payload) {
        apply_project_ui_state(
            &mut project,
            &pinned_project_ids,
            &active_workspace_roots,
            active_remote_project_id.as_deref(),
            appearances,
        );
        candidates.insert(project.key.clone(), project);
    }

    let mut projects = Vec::new();
    for key in project_order::reconciled(payload, &roots) {
        if let Some(project) = candidates.remove(&key) {
            projects.push(project);
        }
    }
    let mut remaining_projects = candidates.into_values().collect::<Vec<_>>();
    remaining_projects.sort_by(|left, right| left.key.cmp(&right.key));
    projects.extend(remaining_projects);

    let projects_by_key = projects
        .iter()
        .enumerate()
        .map(|(index, project)| (project.key.clone(), index))
        .collect();

    let mut projects_by_root = HashMap::new();
    for (position, project) in projects.iter().enumerate() {
        for root in &project.roots {
            let existing = projects_by_root
                .entry(root.trim_end_matches(['/', '\\']).to_owned())
                .or_insert(position);
            // Local roots win over mirrors. Ties keep the last project in sidebar order.
            if project.remote_host_id.is_none() || projects[*existing].remote_host_id.is_some() {
                *existing = position;
            }
        }
    }

    let thread_project_assignments = payload
        .get(THREAD_PROJECT_ASSIGNMENTS_KEY)
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(thread_id, assignment)| {
            let project_id = clean_string(assignment.get("projectId")?)?;
            Some((thread_id.to_owned(), project_id))
        })
        .collect();
    let project_thread_orders: HashMap<String, IndexedOrder> = payload
        .get(SIDEBAR_PROJECT_THREAD_ORDERS_KEY)
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(_, order)| {
            order.get("sortKey").and_then(clean_string).as_deref() == Some("manual")
        })
        .map(|(project_key, order)| {
            (
                project_key.to_owned(),
                IndexedOrder::from_payload(order.get("threadIds")),
            )
        })
        .collect();

    let manual_ordered_thread_ids = project_thread_orders
        .values()
        .flat_map(|order| order.positions.keys().cloned())
        .collect();

    CodexGlobalProjectIndex {
        source: None,
        projects,
        projects_by_key,
        projects_by_root,
        projectless_thread_ids: text_list(payload.get(PROJECTLESS_THREAD_IDS_KEY))
            .into_iter()
            .collect(),
        thread_workspace_root_hints: string_map(payload.get(THREAD_WORKSPACE_ROOT_HINTS_KEY))
            .into_iter()
            .map(|(thread_id, root)| (thread_id, normalize_path_or_raw(&root)))
            .collect(),
        thread_project_assignments,
        pinned_thread_ids: IndexedOrder::from_payload(payload.get(PINNED_THREAD_IDS_KEY)),
        project_thread_orders,
        manual_ordered_thread_ids,
        project_state_loaded: project_state_loaded_from_payload(payload),
        canonical_active_local_roots: OnceLock::new(),
    }
}

fn apply_project_ui_state(
    project: &mut CodexGlobalProject,
    pinned_project_ids: &IndexedOrder,
    active_workspace_roots: &[String],
    active_remote_project_id: Option<&str>,
    appearances: Option<&Map<String, Value>>,
) {
    project.pinned_order = pinned_project_ids.position(&project.key);
    project.pinned = project.pinned_order.is_some();
    project.active = if project.kind == "remote" {
        active_remote_project_id == Some(project.key.as_str())
    } else {
        active_workspace_roots.iter().any(|active_root| {
            project
                .roots
                .iter()
                .any(|root| normalize_workspace_path(root) == *active_root)
        })
    };
    project.appearance = appearances
        .and_then(|items| items.get(&project.key))
        .cloned();
}

fn project_state_loaded_from_payload(payload: &Map<String, Value>) -> bool {
    payload.contains_key(SAVED_WORKSPACE_ROOTS_KEY)
        || payload.contains_key(PROJECT_ORDER_KEY)
        || payload.contains_key(LOCAL_PROJECTS_KEY)
        || payload.contains_key(REMOTE_PROJECTS_KEY)
}

fn local_project_fields<'a>(
    project_key: &str,
    project: &Value,
    writable_roots: Option<&'a Map<String, Value>>,
) -> (String, String, impl Iterator<Item = String> + 'a) {
    let key = project
        .get("id")
        .and_then(clean_string)
        .unwrap_or_else(|| project_key.to_owned());
    let name = project
        .get("name")
        .and_then(clean_string)
        .unwrap_or_else(|| key.clone());
    let roots = writable_roots
        .and_then(|items| items.get(&key).or_else(|| items.get(project_key)))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|root| root.get("path").and_then(clean_string))
        .map(|path| normalize_workspace_path(&path))
        .filter(|path| !path.is_empty());
    (key, name, roots)
}

fn local_projects_from_payload(payload: &Map<String, Value>) -> Vec<CodexGlobalProject> {
    let writable_roots = payload
        .get(PROJECT_WRITABLE_ROOTS_KEY)
        .and_then(Value::as_object);
    payload
        .get(LOCAL_PROJECTS_KEY)
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .map(|(project_key, project)| {
            let (key, name, roots) = local_project_fields(project_key, project, writable_roots);
            let roots = roots.collect::<Vec<_>>();
            let default_project_space = project.get("defaultProjectSpace").cloned();
            let ai_settings = project.get("aiSettings").cloned();
            CodexGlobalProject {
                key: key.clone(),
                workspace_path: roots.first().cloned().unwrap_or_else(|| key.clone()),
                roots,
                name,
                source: "local_project".to_owned(),
                kind: "local".to_owned(),
                remote_host_id: None,
                remote_account_scope: None,
                owner_project_key: None,
                pinned: false,
                pinned_order: None,
                active: false,
                appearance: None,
                default_project_space,
                ai_settings,
            }
        })
        .collect()
}

fn remote_projects_from_payload(payload: &Map<String, Value>) -> Vec<CodexGlobalProject> {
    let labels = string_map(payload.get(WORKSPACE_ROOT_LABELS_KEY));
    remote_project_items(payload.get(REMOTE_PROJECTS_KEY))
        .into_iter()
        .map(|item| {
            let name = item
                .label
                .or_else(|| labels.get(&item.remote_path).cloned())
                .or_else(|| labels.get(&item.key).cloned())
                .unwrap_or_else(|| workspace_label(&item.remote_path));
            CodexGlobalProject {
                key: item.key,
                workspace_path: item.remote_path.clone(),
                roots: item.roots,
                name,
                source: "remote_project".to_owned(),
                kind: "remote".to_owned(),
                remote_host_id: Some(item.host_id),
                remote_account_scope: item.account_scope,
                owner_project_key: item.project_key,
                pinned: false,
                pinned_order: None,
                active: false,
                appearance: None,
                default_project_space: item.default_project_space,
                ai_settings: item.ai_settings,
            }
        })
        .collect()
}

fn activate_project_payload(
    payload: &mut Map<String, Value>,
    project_key: &str,
    workspace_path: &str,
    remote_host_id: Option<&str>,
) {
    if let Some(remote_host_id) = remote_host_id.and_then(clean_text) {
        payload.insert(
            ACTIVE_REMOTE_PROJECT_ID_KEY.to_owned(),
            Value::String(project_key.to_owned()),
        );
        payload.insert(
            SELECTED_REMOTE_HOST_ID_KEY.to_owned(),
            Value::String(remote_host_id),
        );
        return;
    }

    payload.insert(
        ACTIVE_WORKSPACE_ROOTS_KEY.to_owned(),
        Value::Array(vec![Value::String(workspace_path.to_owned())]),
    );
    payload.remove(ACTIVE_REMOTE_PROJECT_ID_KEY);
}

fn local_project_from_path(
    workspace_path: &str,
    payload: &Map<String, Value>,
) -> CodexGlobalProject {
    let label = payload
        .get(WORKSPACE_ROOT_LABELS_KEY)
        .and_then(Value::as_object)
        .and_then(|labels| labels.get(workspace_path))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| workspace_label(workspace_path));
    local_project_from_label(workspace_path, Some(&label))
}

fn local_project_from_label(workspace_path: &str, label: Option<&str>) -> CodexGlobalProject {
    let name = label
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| workspace_label(workspace_path));
    CodexGlobalProject {
        key: workspace_path.to_owned(),
        workspace_path: workspace_path.to_owned(),
        roots: vec![workspace_path.to_owned()],
        name,
        source: "legacy_root".to_owned(),
        kind: "local".to_owned(),
        remote_host_id: None,
        remote_account_scope: None,
        owner_project_key: None,
        pinned: false,
        pinned_order: None,
        active: false,
        appearance: None,
        default_project_space: None,
        ai_settings: None,
    }
}

fn upsert_codex_global_project_payload(
    payload: &mut Map<String, Value>,
    workspace_path: &str,
    label: Option<&str>,
) {
    project_order::include_workspace(payload, workspace_path);
    set_workspace_root_label(payload, workspace_path, label);
}

fn upsert_local_project_payload(
    payload: &mut Map<String, Value>,
    project_key: &str,
    name: &str,
    roots: &[String],
) {
    let projects = payload
        .entry(LOCAL_PROJECTS_KEY.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if !projects.is_object() {
        *projects = Value::Object(Map::new());
    }
    let projects = projects
        .as_object_mut()
        .expect("local projects is an object");
    let project = projects
        .entry(project_key.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if !project.is_object() {
        *project = Value::Object(Map::new());
    }
    let project = project.as_object_mut().expect("local project is an object");
    project.insert("id".to_owned(), Value::String(project_key.to_owned()));
    project.insert("name".to_owned(), Value::String(name.to_owned()));

    let writable_roots = payload
        .entry(PROJECT_WRITABLE_ROOTS_KEY.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if !writable_roots.is_object() {
        *writable_roots = Value::Object(Map::new());
    }
    writable_roots
        .as_object_mut()
        .expect("project writable roots is an object")
        .insert(
            project_key.to_owned(),
            Value::Array(
                roots
                    .iter()
                    .map(|path| json!({"kind": "local", "path": path}))
                    .collect(),
            ),
        );
    project_order::include(payload, [project_key]);
}

fn set_local_project_default_space_payload(
    payload: &mut Map<String, Value>,
    project_key: &str,
    default_project_space: Value,
) {
    let Some(project) = payload
        .get_mut(LOCAL_PROJECTS_KEY)
        .and_then(Value::as_object_mut)
        .and_then(|projects| projects.get_mut(project_key))
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    if default_project_space.is_null() {
        project.remove("defaultProjectSpace");
    } else {
        project.insert("defaultProjectSpace".to_owned(), default_project_space);
    }
}

/// Merge under the same lock as UI project edits. A stale task must never
/// recreate a removed project or replace its writable roots or space binding.
pub(crate) fn patch_local_project_ai_settings(
    key: &str,
    patch: Map<String, Value>,
) -> Result<Value, String> {
    project_state_store::update(|payload| {
        let project = payload
            .get(LOCAL_PROJECTS_KEY)
            .and_then(|projects| projects.get(key))
            .and_then(Value::as_object)
            .filter(|project| project.get("id").is_none_or(|id| id == key))
            .ok_or("Unknown local project")?;
        let mut settings = match project.get("aiSettings") {
            None | Some(Value::Null) => Map::new(),
            Some(Value::Object(current)) => current.clone(),
            _ => return Err("Unreadable project AI settings".to_owned()),
        };
        settings.extend(patch);
        let value = Value::Object(settings);
        set_local_project_ai_settings_payload(payload, key, value.clone());
        Ok((value, true))
    })
}

fn set_local_project_ai_settings_payload(
    payload: &mut Map<String, Value>,
    project_key: &str,
    ai_settings: Value,
) {
    let Some(project) = payload
        .get_mut(LOCAL_PROJECTS_KEY)
        .and_then(Value::as_object_mut)
        .and_then(|projects| projects.get_mut(project_key))
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    if ai_settings.is_null() {
        project.remove("aiSettings");
    } else {
        project.insert("aiSettings".to_owned(), ai_settings);
    }
}

fn rename_codex_global_project_payload(
    payload: &mut Map<String, Value>,
    project_ref: &str,
    label: &str,
) {
    if let Some(projects) = payload
        .get_mut(LOCAL_PROJECTS_KEY)
        .and_then(Value::as_object_mut)
    {
        let entry_key = projects.iter().find_map(|(key, project)| {
            let id = project.get("id").and_then(clean_string);
            (key == project_ref || id.as_deref() == Some(project_ref)).then(|| key.clone())
        });
        if let Some(entry_key) = entry_key {
            if let Some(project) = projects.get_mut(&entry_key).and_then(Value::as_object_mut) {
                project.insert("name".to_owned(), Value::String(label.to_owned()));
            }
            return;
        }
    }
    if let Some(projects) = payload
        .get_mut(REMOTE_PROJECTS_KEY)
        .and_then(Value::as_array_mut)
    {
        if let Some(project) = projects.iter_mut().find(|project| {
            project.get("id").and_then(clean_string).as_deref() == Some(project_ref)
        }) {
            if let Some(project) = project.as_object_mut() {
                project.insert("label".to_owned(), Value::String(label.to_owned()));
            }
            return;
        }
    }
    let workspace_path = normalize_workspace_path(project_ref);
    let saved_roots = normalized_text_list(payload.get(SAVED_WORKSPACE_ROOTS_KEY));
    let project_order = normalized_text_list(payload.get(PROJECT_ORDER_KEY));
    if !saved_roots.iter().any(|value| value == &workspace_path)
        && !project_order.iter().any(|value| value == &workspace_path)
    {
        upsert_codex_global_project_payload(payload, &workspace_path, Some(label));
        return;
    }
    set_workspace_root_label(payload, &workspace_path, Some(label));
}

fn remove_codex_global_remote_projects_payload(
    payload: &mut Map<String, Value>,
    removed_keys: &HashSet<String>,
) {
    if let Some(projects) = payload
        .get_mut(REMOTE_PROJECTS_KEY)
        .and_then(Value::as_array_mut)
    {
        projects.retain(|project| {
            !project
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .is_some_and(|id| removed_keys.contains(id))
        });
    }
    for list_key in [PROJECT_ORDER_KEY, PINNED_PROJECT_IDS_KEY] {
        if let Some(items) = payload.get_mut(list_key).and_then(Value::as_array_mut) {
            items.retain(|item| {
                !item
                    .as_str()
                    .map(str::trim)
                    .is_some_and(|id| removed_keys.contains(id))
            });
        }
    }
    if payload
        .get(ACTIVE_REMOTE_PROJECT_ID_KEY)
        .and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|id| removed_keys.contains(id))
    {
        payload.remove(ACTIVE_REMOTE_PROJECT_ID_KEY);
    }
    for map_key in [
        WORKSPACE_ROOT_LABELS_KEY,
        PROJECT_APPEARANCES_KEY,
        SIDEBAR_PROJECT_THREAD_ORDERS_KEY,
    ] {
        if let Some(items) = payload.get_mut(map_key).and_then(Value::as_object_mut) {
            for key in removed_keys {
                items.remove(key);
            }
        }
    }
    if let Some(assignments) = payload
        .get_mut(THREAD_PROJECT_ASSIGNMENTS_KEY)
        .and_then(Value::as_object_mut)
    {
        assignments.retain(|_, assignment| {
            !assignment
                .get("projectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .is_some_and(|id| removed_keys.contains(id))
        });
    }
}

fn remove_codex_global_project_payload(
    payload: &mut Map<String, Value>,
    project_ref: &str,
    workspace_path: &str,
) {
    if let Some(projects) = payload
        .get_mut(LOCAL_PROJECTS_KEY)
        .and_then(Value::as_object_mut)
    {
        let entry_key = projects.iter().find_map(|(key, project)| {
            let id = project.get("id").and_then(clean_string);
            (key == project_ref || id.as_deref() == Some(project_ref)).then(|| key.clone())
        });
        if let Some(entry_key) = entry_key {
            projects.remove(&entry_key);
        }
    }
    if let Some(roots) = payload
        .get_mut(PROJECT_WRITABLE_ROOTS_KEY)
        .and_then(Value::as_object_mut)
    {
        roots.remove(project_ref);
    }
    if let Some(projects) = payload
        .get_mut(REMOTE_PROJECTS_KEY)
        .and_then(Value::as_array_mut)
    {
        projects.retain(|project| {
            project.get("id").and_then(clean_string).as_deref() != Some(project_ref)
        });
    }
    let workspace_path = normalize_workspace_path(workspace_path);
    remove_text_list_item(payload, SAVED_WORKSPACE_ROOTS_KEY, &workspace_path);
    remove_text_list_item(payload, PROJECT_ORDER_KEY, project_ref);
    remove_text_list_item(payload, ACTIVE_WORKSPACE_ROOTS_KEY, &workspace_path);
    remove_text_list_item(payload, PINNED_PROJECT_IDS_KEY, project_ref);
    if payload
        .get(ACTIVE_REMOTE_PROJECT_ID_KEY)
        .and_then(Value::as_str)
        == Some(project_ref)
    {
        payload.remove(ACTIVE_REMOTE_PROJECT_ID_KEY);
    }
    if let Some(labels) = payload
        .get_mut(WORKSPACE_ROOT_LABELS_KEY)
        .and_then(Value::as_object_mut)
    {
        labels.remove(&workspace_path);
    }
    for key in [PROJECT_APPEARANCES_KEY, SIDEBAR_PROJECT_THREAD_ORDERS_KEY] {
        if let Some(items) = payload.get_mut(key).and_then(Value::as_object_mut) {
            items.remove(project_ref);
        }
    }
    if let Some(assignments) = payload
        .get_mut(THREAD_PROJECT_ASSIGNMENTS_KEY)
        .and_then(Value::as_object_mut)
    {
        assignments.retain(|_, assignment| {
            assignment
                .get("projectId")
                .and_then(clean_string)
                .as_deref()
                != Some(project_ref)
        });
    }
    if let Some(hints) = payload
        .get_mut(THREAD_WORKSPACE_ROOT_HINTS_KEY)
        .and_then(Value::as_object_mut)
    {
        hints.retain(|_, root| {
            root.as_str().map(normalize_workspace_path).as_deref() != Some(workspace_path.as_str())
        });
    }
}

fn set_workspace_root_label(
    payload: &mut Map<String, Value>,
    workspace_path: &str,
    label: Option<&str>,
) {
    let Some(label) = label.map(str::trim).filter(|value| !value.is_empty()) else {
        return;
    };
    let labels = payload
        .entry(WORKSPACE_ROOT_LABELS_KEY.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if let Some(labels) = labels.as_object_mut() {
        labels.insert(workspace_path.to_owned(), Value::String(label.to_owned()));
    }
}

fn rename_text_list_items_batch(
    payload: &mut Map<String, Value>,
    key: &str,
    remaps: &HashMap<&str, &str>,
) -> bool {
    let Some(existing) = payload.get(key).and_then(Value::as_array) else {
        return false;
    };
    if !existing.iter().any(|item| {
        item.as_str()
            .map(str::trim)
            .is_some_and(|trimmed| remaps.contains_key(trimmed))
    }) {
        return false;
    }
    let existing_targets: HashSet<&str> = existing
        .iter()
        .filter_map(|item| item.as_str().map(str::trim))
        .filter(|trimmed| !trimmed.is_empty() && !remaps.contains_key(trimmed))
        .collect();
    let mut updated = Vec::with_capacity(existing.len());
    let mut inserted_targets: HashSet<String> = HashSet::new();
    for item in existing.iter().filter_map(clean_string) {
        if let Some(&to) = remaps.get(item.as_str()) {
            if !existing_targets.contains(to) && inserted_targets.insert(to.to_owned()) {
                updated.push(Value::String(to.to_owned()));
            }
        } else {
            updated.push(Value::String(item));
        }
    }
    payload.insert(key.to_owned(), Value::Array(updated));
    true
}

fn migrate_thread_keys_payload_batch(
    payload: &mut Map<String, Value>,
    remaps: &HashMap<&str, &str>,
) -> bool {
    let mut changed = false;
    changed |= rename_text_list_items_batch(payload, PINNED_THREAD_IDS_KEY, remaps);
    changed |= rename_text_list_items_batch(payload, PROJECTLESS_THREAD_IDS_KEY, remaps);
    if let Some(orders) = payload
        .get_mut(SIDEBAR_PROJECT_THREAD_ORDERS_KEY)
        .and_then(Value::as_object_mut)
    {
        for order in orders.values_mut() {
            if let Some(order_map) = order.as_object_mut() {
                changed |= rename_text_list_items_batch(order_map, "threadIds", remaps);
            }
        }
    }
    for map_key in [
        THREAD_PROJECT_ASSIGNMENTS_KEY,
        THREAD_WORKSPACE_ROOT_HINTS_KEY,
    ] {
        if let Some(entries) = payload.get_mut(map_key).and_then(Value::as_object_mut) {
            for (&from, &to) in remaps {
                if let Some(entry) = entries.remove(from) {
                    entries.entry(to.to_owned()).or_insert(entry);
                    changed = true;
                }
            }
        }
    }
    changed
}

fn remove_text_list_item(payload: &mut Map<String, Value>, key: &str, value: &str) {
    let mut values = text_list(payload.get(key));
    values.retain(|item| item != value);
    payload.insert(
        key.to_owned(),
        Value::Array(values.into_iter().map(Value::String).collect()),
    );
}

fn set_text_list_item_pinned(
    payload: &mut Map<String, Value>,
    key: &str,
    value: &str,
    pinned: bool,
    before_value: Option<&str>,
) {
    let mut values = text_list(payload.get(key));
    values.retain(|item| item != value);
    if pinned {
        let index = before_value
            .and_then(|before| values.iter().position(|item| item == before))
            .unwrap_or(values.len());
        values.insert(index, value.to_owned());
    }
    payload.insert(
        key.to_owned(),
        Value::Array(values.into_iter().map(Value::String).collect()),
    );
}

fn set_project_appearance_payload(
    payload: &mut Map<String, Value>,
    project_key: &str,
    appearance: Option<Value>,
) {
    let appearances = payload
        .entry(PROJECT_APPEARANCES_KEY.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(appearances) = appearances.as_object_mut() else {
        return;
    };
    if let Some(appearance) = appearance.filter(Value::is_object) {
        appearances.insert(project_key.to_owned(), appearance);
    } else {
        appearances.remove(project_key);
    }
}

impl CodexGlobalProjectIndex {
    // Check the exact snapshot used to resolve both endpoints under the writer
    // lock. This also covers derived membership from workspace roots and hints.
    fn update_order<G>(
        &self,
        guard: impl Fn() -> Option<G>,
        edit: impl FnOnce(&mut Map<String, Value>) -> Result<(), String>,
    ) -> Result<(), String> {
        let path = project_state_store::path();
        let version = self
            .source
            .as_ref()
            .filter(|source| source.state_path == path)
            .and_then(|source| source.version.as_ref())
            .ok_or("Missing sidebar snapshot")?;
        project_state_store::update_guarded(&path, version, edit, guard)
    }

    pub(crate) fn sort_existing_project_thread<G>(
        &self,
        project_key: &str,
        thread_id: &str,
        before: Option<&str>,
        guard: impl Fn() -> Option<G>,
    ) -> Result<(), String> {
        self.update_order(guard, |payload| {
            validate_thread_order(payload, project_key)?;
            reorder_project_thread_payload(
                payload,
                project_key,
                thread_id,
                before,
                before.is_none(),
            );
            Ok(())
        })
    }

    pub(crate) fn move_project_thread<G>(
        &self,
        project_key: &str,
        thread_id: &str,
        guard: impl Fn() -> Option<G>,
    ) -> Result<(), String> {
        self.update_order(guard, |payload| {
            validate_thread_order(payload, project_key)?;
            sidebar_entry(payload, THREAD_PROJECT_ASSIGNMENTS_KEY, thread_id)?;
            if payload
                .get(PROJECTLESS_THREAD_IDS_KEY)
                .is_some_and(|ids| !ids.is_array())
            {
                return Err("Invalid projectless threads".into());
            }
            set_thread_assignment(payload, thread_id, project_key);
            if self.is_projectless_thread(thread_id) {
                remove_text_list_item(payload, PROJECTLESS_THREAD_IDS_KEY, thread_id);
            }
            // Publication rechecks the snapshot under the writer lock.
            if self.has_manual_thread_order(project_key)
                && !self.is_thread_in_manual_order(project_key, thread_id)
            {
                if let Some(ids) = payload
                    .get_mut(SIDEBAR_PROJECT_THREAD_ORDERS_KEY)
                    .and_then(|orders| orders.get_mut(project_key))
                    .and_then(|order| order.get_mut("threadIds"))
                    .and_then(Value::as_array_mut)
                {
                    ids.push(json!(thread_id));
                    return Ok(());
                }
            }
            reorder_project_thread_payload(payload, project_key, thread_id, None, true);
            Ok(())
        })
    }

    pub(crate) fn sort_existing_project(
        &self,
        project: &CodexGlobalProject,
        before: Option<&str>,
    ) -> Result<(), String> {
        self.update_order(
            || Some(()),
            |payload| {
                if project.pinned {
                    set_text_list_item_pinned(
                        payload,
                        PINNED_PROJECT_IDS_KEY,
                        &project.key,
                        true,
                        before,
                    );
                } else {
                    project_order::reorder(payload, &project.key, before, before.is_none());
                }
                Ok(())
            },
        )
    }
}

fn validate_thread_order(payload: &Map<String, Value>, project_key: &str) -> Result<(), String> {
    let order = sidebar_entry(payload, SIDEBAR_PROJECT_THREAD_ORDERS_KEY, project_key)?;
    if order
        .and_then(|item| item.get("threadIds"))
        .is_some_and(|ids| !ids.is_array())
    {
        return Err("Invalid thread order".into());
    }
    Ok(())
}

fn sidebar_entry<'a>(
    payload: &'a Map<String, Value>,
    section: &str,
    key: &str,
) -> Result<Option<&'a Map<String, Value>>, String> {
    let Some(items) = payload.get(section) else {
        return Ok(None);
    };
    let items = items
        .as_object()
        .ok_or_else(|| format!("Invalid {section}"))?;
    items
        .get(key)
        .map(|value| {
            value
                .as_object()
                .ok_or_else(|| format!("Invalid entry in {section}"))
        })
        .transpose()
}

pub(crate) fn change_project_color(key: &str, color: Option<&str>) -> Result<(), String> {
    project_state_store::update(|payload| {
        let entry = sidebar_entry(payload, PROJECT_APPEARANCES_KEY, key)?;
        let stored = entry.and_then(|a| a.get("color"));
        if match color {
            None => stored.is_none(),
            Some(value) => stored.and_then(Value::as_str) == Some(value),
        } {
            return Ok(((), false));
        }
        let mut appearance = entry.cloned().unwrap_or_default();
        if let Some(color) = color {
            appearance.insert("color".into(), json!(color));
        } else {
            appearance.remove("color");
        }
        set_project_appearance_payload(
            payload,
            key,
            (!appearance.is_empty()).then_some(Value::Object(appearance)),
        );
        Ok(((), true))
    })
}

fn reorder_project_thread_payload(
    payload: &mut Map<String, Value>,
    project_key: &str,
    thread_id: &str,
    before_thread_id: Option<&str>,
    insert_at_end: bool,
) {
    let orders = payload
        .entry(SIDEBAR_PROJECT_THREAD_ORDERS_KEY.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(orders) = orders.as_object_mut() else {
        return;
    };
    let project_order = orders
        .entry(project_key.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(project_order) = project_order.as_object_mut() else {
        return;
    };
    let mut order = project_order
        .get("threadIds")
        .and_then(Value::as_array)
        .map(|values| values.iter().filter_map(clean_string).collect::<Vec<_>>())
        .unwrap_or_default();
    order.retain(|value| value != thread_id);
    if let Some(before) = before_thread_id.filter(|before| *before != thread_id) {
        if !order.iter().any(|value| value == before) {
            order.push(before.to_owned());
        }
    }
    let index = if insert_at_end {
        order.len()
    } else {
        before_thread_id
            .and_then(|before| order.iter().position(|value| value == before))
            .unwrap_or(0)
    };
    order.insert(index, thread_id.to_owned());
    project_order.insert("sortKey".to_owned(), Value::String("manual".to_owned()));
    project_order.insert("threadIds".to_owned(), serde_json::json!(order));
}

fn assign_thread_to_project_payload(
    payload: &mut Map<String, Value>,
    thread_id: &str,
    project_key: &str,
) {
    set_thread_assignment(payload, thread_id, project_key);
    remove_text_list_item(payload, PROJECTLESS_THREAD_IDS_KEY, thread_id);
}

fn set_thread_assignment(payload: &mut Map<String, Value>, thread_id: &str, project_key: &str) {
    let assignments = payload
        .entry(THREAD_PROJECT_ASSIGNMENTS_KEY.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if let Some(assignments) = assignments.as_object_mut() {
        let assignment = assignments
            .entry(thread_id.to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(assignment) = assignment.as_object_mut() {
            assignment.insert("projectId".to_owned(), json!(project_key));
        } else {
            *assignment = json!({"projectId": project_key});
        }
    }
}

fn normalized_text_list(value: Option<&Value>) -> Vec<String> {
    text_list(value)
        .into_iter()
        .map(|value| normalize_path_or_raw(&value))
        .filter(|value| !value.is_empty())
        .collect()
}

fn text_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(clean_string)
        .filter(|value| !value.is_empty())
        .collect()
}

fn string_map(value: Option<&Value>) -> HashMap<String, String> {
    value
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(key, value)| Some((clean_key(key)?, clean_string(value)?)))
        .collect()
}

fn clean_key(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| normalize_path_or_raw(value))
}

fn clean_string(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn clean_text(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

fn normalize_path_or_raw(value: &str) -> String {
    normalize_workspace_path(value)
}

#[cfg(test)]
mod tests {
    use super::{
        apply_codex_global_state_ops, index_from_payload, CodexGlobalStateOplogRecord,
        OPLOG_KIND_UPSERT_LOCAL_PROJECT, OPLOG_KIND_UPSERT_REMOTE_PROJECTS,
    };
    use crate::runtime_work::remote_projects::CodexGlobalRemoteProject;
    use crate::runtime_work::util::normalize_workspace_path;
    use serde_json::{json, Map, Value};

    fn payload(value: Value) -> Map<String, Value> {
        value.as_object().cloned().expect("object payload")
    }

    #[test]
    fn local_tasks_keep_their_project_when_a_remote_project_shares_the_root() {
        let root = normalize_workspace_path("/repo/app");
        let remote_key = "wegent-remote:other-device:remote-project";
        let index = index_from_payload(&payload(json!({
            "electron-saved-workspace-roots": [root],
            "project-order": [root, remote_key],
            "thread-workspace-root-hints": {"hinted-thread": root},
            "remote-projects": [{
                "id": remote_key,
                "hostId": "other-device",
                "remotePath": root
            }]
        })));

        assert_eq!(index.project_for_key(&root).unwrap().key, root);
        for thread_id in [Some("hinted-thread"), None] {
            assert_eq!(
                index.project_for_thread(thread_id, &root).unwrap().key,
                root
            );
        }
        assert_eq!(index.project_for_key(remote_key).unwrap().key, remote_key);
    }

    #[test]
    fn local_project_op_persists_multiple_writable_roots() {
        let mut payload = payload(json!({
            "unknown-codex-setting": {"keep": true},
            "project-order": ["existing"]
        }));
        apply_codex_global_state_ops(
            &mut payload,
            &[CodexGlobalStateOplogRecord {
                kind: OPLOG_KIND_UPSERT_LOCAL_PROJECT.to_owned(),
                workspace_path: "/repo/app".to_owned(),
                project_key: Some("product".to_owned()),
                label: Some("Product".to_owned()),
                roots: vec!["/repo/app".to_owned(), "/repo/api".to_owned()],
                ..Default::default()
            }],
        );

        assert_eq!(
            payload["local-projects"]["product"],
            json!({"id": "product", "name": "Product"})
        );
        assert_eq!(
            payload["project-writable-roots"]["product"],
            json!([
                {"kind": "local", "path": "/repo/app"},
                {"kind": "local", "path": "/repo/api"}
            ])
        );
        assert_eq!(payload["project-order"], json!(["product", "existing"]));
        assert_eq!(payload["unknown-codex-setting"], json!({"keep": true}));
    }

    #[test]
    fn remote_project_batch_preserves_projects_missing_from_the_update() {
        let mut payload = payload(json!({
            "local-projects": {"local": {"id": "local", "name": "Local"}},
            "project-writable-roots": {"local": [{"kind": "local", "path": "/repo"}]},
            "remote-projects": [
                {"id": "removed", "hostId": "old-host", "remotePath": "/old"},
                {"id": "retained", "hostId": "old-host", "remotePath": "/retained", "label": "Old"}
            ],
            "project-order": ["local", "removed", "retained"],
            "pinned-project-ids": ["removed", "retained"],
            "project-appearances": {"removed": {"color": "red"}},
            "sidebar-project-thread-orders": {"removed": {"threadIds": ["t1"]}},
            "thread-project-assignments": {"t1": {"projectId": "removed"}}
        }));
        let operation = CodexGlobalStateOplogRecord {
            kind: OPLOG_KIND_UPSERT_REMOTE_PROJECTS.to_owned(),
            remote_projects: vec![CodexGlobalRemoteProject {
                id: "retained".to_owned(),
                host_id: "new-host".to_owned(),
                remote_path: "/retained".to_owned(),
                label: Some("Current".to_owned()),
                project_key: None,
                roots: Vec::new(),
                default_project_space: None,
                ai_settings: None,
                account_scope: None,
            }],
            ..Default::default()
        };

        apply_codex_global_state_ops(&mut payload, &[operation]);

        assert_eq!(
            payload["remote-projects"],
            json!([
                {"id": "removed", "hostId": "old-host", "remotePath": "/old"},
                {
                    "id": "retained",
                    "hostId": "new-host",
                    "remotePath": "/retained",
                    "label": "Current",
                    "projectKey": null,
                    "roots": [],
                    "defaultProjectSpace": null,
                    "aiSettings": null
                }
            ])
        );
        assert_eq!(
            payload["project-order"],
            json!(["local", "removed", "retained"])
        );
        assert_eq!(
            payload["pinned-project-ids"],
            json!(["removed", "retained"])
        );
        assert_eq!(
            payload["project-appearances"]["removed"],
            json!({"color": "red"})
        );
        assert_eq!(
            payload["sidebar-project-thread-orders"]["removed"],
            json!({"threadIds": ["t1"]})
        );
        assert_eq!(
            payload["thread-project-assignments"]["t1"],
            json!({"projectId": "removed"})
        );
        assert!(payload["local-projects"]["local"].is_object());
    }

    #[test]
    fn remote_project_oplog_projects_full_owner_settings() {
        let mut payload =
            payload(json!({"pinned-project-ids": ["sidebar"], "project-order": ["sidebar"]}));
        let operation = CodexGlobalStateOplogRecord {
            kind: OPLOG_KIND_UPSERT_REMOTE_PROJECTS.to_owned(),
            remote_projects: vec![CodexGlobalRemoteProject {
                id: "sidebar".to_owned(),
                host_id: "remote".to_owned(),
                remote_path: "/new".to_owned(),
                label: Some("Updated".to_owned()),
                project_key: Some("owner".to_owned()),
                roots: vec!["/new".to_owned(), "/extra".to_owned()],
                default_project_space: Some(
                    json!({"projectStore": "backend", "projectId": "space"}),
                ),
                ai_settings: Some(
                    json!({"instructions": "New", "modelSelection": {"modelName": "model"}}),
                ),
                account_scope: None,
            }],
            ..Default::default()
        };
        apply_codex_global_state_ops(&mut payload, &[operation]);
        let index = index_from_payload(&payload);
        let project = index.project_for_key("sidebar").unwrap();
        assert_eq!(project.owner_project_key.as_deref(), Some("owner"));
        assert_eq!(
            project.roots,
            vec![
                normalize_workspace_path("/new"),
                normalize_workspace_path("/extra")
            ]
        );
        assert!(project.pinned);
        assert_eq!(project.ai_settings.as_ref().unwrap()["instructions"], "New");
        assert_eq!(
            project.default_project_space.as_ref().unwrap()["projectId"],
            "space"
        );
    }

    #[test]
    fn remote_project_batch_removes_stale_projects_from_synchronized_hosts() {
        let mut payload = payload(json!({
            "remote-projects": [
                {"id": "stale", "hostId": "host", "remotePath": "/stale"},
                {"id": "retained", "hostId": "host", "remotePath": "/retained", "label": "Old"},
                {"id": "other-host", "hostId": "other", "remotePath": "/other"}
            ],
            "project-order": ["stale", "retained", "other-host"],
            "pinned-project-ids": ["stale", "retained"],
            "project-appearances": {"stale": {"color": "red"}},
            "sidebar-project-thread-orders": {"stale": {"threadIds": ["t1"]}},
            "thread-project-assignments": {"t1": {"projectId": "stale"}}
        }));
        let operation = CodexGlobalStateOplogRecord {
            kind: OPLOG_KIND_UPSERT_REMOTE_PROJECTS.to_owned(),
            remote_projects: vec![CodexGlobalRemoteProject {
                id: "retained".to_owned(),
                host_id: "host".to_owned(),
                remote_path: "/retained".to_owned(),
                label: Some("Current".to_owned()),
                project_key: None,
                roots: Vec::new(),
                default_project_space: None,
                ai_settings: None,
                account_scope: None,
            }],
            ..Default::default()
        };

        apply_codex_global_state_ops(&mut payload, &[operation]);

        assert_eq!(
            payload["remote-projects"],
            json!([
                {
                    "id": "retained",
                    "hostId": "host",
                    "remotePath": "/retained",
                    "label": "Current",
                    "projectKey": null,
                    "roots": [],
                    "defaultProjectSpace": null,
                    "aiSettings": null
                },
                {"id": "other-host", "hostId": "other", "remotePath": "/other"}
            ])
        );
        assert_eq!(payload["project-order"], json!(["retained", "other-host"]));
        assert_eq!(payload["pinned-project-ids"], json!(["retained"]));
        assert!(payload["project-appearances"]["stale"].is_null());
        assert!(payload["sidebar-project-thread-orders"]["stale"].is_null());
        assert!(payload["thread-project-assignments"]["t1"].is_null());
    }

    #[test]
    fn remote_project_batch_prunes_hosts_missing_from_retained_hosts_without_touching_local_roots()
    {
        let shared_root = normalize_workspace_path("/repo/shared");
        let mut payload = payload(json!({
            "electron-saved-workspace-roots": [shared_root],
            "active-workspace-roots": [shared_root],
            "thread-workspace-root-hints": {"local-thread": shared_root},
            "local-projects": {"local": {"id": "local", "name": "Local"}},
            "project-writable-roots": {"local": [{"kind": "local", "path": shared_root}]},
            "remote-projects": [
                {"id": "deleted-shared", "hostId": "deleted-host", "remotePath": shared_root},
                {"id": "offline-kept", "hostId": "offline-host", "remotePath": "/srv/offline"},
                {"id": "online-kept", "hostId": "online-host", "remotePath": "/srv/online", "label": "Old"}
            ],
            "project-order": ["local", shared_root, "deleted-shared", "offline-kept", "online-kept"],
            "pinned-project-ids": ["deleted-shared", "offline-kept"],
            "active-remote-project-id": "deleted-shared",
            "selected-remote-host-id": "deleted-host",
            "project-appearances": {"deleted-shared": {"color": "red"}},
            "sidebar-project-thread-orders": {"deleted-shared": {"threadIds": ["t1"]}},
            "thread-project-assignments": {"t1": {"projectId": "deleted-shared"}}
        }));
        let operation = CodexGlobalStateOplogRecord {
            kind: OPLOG_KIND_UPSERT_REMOTE_PROJECTS.to_owned(),
            remote_projects: vec![CodexGlobalRemoteProject {
                id: "online-kept".to_owned(),
                host_id: "online-host".to_owned(),
                remote_path: "/srv/online".to_owned(),
                label: Some("Online".to_owned()),
                project_key: None,
                roots: Vec::new(),
                default_project_space: None,
                ai_settings: None,
                account_scope: None,
            }],
            retained_host_ids: Some(vec!["online-host".to_owned(), "offline-host".to_owned()]),
            ..Default::default()
        };

        apply_codex_global_state_ops(&mut payload, &[operation]);

        assert_eq!(
            payload["remote-projects"],
            json!([
                {"id": "offline-kept", "hostId": "offline-host", "remotePath": "/srv/offline"},
                {
                    "id": "online-kept",
                    "hostId": "online-host",
                    "remotePath": "/srv/online",
                    "label": "Online",
                    "projectKey": null,
                    "roots": [],
                    "defaultProjectSpace": null,
                    "aiSettings": null
                }
            ])
        );
        assert_eq!(
            payload["project-order"],
            json!(["local", shared_root, "offline-kept", "online-kept"])
        );
        assert_eq!(payload["pinned-project-ids"], json!(["offline-kept"]));
        assert!(payload.get("active-remote-project-id").is_none());
        assert!(payload.get("selected-remote-host-id").is_none());
        assert!(payload["project-appearances"]["deleted-shared"].is_null());
        assert!(payload["sidebar-project-thread-orders"]["deleted-shared"].is_null());
        assert!(payload["thread-project-assignments"]["t1"].is_null());
        assert_eq!(
            payload["electron-saved-workspace-roots"],
            json!([shared_root])
        );
        assert_eq!(payload["active-workspace-roots"], json!([shared_root]));
        assert_eq!(
            payload["thread-workspace-root-hints"]["local-thread"],
            json!(shared_root)
        );
    }

    #[test]
    fn remote_project_batch_with_empty_retained_hosts_prunes_all_remote_projects() {
        let mut payload = payload(json!({
            "remote-projects": [
                {"id": "deleted-a", "hostId": "host-a", "remotePath": "/srv/a"},
                {"id": "deleted-b", "hostId": "host-b", "remotePath": "/srv/b"}
            ],
            "project-order": ["local", "deleted-a", "deleted-b"],
            "selected-remote-host-id": "host-a"
        }));
        let operation = CodexGlobalStateOplogRecord {
            kind: OPLOG_KIND_UPSERT_REMOTE_PROJECTS.to_owned(),
            remote_projects: Vec::new(),
            retained_host_ids: Some(Vec::new()),
            ..Default::default()
        };

        apply_codex_global_state_ops(&mut payload, &[operation]);

        assert_eq!(payload["remote-projects"], json!([]));
        assert_eq!(payload["project-order"], json!(["local"]));
        assert!(payload.get("selected-remote-host-id").is_none());
    }

    #[test]
    fn scoped_remote_project_pruning_preserves_other_accounts_and_adopts_owned_legacy_entries() {
        let mut payload = payload(json!({
            "remote-projects": [
                {"id": "acct-a-kept", "hostId": "host-a", "remotePath": "/srv/a", "accountScope": "scope-a"},
                {"id": "acct-b-deleted", "hostId": "host-b-dead", "remotePath": "/srv/b-dead", "accountScope": "scope-b"},
                {"id": "acct-b-new", "hostId": "host-b-new", "remotePath": "/srv/b-new", "accountScope": "scope-b"},
                {"id": "legacy-other", "hostId": "host-legacy-other", "remotePath": "/srv/legacy-other"},
                {"id": "legacy-confirmed-dead", "hostId": "host-b-legacy-dead", "remotePath": "/srv/legacy-dead"},
                {"id": "legacy-offline-b", "hostId": "host-b-offline", "remotePath": "/srv/b-offline"}
            ],
            "project-order": ["acct-a-kept", "acct-b-deleted", "acct-b-new", "legacy-other", "legacy-confirmed-dead", "legacy-offline-b"],
            "pinned-project-ids": ["acct-a-kept", "acct-b-deleted", "legacy-other"],
            "selected-remote-host-id": "host-a",
            "thread-project-assignments": {
                "t-a": {"projectId": "acct-a-kept"},
                "t-b": {"projectId": "acct-b-deleted"}
            }
        }));
        let operation = CodexGlobalStateOplogRecord {
            kind: OPLOG_KIND_UPSERT_REMOTE_PROJECTS.to_owned(),
            account_scope: Some("scope-b".to_owned()),
            retained_host_ids: Some(vec!["host-b-offline".to_owned()]),
            removed_host_ids: vec!["host-b-dead".to_owned(), "host-b-legacy-dead".to_owned()],
            remote_projects: vec![CodexGlobalRemoteProject {
                id: "acct-a-kept".to_owned(),
                host_id: "host-a".to_owned(),
                remote_path: "/srv/a".to_owned(),
                label: Some("Hijacked".to_owned()),
                project_key: None,
                roots: Vec::new(),
                default_project_space: None,
                ai_settings: None,
                account_scope: Some("scope-b".to_owned()),
            }],
            ..Default::default()
        };

        apply_codex_global_state_ops(&mut payload, &[operation]);

        assert_eq!(
            payload["remote-projects"],
            json!([
                {"id": "acct-a-kept", "hostId": "host-a", "remotePath": "/srv/a", "accountScope": "scope-a"},
                {"id": "acct-b-new", "hostId": "host-b-new", "remotePath": "/srv/b-new", "accountScope": "scope-b"},
                {"id": "legacy-other", "hostId": "host-legacy-other", "remotePath": "/srv/legacy-other"},
                {"id": "legacy-offline-b", "hostId": "host-b-offline", "remotePath": "/srv/b-offline", "accountScope": "scope-b"}
            ])
        );
        assert_eq!(
            payload["project-order"],
            json!([
                "acct-a-kept",
                "acct-b-new",
                "legacy-other",
                "legacy-offline-b"
            ])
        );
        assert_eq!(
            payload["pinned-project-ids"],
            json!(["acct-a-kept", "legacy-other"])
        );
        assert_eq!(payload["selected-remote-host-id"], "host-a");
        assert_eq!(
            payload["thread-project-assignments"]["t-a"],
            json!({"projectId": "acct-a-kept"})
        );
        assert!(payload["thread-project-assignments"]["t-b"].is_null());
    }

    #[test]
    fn incremental_remote_project_sync_preserves_untouched_siblings_and_honors_removed_project_ids()
    {
        let mut payload = payload(json!({
            "remote-projects": [
                {
                    "id": "proj-a",
                    "hostId": "host-1",
                    "remotePath": "/srv/a",
                    "label": "Project A",
                    "accountScope": "scope-1"
                },
                {
                    "id": "proj-b",
                    "hostId": "host-1",
                    "remotePath": "/srv/b",
                    "label": "Project B",
                    "accountScope": "scope-1"
                }
            ],
            "project-order": ["proj-a", "proj-b"],
            "pinned-project-ids": ["proj-a"],
            "project-appearances": {"proj-a": {"color": "blue"}},
            "sidebar-project-thread-orders": {"proj-a": {"threadIds": ["t-a"]}},
            "thread-project-assignments": {"t-a": {"projectId": "proj-a"}}
        }));

        let update_only_b = CodexGlobalStateOplogRecord {
            kind: OPLOG_KIND_UPSERT_REMOTE_PROJECTS.to_owned(),
            incremental: true,
            account_scope: Some("scope-1".to_owned()),
            remote_projects: vec![CodexGlobalRemoteProject {
                id: "proj-b".to_owned(),
                host_id: "host-1".to_owned(),
                remote_path: "/srv/b".to_owned(),
                label: Some("Project B Edited".to_owned()),
                project_key: Some("key-b".to_owned()),
                roots: vec!["/srv/b".to_owned()],
                default_project_space: None,
                ai_settings: Some(json!({"instructions": "Updated B"})),
                account_scope: Some("scope-1".to_owned()),
            }],
            ..Default::default()
        };

        apply_codex_global_state_ops(&mut payload, &[update_only_b]);

        let remote_projects = payload["remote-projects"].as_array().unwrap();
        assert_eq!(remote_projects.len(), 2);
        assert_eq!(remote_projects[0]["id"], "proj-a");
        assert_eq!(remote_projects[0]["label"], "Project A");
        assert_eq!(remote_projects[1]["id"], "proj-b");
        assert_eq!(remote_projects[1]["label"], "Project B Edited");
        assert_eq!(payload["project-order"], json!(["proj-a", "proj-b"]));
        assert_eq!(payload["pinned-project-ids"], json!(["proj-a"]));
        assert_eq!(
            payload["project-appearances"]["proj-a"],
            json!({"color": "blue"})
        );
        assert_eq!(
            payload["sidebar-project-thread-orders"]["proj-a"],
            json!({"threadIds": ["t-a"]})
        );
        assert_eq!(
            payload["thread-project-assignments"]["t-a"],
            json!({"projectId": "proj-a"})
        );

        let remove_a_only = CodexGlobalStateOplogRecord {
            kind: OPLOG_KIND_UPSERT_REMOTE_PROJECTS.to_owned(),
            incremental: true,
            account_scope: Some("scope-1".to_owned()),
            removed_project_ids: vec!["proj-a".to_owned()],
            ..Default::default()
        };

        apply_codex_global_state_ops(&mut payload, &[remove_a_only]);

        let remaining = payload["remote-projects"].as_array().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0]["id"], "proj-b");
        assert_eq!(payload["project-order"], json!(["proj-b"]));
        assert_eq!(payload["pinned-project-ids"], json!([]));
        assert!(payload["project-appearances"]["proj-a"].is_null());
        assert!(payload["sidebar-project-thread-orders"]["proj-a"].is_null());
        assert!(payload["thread-project-assignments"]["t-a"].is_null());
    }
}

#[cfg(test)]
#[path = "codex_global_state/index_snapshot_tests.rs"]
mod index_snapshot_tests;
