use super::*;

#[test]
fn concurrent_owner_drafts_reserve_one_slot_without_blocking_native_edits() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("tasks.sqlite");
    let store = LocalTaskStore::open(&path).unwrap();
    let gate = std::sync::Arc::new(std::sync::Barrier::new(2));
    let workers = ["first", "second"].map(|id| {
        let peer = LocalTaskStore::open(&path).unwrap();
        let gate = gate.clone();
        std::thread::spawn(move || {
            let role = crate::task_runtime::personal_stand_in::empty_role(id, "mac");
            gate.wait();
            peer.propose_default_profile_if_vacant(
                7,
                "mac",
                "Create assistant",
                StandInProfileDraft::CreateRole { version: 0, role },
            )
        })
    });
    let winner = match workers.map(|worker| worker.join().unwrap()) {
        [Ok(winner), Err(TaskRuntimeError::StandInProposalPending)]
        | [Err(TaskRuntimeError::StandInProposalPending), Ok(winner)] => winner,
        other => panic!("expected one proposal and one conflict, got {other:?}"),
    };
    assert_eq!(
        store.stand_in_proposal(7, None).unwrap()["id"],
        winner["id"]
    );
    let revised = store
        .propose_stand_in_settings(
            7,
            "mac",
            None,
            "Native edit",
            winner["baseSettings"].clone(),
        )
        .unwrap();
    assert_eq!(
        store.stand_in_proposal(7, None).unwrap()["id"],
        revised["id"]
    );
    assert_ne!(winner["id"], revised["id"]);
}

#[test]
fn continuation_and_configuration_commit_atomically_and_survive_replacement_and_restart() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("tasks.sqlite");
    let store = LocalTaskStore::open(&path).unwrap();
    let previous = store.personal_stand_in(7, "mac").unwrap();
    let owner = json!({"id":"owner-native","revision":1,"taskId":"stand-in-chat-7-primary","userId":7,"deviceId":"mac","roleId":null,"cancelled":false});
    let proposal = store
        .propose_stand_in_profile(
            7,
            "mac",
            None,
            "Resume current work",
            StandInProfileDraft::Edit(previous.clone()),
            Some(owner.clone()),
        )
        .unwrap();
    let id = proposal["id"].as_str().unwrap();
    rusqlite::Connection::open(&path).unwrap().execute_batch("CREATE TRIGGER reject_continuation BEFORE INSERT ON loop_items WHEN NEW.resource_type='stand_in_proposal_continuation' BEGIN SELECT RAISE(ABORT,'injected outbox failure'); END;").unwrap();
    assert!(store
        .resolve_stand_in_proposal(7, "mac", id, true, None)
        .is_err());
    assert_eq!(store.personal_stand_in(7, "mac").unwrap(), previous);
    assert_eq!(
        store.stand_in_proposal(7, None).unwrap()["status"],
        "pending"
    );
    assert!(store
        .pending_stand_in_proposal_continuations("mac")
        .unwrap()
        .is_empty());
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch("DROP TRIGGER reject_continuation")
        .unwrap();
    assert!(store
        .resolve_stand_in_proposal(7, "foreign-device", id, true, None)
        .is_err());
    let saved = store
        .resolve_stand_in_proposal(7, "mac", id, true, None)
        .unwrap();
    assert_eq!(
        store
            .pending_stand_in_proposal_continuations("mac")
            .unwrap()
            .len(),
        1
    );
    assert!(store
        .pending_stand_in_proposal_continuations("foreign-device")
        .unwrap()
        .is_empty());
    assert!(store
        .resolve_stand_in_proposal(7, "mac", id, true, None)
        .is_err());
    store
        .propose_stand_in_settings(7, "mac", None, "Unrelated configuration edit", saved)
        .unwrap();
    drop(store);
    let restored = LocalTaskStore::open(&path).unwrap();
    let pending = restored
        .pending_stand_in_proposal_continuations("mac")
        .unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["ownerRequest"], owner);
    assert_eq!(pending[0]["proposalId"], id);
}

#[test]
fn new_role_proposal_preserves_existing_settings_until_explicit_confirmation() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let mut previous = store.personal_stand_in(7, "mac").unwrap();
    previous["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
        "default", "mac"
    )]);
    previous["primary"] = json!({
        "enabled": true, "prompt": "Investigate engineering requests", "preferences": ""
    });
    previous["roles"][0]["name"] = json!("Cloud assistant");
    let previous = store.save_personal_stand_in(7, "mac", previous).unwrap();
    let mut settings = previous.clone();
    let mut role = settings["roles"][0].clone();
    role["id"] = json!("atlas-followup");
    role["name"] = json!("Atlas follow-up");
    role["enabled"] = json!(true);
    role["collaboration"] = json!({"enabled":true,"allProjects":false,
            "projects":[{"id":"atlas","store":"local"}],"excludedProjects":[],"tags":[],
            "policy":{"automatic":true,"askBeforeAct":true,"immediate":true}});
    settings["roles"].as_array_mut().unwrap().push(role.clone());
    let mut missing_device = settings.clone();
    missing_device
        .as_object_mut()
        .unwrap()
        .remove("executionDeviceId");
    let error = store
        .propose_stand_in_settings(7, "mac", None, "Add Atlas role", missing_device)
        .unwrap_err();
    assert!(error.to_string().contains("settings.executionDeviceId"));
    let mut mixed = settings.clone();
    mixed["primary"]["prompt"] = json!("Reply to DingTalk mentions");
    mixed["roles"] = json!([role.clone()]);
    let error = store
        .propose_stand_in_settings(7, "mac", None, "Add Atlas role", mixed.clone())
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("must preserve existing settings"));
    assert!(store.stand_in_proposal(7, None).unwrap().is_null());

    let combined = store
        .propose_stand_in_profile(
            7,
            "mac",
            None,
            "Replace the existing assistant and update the default assistant",
            StandInProfileDraft::EditAndCreate(mixed),
            None,
        )
        .unwrap();
    assert_eq!(combined["settings"]["roles"].as_array().unwrap().len(), 1);
    assert_eq!(
        combined["settings"]["primary"]["prompt"],
        "Reply to DingTalk mentions"
    );

    let version = previous["version"].as_i64().unwrap();
    assert!(matches!(
        store.propose_stand_in_profile(
            7,
            "mac",
            None,
            "Add Atlas role",
            StandInProfileDraft::CreateRole {
                version: version - 1,
                role: role.clone()
            },
            None
        ),
        Err(TaskRuntimeError::VersionConflict)
    ));
    let proposal = store
        .propose_stand_in_profile(
            7,
            "mac",
            None,
            "Add Atlas role",
            StandInProfileDraft::CreateRole { version, role },
            None,
        )
        .unwrap();
    assert_eq!(proposal["settings"], settings);
    assert_eq!(store.personal_stand_in(7, "mac").unwrap(), previous);
    let saved = store
        .resolve_stand_in_proposal(7, "mac", proposal["id"].as_str().unwrap(), true, None)
        .unwrap();
    assert_eq!(saved["roles"].as_array().unwrap().len(), 2);
    assert!(saved["roles"][0].get("taskPermissions").is_none());
    assert_eq!(
        saved["roles"][1]["taskPermissions"],
        json!({"permissionMode":"full-access"})
    );
    assert_eq!(saved["primary"], previous["primary"]);
    assert_eq!(saved["roles"][0]["name"], previous["roles"][0]["name"]);
    assert_eq!(
        saved["roles"][0]["collaboration"],
        previous["roles"][0]["collaboration"]
    );
    assert_eq!(
        saved["roles"][1]["collaboration"],
        settings["roles"][1]["collaboration"]
    );
}

#[test]
fn git_removal_preserves_each_generation_for_shared_receivers() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
        "default", "mac"
    )]);
    let source = json!({"providerId":"@wegent/dsh-connection-git/github","profile":"account","id":"42","kind":"repository","name":"org/repo","subscriptionId":"receiver","generation":"old-generation","policy":{"automatic":true,"askBeforeAct":true}});
    settings["roles"][0]["connections"] = json!([source.clone()]);
    let mut current = source;
    current["generation"] = json!("current-generation");
    settings["primary"] =
        json!({"enabled":false,"prompt":"","preferences":"","connections":[current]});
    let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    settings["roles"][0]["connections"] = json!([]);
    settings["primary"]["connections"] = json!([]);
    store.save_personal_stand_in(7, "mac", settings).unwrap();
    let pending = store.pending_git_disconnects(7).unwrap();
    assert_eq!(pending.len(), 2);
    assert!(pending
        .iter()
        .any(|row| row["generation"] == "current-generation"));
    assert!(pending
        .iter()
        .any(|row| row["generation"] == "old-generation"));
    assert!(pending
        .iter()
        .all(|row| row["subscriptionId"] == "receiver"));
}

#[test]
fn git_proposals_revoke_only_the_last_binding_after_acceptance() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
        "default", "mac"
    )]);
    let source = json!({"providerId":"@wegent/dsh-connection-git/github","profile":"account","id":"42","kind":"repository","name":"org/repo","subscriptionId":"receiver","generation":"old-device-generation","policy":{"automatic":true,"askBeforeAct":true}});
    settings["roles"][0]["connections"] = json!([source.clone()]);
    settings["primary"] =
        json!({"enabled":false,"prompt":"","preferences":"","connections":[source]});
    let mut settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
    settings["roles"][0]["connections"] = json!([]);
    let proposal = store
        .propose_stand_in_settings(7, "mac", None, "Remove role source", settings)
        .unwrap();
    let mut saved = store
        .resolve_stand_in_proposal(7, "mac", proposal["id"].as_str().unwrap(), true, None)
        .unwrap();
    assert!(store.pending_git_disconnects(7).unwrap().is_empty());
    saved["primary"]["connections"] = json!([]);
    store
        .validate_personal_stand_in_settings(7, "mac", saved.clone())
        .unwrap();
    assert!(store.pending_git_disconnects(7).unwrap().is_empty());
    let proposal = store
        .propose_stand_in_settings(7, "mac", None, "Remove final source", saved.clone())
        .unwrap();
    assert!(store.pending_git_disconnects(7).unwrap().is_empty());
    store
        .resolve_stand_in_proposal(7, "mac", proposal["id"].as_str().unwrap(), false, None)
        .unwrap();
    assert!(store.pending_git_disconnects(7).unwrap().is_empty());
    let proposal = store
        .propose_stand_in_settings(7, "mac", None, "Remove final source", saved)
        .unwrap();
    let result = store
        .resolve_stand_in_proposal(7, "mac", proposal["id"].as_str().unwrap(), true, None)
        .unwrap();
    assert_eq!(result["primary"]["connections"], json!([]));
    let pending = store.pending_git_disconnects(7).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["subscriptionId"], "receiver");
    assert_eq!(pending[0]["generation"], "old-device-generation");
    assert!(store.pending_git_disconnects(8).unwrap().is_empty());
}

#[test]
fn profile_proposals_carry_forward_the_owners_learning_choices() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let mut settings = store.personal_stand_in(7, "mac").unwrap();
    settings["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
        "default", "mac"
    )]);
    settings["primary"] =
        json!({"enabled":true,"selfLearningEnabled":true,"prompt":"","preferences":""});
    let selection = json!({"model":{"runtime":"codex","provider":"fixture","model_id":"learning"}});
    settings["primary"]["selfLearningModel"] = selection.clone();
    let mut draft = store.save_personal_stand_in(7, "mac", settings).unwrap();
    draft["primary"]
        .as_object_mut()
        .unwrap()
        .remove("selfLearningEnabled");
    draft["roles"][0]["selfLearningEnabled"] = json!(true);
    draft["primary"]
        .as_object_mut()
        .unwrap()
        .remove("selfLearningModel");
    draft["roles"][0]["selfLearningModel"] = selection.clone();
    let proposal = store
        .propose_stand_in_settings(7, "mac", None, "Edit role", draft)
        .unwrap();
    assert_eq!(
        proposal["settings"]["primary"]["selfLearningModel"],
        selection
    );
    assert!(proposal["settings"]["roles"][0]
        .get("selfLearningModel")
        .is_none());
    assert_eq!(proposal["settings"]["primary"]["selfLearningEnabled"], true);
    assert!(proposal["settings"]["roles"][0]
        .get("selfLearningEnabled")
        .is_none());
}

#[test]
fn role_proposals_cannot_change_primary_preferences() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let settings = store.personal_stand_in(7, "mac").unwrap();
    let previous = store.save_personal_stand_in(7, "mac", settings).unwrap();
    let mut settings = previous.clone();
    settings["primary"] =
        json!({"enabled":true,"prompt":"","preferences":"Changed primary preferences"});
    let error = store
        .propose_stand_in_settings(
            7,
            "mac",
            Some("default"),
            "Change main preferences",
            settings.clone(),
        )
        .unwrap_err();
    assert!(error.to_string().contains("only propose changes to itself"));
    assert!(store
        .stand_in_proposal(7, Some("default"))
        .unwrap()
        .is_null());
    assert_eq!(store.personal_stand_in(7, "mac").unwrap(), previous);
    assert!(store
        .propose_stand_in_settings(7, "mac", None, "Change main preferences", settings)
        .is_ok());
}

#[test]
fn workspace_proposals_validate_fields_and_preserve_legacy_primary_settings() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let mut initial = store.personal_stand_in(7, "mac").unwrap();
    initial["primary"] = json!({
        "enabled": true,
        "prompt": "",
        "preferences": "",
        "workspace": {
            "projectKey": "legacy-primary",
            "workspacePath": "/legacy/path",
            "executionMode": "current_workspace"
        },
        "model": null,
        "modelOptions": null,
        "goalMode": null
    });
    let mut role_a = crate::task_runtime::personal_stand_in::empty_role("dev", "mac");
    role_a["name"] = json!("Dev");
    role_a["model"] = json!({"runtime":"acp","provider":"acp-opencode","model_id":"native-model"});
    let owner_cloud_model = json!({
        "name":"owner-model","type":"public","namespace":"team","resource_user_id":0
    });
    role_a["protectedOpenCodeModel"] = owner_cloud_model.clone();
    let mut role_b = crate::task_runtime::personal_stand_in::empty_role("review", "mac");
    role_b["name"] = json!("Review");
    initial["roles"] = json!([role_a, role_b]);
    assert!(store
        .save_personal_stand_in(7, "mac", initial.clone())
        .is_err());
    let saved = store
        .save_verified_personal_settings(
            7,
            "mac",
            None,
            initial,
            crate::task_runtime::personal_stand_in::VerifiedPersonalSettings {
                workspace_owner: true,
                ..Default::default()
            },
        )
        .unwrap();
    let mut unauthorized = saved.clone();
    unauthorized["roles"][0]["protectedOpenCodeModel"] = Value::Null;
    assert!(store
        .save_personal_stand_in(7, "mac", unauthorized)
        .is_err());
    assert_eq!(
        saved["primary"]["workspace"],
        json!({"projectKey": "legacy-primary", "executionMode": "current_workspace"})
    );

    let mut draft = saved.clone();
    draft["primary"]["workspace"] = Value::Null;
    draft["roles"][0]["workspace"] = json!({
        "projectKey": "local-worktree-repo",
        "executionMode": "git_worktree",
        "branch": "develop"
    });
    draft["roles"][0]["modelOptions"] = json!({"reasoningEffort": "high"});
    draft["roles"][0]["taskPermissions"] = json!({"permissionMode": "full-access"});
    draft["roles"][0]["protectedOpenCodeModel"]["name"] = json!("proposal-model");
    draft["roles"][1]["protectedOpenCodeModel"] = owner_cloud_model.clone();
    draft["roles"][1]["workspace"] = json!({
        "projectKey": "local-worktree-repo",
        "executionMode": "git_worktree",
        "branch": null
    });
    draft["roles"][1]["modelOptions"] = json!({"reasoning": null});
    let rejected = store
        .propose_stand_in_settings(7, "mac", None, "Switch worktree", draft.clone())
        .unwrap();
    store
        .resolve_stand_in_proposal(7, "mac", rejected["id"].as_str().unwrap(), false, None)
        .unwrap();
    assert_eq!(store.personal_stand_in(7, "mac").unwrap(), saved);

    let accepted = store
        .propose_stand_in_settings(7, "mac", None, "Switch worktree", draft)
        .unwrap();
    let applied = store
        .resolve_stand_in_proposal(7, "mac", accepted["id"].as_str().unwrap(), true, None)
        .unwrap();
    assert_eq!(applied["primary"]["workspace"], Value::Null);
    assert_eq!(
        applied["roles"][0]["workspace"],
        json!({"projectKey": "local-worktree-repo", "executionMode": "git_worktree", "branch": "develop"})
    );
    assert_eq!(
        applied["roles"][0]["modelOptions"],
        json!({"reasoning": "high"})
    );
    assert!(applied["roles"][0].get("taskPermissions").is_none());
    assert_eq!(
        applied["roles"][0]["protectedOpenCodeModel"],
        owner_cloud_model
    );
    assert!(applied["roles"][1].get("protectedOpenCodeModel").is_none());

    let mut invalid_cloud_model = applied.clone();
    invalid_cloud_model["roles"][0]["protectedOpenCodeModel"]["api_key"] =
        json!("unexpected-field");
    assert!(store
        .save_personal_stand_in(7, "mac", invalid_cloud_model)
        .unwrap_err()
        .to_string()
        .contains("Invalid cloud model for protected OpenCode tasks"));

    let mut invalid_native_provider = applied.clone();
    invalid_native_provider["roles"][0]["model"]["provider"] = json!("../opencode");
    assert!(store
        .save_personal_stand_in(7, "mac", invalid_native_provider)
        .unwrap_err()
        .to_string()
        .contains("invalid Stand-in execution settings"));

    let mut invalid_import = applied.clone();
    let mut copied_role = applied["roles"][0].clone();
    copied_role["id"] = json!("portable-copy");
    copied_role["migrationSource"] = json!("[\"source-device\",7,\"dev\"]");
    invalid_import["roles"]
        .as_array_mut()
        .unwrap()
        .push(copied_role);
    assert!(store
        .save_verified_personal_settings(
            7,
            "mac",
            None,
            invalid_import,
            crate::task_runtime::personal_stand_in::VerifiedPersonalSettings {
                workspace_owner: true,
                ..Default::default()
            },
        )
        .unwrap_err()
        .to_string()
        .contains("A portable Stand-in import cannot carry a protected OpenCode model"));

    assert_eq!(
        applied["roles"][1]["workspace"],
        json!({"projectKey": "local-worktree-repo", "executionMode": "git_worktree", "branch": null})
    );
    assert_eq!(applied["roles"][1]["modelOptions"], json!({}));

    let invalid_cases = [
        (json!("/raw/path"), "expected an object"),
        (
            json!({"executionMode": "current_workspace"}),
            "workspace.projectKey",
        ),
        (
            json!({"projectKey": " ", "executionMode": "current_workspace"}),
            "workspace.projectKey",
        ),
        (
            json!({"projectKey": "repo", "executionMode": "local_path"}),
            "workspace.executionMode",
        ),
        (
            json!({"projectKey": "repo", "executionMode": "git_worktree", "branch": 123}),
            "workspace.branch",
        ),
    ];
    for (bad_workspace, expected_fragment) in invalid_cases {
        let mut bad_role = applied.clone();
        bad_role["roles"][0]["workspace"] = bad_workspace.clone();
        let err = store
            .propose_stand_in_settings(7, "mac", None, "Invalid role workspace", bad_role)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("invalid Stand-in workspace") && err.contains(expected_fragment),
            "unexpected role error: {err}"
        );

        let mut bad_primary = applied.clone();
        bad_primary["primary"]["workspace"] = bad_workspace;
        let err = store
            .propose_stand_in_settings(7, "mac", None, "Invalid primary workspace", bad_primary)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("invalid Stand-in workspace") && err.contains(expected_fragment),
            "unexpected primary error: {err}"
        );
    }
}

#[test]
fn cross_device_proposals_strip_device_bound_fields_and_require_coordinated_transfer() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let mut initial = store.personal_stand_in(7, "mac").unwrap();
    let mut role = crate::task_runtime::personal_stand_in::empty_role("knowledge", "mac");
    role["name"] = json!("个人知识助理");
    role["enabled"] = json!(true);
    role["selfLearningEnabled"] = json!(true);
    role["model"] = json!({"runtime":"codex","provider":"openai","model_id":"gpt-5"});
    role["modelOptions"] = json!({"reasoning_effort":"medium"});
    role["workspace"] = json!({"projectKey":"local-proj","executionMode":"current_workspace"});
    role["taskPermissions"] =
        json!({"permissionMode":"workspace-write","commandApproval":"manual"});
    initial["roles"] = json!([role]);
    let previous = store.save_personal_stand_in(7, "mac", initial).unwrap();

    let mut moved = previous.clone();
    moved["roles"][0]["executionDeviceId"] = json!("cloud-1");
    let owner = json!({"id":"owner-move","revision":1,"taskId":"stand-in-chat-7-role-knowledge","userId":7,"deviceId":"mac","roleId":"knowledge","cancelled":false});
    let proposal = store
        .propose_stand_in_profile(
            7,
            "mac",
            Some("knowledge"),
            "Move to cloud",
            StandInProfileDraft::Edit(moved),
            Some(owner),
        )
        .unwrap();
    let proposed_role = &proposal["settings"]["roles"][0];
    assert_eq!(proposed_role["executionDeviceId"], "cloud-1");
    assert_eq!(proposed_role["selfLearningEnabled"], true);
    assert!(proposal["continuation"].is_null());
    for field in ["model", "modelOptions", "workspace", "taskPermissions"] {
        assert!(
            proposed_role.get(field).is_none(),
            "device-specific field {field} must be stripped when moving devices"
        );
    }

    let id = proposal["id"].as_str().unwrap();
    let direct_err = store
        .resolve_stand_in_proposal(7, "mac", id, true, None)
        .unwrap_err();
    assert!(direct_err.to_string().contains("Wework device transfer"));
    assert_eq!(store.personal_stand_in(7, "mac").unwrap(), previous);
    assert_eq!(
        store.stand_in_proposal(7, Some("knowledge")).unwrap()["status"],
        "pending"
    );

    let settled = store
        .resolve_stand_in_proposal_with_options(
            7,
            "mac",
            id,
            true,
            None,
            None,
            ProposalResolveOptions {
                skip_settings_save: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(settled, previous);
    assert!(store
        .stand_in_proposal(7, Some("knowledge"))
        .unwrap()
        .is_null());
    assert!(store
        .pending_stand_in_proposal_continuations("mac")
        .unwrap()
        .is_empty());
}

#[test]
fn primary_device_switch_proposal_is_restricted_to_primary_and_requires_transfer() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
    let previous = store.personal_stand_in(7, "mac").unwrap();

    let role_err = store
        .propose_stand_in_profile_with_target_device(
            7,
            "mac",
            Some("knowledge"),
            "Move primary",
            StandInProfileDraft::Edit(previous.clone()),
            None,
            Some("cloud-1"),
        )
        .unwrap_err();
    assert!(role_err
        .to_string()
        .contains("primary assistant's execution device"));

    let owner = json!({"id":"owner-primary-move","revision":1,"taskId":"stand-in-chat-7-primary","userId":7,"deviceId":"mac","roleId":null,"cancelled":false});
    let proposal = store
        .propose_stand_in_profile_with_target_device(
            7,
            "mac",
            None,
            "Move primary to cloud",
            StandInProfileDraft::Edit(previous.clone()),
            Some(owner),
            Some("cloud-1"),
        )
        .unwrap();
    assert_eq!(proposal["targetPrimaryDeviceId"], "cloud-1");
    assert!(proposal["continuation"].is_null());
    let id = proposal["id"].as_str().unwrap();
    assert!(store
        .resolve_stand_in_proposal(7, "mac", id, true, None)
        .is_err());
    let settled = store
        .resolve_stand_in_proposal_with_options(
            7,
            "mac",
            id,
            true,
            None,
            None,
            ProposalResolveOptions {
                skip_settings_save: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(settled, previous);
    assert!(store.stand_in_proposal(7, None).unwrap().is_null());
    assert!(store
        .pending_stand_in_proposal_continuations("mac")
        .unwrap()
        .is_empty());
}

#[test]
fn proposal_transfer_claim_and_recovery_persist_and_block_concurrent_replace_or_reject() {
    let root = tempfile::tempdir().unwrap();
    let db_path = root.path().join("tasks.sqlite");
    let store = LocalTaskStore::open(&db_path).unwrap();
    let previous = store.personal_stand_in(7, "mac").unwrap();

    let proposal = store
        .propose_stand_in_profile_with_target_device(
            7,
            "mac",
            None,
            "Move primary to cloud",
            StandInProfileDraft::Edit(previous.clone()),
            None,
            Some("cloud-1"),
        )
        .unwrap();
    let id = proposal["id"].as_str().unwrap().to_string();

    // Claim occupies the exact proposal and blocks concurrent replace, reject, and second claim.
    let claimed = store
        .claim_stand_in_proposal_transfer(7, "mac", &id, "lease-1")
        .unwrap();
    assert_eq!(claimed["transferLease"]["leaseId"], "lease-1");
    assert!(store
        .claim_stand_in_proposal_transfer(7, "mac", &id, "lease-2")
        .is_err());
    assert!(store
        .propose_stand_in_profile_with_target_device(
            7,
            "mac",
            None,
            "Replacement proposal Q",
            StandInProfileDraft::Edit(previous.clone()),
            None,
            Some("cloud-2"),
        )
        .is_err());
    assert!(store
        .resolve_stand_in_proposal(7, "mac", &id, false, None)
        .is_err());
    assert!(store
        .resolve_stand_in_proposal_with_options(
            7,
            "mac",
            &id,
            true,
            None,
            None,
            ProposalResolveOptions {
                skip_settings_save: true,
                lease_id: Some("lease-other".into()),
                ..Default::default()
            },
        )
        .is_err());

    // Checkpoint persists recovery state durably across store reopen, then release keeps recovery.
    let recovery = json!({
        "originalBefore": previous,
        "expectedDeviceVersions": { "mac": 5 },
        "movedRoles": {},
        "appliedPrimary": false,
        "appliedLocalRoleIds": [],
        "removedLocalRoleIds": [],
        "primaryBound": true
    });
    store
        .checkpoint_stand_in_proposal_transfer(7, &id, "lease-1", recovery.clone())
        .unwrap();
    store
        .release_stand_in_proposal_transfer(7, &id, "lease-1", None, false)
        .unwrap();
    drop(store);

    let reopened = LocalTaskStore::open(&db_path).unwrap();
    let reloaded = reopened.stand_in_proposal(7, None).unwrap();
    assert_eq!(reloaded["id"], id);
    assert_eq!(reloaded["baseSettings"], previous);
    assert_eq!(reloaded["transferRecovery"], recovery);
    assert!(reloaded.get("transferLease").is_none());
    // Plain rejection is blocked while partially applied changes exist, preserving recovery.
    assert!(reopened
        .resolve_stand_in_proposal(7, "mac", &id, false, None)
        .is_err());
    assert_eq!(
        reopened.stand_in_proposal(7, None).unwrap()["transferRecovery"],
        recovery
    );
    // Unrecovered partial transfer cannot be silently overwritten by a replacement proposal.
    assert!(reopened
        .propose_stand_in_profile_with_target_device(
            7,
            "mac",
            None,
            "Silent overwrite",
            StandInProfileDraft::Edit(previous.clone()),
            None,
            Some("cloud-2"),
        )
        .is_err());

    // Re-claiming with a new lease returns the persisted recovery state and settles cleanly.
    let reclaimed = reopened
        .claim_stand_in_proposal_transfer(7, "mac", &id, "lease-2")
        .unwrap();
    assert_eq!(reclaimed["transferRecovery"], recovery);
    reopened
        .resolve_stand_in_proposal_with_options(
            7,
            "mac",
            &id,
            true,
            None,
            None,
            ProposalResolveOptions {
                skip_settings_save: true,
                lease_id: Some("lease-2".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(reopened.stand_in_proposal(7, None).unwrap().is_null());

    // Explicit discardPartialTransfer dismisses a partially applied proposal while preserving
    // already applied changes, whereas a compensated-only recovery allows plain rejection.
    let partial = reopened
        .propose_stand_in_profile_with_target_device(
            7,
            "mac",
            None,
            "Partial move",
            StandInProfileDraft::Edit(previous.clone()),
            None,
            Some("cloud-1"),
        )
        .unwrap();
    let partial_id = partial["id"].as_str().unwrap().to_string();
    reopened
        .claim_stand_in_proposal_transfer(7, "mac", &partial_id, "lease-partial")
        .unwrap();
    reopened
            .checkpoint_stand_in_proposal_transfer(
                7,
                &partial_id,
                "lease-partial",
                json!({
                    "originalBefore": previous,
                    "expectedDeviceVersions": { "mac": 4 },
                    "movedRoles": { "knowledge": { "id": "knowledge", "executionDeviceId": "cloud-1" } },
                    "appliedPrimary": false,
                    "appliedLocalRoleIds": [],
                    "removedLocalRoleIds": [],
                    "primaryBound": false
                }),
            )
            .unwrap();
    reopened
        .release_stand_in_proposal_transfer(7, &partial_id, "lease-partial", None, false)
        .unwrap();
    assert!(reopened
        .resolve_stand_in_proposal(7, "mac", &partial_id, false, None)
        .is_err());
    reopened
        .resolve_stand_in_proposal_with_options(
            7,
            "mac",
            &partial_id,
            false,
            None,
            None,
            ProposalResolveOptions {
                discard_partial_transfer: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert!(reopened.stand_in_proposal(7, None).unwrap().is_null());

    let compensated = reopened
        .propose_stand_in_profile_with_target_device(
            7,
            "mac",
            None,
            "Compensated move",
            StandInProfileDraft::Edit(previous.clone()),
            None,
            Some("cloud-1"),
        )
        .unwrap();
    let compensated_id = compensated["id"].as_str().unwrap().to_string();
    reopened
        .claim_stand_in_proposal_transfer(7, "mac", &compensated_id, "lease-comp")
        .unwrap();
    reopened
        .checkpoint_stand_in_proposal_transfer(
            7,
            &compensated_id,
            "lease-comp",
            json!({
                "originalBefore": previous,
                "expectedDeviceVersions": { "mac": 5 },
                "movedRoles": {},
                "appliedPrimary": false,
                "appliedLocalRoleIds": [],
                "removedLocalRoleIds": [],
                "primaryBound": false
            }),
        )
        .unwrap();
    reopened
        .release_stand_in_proposal_transfer(7, &compensated_id, "lease-comp", None, false)
        .unwrap();
    // Plain rejection succeeds when no partial changes remain uncompensated.
    reopened
        .resolve_stand_in_proposal(7, "mac", &compensated_id, false, None)
        .unwrap();
    assert!(reopened.stand_in_proposal(7, None).unwrap().is_null());

    // Release with clear_recovery removes an in-flight checkpoint that never mutated any device.
    let clean = reopened
        .propose_stand_in_profile_with_target_device(
            7,
            "mac",
            None,
            "Clean pre-commit abort",
            StandInProfileDraft::Edit(previous.clone()),
            None,
            Some("cloud-1"),
        )
        .unwrap();
    let clean_id = clean["id"].as_str().unwrap().to_string();
    reopened
        .claim_stand_in_proposal_transfer(7, "mac", &clean_id, "lease-clean")
        .unwrap();
    reopened
            .checkpoint_stand_in_proposal_transfer(
                7,
                &clean_id,
                "lease-clean",
                json!({
                    "originalBefore": previous,
                    "expectedDeviceVersions": { "mac": 1 },
                    "movedRoles": {},
                    "appliedPrimary": false,
                    "appliedLocalRoleIds": [],
                    "removedLocalRoleIds": [],
                    "primaryBound": false,
                    "inFlight": { "kind": "bind_primary", "sourceDeviceId": "mac", "targetDeviceId": "cloud-1" }
                }),
            )
            .unwrap();
    reopened
        .release_stand_in_proposal_transfer(7, &clean_id, "lease-clean", None, true)
        .unwrap();
    assert!(reopened
        .stand_in_proposal(7, None)
        .unwrap()
        .get("transferRecovery")
        .is_none());
    reopened
        .resolve_stand_in_proposal(7, "mac", &clean_id, false, None)
        .unwrap();

    // A proposal replaced before claim fails claim immediately.
    let p = reopened
        .propose_stand_in_profile_with_target_device(
            7,
            "mac",
            None,
            "Proposal P",
            StandInProfileDraft::Edit(previous.clone()),
            None,
            Some("cloud-1"),
        )
        .unwrap();
    let _q = reopened
        .propose_stand_in_profile_with_target_device(
            7,
            "mac",
            None,
            "Proposal Q",
            StandInProfileDraft::Edit(previous),
            None,
            Some("cloud-2"),
        )
        .unwrap();
    assert!(reopened
        .claim_stand_in_proposal_transfer(7, "mac", p["id"].as_str().unwrap(), "lease-p")
        .is_err());
}
