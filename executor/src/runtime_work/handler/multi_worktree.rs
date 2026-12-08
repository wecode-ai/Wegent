// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::*;
use crate::runtime_work::worktrees::{
    association_path_key, compute_relative_subpath, is_git_repository, repo_root_and_fingerprint,
    resolve_scoped_worktree_path, same_path, PlannedWorktreePrepareSpec, PreparedWorktree,
    WorktreeManager, WorktreePlan,
};

pub(super) const DEFERRED_WORKTREE_ORIGINAL_ROOT: &str = "deferred_worktree_original_root";
pub(super) const DEFERRED_WORKTREE_SUBPATH: &str = "deferred_worktree_subpath";
pub(super) const DEFERRED_WORKTREE_TARGET_COMMIT: &str = "deferred_worktree_target_commit";
pub(super) const DEFERRED_WORKTREE_SHARED_ROOTS: &str = "deferred_worktree_shared_roots";
pub(super) const DEFERRED_ADDITIONAL_WORKTREES: &str = "deferred_additional_worktrees";
pub(super) const DEFERRED_WORKTREE_REQUIRE_ALL_MAPPED: &str =
    "deferred_worktree_require_all_mapped";
pub(super) const DEFERRED_WORKTREE_ALLOWED_NON_GIT_ROOTS: &str =
    "deferred_worktree_allowed_non_git_roots";
pub(super) const DEFERRED_WORKTREE_ALLOWED_CONTEXT_ROOTS: &str =
    "deferred_worktree_allowed_context_roots";

pub(super) const DEFERRED_WORKTREE_EXTRA_KEYS: &[&str] = &[
    "deferred_worktree_source_path",
    "deferred_worktree_path",
    "deferred_worktree_repo_root_fingerprint",
    "deferred_worktree_ref",
    DEFERRED_WORKTREE_ORIGINAL_ROOT,
    DEFERRED_WORKTREE_SUBPATH,
    DEFERRED_WORKTREE_TARGET_COMMIT,
    DEFERRED_WORKTREE_SHARED_ROOTS,
    DEFERRED_ADDITIONAL_WORKTREES,
    DEFERRED_WORKTREE_REQUIRE_ALL_MAPPED,
    DEFERRED_WORKTREE_ALLOWED_NON_GIT_ROOTS,
    DEFERRED_WORKTREE_ALLOWED_CONTEXT_ROOTS,
];

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeferredWorktreeRootSpec {
    pub original_root: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub subpath: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeferredAdditionalWorktree {
    pub source_path: String,
    pub path: String,
    pub repo_root_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_commit: Option<String>,
    pub roots: Vec<DeferredWorktreeRootSpec>,
}

pub(super) struct PlannedTaskWorktrees {
    pub primary_scoped_path: String,
    pub managed_worktree_paths: Vec<String>,
}

#[derive(Default)]
pub(super) struct PreparedWorktreeLedger {
    pub created_fresh_paths: Vec<PathBuf>,
    pub failed_target_path: Option<PathBuf>,
}

impl PreparedWorktreeLedger {
    pub(super) fn is_empty(&self) -> bool {
        self.created_fresh_paths.is_empty() && self.failed_target_path.is_none()
    }

    pub(super) fn rollback(
        &mut self,
        worktrees: &WorktreeManager,
        worktree_id: &str,
    ) -> Vec<String> {
        let mut warnings = Vec::new();
        if let Some(failed_path) = self.failed_target_path.take() {
            if let Err(error) = worktrees.discard_failed_preparation(&failed_path, worktree_id) {
                if !error.contains("Pre-existing target") {
                    warnings.push(format!(
                        "failed to discard partial worktree {}: {error}",
                        failed_path.display()
                    ));
                }
            }
        }
        let created_paths = std::mem::take(&mut self.created_fresh_paths);
        for path in created_paths.into_iter().rev() {
            let result = worktrees
                .delete(&path, false)
                .map(|_| ())
                .or_else(|delete_error| {
                    worktrees
                        .discard_failed_preparation(&path, worktree_id)
                        .map(|_| ())
                        .map_err(|discard_error| format!("{delete_error}; {discard_error}"))
                });
            if let Err(error) = result {
                warnings.push(format!(
                    "failed to remove created worktree {}: {error}",
                    path.display()
                ));
            }
        }
        warnings
    }
}

struct PlannedWorktreeGroup {
    plan: WorktreePlan,
    git_ref: Option<String>,
    roots: Vec<DeferredWorktreeRootSpec>,
}

struct DeferredWorktreeSpec {
    source_path: String,
    git_ref: Option<String>,
    target_commit: Option<String>,
    planned_path: Option<PathBuf>,
    repo_root_fingerprint: Option<String>,
    roots: Vec<DeferredWorktreeRootSpec>,
}

struct TakenDeferredWorktrees {
    specs: Vec<DeferredWorktreeSpec>,
    require_all_mapped: bool,
    allowed_non_git_roots: Option<Vec<String>>,
    allowed_context_roots: Option<Vec<String>>,
}

pub(super) fn extract_repository_branches(payload: &Value) -> Vec<(String, Option<String>)> {
    payload
        .pointer("/execution/workspace/repositories")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let path = item.get("path").and_then(Value::as_str)?.trim();
            if path.is_empty() {
                return None;
            }
            let branch = item
                .get("branch")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToOwned::to_owned);
            Some((path.to_owned(), branch))
        })
        .collect()
}

fn branch_for_root(
    root_key: &str,
    primary_branch: Option<&str>,
    is_primary: bool,
    repo_branches: &HashMap<String, Option<String>>,
) -> Option<String> {
    if let Some(branch) = repo_branches.get(root_key) {
        return branch.clone();
    }
    is_primary
        .then(|| primary_branch.map(ToOwned::to_owned))
        .flatten()
}

fn subpath_string(subpath: &Path) -> String {
    if subpath.as_os_str().is_empty() {
        String::new()
    } else {
        subpath.to_string_lossy().into_owned()
    }
}

#[cfg(test)]
pub(super) fn plan_task_worktrees_blocking(
    worktrees: &WorktreeManager,
    worktree_id: &str,
    source_workspace_path: &str,
    primary_branch: Option<&str>,
    runtime_workspace_roots: &[String],
    repo_branches: &[(String, Option<String>)],
    require_all_git: bool,
) -> Result<(PlannedTaskWorktrees, HashMap<String, Value>), AppIpcError> {
    plan_task_worktrees_with_context_blocking(
        worktrees,
        worktree_id,
        source_workspace_path,
        primary_branch,
        runtime_workspace_roots,
        &[],
        repo_branches,
        require_all_git,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn plan_task_worktrees_with_context_blocking(
    worktrees: &WorktreeManager,
    worktree_id: &str,
    source_workspace_path: &str,
    primary_branch: Option<&str>,
    selected_roots: &[String],
    context_roots: &[String],
    repo_branches: &[(String, Option<String>)],
    require_all_git: bool,
) -> Result<(PlannedTaskWorktrees, HashMap<String, Value>), AppIpcError> {
    let require_selected_git =
        require_all_git || !repo_branches.is_empty() || !context_roots.is_empty();
    let plan_session = worktrees
        .begin_plan_session(worktree_id)
        .map_err(|error| AppIpcError::new(worktree_error_code(&error), error))?;
    let mut branch_by_key = HashMap::with_capacity(repo_branches.len());
    for (path, branch) in repo_branches {
        branch_by_key
            .entry(association_path_key(path))
            .or_insert_with(|| branch.clone());
    }
    let mut used_dir_names = HashSet::new();
    let primary_key = association_path_key(source_workspace_path);
    let primary_ref = branch_for_root(&primary_key, primary_branch, true, &branch_by_key);
    let primary_plan = plan_session
        .plan_with_used_names(
            Path::new(source_workspace_path),
            primary_ref.as_deref(),
            &mut used_dir_names,
        )
        .map_err(|error| AppIpcError::new(worktree_error_code(&error), error))?;
    let primary_scoped_path = if primary_plan.relative_subpath.as_os_str().is_empty() {
        primary_plan.path.display().to_string()
    } else {
        primary_plan
            .path
            .join(&primary_plan.relative_subpath)
            .display()
            .to_string()
    };
    let mut groups_by_fingerprint = HashMap::new();
    groups_by_fingerprint.insert(primary_plan.repo_root_fingerprint.clone(), 0_usize);
    let mut groups = vec![PlannedWorktreeGroup {
        roots: vec![DeferredWorktreeRootSpec {
            original_root: source_workspace_path.to_owned(),
            subpath: subpath_string(&primary_plan.relative_subpath),
        }],
        plan: primary_plan,
        git_ref: primary_ref,
    }];

    let mut seen_root_keys = HashSet::with_capacity(selected_roots.len() + context_roots.len() + 1);
    seen_root_keys.insert(primary_key);
    let mut allowed_non_git_roots = Vec::new();
    for root in selected_roots {
        let trimmed = root.trim();
        if trimmed.is_empty() {
            continue;
        }
        let root_key = association_path_key(trimmed);
        if !seen_root_keys.insert(root_key.clone()) {
            continue;
        }
        let git_ref = branch_for_root(&root_key, primary_branch, false, &branch_by_key);
        let mut candidate_used = used_dir_names.clone();
        let candidate = match plan_session.plan_with_used_names(
            Path::new(trimmed),
            git_ref.as_deref(),
            &mut candidate_used,
        ) {
            Ok(plan) => plan,
            Err(error)
                if !require_selected_git
                    && git_ref.is_none()
                    && worktree_error_code(&error) == "worktree_source_not_git" =>
            {
                allowed_non_git_roots.push(trimmed.to_owned());
                continue;
            }
            Err(error) => {
                return Err(AppIpcError::new(worktree_error_code(&error), error));
            }
        };
        if let Some(&group_idx) = groups_by_fingerprint.get(&candidate.repo_root_fingerprint) {
            let existing = &mut groups[group_idx];
            if existing.plan.target_commit != candidate.target_commit {
                return Err(AppIpcError::new(
                    "bad_request",
                    "Conflicting target branches or commits for the same Git repository in one task",
                ));
            }
            existing.roots.push(DeferredWorktreeRootSpec {
                original_root: trimmed.to_owned(),
                subpath: subpath_string(&candidate.relative_subpath),
            });
            continue;
        }
        used_dir_names = candidate_used;
        let next_idx = groups.len();
        groups_by_fingerprint.insert(candidate.repo_root_fingerprint.clone(), next_idx);
        groups.push(PlannedWorktreeGroup {
            roots: vec![DeferredWorktreeRootSpec {
                original_root: trimmed.to_owned(),
                subpath: subpath_string(&candidate.relative_subpath),
            }],
            plan: candidate,
            git_ref,
        });
    }

    let mut allowed_context_roots = Vec::new();
    if !require_all_git {
        for root in context_roots {
            let trimmed = root.trim();
            if trimmed.is_empty() {
                continue;
            }
            let root_key = association_path_key(trimmed);
            if !seen_root_keys.insert(root_key) {
                continue;
            }
            if let Some((repo_root, fingerprint)) = repo_root_and_fingerprint(Path::new(trimmed)) {
                if let Some(&group_idx) = groups_by_fingerprint.get(&fingerprint) {
                    let relative = compute_relative_subpath(Path::new(trimmed), &repo_root)
                        .map_err(|error| AppIpcError::new(worktree_error_code(&error), error))?;
                    groups[group_idx].roots.push(DeferredWorktreeRootSpec {
                        original_root: trimmed.to_owned(),
                        subpath: subpath_string(&relative),
                    });
                    continue;
                }
            }
            allowed_context_roots.push(trimmed.to_owned());
        }
    }

    let managed_worktree_paths: Vec<String> = groups
        .iter()
        .map(|group| group.plan.path.display().to_string())
        .collect();
    let mut extra = HashMap::new();
    let primary = &groups[0];
    extra.insert(
        "deferred_worktree_source_path".to_owned(),
        Value::String(primary.plan.source_path.display().to_string()),
    );
    extra.insert(
        "deferred_worktree_path".to_owned(),
        Value::String(primary.plan.path.display().to_string()),
    );
    extra.insert(
        "deferred_worktree_repo_root_fingerprint".to_owned(),
        Value::String(primary.plan.repo_root_fingerprint.clone()),
    );
    extra.insert(
        DEFERRED_WORKTREE_ORIGINAL_ROOT.to_owned(),
        Value::String(primary.roots[0].original_root.clone()),
    );
    extra.insert(
        DEFERRED_WORKTREE_TARGET_COMMIT.to_owned(),
        Value::String(primary.plan.target_commit.clone()),
    );
    if require_all_git {
        extra.insert(
            DEFERRED_WORKTREE_REQUIRE_ALL_MAPPED.to_owned(),
            Value::Bool(true),
        );
    } else {
        extra.insert(
            DEFERRED_WORKTREE_ALLOWED_NON_GIT_ROOTS.to_owned(),
            json!(allowed_non_git_roots),
        );
        if !allowed_context_roots.is_empty() {
            extra.insert(
                DEFERRED_WORKTREE_ALLOWED_CONTEXT_ROOTS.to_owned(),
                json!(allowed_context_roots),
            );
        }
    }
    if !primary.roots[0].subpath.is_empty() {
        extra.insert(
            DEFERRED_WORKTREE_SUBPATH.to_owned(),
            Value::String(primary.roots[0].subpath.clone()),
        );
    }
    if primary.roots.len() > 1 {
        extra.insert(
            DEFERRED_WORKTREE_SHARED_ROOTS.to_owned(),
            json!(&primary.roots[1..]),
        );
    }
    if let Some(branch) = &primary.git_ref {
        extra.insert(
            "deferred_worktree_ref".to_owned(),
            Value::String(branch.clone()),
        );
    }
    if groups.len() > 1 {
        let additional: Vec<DeferredAdditionalWorktree> = groups[1..]
            .iter()
            .map(|group| DeferredAdditionalWorktree {
                source_path: group.plan.source_path.display().to_string(),
                path: group.plan.path.display().to_string(),
                repo_root_fingerprint: group.plan.repo_root_fingerprint.clone(),
                git_ref: group.git_ref.clone(),
                target_commit: Some(group.plan.target_commit.clone()),
                roots: group.roots.clone(),
            })
            .collect();
        extra.insert(DEFERRED_ADDITIONAL_WORKTREES.to_owned(), json!(additional));
    }

    Ok((
        PlannedTaskWorktrees {
            primary_scoped_path,
            managed_worktree_paths,
        },
        extra,
    ))
}

fn take_optional_non_empty_string(
    extra: &mut serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<String>, AppIpcError> {
    let Some(value) = extra.remove(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(text) = value.as_str() else {
        return Err(AppIpcError::new(
            "worktree_prepare_failed",
            format!("Malformed deferred worktree metadata field {key}"),
        ));
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(AppIpcError::new(
            "worktree_prepare_failed",
            format!("Empty deferred worktree metadata field {key}"),
        ));
    }
    Ok(Some(trimmed.to_owned()))
}

fn validate_commit_oid(oid: &str, field: &str) -> Result<(), AppIpcError> {
    let valid = (7..=64).contains(&oid.len()) && oid.bytes().all(|byte| byte.is_ascii_hexdigit());
    if !valid {
        return Err(AppIpcError::new(
            "worktree_prepare_failed",
            format!("Invalid pinned commit OID in deferred worktree metadata field {field}"),
        ));
    }
    Ok(())
}

fn validate_root_specs(roots: &[DeferredWorktreeRootSpec], field: &str) -> Result<(), AppIpcError> {
    if roots.is_empty() {
        return Err(AppIpcError::new(
            "worktree_prepare_failed",
            format!("Empty roots in deferred worktree metadata field {field}"),
        ));
    }
    for root in roots {
        if root.original_root.trim().is_empty() {
            return Err(AppIpcError::new(
                "worktree_prepare_failed",
                format!("Empty originalRoot in deferred worktree metadata field {field}"),
            ));
        }
    }
    Ok(())
}

fn take_deferred_worktree_specs(
    request: &mut ExecutionRequest,
) -> Result<Option<TakenDeferredWorktrees>, AppIpcError> {
    let has_any_deferred_key = DEFERRED_WORKTREE_EXTRA_KEYS
        .iter()
        .any(|key| request.extra.contains_key(*key));
    if !has_any_deferred_key {
        return Ok(None);
    }

    let source_path =
        take_optional_non_empty_string(&mut request.extra, "deferred_worktree_source_path")?
            .ok_or_else(|| {
                AppIpcError::new(
                    "worktree_prepare_failed",
                    "Incomplete deferred worktree metadata: missing deferred_worktree_source_path",
                )
            })?;
    let git_ref = take_optional_non_empty_string(&mut request.extra, "deferred_worktree_ref")?;
    let target_commit =
        take_optional_non_empty_string(&mut request.extra, DEFERRED_WORKTREE_TARGET_COMMIT)?;
    if let Some(commit) = target_commit.as_deref() {
        validate_commit_oid(commit, DEFERRED_WORKTREE_TARGET_COMMIT)?;
    }
    let planned_path =
        take_optional_non_empty_string(&mut request.extra, "deferred_worktree_path")?
            .map(PathBuf::from);
    let repo_root_fingerprint = take_optional_non_empty_string(
        &mut request.extra,
        "deferred_worktree_repo_root_fingerprint",
    )?;
    let original_root =
        take_optional_non_empty_string(&mut request.extra, DEFERRED_WORKTREE_ORIGINAL_ROOT)?
            .unwrap_or_else(|| source_path.clone());
    let subpath = match request.extra.remove(DEFERRED_WORKTREE_SUBPATH) {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(value)) => value,
        Some(_) => {
            return Err(AppIpcError::new(
                "worktree_prepare_failed",
                format!("Malformed deferred worktree metadata field {DEFERRED_WORKTREE_SUBPATH}"),
            ));
        }
    };
    let require_all_mapped = match request.extra.remove(DEFERRED_WORKTREE_REQUIRE_ALL_MAPPED) {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => flag,
        Some(_) => {
            return Err(AppIpcError::new(
                "worktree_prepare_failed",
                format!(
                    "Malformed deferred worktree metadata field {DEFERRED_WORKTREE_REQUIRE_ALL_MAPPED}"
                ),
            ));
        }
    };
    let allowed_non_git_roots = match request.extra.remove(DEFERRED_WORKTREE_ALLOWED_NON_GIT_ROOTS) {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            serde_json::from_value::<Vec<String>>(value).map_err(|error| {
                AppIpcError::new(
                    "worktree_prepare_failed",
                    format!(
                        "Malformed deferred worktree metadata field {DEFERRED_WORKTREE_ALLOWED_NON_GIT_ROOTS}: {error}"
                    ),
                )
            })?,
        ),
    };
    let allowed_context_roots =
        match request.extra.remove(DEFERRED_WORKTREE_ALLOWED_CONTEXT_ROOTS) {
            None | Some(Value::Null) => None,
            Some(value) => Some(serde_json::from_value::<Vec<String>>(value).map_err(|error| {
                AppIpcError::new(
                    "worktree_prepare_failed",
                    format!(
                        "Malformed deferred worktree metadata field {DEFERRED_WORKTREE_ALLOWED_CONTEXT_ROOTS}: {error}"
                    ),
                )
            })?),
        };

    let mut primary_roots = vec![DeferredWorktreeRootSpec {
        original_root,
        subpath,
    }];
    if let Some(value) = request.extra.remove(DEFERRED_WORKTREE_SHARED_ROOTS) {
        if !value.is_null() {
            let shared =
                serde_json::from_value::<Vec<DeferredWorktreeRootSpec>>(value).map_err(
                    |error| {
                        AppIpcError::new(
                            "worktree_prepare_failed",
                            format!(
                                "Malformed deferred worktree metadata field {DEFERRED_WORKTREE_SHARED_ROOTS}: {error}"
                            ),
                        )
                    },
                )?;
            validate_root_specs(&shared, DEFERRED_WORKTREE_SHARED_ROOTS)?;
            primary_roots.extend(shared);
        }
    }

    let mut specs = vec![DeferredWorktreeSpec {
        source_path,
        git_ref,
        target_commit,
        planned_path,
        repo_root_fingerprint,
        roots: primary_roots,
    }];
    if let Some(value) = request.extra.remove(DEFERRED_ADDITIONAL_WORKTREES) {
        if !value.is_null() {
            let additional = serde_json::from_value::<Vec<DeferredAdditionalWorktree>>(value)
                .map_err(|error| {
                    AppIpcError::new(
                        "worktree_prepare_failed",
                        format!(
                            "Malformed deferred worktree metadata field {DEFERRED_ADDITIONAL_WORKTREES}: {error}"
                        ),
                    )
                })?;
            for item in additional {
                if item.source_path.trim().is_empty()
                    || item.path.trim().is_empty()
                    || item.repo_root_fingerprint.trim().is_empty()
                {
                    return Err(AppIpcError::new(
                        "worktree_prepare_failed",
                        format!(
                            "Incomplete entry in deferred worktree metadata field {DEFERRED_ADDITIONAL_WORKTREES}"
                        ),
                    ));
                }
                if let Some(commit) = item.target_commit.as_deref() {
                    validate_commit_oid(commit, DEFERRED_ADDITIONAL_WORKTREES)?;
                }
                validate_root_specs(&item.roots, DEFERRED_ADDITIONAL_WORKTREES)?;
                specs.push(DeferredWorktreeSpec {
                    source_path: item.source_path,
                    git_ref: item.git_ref,
                    target_commit: item.target_commit,
                    planned_path: Some(PathBuf::from(item.path)),
                    repo_root_fingerprint: Some(item.repo_root_fingerprint),
                    roots: item.roots,
                });
            }
        }
    }
    Ok(Some(TakenDeferredWorktrees {
        specs,
        require_all_mapped,
        allowed_non_git_roots,
        allowed_context_roots,
    }))
}

fn prepare_single_spec(
    worktrees: &WorktreeManager,
    worktree_id: &str,
    spec: &DeferredWorktreeSpec,
) -> Result<PreparedWorktree, String> {
    // Prefer the commit OID pinned at planning time so branch movement between planning
    // and preparation cannot violate same-repo multi-subdirectory merge equivalence.
    let checkout_ref = spec.target_commit.as_deref().or(spec.git_ref.as_deref());
    match (&spec.planned_path, &spec.repo_root_fingerprint) {
        (Some(planned_path), Some(repo_root_fingerprint)) => worktrees.prepare_planned_detailed(
            Path::new(&spec.source_path),
            worktree_id,
            checkout_ref,
            false,
            planned_path,
            repo_root_fingerprint,
        ),
        (Some(planned_path), None) => worktrees.prepare_at_detailed(
            Path::new(&spec.source_path),
            worktree_id,
            checkout_ref,
            false,
            planned_path,
        ),
        (None, _) => worktrees.prepare_detailed(
            Path::new(&spec.source_path),
            worktree_id,
            checkout_ref,
            false,
        ),
    }
}

fn rebase_runtime_workspace_roots(
    roots: &[String],
    rebased_roots: &HashMap<String, String>,
    managed_path_keys: &HashSet<String>,
    require_all_mapped: bool,
    allowed_non_git_keys: Option<&HashSet<String>>,
    allowed_context_keys: Option<&HashSet<String>>,
) -> Result<Vec<String>, String> {
    let mut updated = Vec::with_capacity(roots.len());
    for root in roots {
        let trimmed = root.trim();
        if trimmed.is_empty() {
            continue;
        }
        let key = association_path_key(trimmed);
        if let Some(replacement) = rebased_roots.get(&key) {
            updated.push(replacement.clone());
            continue;
        }
        if managed_path_keys.contains(&key) {
            updated.push(trimmed.to_owned());
            continue;
        }
        if require_all_mapped {
            return Err(format!(
                "worktree_prepare_failed: Workspace directory {trimmed} was not mapped to a managed worktree"
            ));
        }
        let allowed_context = allowed_context_keys
            .is_some_and(|allowed| allowed.contains(&key) && Path::new(trimmed).is_dir());
        let allowed_unmapped = allowed_context
            || match allowed_non_git_keys {
                Some(allowed) => {
                    allowed.contains(&key)
                        && Path::new(trimmed).is_dir()
                        && !is_git_repository(Path::new(trimmed))
                }
                None => Path::new(trimmed).is_dir() && !is_git_repository(Path::new(trimmed)),
            };
        if !allowed_unmapped {
            return Err(format!(
                "worktree_prepare_failed: Workspace directory {trimmed} was not mapped to a managed worktree"
            ));
        }
        updated.push(trimmed.to_owned());
    }
    Ok(updated)
}

pub(super) async fn prepare_deferred_worktrees_with_ledger(
    worktrees: &WorktreeManager,
    turn: &mut SpawnTurnRequest,
    ledger: &mut PreparedWorktreeLedger,
) -> Result<Option<Vec<String>>, AppIpcError> {
    let Some(taken) = take_deferred_worktree_specs(&mut turn.request)? else {
        return Ok(None);
    };
    let primary_source_path = taken
        .specs
        .first()
        .map(|spec| spec.source_path.clone())
        .unwrap_or_default();
    let explicit_start_ref = taken.specs.iter().any(|spec| {
        spec.git_ref
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
    });
    let worktree_id = turn.local_task_id.clone();
    let worktrees_bg = worktrees.clone();
    let task_id_bg = worktree_id.clone();
    let existing_roots = turn.request.runtime_workspace_roots.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        let mut local_ledger = PreparedWorktreeLedger::default();
        let prepared_list = if taken.specs.len() > 1
            && taken
                .specs
                .iter()
                .all(|spec| spec.planned_path.is_some() && spec.repo_root_fingerprint.is_some())
        {
            let batch_specs: Vec<PlannedWorktreePrepareSpec<'_>> = taken
                .specs
                .iter()
                .map(|spec| PlannedWorktreePrepareSpec {
                    source_path: Path::new(&spec.source_path),
                    git_ref: spec.target_commit.as_deref().or(spec.git_ref.as_deref()),
                    permanent: false,
                    planned_path: spec.planned_path.as_deref().unwrap(),
                    repo_root_fingerprint: spec.repo_root_fingerprint.as_deref().unwrap(),
                })
                .collect();
            match worktrees_bg.prepare_planned_batch_detailed(&task_id_bg, &batch_specs) {
                Ok(list) => list,
                Err(failure) => {
                    local_ledger.created_fresh_paths = failure.created_fresh_paths;
                    local_ledger.failed_target_path = failure.failed_target_path;
                    let warnings = local_ledger.rollback(&worktrees_bg, &task_id_bg);
                    return Err((failure.error, warnings));
                }
            }
        } else {
            let mut list = Vec::with_capacity(taken.specs.len());
            for spec in &taken.specs {
                match prepare_single_spec(&worktrees_bg, &task_id_bg, spec) {
                    Ok(prepared) => {
                        if prepared.created_fresh {
                            local_ledger
                                .created_fresh_paths
                                .push(PathBuf::from(&prepared.record.path));
                        }
                        list.push(prepared);
                    }
                    Err(error) => {
                        local_ledger.failed_target_path = spec.planned_path.clone();
                        let warnings = local_ledger.rollback(&worktrees_bg, &task_id_bg);
                        return Err((error, warnings));
                    }
                }
            }
            list
        };

        if local_ledger.created_fresh_paths.is_empty() {
            for prepared in &prepared_list {
                if prepared.created_fresh {
                    local_ledger
                        .created_fresh_paths
                        .push(PathBuf::from(&prepared.record.path));
                }
            }
        }

        let mut managed_paths = Vec::with_capacity(prepared_list.len());
        let mut managed_path_keys = HashSet::with_capacity(prepared_list.len());
        let mut primary_scoped_path = None;
        let mut rebased_roots: HashMap<String, String> = HashMap::new();

        for (index, (spec, prepared)) in taken.specs.iter().zip(prepared_list.iter()).enumerate() {
            let worktree_root = PathBuf::from(&prepared.record.path);
            managed_path_keys.insert(association_path_key(&prepared.record.path));
            managed_paths.push(prepared.record.path.clone());

            for (root_index, root_spec) in spec.roots.iter().enumerate() {
                let scoped = match resolve_scoped_worktree_path(
                    &worktree_root,
                    Path::new(&root_spec.subpath),
                ) {
                    Ok(path) => path.display().to_string(),
                    Err(error) => {
                        let warnings = local_ledger.rollback(&worktrees_bg, &task_id_bg);
                        return Err((error, warnings));
                    }
                };
                if index == 0 && root_index == 0 {
                    primary_scoped_path = Some(scoped.clone());
                }
                rebased_roots
                    .entry(association_path_key(&root_spec.original_root))
                    .or_insert_with(|| scoped.clone());
                if !same_path(&root_spec.original_root, &spec.source_path)
                    && root_spec.subpath.is_empty()
                {
                    rebased_roots
                        .entry(association_path_key(&spec.source_path))
                        .or_insert(scoped);
                }
            }
        }
        let Some(primary_scoped_path) = primary_scoped_path.filter(|path| !path.trim().is_empty())
        else {
            let warnings = local_ledger.rollback(&worktrees_bg, &task_id_bg);
            return Err((
                "worktree_prepare_failed: Primary worktree path could not be resolved".to_owned(),
                warnings,
            ));
        };
        let allowed_non_git_keys: Option<HashSet<String>> =
            taken.allowed_non_git_roots.map(|list| {
                list.into_iter()
                    .map(|item| association_path_key(&item))
                    .collect()
            });
        let allowed_context_keys: Option<HashSet<String>> =
            taken.allowed_context_roots.map(|list| {
                list.into_iter()
                    .map(|item| association_path_key(&item))
                    .collect()
            });
        let rebased_runtime_roots = match rebase_runtime_workspace_roots(
            &existing_roots,
            &rebased_roots,
            &managed_path_keys,
            taken.require_all_mapped,
            allowed_non_git_keys.as_ref(),
            allowed_context_keys.as_ref(),
        ) {
            Ok(roots) => roots,
            Err(error) => {
                let warnings = local_ledger.rollback(&worktrees_bg, &task_id_bg);
                return Err((error, warnings));
            }
        };
        Ok((
            local_ledger,
            primary_scoped_path,
            managed_paths,
            rebased_runtime_roots,
        ))
    })
    .await
    .map_err(|error| {
        AppIpcError::new(
            "worktree_prepare_failed",
            format!("Worktree preparation task failed: {error}"),
        )
    })?;

    match outcome {
        Ok((local_ledger, primary_scoped_path, managed_paths, rebased_runtime_roots)) => {
            ledger
                .created_fresh_paths
                .extend(local_ledger.created_fresh_paths);
            turn.request.project_workspace_path = Some(primary_scoped_path.clone());
            turn.request.runtime_workspace_roots = rebased_runtime_roots;
            log_executor_event(
                "runtime worktree permission roots resolved",
                &[
                    ("local_task_id", turn.local_task_id.clone()),
                    ("source_path", primary_source_path),
                    ("workspace_path", primary_scoped_path),
                    ("explicit_start_ref", explicit_start_ref.to_string()),
                    ("managed_worktree_paths", json!(managed_paths).to_string()),
                    (
                        "runtime_workspace_roots",
                        json!(turn.request.runtime_workspace_roots).to_string(),
                    ),
                ],
            );
            Ok(Some(managed_paths))
        }
        Err((error, warnings)) => {
            if !warnings.is_empty() {
                log_executor_event(
                    "worktree preparation rollback warnings",
                    &[
                        ("local_task_id", worktree_id),
                        ("warnings", warnings.join("; ")),
                    ],
                );
                let message = format!(
                    "{error}; rollback cleanup warnings: {}",
                    warnings.join("; ")
                );
                return Err(AppIpcError::new(worktree_error_code(&error), message));
            }
            Err(AppIpcError::new(worktree_error_code(&error), error))
        }
    }
}

#[cfg(test)]
#[path = "multi_repo_delegation_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "multi_worktree_hardening_tests.rs"]
mod hardening_tests;
