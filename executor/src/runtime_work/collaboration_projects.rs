// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::codex_global_state::CodexGlobalProjectIndex;
use super::util::normalize_workspace_path;
use crate::task_runtime::LoopItem;
use std::collections::HashSet;
use wegent_runtime_logging::project_index_diagnostics::trace;

/// Only existing collaboration records participate in alias resolution.
/// Listing a code directory never imports it or revives an archived project.
pub(crate) fn duplicate_collaboration_project_keys(projects: &[LoopItem]) -> HashSet<String> {
    let keys: HashSet<_> = projects
        .iter()
        .filter_map(|project| project.metadata.get("code_project_key")?.as_str())
        .collect();
    if keys.is_empty() {
        return HashSet::new();
    }
    let ids: HashSet<_> = projects.iter().map(|project| project.id.as_str()).collect();
    let index = trace("projects_list.index", CodexGlobalProjectIndex::load);
    let mut workspace_paths = HashSet::new();
    let mut duplicate_keys = HashSet::new();
    for project in index.projects() {
        if project.remote_host_id.is_some() || project.kind != "local" {
            continue;
        }
        let bound = project.default_project_space.as_ref().is_some_and(|space| {
            space.get("projectStore").and_then(|value| value.as_str()) == Some("local")
                && space
                    .get("projectId")
                    .and_then(|value| value.as_str())
                    .is_some_and(|id| id != "default-work-items" && ids.contains(id))
        });
        if !bound && !keys.contains(project.key.as_str()) {
            continue;
        }
        if !workspace_paths.insert(normalize_workspace_path(&project.workspace_path)) {
            duplicate_keys.insert(project.key.clone());
        }
    }
    duplicate_keys
}
