use super::*;

pub(super) fn local_user_id(value: &str) -> Option<i64> {
    value.parse().ok().filter(|user_id| *user_id >= 0)
}

pub(super) enum GroupLeader<'a> {
    Human(i64),
    Agent(&'a str),
}

pub(super) fn group_leader(group: &Value) -> Result<GroupLeader<'_>, TaskRuntimeError> {
    let leader = group.get("leader").ok_or_else(|| {
        TaskRuntimeError::Invalid("Collaboration team leader is missing".to_owned())
    })?;
    let leader_kind = leader.get("kind").and_then(Value::as_str).ok_or_else(|| {
        TaskRuntimeError::Invalid("Collaboration team leader kind is missing".to_owned())
    })?;
    let leader_id = leader
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| {
            TaskRuntimeError::Invalid("Collaboration team leader is missing".to_owned())
        })?;
    match leader_kind {
        // Coordination and receipts address the leader by the exact decimal
        // string. Aliases such as "00" and "+0" cannot receive that work.
        "human" => local_user_id(leader_id)
            .filter(|id| id.to_string() == leader_id)
            .map(GroupLeader::Human)
            .ok_or_else(|| TaskRuntimeError::Invalid("Invalid human leader identity".into())),
        "agent" => Ok(GroupLeader::Agent(leader_id)),
        _ => Err(TaskRuntimeError::Invalid(
            "Collaboration team leader kind is invalid".to_owned(),
        )),
    }
}

pub(super) fn insert_human_coordination(
    connection: &Connection,
    issue: &str,
    dispatch: &str,
    actor: i64,
    state: &Value,
) -> Result<(), TaskRuntimeError> {
    connection.execute(
        "INSERT INTO loop_items(id,loop_item_id,resource_type,created_at,updated_at,metadata,assignee_user_id)
         VALUES (?1,?2,'issue_coordination',?4,?4,?3,?5)",
        params![dispatch, issue, state.to_string(), now(), actor],
    )?;
    connection.execute(
        "UPDATE loop_items SET metadata=json_set(metadata,'$.human_coordination_dispatch',?1) WHERE id=?2",
        params![dispatch, issue],
    )?;
    Ok(())
}

pub(super) fn dispatch_collaboration_group_assignment(
    connection: &Connection,
    input: CollaborationGroupExecutionInput<'_>,
) -> Result<Option<i64>, TaskRuntimeError> {
    let leader = group_leader(input.group)?;
    let project = input.project;
    let leader_id = match leader {
        GroupLeader::Agent(id) => id,
        GroupLeader::Human(actor) => {
            let dispatch = Uuid::new_v4().to_string();
            let payload = json!({
                "dispatch_id": dispatch,
                "collaboration_group": input.group,
                "runnerSelection": input.payload.get("runnerSelection"),
                "project_workspace_roots": project.metadata.get("workspace_roots"),
            });
            insert_human_coordination(
                connection,
                input.item_id,
                &dispatch,
                actor,
                &json!({"payload":payload,"round":1}),
            )?;
            return Ok(None);
        }
    };
    let leader_agent = collaboration_agent(connection, &project.id, leader_id)?;
    let mut execution_payload = input.payload.as_object().cloned().unwrap_or_default();
    let manager_context = collaboration_manager_message(
        input.group,
        project
            .metadata
            .get("workflow_definition")
            .unwrap_or(&Value::Null),
        input.issue_title,
        input.issue_description,
        input.issue_status,
        input.prompt,
    );
    execution_payload.insert("message".to_owned(), Value::String(manager_context.clone()));
    execution_payload.insert(
        "collaboration_manager_context".to_owned(),
        Value::String(manager_context),
    );
    execution_payload.insert(
        "projectInstructions".to_owned(),
        json!(manager_system_prompt(
            leader_agent.metadata["system_prompt"]
                .as_str()
                .unwrap_or_default()
        )),
    );
    execution_payload.insert("dispatch_id".to_owned(), json!(Uuid::new_v4().to_string()));
    execution_payload.insert("dispatch_role".to_owned(), json!("manager"));
    execution_payload.insert("collaboration_group".to_owned(), input.group.clone());
    if let Some(workspace_roots) = project
        .metadata
        .get("workspace_roots")
        .filter(|roots| roots.is_array())
    {
        execution_payload.insert(
            "project_workspace_roots".to_owned(),
            workspace_roots.clone(),
        );
    }
    create_local_execution(
        connection,
        input.item_id,
        &project.id,
        &leader_agent.id,
        &leader_agent,
        input.priority,
        Value::Object(execution_payload),
    )
    .map(Some)
}

pub(super) fn manager_system_prompt(prompt: &str) -> String {
    [prompt, COLLABORATION_MANAGER_SYSTEM_INSTRUCTIONS]
        .into_iter()
        .filter(|s| !s.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub(super) fn has_active_project_team_binding(
    connection: &Connection,
    project: &str,
    agent: &str,
) -> Result<bool, TaskRuntimeError> {
    Ok(connection.query_row("SELECT EXISTS(SELECT 1 FROM loop_items WHERE resource_type='project_team_binding' AND id='project-team:' || json_array(?1,?2) AND status='active')", params![project, agent], |row| row.get(0))?)
}

pub(super) fn has_project_team_binding(
    connection: &Connection,
    project: &str,
    agent: &str,
) -> Result<bool, TaskRuntimeError> {
    Ok(connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM loop_items WHERE resource_type='project_team_binding' AND id='project-team:' || json_array(?1,?2))",
        params![project, agent],
        |row| row.get(0),
    )?)
}

pub(super) fn collaboration_group(
    project: &LoopItem,
    group_id: &str,
) -> Result<Value, TaskRuntimeError> {
    let group = project
        .metadata
        .get("collaboration_groups")
        .and_then(Value::as_array)
        .and_then(|groups| {
            groups
                .iter()
                .find(|group| group.get("id").and_then(Value::as_str) == Some(group_id))
        })
        .ok_or_else(|| TaskRuntimeError::Invalid("Team is not in this project".to_owned()))?;
    if group["binding_required"] == true {
        return Err(TaskRuntimeError::Invalid(
            "Source team requires new project bindings".into(),
        ));
    }
    Ok(group.clone())
}

pub(super) fn record_agent_assignment(metadata: &mut Value, by_user_id: i64, agent: &LoopItem) {
    let name = super::record_rows::chat_agent_display_name(&agent.metadata)
        .or(agent.title.as_deref())
        .or(agent.name.as_deref());
    record_assignment_change(metadata, by_user_id, Some("agent"), Some(&agent.id), name);
}

pub(super) fn record_assignment_change(
    metadata: &mut Value,
    by_user_id: i64,
    to_type: Option<&str>,
    to_id: Option<&str>,
    to_name: Option<&str>,
) {
    push_assignment_history(metadata, by_user_id, to_type, to_id, to_name, false);
}

pub(super) fn record_assignment_redelivery(metadata: &mut Value, by_user_id: i64, to_id: &str) {
    push_assignment_history(metadata, by_user_id, Some("user"), Some(to_id), None, true);
}

fn push_assignment_history(
    metadata: &mut Value,
    by_user_id: i64,
    to_type: Option<&str>,
    to_id: Option<&str>,
    to_name: Option<&str>,
    redeliver: bool,
) {
    let history = metadata
        .as_object_mut()
        .expect("task metadata must be an object")
        .entry("assignment_history")
        .or_insert_with(|| json!([]));
    if !history.is_array() {
        *history = json!([]);
    }
    let entries = history
        .as_array_mut()
        .expect("assignment history must be an array");
    let mut entry = json!({
        "by_user_id": by_user_id,
        "receipt_tracking": true,
        "to_type": to_type,
        "to_id": to_id,
        "to_name": to_name,
        "action": if to_id.is_none() {
            "unassign"
        } else if entries.is_empty() && !redeliver {
            "assign"
        } else {
            "reassign"
        },
        "at": now(),
    });
    if redeliver {
        entry["redeliver"] = json!(true);
    }
    entries.push(entry);
}

pub(super) fn collaboration_agent(
    connection: &Connection,
    project_id: &str,
    agent_id: &str,
) -> Result<LoopItem, TaskRuntimeError> {
    // Keep direct dispatch on the primary key. Looking up a legacy Team ID
    // in the same predicate forces a scan and sort of every project agent.
    let mut agent = get_item_from(connection, agent_id, "chat_agent")?.filter(|agent| {
        matches!(agent.cloud_project_id.as_deref(), Some(id)
            if id == project_id || id == DEFAULT_WORK_ITEM_PROJECT_ID)
    });
    if agent.is_none() && agent_id.parse::<u64>().is_ok() {
        // Historic manual assignments may use an unbound workspace agent.
        // Prefer a project member, as required by automatic assignments.
        let alias = connection
            .query_row(
                "SELECT a.id FROM loop_items a
              WHERE a.resource_type='chat_agent' AND a.deleted_at IS NULL AND a.status='active'
                AND a.cloud_project_id IN (?1,?2)
                AND CAST(json_extract(a.metadata,'$.wegent_team_id') AS TEXT)=?3
              ORDER BY (a.cloud_project_id=?1 OR EXISTS (
                  SELECT 1 FROM loop_items b WHERE b.id='project-team:' || json_array(?1,a.id)
                    AND b.resource_type='project_team_binding' AND b.status='active'
                    AND b.deleted_at IS NULL)) DESC
              LIMIT 1",
                params![project_id, DEFAULT_WORK_ITEM_PROJECT_ID, agent_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if let Some(id) = alias {
            agent = get_item_from(connection, &id, "chat_agent")?;
        }
    }
    let agent = agent.ok_or_else(|| {
        TaskRuntimeError::Invalid("Collaboration team robot is not active".to_owned())
    })?;
    if has_project_team_binding(connection, project_id, &agent.id)?
        && !has_active_project_team_binding(connection, project_id, &agent.id)?
    {
        return Err(TaskRuntimeError::Invalid(
            "Project Team binding is archived".into(),
        ));
    }
    let agent_project_id = agent.cloud_project_id.as_deref();
    if !matches!(
        agent_project_id,
        Some(candidate) if candidate == project_id || candidate == DEFAULT_WORK_ITEM_PROJECT_ID
    ) || agent.status.as_deref() == Some("archived")
    {
        return Err(TaskRuntimeError::Invalid(
            "Collaboration team robot is not active in this project".to_owned(),
        ));
    }
    Ok(agent)
}

pub(super) fn collaboration_manager_message(
    group: &Value,
    project_workflow: &Value,
    issue_title: &str,
    issue_description: &str,
    issue_status: Option<&str>,
    prompt: Option<&str>,
) -> String {
    let group_name = group
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("协作小组");
    let collaboration_context = json!({
        "group": {
            "id": group.get("id").cloned().unwrap_or(Value::Null),
            "name": group.get("name").cloned().unwrap_or(Value::Null),
            "description": group.get("description").cloned().unwrap_or(Value::Null),
            "coordination_mode": group
                .get("coordination_mode")
                .cloned()
                .unwrap_or_else(|| json!("manager")),
        },
        "group_instructions": group
            .get("instructions")
            .cloned()
            .unwrap_or(Value::Null),
        "leader": group.get("leader").cloned().unwrap_or(Value::Null),
        "members": group
            .get("members")
            .cloned()
            .unwrap_or_else(|| json!([])),
        "group_stages": group
            .get("stages")
            .cloned()
            .unwrap_or_else(|| json!([])),
        "project_workflow": project_workflow,
    });
    let context = format!(
        "Issue 标题：{issue_title}\nIssue 状态：{}\nIssue 描述：{}\n\n“{group_name}”的项目协作规则、成员与流程：{}",
        issue_status.unwrap_or("inbox"),
        if issue_description.trim().is_empty() {
            "无"
        } else {
            issue_description
        },
        serde_json::to_string_pretty(&collaboration_context)
            .unwrap_or_else(|_| "{}".to_owned()),
    );
    match prompt.filter(|prompt| !prompt.trim().is_empty()) {
        Some(prompt) => format!("{prompt}\n\n{context}"),
        None => context,
    }
}
