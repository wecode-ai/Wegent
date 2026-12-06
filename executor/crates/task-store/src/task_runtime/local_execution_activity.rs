//! Local executions own a persisted activity card and a runtime task binding.
use super::*;

type RuntimeCommentContext = (String, Option<String>, String, Option<String>);

fn pending_runtime_comment_context(
    connection: &Connection,
    runtime_task_id: &str,
) -> Result<Option<RuntimeCommentContext>, TaskRuntimeError> {
    Ok(connection
        .query_row(
            "SELECT task_id, json_extract(metadata, '$.dispatch_role'), message_id,
                    json_extract(metadata, '$.automation_run_id')
             FROM loop_item_comments
             WHERE deleted_at IS NULL AND status IN ('pending','streaming')
               AND json_extract(metadata,'$.runtime_address.taskId')=?1
             ORDER BY id DESC LIMIT 1",
            params![runtime_task_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?)
}

pub(super) fn create_local_execution(
    connection: &Connection,
    item_id: &str,
    project_id: &str,
    agent_id: &str,
    agent: &LoopItem,
    priority: &str,
    payload: Value,
) -> Result<i64, TaskRuntimeError> {
    if payload.get("human_coordination_member").is_some() {
        return Err(TaskRuntimeError::Invalid(
            "Human coordination requires an authorized round".into(),
        ));
    }
    let actor =
        super::project_coordination_commands::execution_actor_on(connection, project_id, &payload)?;
    create_scoped_local_execution(
        connection, item_id, project_id, agent_id, agent, priority, payload, actor,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn create_scoped_local_execution(
    connection: &Connection,
    item_id: &str,
    project_id: &str,
    agent_id: &str,
    agent: &LoopItem,
    priority: &str,
    mut payload: Value,
    actor: i64,
) -> Result<i64, TaskRuntimeError> {
    super::runner_recovery::validate_on(connection, item_id, &payload)?;
    let metadata = &agent.metadata;
    if !payload.is_object() {
        payload = json!({});
    }
    if let Some(bots) = metadata.get("bot").filter(|bots| bots.is_array()) {
        payload["bot"] = bots.clone();
        payload["collaboration_model"] = metadata["collaboration_model"].clone();
        payload["teamRef"] = json!(agent.id);
    }
    if metadata
        .get("routing_configuration_required")
        .and_then(Value::as_bool)
        == Some(true)
    {
        return Err(TaskRuntimeError::Invalid(
            "RUNNER_CONFIGURATION_REQUIRED: review the migrated agent policies".into(),
        ));
    }
    if metadata
        .get("execution_policy")
        .is_some_and(|policy| !policy.is_null())
    {
        if !payload.is_object() {
            payload = json!({});
        }
        payload["runnerPolicy"] = json!({"execution_policy":metadata["execution_policy"], "model_policy":metadata["model_policy"], "runtime":metadata["runtime"]});
    }

    let mode = metadata
        .get("execution_mode")
        .and_then(Value::as_str)
        .unwrap_or("auto");
    let environment = metadata
        .get("execution_environment")
        .and_then(Value::as_str)
        .unwrap_or("local");
    let now = now();
    let status = if mode == "manual_approval" {
        "pending_approval"
    } else {
        "queued"
    };
    let approval = if status == "pending_approval" {
        Some("pending")
    } else {
        None
    };
    let execution_scope = local_execution_scope(item_id, &payload);
    connection.execute(
        "INSERT INTO loop_item_executions (
            loop_item_id, cloud_project_id, agent_id, execution_environment,
            execution_device_id, assigner_user_id, status, priority_weight, queued_at,
            approval_status, execution_payload, execution_scope,
            version, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?12, ?6, ?7, ?8, ?9, ?10, ?11, 1, ?8, ?8)",
        params![
            item_id,
            project_id,
            agent_id,
            environment,
            if metadata
                .get("execution_policy")
                .is_some_and(|v| !v.is_null())
            {
                None
            } else {
                metadata.get("execution_device_id").and_then(Value::as_str)
            },
            status,
            priority_weight(priority),
            now,
            approval,
            if payload.is_null() {
                None::<String>
            } else {
                Some(payload.to_string())
            },
            execution_scope,
            actor,
        ],
    )?;
    let execution_id = connection.last_insert_rowid();
    create_execution_comment(connection, execution_id, "pending", "")?;
    Ok(execution_id)
}

fn local_execution_scope(item_id: &str, payload: &Value) -> String {
    if payload.get("dispatch_role").and_then(Value::as_str) == Some("member")
        && payload
            .get("coordination_round_id")
            .and_then(Value::as_str)
            .is_some_and(|round_id| !round_id.trim().is_empty())
    {
        return String::new();
    }
    format!("project_robot:{item_id}")
}

pub(super) fn insert_task_binding(
    connection: &Connection,
    project_id: Option<&str>,
    item_id: Option<&str>,
    input: &RuntimeTaskAddress,
    metadata: &Value,
    linked_at: &str,
) -> Result<String, TaskRuntimeError> {
    let id = numeric_id();
    connection.execute(
        "INSERT INTO loop_items (
                id, resource_type, project_space, cloud_project_id, loop_item_id,
                task_user_id, device_id, task_id, task_title, backend_task_id,
                linked_by_user_id, linked_at, metadata, version, created_at, updated_at
             ) VALUES (?1, 'execution', 'default', ?2, ?3, 0, ?4, ?5, ?6, ?7,
                       0, ?8, ?9, 1, ?8, ?8)",
        params![
            id,
            project_id,
            item_id,
            input.device_id,
            input.task_id,
            input.task_title,
            input.backend_task_id,
            linked_at,
            metadata.to_string(),
        ],
    )?;
    Ok(id)
}

pub(super) fn create_execution_comment(
    connection: &Connection,
    execution_id: i64,
    status: &str,
    content: &str,
) -> Result<LocalComment, TaskRuntimeError> {
    let execution = execution_row(connection, execution_id)?;
    let payload = execution.execution_payload.as_ref().unwrap_or(&Value::Null);
    let trigger = payload.get("trigger_message_id").and_then(Value::as_str);
    let workflow_task_title = payload
        .get("workflow_task_title")
        .and_then(Value::as_str)
        .filter(|title| !title.trim().is_empty())
        .unwrap_or(&execution.task_title);
    let mut metadata = json!({
        "execution_id": execution_id,
        "previous_execution_id": execution.previous_execution_id,
        "trigger_message_id": trigger,
        "human_request_id": payload.get("human_request_id"),
        "dispatch_id": payload.get("dispatch_id"),
        "dispatch_role": payload.get("dispatch_role"),
        "coordination_round_id": payload.get("coordination_round_id"),
        "coordination_manager_execution_id": payload.get("coordination_manager_execution_id"),
        "assignment_id": payload.get("assignment_id"),
        "dispatch_assignments": [],
        "workflow_node_id": payload.get("workflow_node_id"),
        "workflow_task_title": workflow_task_title,
        "automation_run_id": payload.get("automation_run_id"),
    });
    if let (Some(device), Some(task)) = (&execution.runtime_device_id, &execution.runtime_task_id) {
        metadata["runtime_address"] = json!({"deviceId": device, "taskId": task});
    }
    insert_comment(
        connection,
        &LocalCommentCreate {
            project_id: execution.cloud_project_id,
            task_id: execution.loop_item_id,
            client_message_id: None,
            sender_type: "agent".into(),
            sender_id: execution.agent_id,
            sender_name: execution.agent_name,
            content: content.into(),
            metadata,
            reply_to_message_id: trigger.map(ToOwned::to_owned),
        },
        status,
    )
}

pub(super) fn ensure_execution_binding(
    connection: &Connection,
    execution_id: i64,
) -> Result<(), TaskRuntimeError> {
    let execution = execution_row(connection, execution_id)?;
    let (Some(device), Some(task)) = (&execution.runtime_device_id, &execution.runtime_task_id)
    else {
        return Ok(());
    };
    let address = json!({"deviceId": device, "taskId": task});
    connection.execute(
        "UPDATE loop_item_comments SET metadata=json_set(metadata,'$.runtime_address',json(?1)), updated_at=?2
         WHERE deleted_at IS NULL AND json_extract(metadata,'$.execution_id')=?3",
        params![address.to_string(), now(), execution_id],
    )?;
    // An explicit unlink is durable; reopening the database must not undo it.
    let existing: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM loop_items WHERE resource_type='execution'
         AND device_id=?1 AND task_id=?2 AND loop_item_id=?3)",
        params![device, task, execution.loop_item_id],
        |row| row.get(0),
    )?;
    if existing {
        return Ok(());
    }
    if get_binding_by_kind(connection, device, task, false)?.is_some() {
        return Err(TaskRuntimeError::Invalid(
            "runtime task is already bound to another Issue".into(),
        ));
    }
    let node = execution
        .execution_payload
        .as_ref()
        .and_then(|payload| payload.get("workflow_node_id"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let task_title = execution
        .execution_payload
        .as_ref()
        .and_then(|payload| payload.get("workflow_task_title"))
        .and_then(Value::as_str)
        .filter(|title| !title.trim().is_empty())
        .unwrap_or(&execution.task_title)
        .to_owned();
    let metadata = json!({"project_id": execution.cloud_project_id,
        "execution_id": execution_id, "workflow_node_id": node});
    insert_task_binding(
        connection,
        Some(&execution.cloud_project_id),
        Some(&execution.loop_item_id),
        &RuntimeTaskAddress {
            device_id: device.clone(),
            task_id: task.clone(),
            task_title: Some(task_title),
            backend_task_id: None,
            model_selection: None,
            execution_context: None,
            workflow_node_id: node,
        },
        &metadata,
        execution
            .start_requested_at
            .as_deref()
            .unwrap_or(&execution.created_at),
    )?;
    Ok(())
}

pub(super) fn repair_missing_execution_activity(
    connection: &Connection,
) -> Result<(), TaskRuntimeError> {
    let ids = connection
        .prepare(
            "SELECT e.id FROM loop_item_executions e
         JOIN loop_items t ON t.id=e.loop_item_id AND t.deleted_at IS NULL
         JOIN loop_items p ON p.id=e.cloud_project_id AND p.deleted_at IS NULL
         ORDER BY e.id",
        )?
        .query_map([], |row| row.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let transaction = connection.unchecked_transaction()?;
    for id in ids {
        let execution = execution_row(&transaction, id)?;
        let exists: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM loop_item_comments WHERE json_extract(metadata,'$.execution_id')=?1)",
            [id], |row| row.get(0),
        )?;
        if !exists {
            let (status, content) = match execution.status.as_str() {
                "completed" => ("completed", execution.execution_note.as_str()),
                "failed" => ("failed", execution.error_message.as_str()),
                "cancelled" => ("cancelled", execution.execution_note.as_str()),
                "running" | "cancel_requested" => ("streaming", ""),
                _ => ("pending", ""),
            };
            let comment = create_execution_comment(&transaction, id, status, content)?;
            transaction.execute(
                "UPDATE loop_item_comments SET created_at=?1,updated_at=?2 WHERE message_id=?3",
                params![
                    execution.created_at,
                    execution.updated_at,
                    comment.message_id
                ],
            )?;
        }
        if execution.start_requested_at.is_some() || execution.started_at.is_some() {
            ensure_execution_binding(&transaction, id)?;
        }
    }
    transaction.commit()?;
    Ok(())
}

impl LocalTaskStore {
    pub fn update_execution_binding_runtime(
        &self,
        execution_id: i64,
        execution_context: Option<&Value>,
        model_selection: Option<&Value>,
    ) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(execution_context) = execution_context {
            transaction.execute(
                "UPDATE loop_items
                 SET metadata=json_set(COALESCE(metadata, '{}'), '$.execution_context', json(?1)),
                     updated_at=?2
                 WHERE resource_type='execution' AND unlinked_at IS NULL
                   AND json_extract(metadata,'$.execution_id')=?3",
                params![execution_context.to_string(), now(), execution_id],
            )?;
        }
        if let Some(model_selection) = model_selection {
            transaction.execute(
                "UPDATE loop_items
                 SET metadata=json_set(COALESCE(metadata, '{}'), '$.model_selection', json(?1)),
                     updated_at=?2
                 WHERE resource_type='execution' AND unlinked_at IS NULL
                   AND json_extract(metadata,'$.execution_id')=?3",
                params![model_selection.to_string(), now(), execution_id],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Persist progress only while the execution is active; late output cannot replace a result.
    pub fn update_execution_progress(
        &self,
        runtime_task_id: &str,
        content: &str,
    ) -> Result<(), TaskRuntimeError> {
        let connection = self.connection()?;
        connection.execute(
            "UPDATE loop_item_comments SET content=?1, status='streaming', updated_at=?2
             WHERE id=(SELECT id FROM loop_item_comments
                 WHERE deleted_at IS NULL AND status IN ('pending','streaming')
                   AND json_extract(metadata,'$.runtime_address.taskId')=?3
                 ORDER BY id DESC LIMIT 1) AND content != ?1",
            params![content, now(), runtime_task_id],
        )?;
        Ok(())
    }

    pub fn finish_runtime_comment(
        &self,
        runtime_task_id: &str,
        status: &str,
        content: &str,
    ) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        if pending_runtime_comment_context(&connection, runtime_task_id)?.is_none() {
            return Ok(());
        }
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let comment_context = pending_runtime_comment_context(&transaction, runtime_task_id)?;
        transaction.execute(
            "UPDATE loop_item_comments SET content=?1,status=?2,updated_at=?3
             WHERE id=(SELECT id FROM loop_item_comments
                 WHERE deleted_at IS NULL AND status IN ('pending','streaming')
                   AND json_extract(metadata,'$.runtime_address.taskId')=?4
             ORDER BY id DESC LIMIT 1)",
            params![content, status, now(), runtime_task_id],
        )?;
        if matches!(status, "completed" | "failed" | "cancelled" | "canceled") {
            if let Some((task_id, dispatch_role, message_id, origin_run_id)) = comment_context {
                issue_badges::update_stored_source(
                    &transaction,
                    &task_id,
                    &format!("comment:{message_id}"),
                    content,
                )?;
                if !matches!(dispatch_role.as_deref(), Some("manager" | "member")) {
                    let task = get_item_from(&transaction, &task_id, "task")?
                        .ok_or(TaskRuntimeError::TaskNotFound)?;
                    let project = get_item_from(
                        &transaction,
                        task.cloud_project_id
                            .as_deref()
                            .ok_or(TaskRuntimeError::ProjectNotFound)?,
                        "project",
                    )?
                    .ok_or(TaskRuntimeError::ProjectNotFound)?;
                    let next_status = task.status.as_deref().map(|status| {
                        project_status::runtime_transition_status(
                            &project.metadata,
                            status,
                            "in_review",
                        )
                    });
                    transaction.execute(
                        "UPDATE loop_items
                         SET status=?3, completed_at=NULL,
                             version=version+1, updated_at=?1
                         WHERE id=?2 AND resource_type='task' AND status='in_progress'
                           AND NOT EXISTS (
                               SELECT 1 FROM loop_item_comments pending_comment
                               WHERE pending_comment.task_id=?2
                                 AND pending_comment.deleted_at IS NULL
                                 AND pending_comment.status IN ('pending','streaming')
                           )
                           AND NOT EXISTS (
                               SELECT 1 FROM loop_item_executions active_execution
                               WHERE active_execution.loop_item_id=?2
                                 AND active_execution.status IN (
                                     'queued','pending_approval','claimed','running',
                                     'cancel_requested'
                                 )
                           )",
                        params![now(), task_id, next_status],
                    )?;
                    local_automation::on_status_changed(
                        &transaction,
                        &task_id,
                        task.status.as_deref(),
                        origin_run_id.as_deref(),
                    )?;
                }
            }
        }
        transaction.commit()?;
        Ok(())
    }
}

pub(super) fn comment_execution_payload(
    connection: &Connection,
    trigger: &LocalComment,
    agent_id: &str,
    issue_metadata: &Value,
    mut payload: Value,
) -> Result<Value, TaskRuntimeError> {
    let human_request_id = payload.get("human_request_id").cloned();
    if trigger.reply_to_message_id.is_none() {
        return Ok(payload);
    }
    use wegent_protocol::collaboration::{
        issue_reply_address, reply_activity_selection_sql, ReplyActivityColumns,
    };
    let (reply_device, reply_task) = human_request_id
        .as_ref()
        .and_then(Value::as_str)
        .and_then(|id| issue_reply_address(issue_metadata, id))
        .unzip();

    let selection = reply_activity_selection_sql(ReplyActivityColumns {
        guidance: "CAST(json_extract(metadata,'$.collaboration_guidance') AS TEXT)",
        answer_receipt: "COALESCE(json_type(metadata,'$.human_request_id'), '') = 'text'",
        runtime_device: "json_extract(metadata,'$.runtime_address.deviceId')",
        runtime_task: "json_extract(metadata,'$.runtime_address.taskId')",
        human_reply: "?5",
        reply_device: "?6",
        reply_task: "?7",
        reply_to: "?8",
    });
    let root = trigger
        .thread_root_message_id
        .as_deref()
        .or(trigger.reply_to_message_id.as_deref());
    let previous: Option<String> = connection.query_row(
        &format!("SELECT metadata FROM loop_item_comments
         WHERE project_id=?1 AND task_id=?2 AND (thread_root_message_id=?3 OR message_id=?3) AND sender_type='agent'
           AND sender_id=?4 AND deleted_at IS NULL {selection}"),
        params![trigger.project_id, trigger.task_id, root, agent_id, human_request_id.is_some(), reply_device, reply_task, trigger.reply_to_message_id],
        |row| row.get(0),
    ).optional()?;
    let previous: Value = serde_json::from_str(&previous.ok_or_else(|| {
        TaskRuntimeError::Invalid("The thread has no resumable execution".into())
    })?)
    .map_err(|_| TaskRuntimeError::Invalid("Invalid thread execution metadata".into()))?;
    let task_id = if let Some(execution_id) = previous["execution_id"].as_i64() {
        let execution = execution_row(connection, execution_id)?;
        if execution.loop_item_id != trigger.task_id
            || execution.cloud_project_id != trigger.project_id
            || execution.agent_id != agent_id
        {
            return Err(TaskRuntimeError::Invalid(
                "Thread execution does not belong to this Issue and agent".into(),
            ));
        }
        let task_id = execution
            .runtime_task_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .or_else(|| {
                execution
                    .execution_payload
                    .as_ref()
                    .and_then(|value| value["continueTaskId"].as_str())
            })
            .ok_or_else(|| {
                TaskRuntimeError::Invalid("The thread execution has not been claimed yet".into())
            })?
            .to_owned();
        payload = execution.execution_payload.ok_or_else(|| {
            TaskRuntimeError::Invalid("The thread execution configuration is unavailable".into())
        })?;
        if let Some(device) = execution
            .runtime_device_id
            .filter(|device| !device.is_empty())
        {
            payload["resumeEnvironmentId"] = json!(device);
        }
        task_id
    } else {
        // Pre-queue comments persist their session through a TaskBinding.
        let address = &previous["runtime_address"];
        let device = address["deviceId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| TaskRuntimeError::Invalid("The thread runner is unavailable".into()))?;
        let task = address["taskId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| TaskRuntimeError::Invalid("The thread session is unavailable".into()))?;
        let bound: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM loop_items WHERE resource_type='execution' AND cloud_project_id=?1 AND loop_item_id=?2 AND device_id=?3 AND task_id=?4)",
            params![trigger.project_id, trigger.task_id, device, task], |row| row.get(0),
        )?;
        if !bound {
            return Err(TaskRuntimeError::Invalid(
                "ISSUE_RUNNER_CONFLICT: the historical session is not bound to this Issue".into(),
            ));
        }
        payload["resumeEnvironmentId"] = json!(device);
        task.to_owned()
    };
    super::runner_recovery::clear_request(&mut payload);
    payload["message"] = json!(trigger.content);
    payload["continueTaskId"] = json!(task_id);
    payload["runtimeAction"] = json!("send");
    payload["queueIfBusy"] = json!(true);
    payload["clientUserMessageId"] = json!(trigger.message_id);
    payload
        .as_object_mut()
        .expect("Execution payload is an object")
        .remove("human_request_id");
    if let Some(request_id) = human_request_id {
        payload["human_request_id"] = request_id;
    }
    Ok(payload)
}
