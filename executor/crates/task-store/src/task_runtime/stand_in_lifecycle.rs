//! Instance binding and whole-profile lifecycle transitions are durable and versioned.
use super::personal_stand_in::{
    ordered_boundary_position, personal_snapshot, read_personal, source_uses_ordered_boundary,
    stamp_project_enabled, stamp_stand_in_connections, write_personal,
};
use super::*;

const BINDING_KEY: &str = "stand-in-instance-binding";

fn read_binding(
    connection: &Connection,
    instance_device: Option<&str>,
) -> Result<(String, Option<LoopItem>), TaskRuntimeError> {
    let key = instance_device
        .map(|device| format!("{BINDING_KEY}:{device}"))
        .unwrap_or_else(|| BINDING_KEY.to_owned());
    let mut saved = get_item_from(connection, &key, "stand_in_binding")?;
    if let (None, Some(device)) = (&saved, instance_device) {
        // Development worktrees share this database but have separate desktop IDs.
        // A legacy local binding can only belong to the device it was bound to.
        saved = get_item_from(connection, BINDING_KEY, "stand_in_binding")?
            .filter(|item| item.metadata["target"]["deviceId"].as_str() == Some(device));
    }
    Ok((key, saved))
}

fn legacy_stopping_matches(binding: &Value, user: i64, device: &str) -> bool {
    binding["status"] == "stopping"
        && binding["target"]["userId"].as_i64() == Some(user)
        && binding["target"]["deviceId"].as_str() == Some(device)
}

/// Settings own the desired configuration. Only lifecycle operations control intake.
pub(super) fn preserve_lifecycle_on_save(
    previous: &Value,
    value: &mut Value,
    transfer_role_id: Option<&str>,
) -> Result<(), TaskRuntimeError> {
    if previous["lifecycle"]["status"].is_null() {
        value.as_object_mut().unwrap().remove("lifecycle");
        if let Some(primary) = value.get_mut("primary").and_then(Value::as_object_mut) {
            primary.remove("configuredEnabled");
        }
        for role in value["roles"].as_array_mut().unwrap() {
            role.as_object_mut().unwrap().remove("configuredEnabled");
        }
        return Ok(());
    }
    validate_inactive_portable_import(previous, value, transfer_role_id)?;
    let mut lifecycle = previous["lifecycle"].clone();
    if value["primary"].is_null() {
        value["primary"] = previous["primary"].clone();
    }
    if let Some(primary) = value["primary"].as_object_mut() {
        // Disabled flags in an inactive profile describe intake, so a settings
        // round trip must keep the enablement captured when stopping.
        lifecycle["primaryEnabled"] = json!(configured_enablement(
            primary,
            lifecycle["primaryEnabled"] == true,
        ));
        primary.insert("enabled".into(), json!(false));
    }
    let enabled = lifecycle["enabledRoles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<HashSet<_>>();
    let mut resume_roles = Vec::new();
    for role in value["roles"].as_array_mut().unwrap() {
        let previously_enabled = role["id"].as_str().is_some_and(|id| enabled.contains(id));
        if configured_enablement(role.as_object_mut().unwrap(), previously_enabled) {
            resume_roles.push(role["id"].clone());
        }
        role["enabled"] = json!(false);
    }
    lifecycle["enabledRoles"] = json!(resume_roles);
    value["lifecycle"] = lifecycle;
    Ok(())
}

fn configured_enablement(
    identity: &mut serde_json::Map<String, Value>,
    previously_enabled: bool,
) -> bool {
    identity
        .remove("configuredEnabled")
        .and_then(|value| value.as_bool())
        .unwrap_or_else(|| {
            previously_enabled || identity.get("enabled") == Some(&Value::Bool(true))
        })
}

fn validate_inactive_portable_import(
    previous: &Value,
    value: &Value,
    transfer_role_id: Option<&str>,
) -> Result<(), TaskRuntimeError> {
    fn index_roles(roles: &[Value]) -> HashMap<&str, &Value> {
        roles
            .iter()
            .filter_map(|role| Some((role["id"].as_str()?, role)))
            .collect()
    }

    let previous_roles = previous["roles"].as_array().map_or(&[][..], Vec::as_slice);
    let before = index_roles(previous_roles);
    let roles = value["roles"].as_array().unwrap();
    let imports_role = roles.iter().any(|role| {
        role["migrationSource"].is_string()
            && before
                .get(role["id"].as_str().unwrap())
                .is_none_or(|old_role| {
                    old_role["migrationSource"] != role["migrationSource"]
                        || old_role["executionDeviceId"] != role["executionDeviceId"]
                })
    });
    if !imports_role
        && transfer_role_id.is_none()
        && value.get("transferredTeamDefinition").is_none()
    {
        return Ok(());
    }
    let incoming = index_roles(roles);
    let unchanged = before
        .iter()
        .all(|(id, role)| incoming.get(id) == Some(role));
    let portable = incoming
        .iter()
        .filter(|(id, _)| !before.contains_key(*id))
        .all(|(_, role)| {
            role["enabled"] == false
                && role["configuredEnabled"] != true
                && role["migrationSource"]
                    .as_str()
                    .is_some_and(|source| !source.is_empty())
                && role["connections"].is_null()
                && role["workspace"].is_null()
                && role["collaboration"]["enabled"] == false
                && role["collaboration"]["allProjects"] == false
        });
    if previous["lifecycle"]["status"] != "stopped"
        || value["primary"] != previous["primary"]
        || before.len() != previous_roles.len()
        || !unchanged
        || !portable
    {
        return Err(TaskRuntimeError::Invalid("A stopped stand-in accepts only disabled portable imports without changing existing configuration".into()));
    }
    Ok(())
}

fn restore_intake(identity: &mut Value, enabled: bool) {
    identity["enabled"] = json!(enabled);
    if enabled {
        // The collector initializes a new boundary after the resume commits.
        for source in identity
            .get_mut("connections")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            if source_uses_ordered_boundary(source) {
                // Older profiles can retain the transfer marker after committing a boundary.
                let completed_transfer = source["pendingTakeover"] != true
                    && ordered_boundary_position(&source["boundary"]).is_some();
                let fields = source.as_object_mut().unwrap();
                fields.remove("boundary");
                if completed_transfer {
                    fields.remove("resumePending");
                }
            }
        }
    }
}

fn restore_stand_in_configuration(settings: &mut Value) {
    let lifecycle = settings
        .as_object_mut()
        .unwrap()
        .remove("lifecycle")
        .unwrap();
    restore_intake(
        &mut settings["primary"],
        lifecycle["primaryEnabled"] == true,
    );
    let enabled: HashSet<_> = lifecycle["enabledRoles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    for role in settings["roles"].as_array_mut().into_iter().flatten() {
        let enabled = role["id"].as_str().is_some_and(|id| enabled.contains(id));
        restore_intake(role, enabled);
    }
}

impl LocalTaskStore {
    pub fn remember_stand_in_stop_tasks(
        &self,
        user: i64,
        device: &str,
        tasks: &[String],
    ) -> Result<Value, TaskRuntimeError> {
        let mut guard = self.connection()?;
        let transaction = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut settings = read_personal(&transaction, user, device)?;
        if settings["lifecycle"]["status"] != "stopping" {
            return Ok(settings);
        }
        let mut pending = settings["lifecycle"]["tasks"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        for task in tasks {
            let task = json!(task);
            if !pending.contains(&task) {
                pending.push(task);
            }
        }
        settings["lifecycle"]["tasks"] = json!(pending);
        write_personal(&transaction, &settings)?;
        transaction.commit()?;
        Ok(settings)
    }

    pub fn stand_in_binding(
        &self,
        instance_device: Option<&str>,
        operation: &str,
        expected_version: i64,
        target: Value,
    ) -> Result<Value, TaskRuntimeError> {
        let mut guard = self.connection()?;
        let transaction = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (key, saved) = read_binding(&transaction, instance_device)?;
        if saved.as_ref().is_some_and(|item| item.id != key) {
            transaction.execute(
                "UPDATE loop_items SET id=?1 WHERE id=?2 AND resource_type='stand_in_binding'",
                params![key, BINDING_KEY],
            )?;
        }
        let mut binding = saved
            .map(|item| item.metadata)
            .unwrap_or_else(|| json!({"version":0,"status":"unbound","target":null}));
        if operation == "get" {
            transaction.commit()?;
            return Ok(binding);
        }
        if matches!(
            operation,
            "markStopping"
                | "clearStopping"
                | "markStoppingWithGeneration"
                | "clearStoppingIfGeneration"
        ) {
            let (Some(user_id), Some(device_id)) = (
                target["userId"].as_i64().filter(|id| *id >= 0),
                target["deviceId"].as_str().filter(|id| !id.is_empty()),
            ) else {
                return Err(TaskRuntimeError::Invalid("Invalid stand-in binding".into()));
            };
            let stop_key = format!("{user_id}:{device_id}");
            let mut stopping = binding["stoppingTargets"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            let generation = binding["stoppingTargetGenerations"][&stop_key]
                .as_i64()
                .unwrap_or(0);
            let legacy_stopping = legacy_stopping_matches(&binding, user_id, device_id);
            let pending =
                stopping.iter().any(|item| item.as_str() == Some(&stop_key)) || legacy_stopping;
            if matches!(operation, "markStopping" | "markStoppingWithGeneration") {
                if operation == "markStoppingWithGeneration" {
                    let next = binding["stoppingGeneration"]
                        .as_i64()
                        .unwrap_or(0)
                        .checked_add(1)
                        .ok_or_else(|| {
                            TaskRuntimeError::Invalid("Stop marker generation exhausted".into())
                        })?;
                    binding["stoppingGeneration"] = json!(next);
                    binding["stoppingTargetGenerations"][&stop_key] = json!(next);
                }
                if !stopping.iter().any(|item| item.as_str() == Some(&stop_key)) {
                    stopping.push(json!(stop_key));
                }
            } else {
                let expected = if operation == "clearStoppingIfGeneration" {
                    expected_version
                } else {
                    0
                };
                if !pending {
                    transaction.commit()?;
                    return Ok(binding);
                }
                if generation != expected {
                    return Err(TaskRuntimeError::VersionConflict);
                }
                stopping.retain(|item| item.as_str() != Some(&stop_key));
                if let Some(generations) = binding
                    .get_mut("stoppingTargetGenerations")
                    .and_then(Value::as_object_mut)
                {
                    generations.remove(&stop_key);
                }
                // Clearing a verified stop must retire the pre-upgrade stop state too.
                // Keep its target and advance the legacy CAS version only if changed.
                if legacy_stopping {
                    binding["status"] = json!("stopped");
                    binding["version"] = json!(binding["version"].as_i64().unwrap_or(0) + 1);
                }
            }
            if stopping.is_empty() {
                if let Some(object) = binding.as_object_mut() {
                    object.remove("stoppingTargets");
                }
            } else {
                binding["stoppingTargets"] = json!(stopping);
            }
            transaction.execute(
                "INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at) VALUES (?1,'stand_in_binding',?2,?3,?3) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,updated_at=excluded.updated_at",
                params![key, binding.to_string(), now()],
            )?;
            transaction.commit()?;
            return Ok(binding);
        }
        if binding["version"] != expected_version {
            return Err(TaskRuntimeError::VersionConflict);
        }
        match operation {
            "bind" | "prepareBind" | "prepareReplacement" => {
                let status = binding["status"].as_str();
                let allowed = match operation {
                    "prepareReplacement" => {
                        matches!(status, Some("active" | "stopping"))
                            && target["deviceId"] != binding["target"]["deviceId"]
                            && (binding["target"]["userId"] == 0
                                || target["userId"] == binding["target"]["userId"])
                    }
                    _ => matches!(status, Some("unbound" | "stopped")),
                };
                if !allowed {
                    return Err(TaskRuntimeError::Invalid(
                        "Stop the current stand-in before changing its binding".into(),
                    ));
                }
                if !target["userId"].as_i64().is_some_and(|id| id >= 0)
                    || !target["deviceId"].as_str().is_some_and(|id| !id.is_empty())
                {
                    return Err(TaskRuntimeError::Invalid("Invalid stand-in binding".into()));
                }
                binding["target"] = target;
                binding["status"] = if operation == "bind" {
                    json!("active")
                } else {
                    json!("activating")
                };
            }
            "completeActivation" if binding["status"] == "activating" => {
                binding["status"] = json!("active");
            }
            "cancelActivation"
                if binding["status"] == "activating"
                    && target["userId"] == binding["target"]["userId"]
                    && target["deviceId"] == binding["target"]["deviceId"] =>
            {
                binding["status"] = json!("unbound");
                binding["target"] = Value::Null;
            }
            "beginStop" if matches!(binding["status"].as_str(), Some("active" | "stopping")) => {
                binding["status"] = json!("stopping");
            }
            "completeStop" if binding["status"] == "stopping" => {
                binding["status"] = json!("stopped");
            }
            _ => {
                return Err(TaskRuntimeError::Invalid(
                    "Invalid binding transition".into(),
                ));
            }
        }
        binding["version"] = json!(expected_version + 1);
        transaction.execute(
            "INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at) VALUES (?1,'stand_in_binding',?2,?3,?3) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,updated_at=excluded.updated_at",
            params![key, binding.to_string(), now()],
        )?;
        transaction.commit()?;
        Ok(binding)
    }

    pub fn transition_personal_stand_in(
        &self,
        user: i64,
        device: &str,
        operation: &str,
    ) -> Result<Value, TaskRuntimeError> {
        self.transition_personal_stand_in_with_version(user, device, operation, None, None)
    }

    pub fn transition_personal_stand_in_with_version(
        &self,
        user: i64,
        device: &str,
        operation: &str,
        expected_version: Option<i64>,
        instance_device: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        let mut guard = self.connection()?;
        let transaction = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (previous, needs_persistence) = personal_snapshot(&transaction, user, device)?;
        if expected_version.is_some_and(|version| previous["version"] != version) {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if operation == "start" && expected_version.is_some() {
            let (_, saved) = read_binding(&transaction, instance_device)?;
            if let Some(item) = saved {
                let binding = item.metadata;
                let stop_key = format!("{user}:{device}");
                if legacy_stopping_matches(&binding, user, device)
                    || binding["stoppingTargets"]
                        .as_array()
                        .is_some_and(|targets| {
                            targets
                                .iter()
                                .any(|target| target.as_str() == Some(&stop_key))
                        })
                {
                    return Err(TaskRuntimeError::VersionConflict);
                }
            }
        }
        let mut settings = previous.clone();
        match operation {
            "stop" => {
                transaction.execute(
                    "DELETE FROM loop_items WHERE resource_type='stand_in_dispatch' AND json_extract(metadata,'$.userId')=?1",
                    [user],
                )?;
                if settings["lifecycle"]["status"].is_null() {
                    settings["lifecycle"] = json!({
                        "status":"stopping",
                        "primaryEnabled":settings["primary"]["enabled"] != false,
                        "enabledRoles":settings["roles"].as_array().into_iter().flatten()
                            .filter(|role| role["enabled"] == true).map(|role| role["id"].clone()).collect::<Vec<_>>()
                    });
                }
                if !settings["primary"].is_object() {
                    settings["primary"] = json!({"prompt":"","preferences":""});
                }
                settings["primary"]["enabled"] = json!(false);
                for role in settings["roles"].as_array_mut().into_iter().flatten() {
                    role["enabled"] = json!(false);
                }
            }
            "stopped" if settings["lifecycle"]["status"] == "stopping" => {
                settings["lifecycle"]["status"] = json!("stopped");
                settings["lifecycle"]
                    .as_object_mut()
                    .unwrap()
                    .remove("tasks");
            }
            "start" => {
                if settings["lifecycle"]["status"] == "stopping" {
                    return Err(TaskRuntimeError::Invalid(
                        "Stand-in cancellation is incomplete".into(),
                    ));
                }
                if settings["lifecycle"]["status"] == "stopped" {
                    restore_stand_in_configuration(&mut settings);
                }
            }
            _ => {
                return Err(TaskRuntimeError::Invalid(
                    "Invalid stand-in lifecycle transition".into(),
                ));
            }
        }
        if settings != previous {
            if operation == "start" {
                stamp_stand_in_connections(&mut settings["primary"], &previous["primary"]);
                stamp_project_enabled(&mut settings["primary"], &previous["primary"]);
                for role in settings["roles"].as_array_mut().into_iter().flatten() {
                    let before = previous["roles"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|before| before["id"] == role["id"])
                        .unwrap_or(&Value::Null);
                    stamp_stand_in_connections(role, before);
                    stamp_project_enabled(role, before);
                }
            }
            settings["version"] = json!(previous["version"].as_i64().unwrap_or(0) + 1);
            write_personal(&transaction, &settings)?;
            super::personal_team_project::refresh_changed_sources(
                &transaction,
                &previous,
                &settings,
            )?;
            super::stand_in_processing::update_processing_configuration(
                &transaction,
                user,
                &previous,
                &settings,
            )?;
        } else if needs_persistence {
            write_personal(&transaction, &settings)?;
        }
        transaction.commit()?;
        Ok(settings)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binding_requires_completed_stop_and_rejects_stale_transitions() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let first = json!({"userId":7,"deviceId":"mac"});
        let second = json!({"userId":7,"deviceId":"cloud"});
        store
            .stand_in_binding(None, "bind", 0, first.clone())
            .unwrap();
        assert!(store
            .stand_in_binding(None, "bind", 1, second.clone())
            .is_err());
        store
            .stand_in_binding(None, "beginStop", 1, Value::Null)
            .unwrap();
        assert!(store
            .stand_in_binding(None, "bind", 2, second.clone())
            .is_err());
        assert!(store
            .stand_in_binding(None, "completeStop", 1, Value::Null)
            .is_err());
        store
            .stand_in_binding(None, "completeStop", 2, Value::Null)
            .unwrap();
        let reopened = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let binding = reopened
            .stand_in_binding(None, "bind", 3, second.clone())
            .unwrap();
        assert_eq!(binding["target"], second);
        assert_eq!(binding["status"], "active");
    }

    #[test]
    fn explicit_unavailable_replacement_is_limited_to_the_same_account_and_another_device() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let old = json!({"userId":7,"deviceId":"offline"});
        let new = json!({"userId":7,"deviceId":"online"});
        store
            .stand_in_binding(None, "bind", 0, old.clone())
            .unwrap();
        assert!(store
            .stand_in_binding(None, "prepareReplacement", 1, old)
            .is_err());
        assert!(store
            .stand_in_binding(None, "prepareReplacement", 0, new.clone())
            .is_err());
        assert!(store
            .stand_in_binding(
                None,
                "prepareReplacement",
                1,
                json!({"userId":8,"deviceId":"online"})
            )
            .is_err());
        let binding = store
            .stand_in_binding(None, "prepareReplacement", 1, new.clone())
            .unwrap();
        assert_eq!(binding["target"], new);
        assert_eq!(binding["status"], "activating");
        let reopened = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        assert_eq!(
            reopened
                .stand_in_binding(None, "get", 0, Value::Null)
                .unwrap()["status"],
            "activating"
        );
        let ready = reopened
            .stand_in_binding(None, "completeActivation", 2, Value::Null)
            .unwrap();
        assert_eq!(ready["status"], "active");
    }

    #[test]
    fn binding_reads_preserve_legacy_metadata_without_migrating() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let target = json!({
            "userId":7,"deviceId":"mac",
            "backendUrl":"https://original.example/api","username":"previous-name"
        });
        let binding = store.stand_in_binding(None, "bind", 0, target).unwrap();
        assert_eq!(
            store.stand_in_binding(None, "get", 0, Value::Null).unwrap(),
            binding
        );
        assert!(store
            .stand_in_binding(None, "unsupported", 1, Value::Null)
            .is_err());
        let reopened = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        assert_eq!(
            reopened
                .stand_in_binding(None, "get", 0, Value::Null)
                .unwrap(),
            binding
        );
    }

    #[test]
    fn stopping_targets_persist_across_reopen_without_mutating_legacy_binding_version() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let cloud = json!({"userId":7,"deviceId":"cloud-1"});
        let other = json!({"userId":8,"deviceId":"cloud-2"});
        let marked = store
            .stand_in_binding(None, "markStopping", -1, cloud.clone())
            .unwrap();
        assert_eq!(marked["version"], 0);
        assert_eq!(marked["stoppingTargets"], json!(["7:cloud-1"]));
        store
            .stand_in_binding(None, "markStopping", -1, other.clone())
            .unwrap();
        let reopened = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        assert_eq!(
            reopened
                .stand_in_binding(None, "get", 0, Value::Null)
                .unwrap()["stoppingTargets"],
            json!(["7:cloud-1", "8:cloud-2"])
        );
        let cleared = reopened
            .stand_in_binding(None, "clearStopping", -1, cloud)
            .unwrap();
        assert_eq!(cleared["stoppingTargets"], json!(["8:cloud-2"]));
        let all_cleared = reopened
            .stand_in_binding(None, "clearStopping", -1, other)
            .unwrap();
        assert!(all_cleared.get("stoppingTargets").is_none());
    }

    #[test]
    fn stale_stop_clear_and_abandoned_activation_cannot_change_newer_state() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let target = json!({"userId":7,"deviceId":"cloud"});
        let key = "7:cloud";
        store
            .stand_in_binding(None, "markStopping", -1, target.clone())
            .unwrap();
        let first = store
            .stand_in_binding(None, "markStoppingWithGeneration", -1, target.clone())
            .unwrap();
        let first_generation = first["stoppingTargetGenerations"][key].as_i64().unwrap();
        let second = store
            .stand_in_binding(None, "markStoppingWithGeneration", -1, target.clone())
            .unwrap();
        let second_generation = second["stoppingTargetGenerations"][key].as_i64().unwrap();
        assert!(second_generation > first_generation);
        let reopened = LocalTaskStore::open(&path).unwrap();
        assert!(reopened
            .stand_in_binding(None, "clearStopping", -1, target.clone())
            .is_err());
        assert!(reopened
            .stand_in_binding(
                None,
                "clearStoppingIfGeneration",
                first_generation,
                target.clone()
            )
            .is_err());
        assert_eq!(
            reopened
                .stand_in_binding(None, "get", 0, Value::Null)
                .unwrap(),
            second
        );
        assert!(reopened
            .stand_in_binding(
                None,
                "clearStoppingIfGeneration",
                second_generation,
                target.clone()
            )
            .unwrap()
            .get("stoppingTargets")
            .is_none());
        let prepared = reopened
            .stand_in_binding(None, "prepareBind", 0, target.clone())
            .unwrap();
        assert_eq!(prepared["status"], "activating");
        let retired = reopened
            .stand_in_binding(None, "cancelActivation", 1, target.clone())
            .unwrap();
        assert_eq!(retired["status"], "unbound");
        assert!(retired["target"].is_null());
        let replacement = reopened
            .stand_in_binding(None, "prepareBind", 2, target.clone())
            .unwrap();
        assert!(reopened
            .stand_in_binding(None, "cancelActivation", 1, target)
            .is_err());
        assert_eq!(
            reopened
                .stand_in_binding(None, "get", 0, Value::Null)
                .unwrap(),
            replacement
        );
    }

    #[test]
    fn clearing_a_verified_stop_retires_only_matching_legacy_state() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let cloud = json!({"userId":7,"deviceId":"cloud-1"});
        let other = json!({"userId":7,"deviceId":"cloud-2"});
        let store = LocalTaskStore::open(&path).unwrap();
        store
            .stand_in_binding(None, "bind", 0, cloud.clone())
            .unwrap();
        store
            .stand_in_binding(None, "beginStop", 1, Value::Null)
            .unwrap();
        let unrelated = store
            .stand_in_binding(None, "clearStopping", -1, other)
            .unwrap();
        assert_eq!(unrelated["status"], "stopping");
        assert_eq!(unrelated["version"], 2);
        store
            .stand_in_binding(None, "clearStopping", -1, cloud.clone())
            .unwrap();
        let reopened = LocalTaskStore::open(&path).unwrap();
        let binding = reopened
            .stand_in_binding(None, "get", 0, Value::Null)
            .unwrap();
        assert_eq!(binding["status"], "stopped");
        assert_eq!(binding["target"], cloud);
        assert_eq!(binding["version"], 3);
        assert_eq!(
            reopened
                .stand_in_binding(None, "clearStopping", -1, cloud)
                .unwrap(),
            binding
        );
    }

    #[test]
    fn development_bindings_are_device_scoped_in_the_shared_store() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let old_target = json!({"userId":7,"deviceId":"old-dev"});
        let new_target = json!({"userId":7,"deviceId":"cloud"});
        store.stand_in_binding(None, "bind", 0, old_target).unwrap();
        let legacy = store
            .stand_in_binding(None, "beginStop", 1, Value::Null)
            .unwrap();

        let new = store
            .stand_in_binding(Some("new-dev"), "get", 0, Value::Null)
            .unwrap();
        assert_eq!(new["status"], "unbound");
        let new = store
            .stand_in_binding(Some("new-dev"), "bind", 0, new_target.clone())
            .unwrap();
        assert_eq!(new["target"]["deviceId"], "cloud");

        assert_eq!(
            store
                .stand_in_binding(Some("old-dev"), "get", 0, Value::Null)
                .unwrap(),
            legacy
        );
        let marked = store
            .stand_in_binding(Some("new-dev"), "markStopping", -1, new_target.clone())
            .unwrap();
        assert_eq!(marked["stoppingTargets"], json!(["7:cloud"]));
        let reopened = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        assert_eq!(
            reopened
                .stand_in_binding(Some("new-dev"), "get", 0, Value::Null)
                .unwrap(),
            marked
        );
        assert_eq!(
            reopened
                .stand_in_binding(Some("old-dev"), "get", 0, Value::Null)
                .unwrap(),
            legacy
        );
        assert_eq!(
            reopened
                .stand_in_binding(Some("new-dev"), "clearStopping", -1, new_target)
                .unwrap(),
            new
        );
        store
            .stand_in_binding(Some("old-dev"), "completeStop", 2, Value::Null)
            .unwrap();
        assert_eq!(
            store
                .stand_in_binding(Some("new-dev"), "get", 0, Value::Null)
                .unwrap(),
            new
        );
    }

    #[test]
    fn conditional_lifecycle_normalizes_only_after_version_matches() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        for (user, operation, version) in [(7, "stop", 8), (8, "start", 7)] {
            let legacy = json!({
                "userId":user, "executionDeviceId":"old-alias", "version":7,
                "roles":[], "primary":{"enabled":true,"prompt":"Keep my prompt","preferences":""},
                "processing":{"mode":"silent"}
            });
            // The current writer provisions Team references. Seed the historical on-disk
            // representation to exercise migration after the lifecycle version check.
            store.connection().unwrap().execute(
                "INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at) VALUES(?1,'personal_stand_in',?2,?3,?3)",
                params![crate::task_runtime::personal_stand_in::personal_key(user),legacy.to_string(),now()]
            ).unwrap();
            let read_saved = || {
                get_item_from(
                    &store.connection().unwrap(),
                    &crate::task_runtime::personal_stand_in::personal_key(user),
                    "personal_stand_in",
                )
                .unwrap()
                .unwrap()
                .metadata
            };
            assert!(matches!(
                store.transition_personal_stand_in_with_version(
                    user,
                    "mac",
                    operation,
                    Some(6),
                    None
                ),
                Err(TaskRuntimeError::VersionConflict)
            ));
            assert_eq!(read_saved(), legacy);
            let updated = store
                .transition_personal_stand_in_with_version(user, "mac", operation, Some(7), None)
                .unwrap();
            assert_eq!(read_saved(), updated);
            assert_eq!(updated["version"], version);
            assert_eq!(updated["executionDeviceId"], "mac");
            assert!(updated.get("processing").is_none());
            assert_eq!(updated["primary"]["prompt"], "Keep my prompt");
            assert_eq!(updated["primary"]["enabled"], operation == "start");
        }
    }

    #[test]
    fn conditional_start_respects_pending_stop_marker_in_binding_scope() {
        for instance_device in [None, Some("mac")] {
            let root = tempfile::tempdir().unwrap();
            let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
            store
                .transition_personal_stand_in(7, "mac", "stop")
                .unwrap();
            let stopped = store
                .transition_personal_stand_in(7, "mac", "stopped")
                .unwrap();
            let version = stopped["version"].as_i64();
            let target = json!({"userId":7,"deviceId":"mac"});
            let marked = store
                .stand_in_binding(
                    instance_device,
                    "markStoppingWithGeneration",
                    -1,
                    target.clone(),
                )
                .unwrap();
            assert!(matches!(
                store.transition_personal_stand_in_with_version(
                    7,
                    "mac",
                    "start",
                    version,
                    instance_device
                ),
                Err(TaskRuntimeError::VersionConflict)
            ));
            assert_eq!(store.read_personal_stand_in(7, "mac").unwrap(), stopped);
            let generation = marked["stoppingTargetGenerations"]["7:mac"]
                .as_i64()
                .unwrap();
            store
                .stand_in_binding(
                    instance_device,
                    "clearStoppingIfGeneration",
                    generation,
                    target.clone(),
                )
                .unwrap();
            for unrelated in [
                json!({"userId":8,"deviceId":"mac"}),
                json!({"userId":7,"deviceId":"cloud"}),
            ] {
                store
                    .stand_in_binding(instance_device, "markStoppingWithGeneration", -1, unrelated)
                    .unwrap();
            }
            let unrelated_scope = if instance_device.is_some() {
                None
            } else {
                Some("other-worktree")
            };
            store
                .stand_in_binding(unrelated_scope, "markStoppingWithGeneration", -1, target)
                .unwrap();
            let resumed = store
                .transition_personal_stand_in_with_version(
                    7,
                    "mac",
                    "start",
                    version,
                    instance_device,
                )
                .unwrap();
            assert!(resumed["lifecycle"].is_null());
            assert_eq!(resumed["primary"]["enabled"], true);
        }
    }

    #[test]
    fn conditional_start_respects_matching_legacy_stop_without_migrating_binding() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let target = json!({"userId":7,"deviceId":"mac"});
        store.stand_in_binding(None, "bind", 0, target).unwrap();
        let stopping = store
            .stand_in_binding(None, "beginStop", 1, Value::Null)
            .unwrap();
        let settings = store.read_personal_stand_in(7, "mac").unwrap();
        assert!(matches!(
            store.transition_personal_stand_in_with_version(
                7,
                "mac",
                "start",
                settings["version"].as_i64(),
                Some("mac")
            ),
            Err(TaskRuntimeError::VersionConflict)
        ));
        assert_eq!(
            store.stand_in_binding(None, "get", 0, Value::Null).unwrap(),
            stopping
        );
        assert_eq!(store.read_personal_stand_in(7, "mac").unwrap(), settings);
    }

    #[test]
    fn whole_profile_stop_preserves_configuration_and_blocks_early_restart() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
            "default", "mac"
        )]);
        settings["roles"][0]["enabled"] = json!(true);
        let saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
        let stopped = store
            .transition_personal_stand_in(7, "mac", "stop")
            .unwrap();
        assert_eq!(stopped["primary"]["enabled"], false);
        assert_eq!(stopped["roles"][0]["enabled"], false);
        assert!(store
            .transition_personal_stand_in(7, "mac", "start")
            .is_err());
        store
            .transition_personal_stand_in(7, "mac", "stopped")
            .unwrap();
        let resumed = store
            .transition_personal_stand_in(7, "mac", "start")
            .unwrap();
        let mut expected_roles = saved["roles"].clone();
        expected_roles[0]["enabledAfter"] = resumed["roles"][0]["enabledAfter"].clone();
        assert_eq!(resumed["roles"], expected_roles);
        assert_eq!(resumed["primary"]["enabled"], true);
        assert!(resumed["lifecycle"].is_null());
    }

    #[test]
    fn stopped_profile_deletion_preserves_lifecycle_and_restores_only_remaining_roles() {
        use crate::task_runtime::personal_stand_in::empty_role;

        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        let mut removed = empty_role("removed", "mac");
        removed["enabled"] = json!(true);
        let mut retained = empty_role("retained", "mac");
        retained["enabled"] = json!(true);
        settings["roles"] = json!([removed, retained]);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        store
            .transition_personal_stand_in(7, "mac", "stop")
            .unwrap();
        let stopped = store
            .transition_personal_stand_in(7, "mac", "stopped")
            .unwrap();
        let version = stopped["version"].as_i64().unwrap();
        assert!(matches!(
            store.delete_personal_stand_in_role(7, "mac", None, "removed", version - 1),
            Err(TaskRuntimeError::VersionConflict)
        ));
        let saved = store
            .delete_personal_stand_in_role(7, "mac", None, "removed", version)
            .unwrap();
        assert_eq!(saved["lifecycle"]["status"], "stopped");
        assert_eq!(saved["lifecycle"]["enabledRoles"], json!(["retained"]));
        assert_eq!(saved["primary"], stopped["primary"]);
        assert_eq!(saved["roles"].as_array().unwrap().len(), 1);
        assert_eq!(saved["roles"][0], stopped["roles"][1]);
        assert_eq!(saved["roles"][0]["enabled"], false);
        assert_eq!(store.read_personal_stand_in(7, "mac").unwrap(), saved);
        assert_eq!(
            store
                .delete_personal_stand_in_role(7, "mac", None, "removed", version + 1)
                .unwrap(),
            saved
        );
        let resumed = store
            .transition_personal_stand_in(7, "mac", "start")
            .unwrap();
        assert_eq!(resumed["roles"].as_array().unwrap().len(), 1);
        assert_eq!(resumed["roles"][0]["id"], "retained");
        assert_eq!(resumed["roles"][0]["enabled"], true);
    }

    #[test]
    fn portable_imports_on_stopped_targets_cannot_modify_existing_roles_or_grants() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
            "default", "mac"
        )]);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        store
            .transition_personal_stand_in(7, "mac", "stop")
            .unwrap();
        let stopped = store
            .transition_personal_stand_in(7, "mac", "stopped")
            .unwrap();
        let mut imported = stopped["roles"][0].clone();
        imported["id"] = json!("migrated-test");
        imported["name"] = json!("Imported responsibilities");
        imported["migrationSource"] = json!("source-device:primary");
        imported["collaboration"]["allProjects"] = json!(false);
        let mut draft = stopped.clone();
        draft["roles"].as_array_mut().unwrap().push(imported);
        draft["lifecycle"]["enabledRoles"] = json!(["migrated-test"]);
        let mut edit = draft.clone();
        edit["primary"]["prompt"] = json!("Overwrite existing responsibilities");
        assert!(store.save_personal_stand_in(7, "mac", edit).is_err());
        let mut enable = draft.clone();
        enable["roles"][1]["enabled"] = json!(true);
        assert!(store.save_personal_stand_in(7, "mac", enable).is_err());
        let mut granted = draft.clone();
        granted["roles"][1]["workspace"] = json!({"projectKey":"source-private-directory"});
        assert!(store.save_personal_stand_in(7, "mac", granted).is_err());
        let saved = store.save_personal_stand_in(7, "mac", draft).unwrap();
        assert_eq!(saved["lifecycle"], stopped["lifecycle"]);
        let resumed = store
            .transition_personal_stand_in(7, "mac", "start")
            .unwrap();
        assert_eq!(resumed["roles"][1]["enabled"], false);
        assert_eq!(resumed["roles"][1]["name"], "Imported responsibilities");
    }

    #[test]
    fn explicit_portable_transfer_cannot_edit_an_existing_stopped_role_without_a_team() {
        use crate::task_runtime::personal_stand_in::{empty_role, VerifiedPersonalSettings};

        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        let mut role = empty_role("imported", "mac");
        role["migrationSource"] = json!("other-device");
        settings["roles"] = json!([role]);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        store
            .transition_personal_stand_in(7, "mac", "stop")
            .unwrap();
        let stopped = store
            .transition_personal_stand_in(7, "mac", "stopped")
            .unwrap();

        let mut edit = stopped.clone();
        edit["roles"][0]["name"] = json!("Edited role");
        edit["roles"][0]["configuredEnabled"] = json!(true);
        assert!(store
            .validate_personal_settings_for_device_owner(
                7,
                "mac",
                edit.clone(),
                false,
                Some("imported")
            )
            .is_err());
        assert!(store
            .save_verified_personal_settings(
                7,
                "mac",
                None,
                edit.clone(),
                VerifiedPersonalSettings {
                    transfer_role_id: Some("imported"),
                    ..Default::default()
                }
            )
            .is_err());
        assert_eq!(store.read_personal_stand_in(7, "mac").unwrap(), stopped);

        let edited = store.save_personal_stand_in(7, "mac", edit).unwrap();
        assert_eq!(edited["roles"][0]["name"], "Edited role");
        assert_eq!(edited["lifecycle"]["enabledRoles"], json!(["imported"]));
    }

    #[test]
    fn settings_edits_persist_during_stop_without_releasing_the_stop() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"] = json!([crate::task_runtime::personal_stand_in::empty_role(
            "feed", "mac"
        )]);
        let active = store.save_personal_stand_in(7, "mac", settings).unwrap();
        store
            .transition_personal_stand_in(7, "mac", "stop")
            .unwrap();
        let stopping = store
            .remember_stand_in_stop_tasks(7, "mac", &["pending-task".into()])
            .unwrap();
        assert!(matches!(
            store.save_personal_stand_in(7, "mac", active),
            Err(TaskRuntimeError::VersionConflict)
        ));
        let mut edit = stopping.clone();
        edit["roles"][0]["name"] = json!("Feed assistant");
        edit["roles"][0]["enabled"] = json!(true);
        edit["roles"][0]["collaboration"]["enabled"] = json!(true);
        edit["roles"][0]["collaboration"]["allProjects"] = json!(false);
        edit["roles"][0]["collaboration"]["projects"] = json!([{"id":"feed","store":"cloud"}]);
        edit["lifecycle"] = Value::Null;
        let saved = store.save_personal_stand_in(7, "mac", edit).unwrap();
        assert_eq!(saved["lifecycle"]["status"], "stopping");
        assert_eq!(saved["lifecycle"]["tasks"], stopping["lifecycle"]["tasks"]);
        assert_eq!(saved["roles"][0]["enabled"], false);
        assert!(store
            .transition_personal_stand_in(7, "mac", "start")
            .is_err());

        let store = LocalTaskStore::open(&path).unwrap();
        let mut stopped = store
            .transition_personal_stand_in(7, "mac", "stopped")
            .unwrap();
        assert_eq!(stopped["roles"][0]["name"], "Feed assistant");
        stopped["roles"][0]["prompt"] = json!("Review incoming Feed requests");
        stopped["roles"][0]["connections"] = json!([{
            "providerId": crate::task_runtime::personal_stand_in::EMAIL_PROVIDER,
            "profile": "account", "kind": "inbox", "id": "INBOX", "name": "Mailbox",
            "boundary": {"partition": "mailbox", "sequence": 42},
            "policy": {"automatic": true, "askBeforeAct": true}
        }, {
            "providerId": "@wegent/dsh-connection-git/github",
            "profile": "account", "kind": "repository", "id": "42", "name": "owner/repo",
            "boundary": {"partition": "subscription", "sequence": 10},
            "pendingTakeover": true, "resumePending": true,
            "policy": {"automatic": true, "askBeforeAct": true}
        }]);
        let saved = store.save_personal_stand_in(7, "mac", stopped).unwrap();
        assert_eq!(saved["lifecycle"]["status"], "stopped");
        assert_eq!(saved["roles"][0]["enabled"], false);
        let resumed = store
            .transition_personal_stand_in(7, "mac", "start")
            .unwrap();
        assert!(resumed["roles"][0]["connections"][0]
            .get("boundary")
            .is_none());
        let webhook = &resumed["roles"][0]["connections"][1];
        assert!(webhook.get("boundary").is_none());
        assert_eq!(webhook["resumePending"], true);
        assert_eq!(webhook["pendingTakeover"], true);
        assert_eq!(resumed["roles"][0]["enabled"], true);
        assert_eq!(
            resumed["roles"][0]["prompt"],
            "Review incoming Feed requests"
        );
        assert_eq!(
            resumed["roles"][0]["collaboration"]["projects"][0]["id"],
            "feed"
        );
        let mut stopping = store
            .transition_personal_stand_in(7, "mac", "stop")
            .unwrap();
        stopping["roles"][0]["configuredEnabled"] = json!(false);
        let saved = store.save_personal_stand_in(7, "mac", stopping).unwrap();
        assert!(saved["roles"][0].get("configuredEnabled").is_none());
        store
            .transition_personal_stand_in(7, "mac", "stopped")
            .unwrap();
        let resumed = store
            .transition_personal_stand_in(7, "mac", "start")
            .unwrap();
        assert_eq!(resumed["roles"][0]["enabled"], false);
    }
}
