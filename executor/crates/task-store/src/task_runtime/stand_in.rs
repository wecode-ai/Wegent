//! Project-addressed views over the personal stand-in; no project-owned settings.
use super::personal_stand_in::{
    empty_role, project_role, read_personal, role_project_matches, stand_in_identities,
    validate_role, write_personal,
};
use super::*;

impl LocalTaskStore {
    pub fn stand_in_settings(
        &self,
        project_id: &str,
        project_store: &str,
        user_id: i64,
        stand_in_id: &str,
    ) -> Result<Value, TaskRuntimeError> {
        let personal = self.personal_stand_in(user_id, "")?;
        let identities = stand_in_identities(&personal);
        let mut role = identities
            .iter()
            .find(|role| {
                (role["id"] == stand_in_id || role["legacyStandInId"] == stand_in_id)
                    && role["collaboration"]["projects"]
                        .as_array()
                        .is_some_and(|projects| {
                            projects.iter().any(|project| {
                                project["id"] == project_id && project["store"] == project_store
                            })
                        })
            })
            .or_else(|| identities.iter().find(|role| role["id"] == stand_in_id))
            .cloned()
            .unwrap_or_else(|| {
                empty_role(
                    stand_in_id,
                    personal["executionDeviceId"].as_str().unwrap_or_default(),
                )
            });
        if let Some(fields) = role.as_object_mut() {
            fields.remove("personalVersion");
            fields.remove("sharedPreferences");
            if stand_in_id == "@primary" {
                fields.insert("version".into(), personal["version"].clone());
            }
        }
        let mut config = project_role(&role, user_id, project_id, project_store);
        if !role_project_matches(&role, project_id, project_store) {
            config["tags"] = json!([]);
        }
        Ok(config)
    }

    /// Save a project-addressed view into its owning personal document without duplicate persistence.
    pub fn save_stand_in_settings(
        &self,
        project_id: &str,
        user_id: i64,
        mut value: Value,
    ) -> Result<Value, TaskRuntimeError> {
        let device = value["executionDeviceId"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let kind = value["projectStore"].as_str().unwrap_or("local").to_owned();
        let id = value["id"].as_str().unwrap_or("default").to_owned();
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if kind == "local" {
            get_item_from(&connection, project_id, "project")?
                .ok_or(TaskRuntimeError::ProjectNotFound)?;
        }
        let mut personal = read_personal(&connection, user_id, &device)?;
        if !personal["lifecycle"]["status"].is_null() {
            return Err(TaskRuntimeError::Invalid(
                "Bind the stopped stand-in before editing its configuration".into(),
            ));
        }
        let previous_personal = personal.clone();
        let roles = personal["roles"].as_array().unwrap();
        let index = roles
            .iter()
            .position(|role| role["id"] == id)
            .unwrap_or(roles.len());
        let before = roles.get(index);
        let version = before
            .and_then(|role| role["version"].as_i64())
            .unwrap_or(0);
        if value["version"].as_i64() != Some(version) {
            return Err(TaskRuntimeError::VersionConflict);
        }
        let mut source = before
            .map(|role| role["collaboration"].clone())
            .unwrap_or_else(|| empty_role(&id, &device)["collaboration"].clone());
        if before.is_none() || version == 0 {
            source["allProjects"] = json!(false);
        }
        source["enabled"] = json!(true);
        let tags = value.get("tags").cloned().unwrap_or_else(|| json!([]));
        let mut filters = source["projectTagFilters"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        filters.retain(|row| row["id"] != project_id || row["store"] != kind);
        let project_default = source["tagFilters"]
            .get("projects")
            .unwrap_or(&source["tags"]);
        if &tags != project_default {
            filters.push(json!({"id": project_id, "store": kind, "tags": tags}));
        }
        if filters.is_empty() {
            source.as_object_mut().unwrap().remove("projectTagFilters");
        } else {
            source["projectTagFilters"] = json!(filters);
        }
        let project = json!({"id":project_id,"store":kind});
        if !source["projects"].as_array().unwrap().contains(&project) {
            source["projects"]
                .as_array_mut()
                .unwrap()
                .push(project.clone());
        }
        source["excludedProjects"]
            .as_array_mut()
            .unwrap()
            .retain(|row| row != &project);
        value["id"] = json!(id);
        value["name"] = value.get("name").cloned().unwrap_or_else(|| json!(""));
        value["collaboration"] = source;
        // The cloud authorization is owned by the personal role settings.
        if let Some(binding) = before.and_then(|role| role.get("protectedOpenCodeModel")) {
            value["protectedOpenCodeModel"] = binding.clone();
        } else if let Some(fields) = value.as_object_mut() {
            fields.remove("protectedOpenCodeModel");
        }
        super::personal_stand_in::normalize_stand_in_identity(&mut value, true, false)?;
        super::personal_stand_in::stamp_stand_in_connections(
            &mut value,
            before.unwrap_or(&Value::Null),
        );
        validate_role(&value)?;
        value["version"] = json!(version + 1);
        value["userId"] = json!(user_id);
        value.as_object_mut().unwrap().remove("projectId");
        value.as_object_mut().unwrap().remove("projectStore");
        super::personal_stand_in::stamp_project_enabled(&mut value, before.unwrap_or(&Value::Null));
        if value.get("teamRef").is_none() {
            if let Some(reference) = before.and_then(|role| role.get("teamRef")) {
                value["teamRef"] = reference.clone();
            }
        }
        let roles = personal["roles"].as_array_mut().unwrap();
        if index == roles.len() {
            roles.push(value);
        } else {
            roles[index] = value;
        }
        personal["userId"] = json!(user_id);
        personal["version"] = json!(personal["version"].as_i64().unwrap_or(0) + 1);
        super::stand_in_processing::update_processing_configuration(
            &connection,
            user_id,
            &previous_personal,
            &personal,
        )?;
        let personal = write_personal(&connection, &personal)?;
        super::personal_team_project::refresh_changed_sources(
            &connection,
            &previous_personal,
            &personal,
        )?;
        super::stand_in_telemetry::configuration_changes(
            &connection,
            user_id,
            &previous_personal,
            &personal,
        );
        connection.commit()?;
        Ok(project_role(
            &personal["roles"][index],
            user_id,
            project_id,
            &kind,
        ))
    }
}

pub(super) fn validate_execution_settings(value: &Value) -> Result<(), TaskRuntimeError> {
    if let Some(workspace) = value.get("workspace").filter(|value| !value.is_null()) {
        if !workspace.is_object() {
            return Err(TaskRuntimeError::Invalid(
                "invalid Stand-in workspace: expected an object {projectKey, executionMode, branch?} or null"
                    .into(),
            ));
        }
        if !workspace["projectKey"]
            .as_str()
            .is_some_and(|value| !value.trim().is_empty())
        {
            return Err(TaskRuntimeError::Invalid(
                "invalid Stand-in workspace: workspace.projectKey must be a non-empty local project key"
                    .into(),
            ));
        }
        if !matches!(
            workspace["executionMode"].as_str(),
            Some("current_workspace" | "git_worktree")
        ) {
            return Err(TaskRuntimeError::Invalid(
                "invalid Stand-in workspace: workspace.executionMode must be \"current_workspace\" or \"git_worktree\""
                    .into(),
            ));
        }
        if workspace
            .get("branch")
            .is_some_and(|branch| !branch.is_null() && !branch.is_string())
        {
            return Err(TaskRuntimeError::Invalid(
                "invalid Stand-in workspace: workspace.branch must be a string or null".into(),
            ));
        }
    }
    if value
        .get("goalMode")
        .is_some_and(|goal| !goal.is_null() && !goal.is_boolean())
        || value.get("modelOptions").is_some_and(|options| {
            !options.is_null()
                && !options
                    .as_object()
                    .is_some_and(|options| options.values().all(Value::is_string))
        })
        || value
            .get("model")
            .is_some_and(|model| !model.is_null() && !valid_execution_model(model))
    {
        return Err(TaskRuntimeError::Invalid(
            "invalid Stand-in execution settings".into(),
        ));
    }
    Ok(())
}

fn valid_execution_model(model: &Value) -> bool {
    let Some(provider) = model["provider"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
    else {
        return false;
    };
    if !model["model_id"]
        .as_str()
        .is_some_and(|value| !value.trim().is_empty())
    {
        return false;
    }
    match model["runtime"].as_str() {
        Some("codex" | "claude_code") => true,
        Some("acp") => {
            provider.len() <= 64
                && provider
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                && (model["source"].is_null() || model["source"] == "native")
                && model["cloud_model"].is_null()
        }
        _ => false,
    }
}
