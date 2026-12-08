use super::*;
use crate::runtime_work::codex_global_state::{CodexGlobalProject, CodexGlobalProjectIndex};

pub(in crate::runtime_work::handler) fn is_stand_in_local_project(
    project: &CodexGlobalProject,
) -> bool {
    project.remote_host_id.is_none()
        && (Path::new(&project.workspace_path).is_dir()
            || project
                .roots
                .iter()
                .any(|root| !root.trim().is_empty() && Path::new(root.trim()).is_dir()))
}

pub(in crate::runtime_work::handler) fn stand_in_role_remote_workspace_summary(
    role: &Value,
) -> Option<Value> {
    let workspace = role.get("workspace").filter(|value| value.is_object());
    let mut summary = json!({ "selectionSupported": false });
    if let Some(execution_mode) = workspace.and_then(|w| w["executionMode"].as_str()) {
        summary["executionMode"] = json!(execution_mode);
    }
    if let Some(branch) = workspace
        .and_then(|w| w["branch"].as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        summary["branch"] = json!(branch);
    }
    Some(summary)
}

pub(in crate::runtime_work::handler) fn stand_in_role_workspace_summary(
    role: &Value,
    index: &CodexGlobalProjectIndex,
    runs_here: bool,
) -> Option<Value> {
    if !runs_here {
        return stand_in_role_remote_workspace_summary(role);
    }
    let workspace = role.get("workspace").filter(|value| value.is_object())?;
    let execution_mode = workspace["executionMode"].as_str()?;
    let branch = workspace["branch"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let key = workspace["projectKey"].as_str().unwrap_or_default();
    let project = index.project_for_key(key)?;
    if project.remote_host_id.is_some() {
        return None;
    }
    let roots = available_project_roots(project, execution_mode);
    if roots.is_empty() {
        return None;
    }
    let primary_key = crate::runtime_work::worktrees::association_path_key(&project.workspace_path);
    let primary_root = roots
        .iter()
        .find(|root| crate::runtime_work::worktrees::association_path_key(root) == primary_key)
        .cloned();
    Some(json!({
        "projectName": project.name,
        "executionMode": execution_mode,
        "branch": branch,
        "primaryRoot": primary_root,
        "roots": roots,
        "selectionSupported": true
    }))
}

fn available_project_roots(project: &CodexGlobalProject, execution_mode: &str) -> Vec<String> {
    let require_git = execution_mode == "git_worktree";
    let mut roots: Vec<String> = Vec::new();
    let mut seen_keys = std::collections::HashSet::new();
    let source = if project.roots.is_empty() {
        std::slice::from_ref(&project.workspace_path)
    } else {
        project.roots.as_slice()
    };
    for root in source {
        let trimmed = root.trim();
        if trimmed.is_empty() || !Path::new(trimmed).is_dir() {
            continue;
        }
        if require_git && !crate::runtime_work::worktrees::is_git_repository(Path::new(trimmed)) {
            continue;
        }
        let key = crate::runtime_work::worktrees::association_path_key(trimmed);
        if seen_keys.insert(key) {
            roots.push(trimmed.to_owned());
        }
    }
    if roots.is_empty()
        && Path::new(&project.workspace_path).is_dir()
        && (!require_git
            || crate::runtime_work::worktrees::is_git_repository(Path::new(
                &project.workspace_path,
            )))
    {
        roots.push(project.workspace_path.clone());
    }
    roots
}

pub(super) fn restore_existing_task_workspace(payload: &mut Value, link: &RuntimeTaskLink) {
    let saved_request = &link.runtime_handle["executionRequest"];
    let restoring_deferred_worktree = saved_request["workspace_source"] == "git_worktree"
        && runtime_session_id_from_link(link).is_none();
    let restored_path = if restoring_deferred_worktree {
        saved_request[super::multi_worktree::DEFERRED_WORKTREE_ORIGINAL_ROOT]
            .as_str()
            .filter(|path| !path.trim().is_empty())
            .or_else(|| {
                saved_request["deferred_worktree_source_path"]
                    .as_str()
                    .filter(|path| !path.trim().is_empty())
            })
            .or_else(|| {
                let path = link.workspace_path.trim();
                (!path.is_empty()).then_some(link.workspace_path.as_str())
            })
    } else {
        let path = link.workspace_path.trim();
        (!path.is_empty()).then_some(link.workspace_path.as_str())
    };
    if let Some(path) = restored_path {
        payload["workspacePath"] = json!(path);
    }
    if !link.runtime_workspace_roots.is_empty() {
        payload["runtimeWorkspaceRoots"] = json!(link.runtime_workspace_roots);
    }
    if let Some(project_key) = saved_request["runtime_project_key"]
        .as_str()
        .filter(|key| !key.trim().is_empty())
    {
        payload["runtimeProjectKey"] = json!(project_key);
    }
    let request = &mut payload["executionRequest"];
    for field in ["workspace_source", "standaloneChatWorkspace"] {
        if let Some(saved) = saved_request.get(field) {
            request[field] = saved.clone();
        } else if let Some(object) = request.as_object_mut() {
            object.remove(field);
        }
    }
    if restoring_deferred_worktree {
        for field in super::multi_worktree::DEFERRED_WORKTREE_EXTRA_KEYS {
            if let Some(saved) = saved_request.get(*field) {
                request[*field] = saved.clone();
            }
        }
        let mut target = json!({ "source": "git_worktree" });
        let primary_branch = saved_request["deferred_worktree_ref"]
            .as_str()
            .map(str::trim)
            .filter(|branch| !branch.is_empty());
        if let Some(branch) = primary_branch {
            target["branch"] = json!(branch);
        }
        let mut repositories = Vec::new();
        if let Some(primary_root) = restored_path {
            let mut entry = json!({ "path": primary_root });
            if let Some(branch) = primary_branch {
                entry["branch"] = json!(branch);
            }
            repositories.push(entry);
        }
        if let Some(shared) = saved_request
            .get(super::multi_worktree::DEFERRED_WORKTREE_SHARED_ROOTS)
            .and_then(Value::as_array)
        {
            for root in shared {
                if let Some(path) = root["originalRoot"]
                    .as_str()
                    .map(str::trim)
                    .filter(|path| !path.is_empty())
                {
                    let mut entry = json!({ "path": path });
                    if let Some(branch) = primary_branch {
                        entry["branch"] = json!(branch);
                    }
                    repositories.push(entry);
                }
            }
        }
        if let Some(additional) = saved_request
            .get(super::multi_worktree::DEFERRED_ADDITIONAL_WORKTREES)
            .and_then(Value::as_array)
        {
            for item in additional {
                let item_branch = item["gitRef"]
                    .as_str()
                    .map(str::trim)
                    .filter(|branch| !branch.is_empty());
                if let Some(roots) = item["roots"].as_array() {
                    for root in roots {
                        if let Some(path) = root["originalRoot"]
                            .as_str()
                            .map(str::trim)
                            .filter(|path| !path.is_empty())
                        {
                            let mut entry = json!({ "path": path });
                            if let Some(branch) = item_branch {
                                entry["branch"] = json!(branch);
                            }
                            repositories.push(entry);
                        }
                    }
                }
            }
        }
        if !repositories.is_empty() {
            target["repositories"] = Value::Array(repositories);
        }
        payload["execution"]["workspace"] = target;
    }
}

struct SelectedStandInRepository {
    path: String,
    branch: Option<String>,
}

fn default_project_repositories(
    project: &CodexGlobalProject,
    execution_mode: &str,
    default_branch: Option<String>,
) -> Result<Vec<SelectedStandInRepository>, AppIpcError> {
    let primary = project.workspace_path.trim();
    if execution_mode == "git_worktree" {
        if primary.is_empty() || !Path::new(primary).is_dir() {
            return Err(AppIpcError::new(
                "workspace_unavailable",
                "Choose an available directory in the selected local project",
            ));
        }
        if !crate::runtime_work::worktrees::is_git_repository(Path::new(primary)) {
            return Err(AppIpcError::new(
                "workspace_not_git",
                "Worktrees require a Git repository",
            ));
        }
        // In git_worktree mode, default to the primary repository only so single-repo
        // turns do not eagerly create unused worktrees for every sibling repository.
        // Callers select another repository or multiple repositories via `repositories`.
        return Ok(vec![SelectedStandInRepository {
            path: primary.to_owned(),
            branch: default_branch,
        }]);
    }
    let mut ordered_roots: Vec<String> = Vec::new();
    let mut seen_keys = std::collections::HashSet::new();
    if !primary.is_empty() && Path::new(primary).is_dir() {
        seen_keys.insert(crate::runtime_work::worktrees::association_path_key(
            primary,
        ));
        ordered_roots.push(primary.to_owned());
    }
    for root in &project.roots {
        let trimmed = root.trim();
        if trimmed.is_empty() || !Path::new(trimmed).is_dir() {
            continue;
        }
        let key = crate::runtime_work::worktrees::association_path_key(trimmed);
        if seen_keys.insert(key) {
            ordered_roots.push(trimmed.to_owned());
        }
    }
    if ordered_roots.is_empty() {
        return Err(AppIpcError::new(
            "workspace_unavailable",
            "Choose an available directory in the selected local project",
        ));
    }
    Ok(ordered_roots
        .into_iter()
        .map(|path| SelectedStandInRepository { path, branch: None })
        .collect())
}

fn resolve_selected_repositories(
    project: &CodexGlobalProject,
    workspace: &Value,
    execution_mode: &str,
) -> Result<Vec<SelectedStandInRepository>, AppIpcError> {
    let default_branch = workspace["branch"]
        .as_str()
        .map(str::trim)
        .filter(|branch| !branch.is_empty())
        .map(ToOwned::to_owned);
    let Some(requested) = workspace
        .get("repositories")
        .filter(|value| !value.is_null())
    else {
        return default_project_repositories(project, execution_mode, default_branch);
    };
    let rows = requested
        .as_array()
        .filter(|rows| {
            !rows.is_empty() && rows.len() <= super::stand_in_role_delegation::MAX_ROLE_TASKS
        })
        .ok_or_else(|| AppIpcError::new("bad_request", "repositories must be a non-empty list"))?;
    let project_roots = if project.roots.is_empty() {
        vec![project.workspace_path.clone()]
    } else {
        project.roots.clone()
    };
    let mut project_roots_by_key = std::collections::HashMap::with_capacity(project_roots.len());
    for root in &project_roots {
        project_roots_by_key
            .entry(crate::runtime_work::worktrees::association_path_key(root))
            .or_insert(root);
    }
    let primary_key = crate::runtime_work::worktrees::association_path_key(&project.workspace_path);
    let mut seen_selected = std::collections::HashSet::with_capacity(rows.len());
    let mut selected = Vec::with_capacity(rows.len());
    for row in rows {
        let raw_path = row
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .ok_or_else(|| {
                AppIpcError::new("bad_request", "Each repository selection requires a path")
            })?;
        let raw_key = crate::runtime_work::worktrees::association_path_key(raw_path);
        let matched = *project_roots_by_key.get(&raw_key).ok_or_else(|| {
            AppIpcError::new(
                "workspace_unavailable",
                "Selected repository directory does not belong to the assistant's bound local project",
            )
        })?;
        if !Path::new(matched).is_dir() {
            return Err(AppIpcError::new(
                "workspace_unavailable",
                "Choose an available directory in the selected local project",
            ));
        }
        if !seen_selected.insert(raw_key.clone()) {
            return Err(AppIpcError::new(
                "bad_request",
                "Duplicate repository directory in repositories selection",
            ));
        }
        let explicit_branch = row
            .get("branch")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|branch| !branch.is_empty())
            .map(ToOwned::to_owned);
        if execution_mode != "git_worktree" && explicit_branch.is_some() {
            return Err(AppIpcError::new(
                "bad_request",
                "Repository branch selection requires git_worktree execution mode",
            ));
        }
        if execution_mode == "git_worktree"
            && !crate::runtime_work::worktrees::is_git_repository(Path::new(matched))
        {
            return Err(AppIpcError::new(
                "workspace_not_git",
                "Worktrees require a Git repository",
            ));
        }
        let branch = if execution_mode == "git_worktree" {
            explicit_branch.or_else(|| {
                (raw_key == primary_key)
                    .then(|| default_branch.clone())
                    .flatten()
            })
        } else {
            None
        };
        selected.push(SelectedStandInRepository {
            path: matched.clone(),
            branch,
        });
    }
    Ok(selected)
}

pub(super) async fn apply_stand_in_workspace_async(
    payload: &mut Value,
    config: &Value,
) -> Result<(), AppIpcError> {
    let mut owned_payload = std::mem::replace(payload, Value::Null);
    let owned_config = config.clone();
    let result = tokio::task::spawn_blocking(move || {
        let status = apply_stand_in_workspace(&mut owned_payload, &owned_config);
        (owned_payload, status)
    })
    .await
    .map_err(|error| {
        AppIpcError::new(
            "workspace_unavailable",
            format!("Failed to validate assistant workspace: {error}"),
        )
    })?;
    *payload = result.0;
    result.1
}

pub(super) fn apply_stand_in_workspace(
    payload: &mut Value,
    config: &Value,
) -> Result<(), AppIpcError> {
    let workspace = &config["workspace"];
    let index = CodexGlobalProjectIndex::load_shared();
    let key = workspace["projectKey"].as_str().unwrap_or_default();
    let project = index.project_for_key(key).ok_or_else(|| {
        AppIpcError::new(
            "workspace_unavailable",
            "The selected local project is unavailable on this Executor",
        )
    })?;
    if project.remote_host_id.is_some() {
        return Err(AppIpcError::new(
            "workspace_unavailable",
            "Choose an available directory in the selected local project",
        ));
    }
    let execution_mode = workspace["executionMode"]
        .as_str()
        .ok_or_else(|| AppIpcError::new("bad_request", "Invalid Stand-in execution mode"))?;
    let source = match execution_mode {
        "current_workspace" => "local_path",
        "git_worktree" => "git_worktree",
        _ => {
            return Err(AppIpcError::new(
                "bad_request",
                "Invalid Stand-in execution mode",
            ));
        }
    };
    let selected = resolve_selected_repositories(project, workspace, execution_mode)?;
    let primary_path = &selected[0].path;
    let roots: Vec<&str> = selected.iter().map(|item| item.path.as_str()).collect();
    payload["workspacePath"] = json!(primary_path);
    payload["runtimeProjectKey"] = json!(project.key);
    payload["runtimeWorkspaceRoots"] = json!(roots);
    let mut target = json!({"source": source});
    if source == "git_worktree" {
        if let Some(branch) = &selected[0].branch {
            target["branch"] = json!(branch);
        }
        if selected.len() > 1 || workspace.get("repositories").is_some_and(Value::is_array) {
            target["repositories"] = json!(selected
                .iter()
                .map(|item| {
                    let mut entry = json!({"path": item.path});
                    if let Some(branch) = &item.branch {
                        entry["branch"] = json!(branch);
                    }
                    entry
                })
                .collect::<Vec<_>>());
        }
    }
    payload["execution"] = json!({"workspace": target});
    payload["executionRequest"]["workspace_source"] = json!(source);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stand_in_project_discovery_matches_workspace_execution_rules() {
        let _guard = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let codex_home = root.path().join("codex");
        let runtime_home = root.path().join("executor");
        let local_ok = root.path().join("local-ok");
        let remote_dir = root.path().join("remote-mounted");
        let missing_dir = root.path().join("local-missing");
        fs::create_dir_all(&codex_home).unwrap();
        fs::create_dir_all(&runtime_home).unwrap();
        fs::create_dir_all(&local_ok).unwrap();
        fs::create_dir_all(&remote_dir).unwrap();
        let _codex =
            super::super::tests::ScalarEnv::set("CODEX_HOME", codex_home.to_str().unwrap());
        let _home = super::super::tests::ScalarEnv::set(
            "WEGENT_EXECUTOR_HOME",
            runtime_home.to_str().unwrap(),
        );
        let state = json!({
            "local-projects": {
                "local-ok": {"id": "local-ok", "name": "Local OK"},
                "local-missing": {"id": "local-missing", "name": "Local Missing"}
            },
            "project-writable-roots": {
                "local-ok": [{"kind": "local", "path": local_ok.to_str().unwrap()}],
                "local-missing": [{"kind": "local", "path": missing_dir.to_str().unwrap()}]
            },
            "remote-projects": [
                {
                    "id": "remote-mounted",
                    "hostId": "ssh-host",
                    "remotePath": remote_dir.to_str().unwrap(),
                    "label": "Remote Mounted"
                }
            ],
            "project-order": ["local-ok", "local-missing", "remote-mounted"]
        });
        fs::write(
            codex_home.join(".codex-global-state.json"),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();

        let first = CodexGlobalProjectIndex::load();
        let second = CodexGlobalProjectIndex::load();
        assert!(Arc::ptr_eq(&first, &second));

        let handler = RuntimeWorkRpcHandler::new("mac", "unused");
        let stand_in_projects = handler.control_list_projects(&json!({}), true).unwrap();
        let keys: Vec<&str> = stand_in_projects["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["key"].as_str())
            .collect();
        assert_eq!(keys, vec!["local-ok"]);

        let all_projects = handler.control_list_projects(&json!({}), false).unwrap();
        assert_eq!(all_projects["total"], 3);

        let mut ok_payload = json!({"executionRequest": {}});
        apply_stand_in_workspace(
            &mut ok_payload,
            &json!({"workspace": {"projectKey": "local-ok", "executionMode": "current_workspace"}}),
        )
        .unwrap();
        assert_eq!(ok_payload["runtimeProjectKey"], "local-ok");

        for unavailable in ["remote-mounted", "local-missing"] {
            let mut payload = json!({"executionRequest": {}});
            let error = apply_stand_in_workspace(
                &mut payload,
                &json!({"workspace": {"projectKey": unavailable, "executionMode": "current_workspace"}}),
            )
            .unwrap_err();
            assert_eq!(error.code, "workspace_unavailable", "{unavailable}");
        }
    }

    #[test]
    fn existing_stand_in_conversation_preserves_workspace_when_new_project_is_unavailable() {
        let _guard = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let existing_workspace = root.path().join("original-chat-workspace");
        fs::create_dir_all(&existing_workspace).unwrap();
        let _home = super::super::tests::ScalarEnv::set(
            "WEGENT_EXECUTOR_HOME",
            root.path().to_str().unwrap(),
        );
        let _codex = super::super::tests::ScalarEnv::set(
            "CODEX_HOME",
            root.path().join("codex-home").to_str().unwrap(),
        );
        let _codex_home = super::super::tests::ScalarEnv::set(
            "WEGENT_CODEX_HOME",
            root.path().join("codex").to_str().unwrap(),
        );
        let _workspace = super::super::tests::ScalarEnv::set(
            "WEGENT_STANDALONE_WORKSPACE_ROOT",
            root.path().join("workspaces").to_str().unwrap(),
        );
        let _workbench = super::super::tests::ScalarEnv::set(
            "WEGENT_WORKBENCH_HOME",
            root.path().join("workbench").to_str().unwrap(),
        );
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
                handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
                handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
                handler.turn_queue_path = Arc::new(root.path().join("turn-queue.json"));
                let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
                let mut settings = store.personal_stand_in(7, "mac").unwrap();
                settings["primary"] = json!({
                    "enabled": true,
                    "prompt": "",
                    "preferences": "",
                    "workspace": {
                        "projectKey": "missing-after-update",
                        "executionMode": "current_workspace"
                    }
                });
                let saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
                let mut config = saved["primary"].clone();
                config["userId"] = json!(7);

                handler.upsert_local_task(RuntimeTaskLink {
                    local_task_id: "stand-in-chat-7-primary".into(),
                    workspace_path: existing_workspace.to_string_lossy().into_owned(),
                    runtime_handle: json!({
                        "executionRequest": {
                            "standaloneChatWorkspace": true
                        }
                    }),
                    ..Default::default()
                });

                let existing = handler
                    .prepare_stand_in_execution(
                        json!({
                            "taskId": "stand-in-chat-7-primary",
                            "message": "Continue existing conversation",
                            "origin": {"type": "stand_in_identity"}
                        }),
                        &config,
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    existing["executionRequest"]["standaloneChatWorkspace"],
                    true
                );
                assert!(existing["executionRequest"]
                    .get("workspace_source")
                    .is_none());
                assert_eq!(
                    existing["workspacePath"],
                    existing_workspace.to_string_lossy().as_ref()
                );

                // A persisted sessionless coordinator with a saved workspace path (and no
                // standaloneChatWorkspace flag) must still carry workspacePath so recovery can
                // start its native session via create_task_after_local_checks.
                handler.upsert_local_task(RuntimeTaskLink {
                    local_task_id: "stand-in-coordinator-7".into(),
                    workspace_path: existing_workspace.to_string_lossy().into_owned(),
                    runtime_handle: json!({
                        "origin": {"type": "stand_in_coordinator", "userId": 7},
                        "executionRequest": {"user_id": 7}
                    }),
                    ..Default::default()
                });
                let coordinator = handler
                    .prepare_stand_in_execution(
                        json!({
                            "taskId": "stand-in-coordinator-7",
                            "message": "Retry persisted sessionless coordinator",
                            "origin": {"type": "stand_in_coordinator", "userId": 7}
                        }),
                        &config,
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    coordinator["workspacePath"],
                    existing_workspace.to_string_lossy().as_ref()
                );
                assert!(coordinator["executionRequest"]
                    .get("standaloneChatWorkspace")
                    .is_none());

                let new_task_error = handler
                    .prepare_stand_in_execution(
                        json!({
                            "taskId": "stand-in-new-task-1",
                            "message": "Start new task",
                            "origin": {"type": "stand_in_task"}
                        }),
                        &config,
                    )
                    .await
                    .unwrap_err();
                assert_eq!(new_task_error.code, "workspace_unavailable");
            });
    }
}
