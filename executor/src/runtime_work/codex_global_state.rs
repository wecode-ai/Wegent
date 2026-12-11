// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{HashMap, HashSet},
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock, RwLock,
    },
    thread,
    time::{Duration, SystemTime},
};

#[cfg(target_os = "macos")]
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::{
    remote_projects::{remote_project_items, upsert_remote_project_payload},
    store::runtime_work_dir,
    util::{normalize_workspace_path, now_ms, path_is_within, workspace_label},
};

pub(crate) use super::remote_projects::CodexGlobalRemoteProject;

use wegent_runtime_logging::project_index_diagnostics as diagnostics;
mod migration;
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
const OPLOG_FLUSH_POLL_INTERVAL: Duration = Duration::from_secs(3);

static CODEX_GLOBAL_STATE_OPLOG_FLUSH_WATCHER_RUNNING: AtomicBool = AtomicBool::new(false);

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

#[derive(Debug, Clone, Default)]
pub(crate) struct CodexGlobalProjectIndex {
    projects: Vec<CodexGlobalProject>,
    projects_by_key: HashMap<String, usize>,
    projectless_thread_ids: HashSet<String>,
    thread_workspace_root_hints: HashMap<String, String>,
    thread_project_assignments: HashMap<String, String>,
    pinned_thread_ids: Vec<String>,
    project_thread_orders: HashMap<String, Vec<String>>,
    project_state_loaded: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CodexGlobalProjectSourceSignature {
    state_path: PathBuf,
    state_modified: Option<SystemTime>,
    state_len: Option<u64>,
    oplog_path: PathBuf,
    oplog_modified: Option<SystemTime>,
    oplog_len: Option<u64>,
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

    pub fn load() -> Self {
        (*Self::load_shared()).clone()
    }

    pub fn load_shared() -> Arc<Self> {
        let _stage = diagnostics::Stage::start("load");
        // Reads overlay durable pending records without waiting for the GUI probe.
        // Explicit force-flush mode retains its synchronous write contract.
        if env::var_os("WEGENT_FORCE_CODEX_GLOBAL_STATE_OPLOG_FLUSH").is_some() {
            flush_or_watch_codex_global_state_oplog();
        } else {
            start_codex_global_state_oplog_flush_watcher();
        }
        cached_codex_global_project_index_shared()
    }

    pub fn projects(&self) -> &[CodexGlobalProject] {
        &self.projects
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
        self.projects
            .iter()
            .filter_map(|project| {
                project
                    .roots
                    .iter()
                    .filter(|root| path_is_within(root, &normalized))
                    .map(String::len)
                    .max()
                    .map(|root_len| (project, root_len))
            })
            .max_by_key(|(project, root_len)| (project.remote_host_id.is_none(), *root_len))
            .map(|(project, _)| project)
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
        self.pinned_thread_ids
            .iter()
            .position(|value| value == thread_id)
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
            .is_some_and(|order| order.iter().any(|value| value == thread_id))
    }

    pub fn thread_sort_order(&self, project_key: &str, thread_id: &str, fallback: usize) -> usize {
        let Some(order) = self.project_thread_orders.get(project_key) else {
            return fallback;
        };
        order
            .iter()
            .position(|value| value == thread_id)
            .unwrap_or(order.len() + fallback)
    }

    pub fn sidebar_project_key_for_thread(&self, thread_id: &str) -> Option<&str> {
        self.thread_project_assignments
            .get(thread_id)
            .map(String::as_str)
    }

    pub fn project_for_key(&self, value: &str) -> Option<&CodexGlobalProject> {
        self.project_by_key_or_path(value)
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

pub(crate) fn sync_codex_global_remote_projects(
    projects: &[CodexGlobalRemoteProject],
    account_scope: Option<&str>,
    retained_host_ids: Option<&[String]>,
    removed_host_ids: &[String],
) -> Result<(), String> {
    let account_scope = account_scope.and_then(clean_text);
    let retained_host_ids = retained_host_ids.map(|host_ids| {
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
    let removed_host_ids = removed_host_ids
        .iter()
        .filter_map(|host_id| clean_text(host_id))
        .collect::<Vec<_>>();
    if remote_projects.is_empty() && retained_host_ids.is_none() {
        return Ok(());
    }
    append_codex_global_state_op_record(&CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_UPSERT_REMOTE_PROJECTS.to_owned(),
        remote_projects,
        account_scope,
        retained_host_ids,
        removed_host_ids,
        updated_at: now_ms(),
        ..Default::default()
    })?;
    if !flush_or_watch_codex_global_state_oplog() {
        refresh_codex_global_project_cache();
    }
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
        .project_for_key(project_key)
        .or_else(|| {
            project_key
                .strip_prefix("local:")
                .and_then(|workspace_path| index.project_for_key(workspace_path))
        })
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

fn record_sidebar_op(record: CodexGlobalStateOplogRecord) -> Result<(), String> {
    if record.project_key.is_none() && record.thread_id.is_none() {
        return Err("projectKey or threadId is required".to_owned());
    }
    append_codex_global_state_op_record(&record)?;
    if !flush_or_watch_codex_global_state_oplog() {
        refresh_codex_global_project_cache();
    }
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
    append_codex_global_state_op_record(&CodexGlobalStateOplogRecord {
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
    })?;
    flush_or_watch_codex_global_state_oplog();
    refresh_codex_global_project_cache();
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

    // Keep the existing write-side flush ordering before updating official state.
    flush_or_watch_codex_global_state_oplog();
    let project_index = CodexGlobalProjectIndex::load();
    // Only a newly created thread can replace a stale projectless marker.
    if !is_new_thread && project_index.is_projectless_thread(thread_id) {
        return Ok(None);
    }
    let state_path = codex_global_state_path();
    let mut payload = read_state_payload_for_write(&state_path)?;
    // Resuming a session must preserve later sidebar moves, including pending operations.
    let project_key = project_index
        .sidebar_project_key_for_thread(thread_id)
        .and_then(clean_text)
        .or_else(|| project_key.and_then(clean_text));
    let workspace_root = project_key
        .as_deref()
        .and_then(|key| project_index.project_for_key(key))
        .or_else(|| project_index.project_for_path(&normalized_workspace))
        .map(|project| project.workspace_path.clone())
        .unwrap_or(normalized_workspace);

    let mut hints = payload
        .get(THREAD_WORKSPACE_ROOT_HINTS_KEY)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let existing_hint_matches = hints
        .get(thread_id)
        .and_then(Value::as_str)
        .map(normalize_workspace_path)
        .is_some_and(|hint| hint == workspace_root);
    let projectless_ids = text_list(payload.get(PROJECTLESS_THREAD_IDS_KEY));
    let was_projectless = projectless_ids.iter().any(|value| value == thread_id);
    let existing_assignment_matches = project_key.as_deref().is_none_or(|project_key| {
        payload
            .get(THREAD_PROJECT_ASSIGNMENTS_KEY)
            .and_then(Value::as_object)
            .and_then(|assignments| assignments.get(thread_id))
            .and_then(|assignment| assignment.get("projectId"))
            .and_then(clean_string)
            .as_deref()
            == Some(project_key)
    });
    if existing_hint_matches && existing_assignment_matches && !was_projectless {
        return Ok(None);
    }

    if let Some(project_key) = project_key {
        let assignments = payload
            .entry(THREAD_PROJECT_ASSIGNMENTS_KEY.to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        let Some(assignments) = assignments.as_object_mut() else {
            return Err("thread-project-assignments must be an object".to_owned());
        };
        assignments.insert(thread_id.to_owned(), json!({"projectId": project_key}));
    }
    hints.insert(thread_id.to_owned(), Value::String(workspace_root.clone()));
    payload.insert(
        THREAD_WORKSPACE_ROOT_HINTS_KEY.to_owned(),
        Value::Object(hints),
    );
    if payload.contains_key(PROJECTLESS_THREAD_IDS_KEY) {
        remove_text_list_item(&mut payload, PROJECTLESS_THREAD_IDS_KEY, thread_id);
    }
    write_state_payload(&state_path, &payload)?;
    Ok(Some(workspace_root))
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
    append_codex_global_state_op_record(&CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_RENAME.to_owned(),
        workspace_path: normalized_workspace.clone(),
        project_key: project_key.clone(),
        label: Some(normalized_label.to_owned()),
        updated_at: now_ms(),
        ..Default::default()
    })?;
    flush_or_watch_codex_global_state_oplog();
    let index = refresh_codex_global_project_cache();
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
    append_codex_global_state_op_record(&CodexGlobalStateOplogRecord {
        kind: OPLOG_KIND_REMOVE.to_owned(),
        workspace_path: normalized_workspace.clone(),
        project_key: project_key.and_then(clean_text),
        updated_at: now_ms(),
        ..Default::default()
    })?;
    flush_or_watch_codex_global_state_oplog();
    refresh_codex_global_project_cache();
    Ok(normalized_workspace)
}

fn record_codex_global_state_op(
    kind: &str,
    workspace_path: &str,
    label: Option<&str>,
) -> Result<(), String> {
    let _record = append_codex_global_state_op(kind, workspace_path, label)?;
    if !flush_or_watch_codex_global_state_oplog() {
        refresh_codex_global_project_cache();
    }
    Ok(())
}

fn append_codex_global_state_op(
    kind: &str,
    workspace_path: &str,
    label: Option<&str>,
) -> Result<CodexGlobalStateOplogRecord, String> {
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
    append_codex_global_state_op_record(&record)?;
    Ok(record)
}

fn append_codex_global_state_op_record(record: &CodexGlobalStateOplogRecord) -> Result<(), String> {
    let path = codex_global_state_oplog_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("failed to create Codex state oplog directory: {error}"))?;
    }
    let line = serde_json::to_string(&record)
        .map_err(|error| format!("failed to serialize Codex state oplog record: {error}"))?;
    let _guard = diagnostics::trace("oplog_lock", || codex_global_state_oplog_io_lock().lock())
        .map_err(|_| "failed to lock Codex state oplog".to_owned())?;
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| format!("failed to open Codex state oplog: {error}"))?;
    file.write_all(line.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .map_err(|error| format!("failed to append Codex state oplog: {error}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StateFileStamp {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
    readonly: bool,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    mode: u32,
    #[cfg(unix)]
    uid: u32,
    #[cfg(unix)]
    gid: u32,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

fn state_file_stamp(path: &Path) -> Option<StateFileStamp> {
    let metadata = fs::metadata(path).ok()?;
    #[cfg(unix)]
    let (ino, mode, uid, gid, ctime, ctime_nsec) = {
        use std::os::unix::fs::MetadataExt;
        (
            metadata.ino(),
            metadata.mode(),
            metadata.uid(),
            metadata.gid(),
            metadata.ctime(),
            metadata.ctime_nsec(),
        )
    };
    Some(StateFileStamp {
        path: path.to_path_buf(),
        len: metadata.len(),
        modified: metadata.modified().ok(),
        readonly: metadata.permissions().readonly(),
        #[cfg(unix)]
        ino,
        #[cfg(unix)]
        mode,
        #[cfg(unix)]
        uid,
        #[cfg(unix)]
        gid,
        #[cfg(unix)]
        ctime,
        #[cfg(unix)]
        ctime_nsec,
    })
}

fn failed_state_file_stamp_lock() -> &'static Mutex<Option<StateFileStamp>> {
    static FAILED_STAMP: OnceLock<Mutex<Option<StateFileStamp>>> = OnceLock::new();
    FAILED_STAMP.get_or_init(|| Mutex::new(None))
}

fn is_unchanged_failed_state_file(state_path: &Path) -> bool {
    let Ok(guard) = failed_state_file_stamp_lock().lock() else {
        return false;
    };
    let Some(failed) = guard.as_ref() else {
        return false;
    };
    state_file_stamp(state_path).as_ref() == Some(failed)
}

fn record_failed_state_file_stamp(state_path: &Path) {
    if let Ok(mut guard) = failed_state_file_stamp_lock().lock() {
        *guard = state_file_stamp(state_path);
    }
}

fn clear_failed_state_file_stamp() {
    if let Ok(mut guard) = failed_state_file_stamp_lock().lock() {
        *guard = None;
    }
}

fn flush_codex_global_state_oplog_if_idle() -> Result<bool, String> {
    let _stage = diagnostics::Stage::start("flush_if_idle");
    let oplog_path = codex_global_state_oplog_path();
    if !oplog_path.exists() {
        return Ok(false);
    }
    let state_path = codex_global_state_path();
    if is_unchanged_failed_state_file(&state_path) {
        return Ok(false);
    }
    if !codex_global_state_oplog_should_flush() {
        return Ok(false);
    }
    let _guard = diagnostics::trace("oplog_lock", || codex_global_state_oplog_io_lock().lock())
        .map_err(|_| "failed to lock Codex state oplog".to_owned())?;
    if !oplog_path.exists() {
        return Ok(false);
    }
    if is_unchanged_failed_state_file(&state_path) {
        return Ok(false);
    }
    let mut payload = match read_state_payload_for_write(&state_path) {
        Ok(payload) => {
            clear_failed_state_file_stamp();
            payload
        }
        Err(error) => {
            record_failed_state_file_stamp(&state_path);
            return Err(error);
        }
    };
    let ops = read_codex_global_state_oplog_unlocked(&oplog_path);
    if ops.is_empty() {
        let _ = fs::remove_file(oplog_path);
        return Ok(false);
    }

    apply_codex_global_state_ops(&mut payload, &ops);
    write_state_payload(&state_path, &payload)?;
    fs::remove_file(oplog_path)
        .map_err(|error| format!("failed to clear Codex state oplog: {error}"))?;
    Ok(true)
}

fn flush_or_watch_codex_global_state_oplog() -> bool {
    let _stage = diagnostics::Stage::start("flush_or_watch");
    if !codex_global_state_oplog_has_content() {
        return false;
    }
    match flush_codex_global_state_oplog_if_idle() {
        Ok(true) => {
            refresh_codex_global_project_cache();
            true
        }
        Ok(false) | Err(_) => {
            start_codex_global_state_oplog_flush_watcher();
            false
        }
    }
}

fn start_codex_global_state_oplog_flush_watcher() {
    if codex_global_state_oplog_flush_disabled() || !codex_global_state_oplog_has_content() {
        return;
    }
    if CODEX_GLOBAL_STATE_OPLOG_FLUSH_WATCHER_RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }
    thread::spawn(|| {
        loop {
            thread::sleep(OPLOG_FLUSH_POLL_INTERVAL);
            if !codex_global_state_oplog_has_content() {
                break;
            }
            if let Ok(true) = flush_codex_global_state_oplog_if_idle() {
                refresh_codex_global_project_cache();
                if !codex_global_state_oplog_has_content() {
                    break;
                }
            }
        }
        CODEX_GLOBAL_STATE_OPLOG_FLUSH_WATCHER_RUNNING.store(false, Ordering::Release);
        if !codex_global_state_oplog_flush_disabled() && codex_global_state_oplog_has_content() {
            start_codex_global_state_oplog_flush_watcher();
        }
    });
}

fn codex_global_state_oplog_has_content() -> bool {
    fs::metadata(codex_global_state_oplog_path()).is_ok_and(|metadata| metadata.len() > 0)
}

fn codex_global_state_oplog_io_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn codex_global_state_oplog_should_flush() -> bool {
    let _stage = diagnostics::Stage::start("should_flush");
    if codex_global_state_oplog_flush_disabled() {
        return false;
    }
    if env::var_os("WEGENT_FORCE_CODEX_GLOBAL_STATE_OPLOG_FLUSH").is_some() {
        return true;
    }
    !codex_app_is_running()
}

fn codex_global_state_oplog_flush_disabled() -> bool {
    env::var_os("WEGENT_DISABLE_CODEX_GLOBAL_STATE_OPLOG_FLUSH").is_some()
}

fn read_codex_global_state_oplog_unlocked(path: &Path) -> Vec<CodexGlobalStateOplogRecord> {
    let _stage = diagnostics::Stage::start("oplog_read_parse");
    let Ok(content) = fs::read_to_string(path) else {
        return Vec::new();
    };
    content
        .lines()
        .filter_map(|line| migration::parse_record(line).ok())
        .collect()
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
                    upsert_remote_project_payload(
                        payload,
                        &CodexGlobalRemoteProject {
                            id: project_key.to_owned(),
                            host_id: remote_host_id.to_owned(),
                            remote_path: op.workspace_path.clone(),
                            label: op.label.clone(),
                            project_key: None,
                            roots: vec![op.workspace_path.clone()],
                            default_project_space: None,
                            ai_settings: None,
                            account_scope: None,
                        },
                    );
                    upsert_project_order(payload, project_key);
                }
            }
            OPLOG_KIND_UPSERT_REMOTE_PROJECTS => {
                let op_scope = op.account_scope.as_deref().and_then(clean_text);
                let synchronized_hosts = op
                    .remote_projects
                    .iter()
                    .map(|project| project.host_id.as_str())
                    .collect::<HashSet<_>>();
                let synchronized_project_ids = op
                    .remote_projects
                    .iter()
                    .map(|project| project.id.as_str())
                    .collect::<HashSet<_>>();
                let retained_hosts = op
                    .retained_host_ids
                    .as_ref()
                    .map(|host_ids| host_ids.iter().map(String::as_str).collect::<HashSet<_>>());
                let removed_hosts = op
                    .removed_host_ids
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
                    let removed_from_host = scope_compatible
                        && synchronized_hosts.contains(host_id)
                        && !synchronized_project_ids.contains(key);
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
                let foreign_project_ids = if !op.remote_projects.is_empty() {
                    if let Some(scope) = op_scope.as_deref() {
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
                    }
                } else {
                    HashSet::new()
                };
                for project in &op.remote_projects {
                    if foreign_project_ids.contains(&project.id) {
                        continue;
                    }
                    upsert_remote_project_payload(payload, project);
                    upsert_project_order(payload, &project.id);
                }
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
                    reorder_text_list_item(
                        payload,
                        PROJECT_ORDER_KEY,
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

fn cached_codex_global_project_index_shared() -> Arc<CodexGlobalProjectIndex> {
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

fn refresh_codex_global_project_cache() -> Arc<CodexGlobalProjectIndex> {
    refresh_codex_global_project_cache_with_signature(codex_global_project_source_signature())
}

fn refresh_codex_global_project_cache_with_signature(
    signature: CodexGlobalProjectSourceSignature,
) -> Arc<CodexGlobalProjectIndex> {
    let index = Arc::new(build_codex_global_project_index_from_files());
    if let Ok(mut cache) =
        diagnostics::trace("cache_write_lock", || codex_global_project_cache().write())
    {
        cache.signature = Some(signature);
        cache.index = Arc::clone(&index);
    }
    index
}

fn build_codex_global_project_index_from_files() -> CodexGlobalProjectIndex {
    let _stage = diagnostics::Stage::start("build_index");
    let (payload, pending_ops) = read_codex_global_project_snapshot(
        &codex_global_state_path(),
        &codex_global_state_oplog_path(),
    );
    match (payload, pending_ops.is_empty()) {
        (Some(mut payload), false) => {
            apply_codex_global_state_ops(&mut payload, &pending_ops);
            index_from_payload(&payload)
        }
        (Some(payload), true) => index_from_payload(&payload),
        (None, false) => {
            let mut payload = Map::new();
            apply_codex_global_state_ops(&mut payload, &pending_ops);
            index_from_payload(&payload)
        }
        (None, true) => CodexGlobalProjectIndex::default(),
    }
}

fn codex_global_project_cache() -> &'static RwLock<CodexGlobalProjectCache> {
    static CACHE: OnceLock<RwLock<CodexGlobalProjectCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(CodexGlobalProjectCache::default()))
}

fn codex_global_project_source_signature() -> CodexGlobalProjectSourceSignature {
    let _stage = diagnostics::Stage::start("source_signature");
    let state_path = codex_global_state_path();
    let (state_modified, state_len) = file_source_signature(&state_path);
    let oplog_path = codex_global_state_oplog_path();
    let (oplog_modified, oplog_len) = file_source_signature(&oplog_path);
    CodexGlobalProjectSourceSignature {
        state_path,
        state_modified,
        state_len,
        oplog_path,
        oplog_modified,
        oplog_len,
    }
}

fn file_source_signature(path: &Path) -> (Option<SystemTime>, Option<u64>) {
    fs::metadata(path)
        .ok()
        .map(|metadata| (metadata.modified().ok(), Some(metadata.len())))
        .unwrap_or((None, None))
}

fn read_codex_global_project_snapshot(
    state_path: &Path,
    oplog_path: &Path,
) -> (Option<Map<String, Value>>, Vec<CodexGlobalStateOplogRecord>) {
    // The watcher replaces state and removes the log under this same lock.
    // Read both before releasing it, then apply records and build outside it.
    let guard = diagnostics::trace("snapshot_oplog_lock", || {
        codex_global_state_oplog_io_lock().lock()
    });
    let payload = read_state_payload(state_path);
    let pending = if guard.is_ok() {
        read_codex_global_state_oplog_unlocked(oplog_path)
    } else {
        Vec::new()
    };
    (payload, pending)
}

fn codex_global_state_path() -> PathBuf {
    codex_home().join(CODEX_GLOBAL_STATE_FILENAME)
}

fn codex_global_state_oplog_path() -> PathBuf {
    runtime_work_dir().join(CODEX_GLOBAL_STATE_OPLOG_FILENAME)
}

fn codex_home() -> PathBuf {
    env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".codex")))
        .unwrap_or_else(|| PathBuf::from(".codex"))
}

fn read_state_payload(path: &Path) -> Option<Map<String, Value>> {
    let content = diagnostics::trace("state_read", || fs::read_to_string(path)).ok()?;
    diagnostics::trace("state_parse", || serde_json::from_str::<Value>(&content))
        .ok()
        .and_then(|value| value.as_object().cloned())
}

fn read_state_payload_for_write(path: &Path) -> Result<Map<String, Value>, String> {
    let content = match diagnostics::trace("state_read", || fs::read_to_string(path)) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(format!("failed to read Codex global state: {error}")),
    };
    let parsed = diagnostics::trace("state_parse", || serde_json::from_str::<Value>(&content))
        .map_err(|error| format!("failed to parse Codex global state: {error}"))?;
    parsed
        .as_object()
        .cloned()
        .ok_or_else(|| "Codex global state root must be a JSON object".to_owned())
}

fn write_state_payload(path: &Path, payload: &Map<String, Value>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("failed to create Codex state directory: {error}"))?;
    }
    let content = serde_json::to_vec_pretty(&Value::Object(payload.clone()))
        .map_err(|error| format!("failed to serialize Codex global state: {error}"))?;
    let temporary_path = path.with_extension(format!("tmp-{}", now_ms()));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary_path)
        .map_err(|error| format!("failed to create Codex global state temp file: {error}"))?;
    diagnostics::trace("state_write_sync", || {
        file.write_all(&content).and_then(|_| file.sync_all())
    })
    .map_err(|error| format!("failed to flush Codex global state temp file: {error}"))?;
    diagnostics::trace("state_rename", || fs::rename(&temporary_path, path)).map_err(|error| {
        let _ = fs::remove_file(&temporary_path);
        format!("failed to replace Codex global state: {error}")
    })
}

fn index_from_payload(payload: &Map<String, Value>) -> CodexGlobalProjectIndex {
    let _stage = diagnostics::Stage::start("index_payload");
    let mut candidates = HashMap::<String, CodexGlobalProject>::new();
    let pinned_project_ids = text_list(payload.get(PINNED_PROJECT_IDS_KEY));
    let active_workspace_roots = normalized_text_list(payload.get(ACTIVE_WORKSPACE_ROOTS_KEY));
    let active_remote_project_id = payload
        .get(ACTIVE_REMOTE_PROJECT_ID_KEY)
        .and_then(clean_string);
    let appearances = payload
        .get(PROJECT_APPEARANCES_KEY)
        .and_then(Value::as_object);

    for workspace_path in normalized_text_list(payload.get(SAVED_WORKSPACE_ROOTS_KEY)) {
        let mut project = local_project_from_path(&workspace_path, payload);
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
    for key in reconciled_project_order(payload) {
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
    let project_thread_orders = payload
        .get(SIDEBAR_PROJECT_THREAD_ORDERS_KEY)
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(_, order)| {
            order.get("sortKey").and_then(clean_string).as_deref() == Some("manual")
        })
        .map(|(project_key, order)| (project_key.to_owned(), text_list(order.get("threadIds"))))
        .collect();

    CodexGlobalProjectIndex {
        projects,
        projects_by_key,
        projectless_thread_ids: text_list(payload.get(PROJECTLESS_THREAD_IDS_KEY))
            .into_iter()
            .collect(),
        thread_workspace_root_hints: string_map(payload.get(THREAD_WORKSPACE_ROOT_HINTS_KEY))
            .into_iter()
            .map(|(thread_id, root)| (thread_id, normalize_path_or_raw(&root)))
            .collect(),
        thread_project_assignments,
        pinned_thread_ids: text_list(payload.get(PINNED_THREAD_IDS_KEY)),
        project_thread_orders,
        project_state_loaded: project_state_loaded_from_payload(payload),
    }
}

fn apply_project_ui_state(
    project: &mut CodexGlobalProject,
    pinned_project_ids: &[String],
    active_workspace_roots: &[String],
    active_remote_project_id: Option<&str>,
    appearances: Option<&Map<String, Value>>,
) {
    project.pinned_order = pinned_project_ids
        .iter()
        .position(|project_key| project_key == &project.key);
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

fn reconciled_project_order(payload: &Map<String, Value>) -> Vec<String> {
    let mut order = text_list(payload.get(PROJECT_ORDER_KEY))
        .into_iter()
        .map(|value| normalize_path_or_raw(&value))
        .collect::<Vec<_>>();
    let mut insertion_index = 0;
    for saved_root in normalized_text_list(payload.get(SAVED_WORKSPACE_ROOTS_KEY)) {
        if let Some(index) = order.iter().position(|value| value == &saved_root) {
            insertion_index = index + 1;
        } else {
            let index = insertion_index.min(order.len());
            order.insert(index, saved_root);
            insertion_index = index + 1;
        }
    }
    order
}

fn project_state_loaded_from_payload(payload: &Map<String, Value>) -> bool {
    payload.contains_key(SAVED_WORKSPACE_ROOTS_KEY)
        || payload.contains_key(PROJECT_ORDER_KEY)
        || payload.contains_key(LOCAL_PROJECTS_KEY)
        || payload.contains_key(REMOTE_PROJECTS_KEY)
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
            let key = project
                .get("id")
                .and_then(clean_string)
                .unwrap_or_else(|| project_key.to_owned());
            let name = project
                .get("name")
                .and_then(clean_string)
                .unwrap_or_else(|| key.clone());
            let default_project_space = project.get("defaultProjectSpace").cloned();
            let ai_settings = project.get("aiSettings").cloned();
            let roots = writable_roots
                .and_then(|items| items.get(&key).or_else(|| items.get(project_key)))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|root| root.get("path").and_then(clean_string))
                .map(|path| normalize_workspace_path(&path))
                .filter(|path| !path.is_empty())
                .collect::<Vec<_>>();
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
    upsert_text_list(payload, SAVED_WORKSPACE_ROOTS_KEY, workspace_path);
    upsert_project_order(payload, workspace_path);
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
    upsert_project_order(payload, project_key);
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

fn upsert_text_list(payload: &mut Map<String, Value>, key: &str, value: &str) {
    let mut values = text_list(payload.get(key));
    values.retain(|item| item != value);
    values.insert(0, value.to_owned());
    payload.insert(
        key.to_owned(),
        Value::Array(values.into_iter().map(Value::String).collect()),
    );
}

fn upsert_project_order(payload: &mut Map<String, Value>, preferred_value: &str) {
    let saved_roots = normalized_text_list(payload.get(SAVED_WORKSPACE_ROOTS_KEY));
    let project_order = normalized_text_list(payload.get(PROJECT_ORDER_KEY));
    let mut seen = HashSet::new();
    let mut values = Vec::new();

    push_unique_text(&mut values, &mut seen, preferred_value);
    for value in project_order {
        push_unique_text(&mut values, &mut seen, &value);
    }
    for value in saved_roots {
        push_unique_text(&mut values, &mut seen, &value);
    }

    payload.insert(
        PROJECT_ORDER_KEY.to_owned(),
        Value::Array(values.into_iter().map(Value::String).collect()),
    );
}

fn push_unique_text(values: &mut Vec<String>, seen: &mut HashSet<String>, value: &str) {
    let value = normalize_path_or_raw(value);
    if !value.is_empty() && seen.insert(value.clone()) {
        values.push(value);
    }
}

fn remove_text_list_item(payload: &mut Map<String, Value>, key: &str, value: &str) {
    let mut values = text_list(payload.get(key));
    values.retain(|item| item != value);
    payload.insert(
        key.to_owned(),
        Value::Array(values.into_iter().map(Value::String).collect()),
    );
}

fn reorder_text_list_item(
    payload: &mut Map<String, Value>,
    key: &str,
    value: &str,
    before_value: Option<&str>,
    insert_at_end: bool,
) {
    let mut values = text_list(payload.get(key));
    values.retain(|item| item != value);
    let index = if insert_at_end {
        values.len()
    } else {
        before_value
            .and_then(|before| values.iter().position(|item| item == before))
            .unwrap_or(0)
    };
    values.insert(index, value.to_owned());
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

fn reorder_project_thread_payload(
    payload: &mut Map<String, Value>,
    project_key: &str,
    thread_id: &str,
    before_thread_id: Option<&str>,
    insert_at_end: bool,
) {
    assign_thread_to_project_payload(payload, thread_id, project_key);
    if let Some(before_thread_id) = before_thread_id {
        assign_thread_to_project_payload(payload, before_thread_id, project_key);
    }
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
    remove_text_list_item(payload, PROJECTLESS_THREAD_IDS_KEY, thread_id);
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

#[cfg(target_os = "macos")]
fn codex_app_is_running() -> bool {
    let _stage = diagnostics::Stage::start("codex_gui_probe");
    Command::new("ps")
        .args(codex_app_running_probe_args())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()
        .is_some_and(|output| {
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .any(is_codex_gui_process_command)
        })
}

#[cfg(not(target_os = "macos"))]
fn codex_app_is_running() -> bool {
    false
}

#[cfg(target_os = "macos")]
fn codex_app_running_probe_args() -> [&'static str; 2] {
    ["-axo", "command="]
}

#[cfg(target_os = "macos")]
fn is_codex_gui_process_command(command: &str) -> bool {
    let command = command.trim();
    command.ends_with("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT")
        || command.ends_with("/Applications/Codex.app/Contents/MacOS/Codex")
        || command.contains("/ChatGPT.app/Contents/MacOS/ChatGPT ")
        || command.contains("/Codex.app/Contents/MacOS/Codex ")
}

#[cfg(test)]
mod tests {
    use super::{
        apply_codex_global_state_ops, clear_failed_state_file_stamp, index_from_payload,
        is_unchanged_failed_state_file, read_state_payload_for_write,
        record_failed_state_file_stamp, CodexGlobalStateOplogRecord,
        OPLOG_KIND_UPSERT_LOCAL_PROJECT, OPLOG_KIND_UPSERT_REMOTE_PROJECTS,
    };
    use crate::runtime_work::remote_projects::CodexGlobalRemoteProject;
    use crate::runtime_work::util::{normalize_workspace_path, now_ms};
    use serde_json::{json, Map, Value};
    use std::{env, fs};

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
            json!(["retained", "local", "removed"])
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
            json!(["online-kept", "local", shared_root, "offline-kept"])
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
    fn read_state_payload_for_write_distinguishes_missing_from_corrupt_file() {
        let dir = env::temp_dir().join(format!("wegent-codex-state-write-read-test-{}", now_ms()));
        fs::create_dir_all(&dir).unwrap();
        let missing_path = dir.join("missing.json");
        assert_eq!(
            read_state_payload_for_write(&missing_path).unwrap(),
            Map::new()
        );

        let corrupt_path = dir.join("corrupt.json");
        fs::write(&corrupt_path, "{not valid json").unwrap();
        assert!(read_state_payload_for_write(&corrupt_path).is_err());

        let non_object_path = dir.join("array.json");
        fs::write(&non_object_path, "[]").unwrap();
        assert!(read_state_payload_for_write(&non_object_path).is_err());

        clear_failed_state_file_stamp();
        record_failed_state_file_stamp(&corrupt_path);
        assert!(is_unchanged_failed_state_file(&corrupt_path));

        fs::write(&corrupt_path, r#"{"project-order":[]}"#).unwrap();
        assert!(!is_unchanged_failed_state_file(&corrupt_path));
        assert_eq!(
            read_state_payload_for_write(&corrupt_path).unwrap(),
            payload(json!({"project-order": []}))
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perm_path = dir.join("perm.json");
            fs::write(&perm_path, r#"{"project-order":[]}"#).unwrap();
            fs::set_permissions(&perm_path, fs::Permissions::from_mode(0o000)).unwrap();
            record_failed_state_file_stamp(&perm_path);
            assert!(is_unchanged_failed_state_file(&perm_path));
            fs::set_permissions(&perm_path, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(!is_unchanged_failed_state_file(&perm_path));
            assert_eq!(
                read_state_payload_for_write(&perm_path).unwrap(),
                payload(json!({"project-order": []}))
            );
        }
        clear_failed_state_file_stamp();

        let _ = fs::remove_dir_all(&dir);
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
}

#[cfg(test)]
#[path = "codex_global_state/index_snapshot_tests.rs"]
mod index_snapshot_tests;
