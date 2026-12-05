use super::*;
use crate::runtime_work::codex_global_state::{CodexGlobalProject, CodexGlobalProjectIndex};

pub(in crate::runtime_work::handler) fn is_stand_in_local_project(
    project: &CodexGlobalProject,
) -> bool {
    project.remote_host_id.is_none() && Path::new(&project.workspace_path).is_dir()
}

pub(super) fn restore_existing_task_workspace(payload: &mut Value, link: &RuntimeTaskLink) {
    let saved_request = &link.runtime_handle["executionRequest"];
    let restored_path = if saved_request["workspace_source"] == "git_worktree"
        && runtime_session_id_from_link(link).is_none()
    {
        saved_request["deferred_worktree_source_path"]
            .as_str()
            .filter(|path| !path.trim().is_empty())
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
}

pub(super) fn apply_stand_in_workspace(
    payload: &mut Value,
    config: &Value,
) -> Result<(), AppIpcError> {
    let workspace = &config["workspace"];
    let index = CodexGlobalProjectIndex::load();
    let key = workspace["projectKey"].as_str().unwrap_or_default();
    let project = index.project_for_key(key).ok_or_else(|| {
        AppIpcError::new(
            "workspace_unavailable",
            "The selected local project is unavailable on this Executor",
        )
    })?;
    let path = &project.workspace_path;
    if !is_stand_in_local_project(project) {
        return Err(AppIpcError::new(
            "workspace_unavailable",
            "Choose an available directory in the selected local project",
        ));
    }
    let source = match workspace["executionMode"].as_str() {
        Some("current_workspace") => "local_path",
        Some("git_worktree") => {
            let output = std::process::Command::new("git")
                .args(["-C", path, "rev-parse", "--show-toplevel"])
                .output();
            if !output.is_ok_and(|output| output.status.success()) {
                return Err(AppIpcError::new(
                    "workspace_not_git",
                    "Worktrees require a Git repository",
                ));
            }
            "git_worktree"
        }
        _ => {
            return Err(AppIpcError::new(
                "bad_request",
                "Invalid Stand-in execution mode",
            ));
        }
    };
    payload["workspacePath"] = json!(path);
    payload["runtimeProjectKey"] = json!(project.key);
    payload["runtimeWorkspaceRoots"] = json!([path]);
    let mut target = json!({"source":source});
    if source == "git_worktree" {
        if let Some(branch) = workspace["branch"]
            .as_str()
            .map(str::trim)
            .filter(|branch| !branch.is_empty())
        {
            target["branch"] = json!(branch);
        }
    }
    payload["execution"] = json!({"workspace":target});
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
