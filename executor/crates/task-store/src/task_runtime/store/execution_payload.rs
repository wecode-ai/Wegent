use super::*;

pub(super) fn cancel_active_executions(
    connection: &Connection,
    item_id: &str,
    priority: Option<&str>,
    note: &str,
    active_error: &str,
) -> Result<(), TaskRuntimeError> {
    let delivered: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM loop_item_executions
         WHERE loop_item_id = ?1
           AND status IN ('claimed', 'running', 'cancel_requested')
           AND start_requested_at IS NOT NULL)",
        params![item_id],
        |row| row.get(0),
    )?;
    if delivered {
        return Err(TaskRuntimeError::Invalid(active_error.to_owned()));
    }
    let now = now();
    let cancelled = {
        // Keep the outgoing assignment's last effective weight, even if the
        // same edit also changes the priority of its replacement.
        let mut statement = connection.prepare(
            "UPDATE loop_item_executions
             SET status = 'cancelled', completed_at = ?1,
                 priority_weight = CASE WHEN status = 'claimed' OR started_at IS NOT NULL
                                        THEN priority_weight ELSE ?4 END,
                 observed_state = 'cancelled', sync_state = 'in_sync', observed_at = ?1,
                 execution_note = ?2, termination_reason = 'cancelled_before_start',
                 version = version + 1, updated_at = ?1
             WHERE loop_item_id = ?3
               AND status IN ('pending_approval', 'queued', 'waiting_runtime', 'claimed')
               AND (status <> 'claimed' OR start_requested_at IS NULL)
             RETURNING id",
        )?;
        let rows = statement.query_map(
            params![
                now,
                note,
                item_id,
                priority_weight(priority.unwrap_or("none"))
            ],
            |row| row.get::<_, i64>(0),
        )?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    match cancelled.as_slice() {
        [] => Ok(()),
        [id] => update_agent_comment(connection, *id, "cancelled", note, &now),
        ids => {
            // Update the affected execution comments and reconcile the Issue badges once.
            let ids = serde_json::to_string(ids)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            let mut statement = connection.prepare(
                "UPDATE loop_item_comments
                 SET status = ?1, content = ?2, updated_at = ?3
                 WHERE task_id = ?4 AND deleted_at IS NULL AND json_valid(metadata)
                   AND json_extract(metadata, '$.execution_id') IN (SELECT value FROM json_each(?5))
                 RETURNING task_id, message_id",
            )?;
            let comments = statement.query(params!["cancelled", note, now, item_id, ids])?;
            update_comment_badges(connection, comments, note)
        }
    }
}

pub(super) fn update_agent_comment(
    connection: &Connection,
    execution_id: i64,
    status: &str,
    content: &str,
    updated_at: &str,
) -> Result<(), TaskRuntimeError> {
    // A plain cancellation of empty placeholders cannot add or remove a PR badge.
    // Only inspect prior content when the caller holds the write transaction.
    let reconcile_badges = status != "cancelled"
        || content.contains("://")
        || connection.is_autocommit()
        || connection
            .prepare_cached(
                "SELECT EXISTS (
                    SELECT 1 FROM loop_item_comments
                    WHERE task_id = (SELECT loop_item_id FROM loop_item_executions WHERE id = ?1)
                      AND deleted_at IS NULL AND json_valid(metadata)
                      AND json_extract(metadata, '$.execution_id') = ?1
                      AND (status <> 'pending' OR content <> '')
                )",
            )?
            .query_row([execution_id], |row| row.get::<_, bool>(0))?;
    let mut statement = connection.prepare_cached(
        "UPDATE loop_item_comments
         SET status = ?1, content = ?2, updated_at = ?3
         WHERE task_id = (SELECT loop_item_id FROM loop_item_executions WHERE id = ?4)
           AND deleted_at IS NULL AND json_valid(metadata)
           AND json_extract(metadata, '$.execution_id') = ?4
         RETURNING task_id, message_id",
    )?;
    let mut comments = statement.query(params![status, content, updated_at, execution_id])?;
    if reconcile_badges {
        return update_comment_badges(connection, comments, content);
    }
    while comments.next()?.is_some() {}
    Ok(())
}

fn update_comment_badges(
    connection: &Connection,
    mut comments: rusqlite::Rows<'_>,
    content: &str,
) -> Result<(), TaskRuntimeError> {
    // Both UPDATE statements restrict the returned rows to a single Issue.
    let Some(first) = comments.next()? else {
        return Ok(());
    };
    let task_id: String = first.get(0)?;
    let mut keys = vec![format!("comment:{}", first.get::<_, String>(1)?)];
    while let Some(comment) = comments.next()? {
        keys.push(format!("comment:{}", comment.get::<_, String>(1)?));
    }
    issue_badges::update_stored_sources(
        connection,
        &task_id,
        keys.iter().map(String::as_str),
        content,
    )
}

/// The saved single-Bot topology is distinct from the native single-agent policy.
fn agent_team_mode(mode: &Value) -> Value {
    if mode == "single" {
        json!("solo")
    } else {
        mode.clone()
    }
}

pub(super) fn local_execution_runtime_payload(execution: &LocalExecution) -> Value {
    runtime_payload_with_team(execution, None)
}

pub(super) fn runtime_payload_with_team(execution: &LocalExecution, team: Option<&Value>) -> Value {
    let mut stored = execution
        .execution_payload
        .as_ref()
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    // The local queue snapshots Team topology alongside its Bot list. Native
    // policy supplied in runtimePayload takes precedence when it is present.
    if stored.contains_key("teamRef") && stored.get("bot").is_some_and(Value::is_array) {
        if let Some(mode) = stored.get_mut("collaboration_model") {
            *mode = agent_team_mode(mode);
        }
    }
    let mut payload = stored
        .get("runtimePayload")
        .or_else(|| stored.get("runtime_payload"))
        .or_else(|| stored.get("managerRuntimeRequest"))
        .or_else(|| stored.get("manager_runtime_request"))
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| Value::Object(stored.clone()));
    let runtime_task_id = execution.runtime_task_id.clone().unwrap_or_default();
    let message = stored
        .get("message")
        .or_else(|| stored.get("text"))
        .or_else(|| payload.get("message"))
        .or_else(|| payload.get("content"))
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(&execution.task_title)
        .to_owned();
    let title = stored
        .get("workflow_task_title")
        .or_else(|| payload.get("title"))
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(&execution.task_title)
        .to_owned();
    let dispatch_id = stored.get("dispatch_id").cloned();
    let dispatch_role = stored.get("dispatch_role").cloned();
    let mut origin = json!({
        "type": if dispatch_id.is_some() { "issue_dispatch" } else { "project_automation" },
        "projectStore": "local",
        "executionId": execution.id,
        "cloudProjectId": execution.cloud_project_id,
        "loopItemId": execution.loop_item_id,
        "workflowNodeId": stored.get("workflow_node_id"),
        "dispatchId": dispatch_id,
        "dispatchRole": dispatch_role,
        "managerAgentId": if stored.get("dispatch_role").and_then(Value::as_str) == Some("manager") {
            Some(execution.agent_id.as_str())
        } else {
            None
        },
        "run_id": stored.get("automation_run_id"),
    });
    if dispatch_id.is_some()
        && stored
            .get("collaboration_group")
            .is_some_and(Value::is_object)
    {
        origin["dispatch_kind"] = json!("collaboration_group");
    }
    if let Some(context) = stored.get("project_coordination") {
        origin["project_coordination"] = context.clone();
        origin["userId"] = json!(execution.assigner_user_id);
    }

    let payload_object = payload
        .as_object_mut()
        .expect("materialized Runtime payload must be an object");
    for (key, value) in &stored {
        if ![
            "runtimePayload",
            "runtime_payload",
            "managerRuntimeRequest",
            "manager_runtime_request",
        ]
        .contains(&key.as_str())
        {
            payload_object
                .entry(key.clone())
                .or_insert_with(|| value.clone());
        }
    }
    apply_execution_agent_profile(payload_object, execution);
    for key in ["runnerPolicy", "runnerSelection"] {
        if let Some(value) = stored.get(key) {
            payload_object.insert(key.into(), value.clone());
        }
    }
    if let Some(project_instructions) = stored.get("projectInstructions").cloned() {
        payload_object.insert("projectInstructions".to_owned(), project_instructions);
    }
    payload_object.insert("taskId".to_owned(), json!(runtime_task_id));
    payload_object.insert("title".to_owned(), json!(title));
    payload_object.insert("message".to_owned(), json!(message));
    payload_object.insert(
        "cloudProjectId".to_owned(),
        json!(execution.cloud_project_id),
    );
    if let Some(project_id) = execution.agent_local_project_id {
        payload_object.insert("projectId".to_owned(), json!(project_id));
        payload_object.insert("standaloneChatWorkspace".to_owned(), json!(false));
    } else {
        payload_object.insert("standaloneChatWorkspace".to_owned(), json!(true));
    }
    payload_object.insert("origin".to_owned(), origin.clone());

    let member_profiles = stored
        .get("memberRuntimeProfiles")
        .or_else(|| stored.get("member_runtime_profiles"))
        .filter(|value| value.is_array())
        .cloned();
    if dispatch_role.as_ref().is_some_and(|role| role == "manager") || member_profiles.is_some() {
        let runtime_handle = payload_object
            .entry("runtimeHandle")
            .or_insert_with(|| json!({}));
        if !runtime_handle.is_object() {
            *runtime_handle = json!({});
        }
        let runtime_handle = runtime_handle
            .as_object_mut()
            .expect("Runtime handle was normalized");
        if let Some(profiles) = member_profiles {
            runtime_handle.insert("collaborationMemberRuntimeProfiles".into(), profiles);
        }
        if let Some(manager_context) = stored.get("collaboration_manager_context").cloned() {
            runtime_handle.insert("collaborationManagerContext".to_owned(), manager_context);
        }
        if let Some(dispatch_id) = stored.get("dispatch_id").cloned() {
            runtime_handle.insert("collaborationDispatchTaskId".to_owned(), dispatch_id);
        }
    }

    let execution_request_key = if payload_object.contains_key("executionRequest") {
        "executionRequest"
    } else {
        "execution_request"
    };
    if let Some(team) = team {
        // Keep project routing, model, grants, and the manager/member dispatch instructions.
        let prompt = crate::task_runtime::runner_routing::lead_instructions(
            team["system_prompt"].as_str().unwrap_or_default(),
            team["collaboration_model"].as_str(),
            &team["bot"],
        );
        let instructions = match dispatch_role.as_ref().and_then(Value::as_str) {
            Some("manager") => collaboration::manager_system_prompt(&prompt),
            Some("member") => crate::task_runtime::collaboration_member_system_prompt(&prompt),
            _ => prompt,
        };
        let projection = [
            ("teamRef", "team_ref", json!(execution.agent_id)),
            ("bot", "bot", team["bot"].clone()),
            (
                "collaboration_model",
                "collaboration_model",
                agent_team_mode(&team["collaboration_model"]),
            ),
            ("projectInstructions", "system_prompt", json!(instructions)),
        ];
        for (field, request_field, value) in projection {
            if let Some(request) = payload_object
                .get_mut(execution_request_key)
                .and_then(Value::as_object_mut)
            {
                request.insert(request_field.into(), value.clone());
            }
            payload_object.insert(field.into(), value);
        }
    }
    if let Some(request) = payload_object
        .get_mut(execution_request_key)
        .and_then(Value::as_object_mut)
    {
        if origin["dispatch_kind"] == "collaboration_group" {
            request.insert("origin".into(), origin.clone());
        }
        request.insert("task_id".to_owned(), json!(runtime_task_id));
        request.insert(
            "subtask_id".to_owned(),
            json!(format!("local-execution-{}", execution.id)),
        );
        request.insert("task_title".to_owned(), json!(title));
        request.insert(
            "subtask_title".to_owned(),
            json!(format!("{title} - Assistant")),
        );
        request.insert("prompt".to_owned(), json!(message));
        if let Some(instructions) = stored.get("projectInstructions").filter(|_| {
            team.is_none() && stored.get("dispatch_role").and_then(Value::as_str) == Some("manager")
        }) {
            request.insert("system_prompt".to_owned(), instructions.clone());
        }
        // The command journal scopes replays to the submitter. Project capabilities and
        // receipts remain scoped to the virtual Agent on this execution's claim.
        let project_command = stored.contains_key("project_coordination")
            || origin["dispatch_kind"] == "collaboration_group";
        if project_command {
            request.insert("user_id".to_owned(), json!(execution.assigner_user_id));
        }
        request.insert(
            "new_session".to_owned(),
            json!(stored.get("continueTaskId").is_none()),
        );
        request.insert(
            "device_id".to_owned(),
            json!(execution
                .runtime_device_id
                .as_deref()
                .unwrap_or("local-device")),
        );
        let extra = request.entry("extra").or_insert_with(|| json!({}));
        if !extra.is_object() {
            *extra = json!({});
        }
        let extra = extra
            .as_object_mut()
            .expect("Execution extra was normalized");
        extra.insert("origin".to_owned(), origin);
        if project_command {
            extra.insert("user_id".to_owned(), json!(execution.assigner_user_id));
        }
        extra.insert(
            "cloudProjectId".to_owned(),
            json!(execution.cloud_project_id),
        );
        extra.insert("execution_target_type".to_owned(), json!("local"));
    }
    payload
}

pub(super) fn apply_execution_agent_profile(
    payload: &mut serde_json::Map<String, Value>,
    execution: &LocalExecution,
) {
    payload
        .entry("bot")
        .or_insert_with(|| execution.agent_bots.clone());
    payload
        .entry("teamRef")
        .or_insert_with(|| json!(execution.agent_id));
    payload
        .entry("collaboration_model")
        .or_insert_with(|| agent_team_mode(&execution.agent_collaboration_model));
    payload
        .entry("runtime")
        .or_insert_with(|| json!(execution.agent_runtime));
    payload
        .entry("projectInstructions")
        .or_insert_with(|| json!(execution.agent_system_prompt));
    if let Some(model) = execution.agent_model.as_deref() {
        payload.entry("modelId").or_insert_with(|| json!(model));
    }
    payload
        .entry("additionalSkills")
        .or_insert_with(|| json!(execution.agent_additional_skills));
    payload
        .entry("projectPlugins")
        .or_insert_with(|| json!(execution.agent_plugins));
}
