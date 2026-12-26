use super::*;

// The board index stores the serialized list projection in display order. Point
// reads still use the authoritative row, and SQLite maintains the index on writes.
pub(super) const BOARD_ITEM_SQL: &str = "CAST(json_object(
    'id',id,'resource_type',resource_type,'project_space',project_space,
    'cloud_project_id',cloud_project_id,'parent_id',parent_id,'public_id',public_id,
    'project_key',project_key,'name',name,'title',title,'description','',
    'sequence_number',sequence_number,'next_item_number',next_item_number,'status',status,
    'priority',priority,'sort_order',sort_order,'current_delivery_id',current_delivery_id,
    'metadata',json('{}'),
    'version',version,'created_at',created_at,'updated_at',updated_at,'completed_at',completed_at,
    'assignee_agent_id',assignee_agent_id,'created_by_user_id',COALESCE(created_by_user_id,0),
    'assignee_user_id',assignee_user_id
) AS TEXT)";

fn decode_board_json<T: serde::de::DeserializeOwned>(
    row: &Row<'_>,
    column: usize,
) -> rusqlite::Result<T> {
    let payload = row.get_ref(column)?;
    let bytes = payload.as_bytes().map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(column, payload.data_type(), Box::new(error))
    })?;
    serde_json::from_slice(bytes).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

pub(super) enum TaskOrigin<'a> {
    Board(Option<&'a board_receipts::BoardWriteReceipt>),
    Automation(&'a str),
}

fn validate_assignment_target(
    user: Option<i64>,
    agent: Option<&str>,
    group: Option<&str>,
    pending: bool,
) -> Result<(), TaskRuntimeError> {
    let targets = [user.is_some(), agent.is_some(), group.is_some(), pending];
    if targets.into_iter().filter(|selected| *selected).count() > 1 {
        return Err(TaskRuntimeError::Invalid(
            "Issue can only be assigned to one target".to_owned(),
        ));
    }
    Ok(())
}

impl LocalTaskStore {
    pub fn list_tasks(&self, project_id: &str) -> Result<Vec<LoopItem>, TaskRuntimeError> {
        self.list_project_tasks(&self.get_project(project_id)?)
    }

    pub fn list_project_tasks(
        &self,
        project: &LoopItem,
    ) -> Result<Vec<LoopItem>, TaskRuntimeError> {
        let provider = task_provider(project)?;
        if provider != TaskProviderKind::Local {
            return Err(TaskRuntimeError::UnsupportedProvider(format!(
                "{provider:?}"
            )));
        }
        let connection = self.connection()?;
        use std::sync::LazyLock;
        static BOARD_SQL: LazyLock<String> = LazyLock::new(|| {
            format!(
                "SELECT payload, description, metadata FROM (
                     SELECT {BOARD_ITEM_SQL} AS payload, description, metadata
                     FROM loop_items INDEXED BY ix_loop_items_board_projection
                     WHERE cloud_project_id=?1 AND resource_type='task' AND deleted_at IS NULL
                     ORDER BY sort_order, updated_at DESC, id
                 )
                 UNION ALL
                 SELECT DISTINCT NULL, t.id, binding.device_id
                 FROM loop_items t INDEXED BY ix_loop_items_board_projection
                 CROSS JOIN loop_items binding INDEXED BY ix_loop_items_runner_history
                    ON binding.loop_item_id=t.id
                 WHERE t.cloud_project_id=?1 AND t.resource_type='task' AND t.deleted_at IS NULL
                   AND binding.resource_type='execution' AND binding.device_id!=''
                 UNION ALL
                 SELECT json_array(e.id,e.status,e.observed_state,e.sync_state,
                                   a.name,a.title,a.metadata,e.completed_at), t.id, NULL
                 FROM (SELECT 1 WHERE EXISTS(SELECT 1 FROM loop_item_executions)) available
                 CROSS JOIN loop_items t INDEXED BY ix_loop_items_board_projection
                 CROSS JOIN loop_item_executions e ON e.id=(
                     SELECT id FROM loop_item_executions INDEXED BY ix_exec_item_latest
                     WHERE loop_item_id=t.id ORDER BY id DESC LIMIT 1
                 )
                 LEFT JOIN loop_items a ON a.id=e.agent_id AND a.resource_type='chat_agent'
                     AND (a.cloud_project_id=e.cloud_project_id OR EXISTS (
                         SELECT 1 FROM loop_items b WHERE b.resource_type='project_team_binding'
                           AND b.id='project-team:' || json_array(e.cloud_project_id,a.id)
                     ))
                 WHERE t.cloud_project_id=?1 AND t.resource_type='task' AND t.deleted_at IS NULL
                 UNION ALL
                 SELECT DISTINCT NULL, t.id, e.runtime_device_id
                 FROM (SELECT 1 WHERE EXISTS(
                     SELECT 1 FROM loop_item_executions INDEXED BY ix_exec_runner_device_history
                     WHERE runtime_device_id!=''
                 )) available
                 CROSS JOIN loop_items t INDEXED BY ix_loop_items_board_projection
                 CROSS JOIN loop_item_executions e INDEXED BY ix_exec_runner_device_history
                     ON e.loop_item_id=t.id
                 WHERE t.cloud_project_id=?1 AND t.resource_type='task' AND t.deleted_at IS NULL
                   AND e.runtime_device_id!=''"
            )
        });
        let mut statement = connection.prepare_cached(&BOARD_SQL)?;
        let mut rows = statement.query([&project.id])?;
        let mut items = Vec::new();
        let mut devices = HashMap::<String, HashSet<String>>::new();
        let mut executions = HashMap::new();
        while let Some(row) = rows.next()? {
            // Board objects and execution arrays retain their JSON projection.
            // Runner rows use native columns so SQLite can deduplicate device IDs directly.
            match row.get_ref(0)? {
                rusqlite::types::ValueRef::Null => {
                    devices.entry(row.get(1)?).or_default().insert(row.get(2)?);
                }
                rusqlite::types::ValueRef::Text(payload) if payload.starts_with(b"[") => {
                    let execution: projections::ExecutionProjectionRow = decode_board_json(row, 0)?;
                    executions.insert(row.get::<_, String>(1)?, execution.project());
                }
                _ => {
                    let mut item = decode_board_json::<LoopItem>(row, 0)?;
                    item.description = row.get(1)?;
                    item.metadata = row
                        .get::<_, Option<String>>(2)?
                        .and_then(|metadata| serde_json::from_str(&metadata).ok())
                        .unwrap_or_else(|| json!({}));
                    items.push(item);
                }
            }
        }
        Ok(items
            .into_iter()
            .map(|mut item| {
                // Use the deserialized metadata for routing, as point reads do.
                if item.metadata.get("runner_binding").is_none() {
                    if let Some(devices) = devices.remove(&item.id) {
                        crate::task_runtime::runner_history::apply_devices(
                            &mut item.metadata,
                            devices.into_iter().collect(),
                        );
                    }
                }
                let execution = executions.remove(&item.id);
                attach_execution(item, execution)
            })
            .collect())
    }

    /// Native Issues (including archived rows for restore) have a primary key.
    /// External Issues only have a provider reference and a unique project key.
    pub fn task_project_id(&self, task_id: &str) -> Result<String, TaskRuntimeError> {
        let table_key = task_id
            .strip_prefix("aitable:")
            .and_then(|id| id.rsplit_once(':'))
            .filter(|(_, record)| !record.is_empty())
            .map(|(key, _)| key);
        let key = table_key.or_else(|| {
            let (key, number) = task_id.rsplit_once('-')?;
            number.parse::<i64>().ok().map(|_| key)
        });
        self.connection()?
            .query_row(
                "SELECT p.id FROM loop_items t JOIN loop_items p ON p.id=t.cloud_project_id
                 WHERE t.id=?1 AND t.resource_type='task'
                   AND p.resource_type='project' AND p.deleted_at IS NULL
                   AND COALESCE(json_extract(p.metadata,'$.task_provider'),'local')='local'
                 UNION ALL
                 SELECT id FROM loop_items
                 WHERE project_key=?2 AND resource_type='project' AND deleted_at IS NULL
                   AND CASE WHEN ?3 THEN json_extract(metadata,'$.task_provider')='dingtalk_aitable'
                            ELSE json_extract(metadata,'$.task_provider') IN ('github','gitlab') END
                 LIMIT 1",
                params![task_id, key, table_key.is_some()],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(TaskRuntimeError::TaskNotFound)
    }

    pub fn get_task(&self, project_id: &str, task_id: &str) -> Result<LoopItem, TaskRuntimeError> {
        let item = self.get_item(task_id, "task")?;
        if item.cloud_project_id.as_deref() != Some(project_id) {
            return Err(TaskRuntimeError::TaskNotFound);
        }
        let connection = self.connection()?;
        Ok(attach_execution(
            item,
            latest_execution(&connection, task_id)?,
        ))
    }

    pub fn mark_task_read(
        &self,
        project_id: &str,
        task_id: &str,
        activity_sequence: Option<i64>,
        content_revision: Option<i64>,
    ) -> Result<LoopItem, TaskRuntimeError> {
        let connection = self.connection()?;
        let item = get_item_from(&connection, task_id, "task")?
            .filter(|item| item.cloud_project_id.as_deref() == Some(project_id))
            .ok_or(TaskRuntimeError::TaskNotFound)?;
        if project_id == DEFAULT_WORK_ITEM_PROJECT_ID {
            drop(connection);
            return self.get_task(project_id, task_id);
        }
        if item.metadata["is_unread"] == json!(true) || activity_sequence.is_some() {
            connection.execute(
                "UPDATE loop_items
                 SET metadata = json_set(
                    metadata,
                    '$.is_unread',
                    json(CASE WHEN ?3 IS NULL OR version <= ?3 THEN 'false'
                         WHEN json_extract(metadata, '$.is_unread') THEN 'true'
                         ELSE 'false' END),
                    '$.activity_read_sequence',
                    MAX(
                        COALESCE(json_extract(metadata, '$.activity_read_sequence'), 0),
                        ?2
                    )
                 )
                 WHERE id = ?1",
                params![task_id, activity_sequence.unwrap_or(0), content_revision],
            )?;
        }
        drop(connection);
        self.get_task(project_id, task_id)
    }

    pub fn create_task(
        &self,
        project_id: &str,
        input: TaskCreate,
    ) -> Result<LoopItem, TaskRuntimeError> {
        self.create_task_with_schedule(project_id, input, None, None, false)
    }

    pub fn create_task_with_schedule(
        &self,
        project_id: &str,
        input: TaskCreate,
        start_at: Option<String>,
        due_at: Option<String>,
        personal_task: bool,
    ) -> Result<LoopItem, TaskRuntimeError> {
        self.create_task_with_options(
            project_id,
            input,
            super::super::TaskCreateOptions {
                start_at,
                due_at,
                personal_task,
                ..Default::default()
            },
        )
    }

    pub fn create_task_with_options(
        &self,
        project_id: &str,
        input: TaskCreate,
        options: super::super::TaskCreateOptions,
    ) -> Result<LoopItem, TaskRuntimeError> {
        self.create_task_transaction(project_id, input, options, None)
    }

    pub fn create_task_with_receipt(
        &self,
        project_id: &str,
        input: TaskCreate,
        start_at: Option<String>,
        due_at: Option<String>,
        receipt: Option<&board_receipts::BoardWriteReceipt>,
    ) -> Result<LoopItem, TaskRuntimeError> {
        self.create_task_transaction(
            project_id,
            input,
            super::super::TaskCreateOptions {
                start_at,
                due_at,
                ..Default::default()
            },
            receipt,
        )
    }

    fn create_task_transaction(
        &self,
        project_id: &str,
        input: TaskCreate,
        options: super::super::TaskCreateOptions,
        receipt: Option<&board_receipts::BoardWriteReceipt>,
    ) -> Result<LoopItem, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::insert_task_on(
            &transaction,
            project_id,
            input,
            options,
            TaskOrigin::Board(receipt),
        )?;
        transaction.commit()?;
        Ok(item)
    }

    pub(super) fn insert_task_on(
        transaction: &rusqlite::Transaction<'_>,
        project_id: &str,
        input: TaskCreate,
        options: super::super::TaskCreateOptions,
        origin: TaskOrigin<'_>,
    ) -> Result<LoopItem, TaskRuntimeError> {
        let super::super::TaskCreateOptions {
            start_at,
            due_at,
            personal_task,
            assignment_pending,
            request_id,
        } = options;
        validate_name(&input.title, "task title")?;
        validate_priority(&input.priority)?;
        crate::task_runtime::tagging::validate_tags(&input.tags)?;
        validate_schedule_range(start_at.as_deref(), due_at.as_deref())?;
        if let TaskOrigin::Board(Some(receipt)) = origin {
            if let Some(result) = receipt.replay(transaction)? {
                return Ok(result);
            }
        }
        let project = get_item_from(transaction, project_id, "project")?
            .ok_or(TaskRuntimeError::ProjectNotFound)?;
        project_status::validate(&project.metadata, &input.status)?;
        if task_provider(&project)? != TaskProviderKind::Local {
            return Err(TaskRuntimeError::UnsupportedProvider("external".to_owned()));
        }
        validate_assignment_target(
            input.assignee_user_id,
            input.assignee_agent_id.as_deref(),
            input.assignee_group_id.as_deref(),
            assignment_pending,
        )?;
        let assigned_agent = input
            .assignee_agent_id
            .as_deref()
            .map(|agent_id| collaboration_agent(transaction, project_id, agent_id))
            .transpose()?;
        let assigned_group = input
            .assignee_group_id
            .as_deref()
            .map(|group_id| collaboration_group(&project, group_id))
            .transpose()?;
        if let Some(parent_id) = input.parent_id.as_deref() {
            require_parent(transaction, project_id, parent_id, None)?;
        }
        if let Some(request_id) = request_id.as_deref() {
            if request_id.is_empty() || request_id.len() > 64 {
                return Err(TaskRuntimeError::Invalid(
                    "Invalid creation request ID".into(),
                ));
            }
            let existing: Option<String> = transaction.query_row(
                "SELECT id FROM loop_items WHERE resource_type='task' AND cloud_project_id=?1 AND json_extract(metadata, '$.creation_request_id')=?2 LIMIT 1",
                params![project_id, request_id], |row| row.get(0),
            ).optional()?;
            if let Some(id) = existing {
                return get_item_from(transaction, &id, "task")?
                    .ok_or(TaskRuntimeError::TaskNotFound);
            }
        }
        let sequence = project.next_item_number.unwrap_or(1);
        let project_key = project
            .project_key
            .as_deref()
            .ok_or_else(|| TaskRuntimeError::Invalid("project key is missing".to_owned()))?;
        let id = format!("{project_key}-{sequence}");
        let now = now();
        let parent_id = input.parent_id.clone();
        let status = if assigned_agent.is_some() || assigned_group.is_some() {
            project_status::robot_assignment_status(&project.metadata, &input.status).to_owned()
        } else {
            input.status
        };
        let completed_at = (status == "completed").then(|| now.clone());
        milestones::require_milestone(transaction, project_id, input.milestone_id.as_deref())?;
        let mut metadata = json!({"tags": input.tags});
        if let TaskOrigin::Automation(rule_id) = origin {
            metadata["automation"] = json!({"rule_id": rule_id});
        }
        if let Some(request_id) = request_id {
            metadata["creation_request_id"] = json!(request_id);
        }
        if let Some(milestone_id) = input.milestone_id {
            metadata["milestone_id"] = json!(milestone_id);
        }
        issue_badges::update_source(
            &mut metadata,
            "issue",
            &format!("{}\n{}", input.title, input.description),
        );
        if let Some(start_at) = start_at {
            metadata["start_at"] = json!(start_at);
        }
        if let Some(due_at) = due_at {
            metadata["due_at"] = json!(due_at);
        }
        if let Some(workflow) = input.workflow {
            metadata["workflow"] = workflow;
        }
        if let Some(group) = assigned_group.as_ref() {
            metadata["collaboration_group"] = group.clone();
            record_assignment_change(
                &mut metadata,
                project.created_by_user_id,
                Some("group"),
                input.assignee_group_id.as_deref(),
                group.get("name").and_then(Value::as_str),
            );
        } else if let Some(agent) = assigned_agent.as_ref() {
            super::collaboration::record_agent_assignment(
                &mut metadata,
                project.created_by_user_id,
                agent,
            );
        } else if let Some(user_id) = input.assignee_user_id {
            let user_id = user_id.to_string();
            record_assignment_change(
                &mut metadata,
                project.created_by_user_id,
                Some("user"),
                Some(&user_id),
                None,
            );
        }
        if personal_task {
            if input.assignee_user_id != Some(project.created_by_user_id) {
                return Err(TaskRuntimeError::Invalid(
                    "Personal work must belong to its creator".into(),
                ));
            }
            metadata["personal_task_assignment_at"] = metadata["assignment_history"]
                .as_array()
                .and_then(|rows| rows.last())
                .map(|row| row["at"].clone())
                .unwrap_or(Value::Null);
        }
        // Allocating an Issue number does not change editable project configuration.
        transaction.execute(
            "UPDATE loop_items SET next_item_number = ?1,
                    updated_at = ?2 WHERE id = ?3",
            params![sequence + 1, now, project_id],
        )?;
        transaction.execute(
            "INSERT INTO loop_items (
                id, resource_type, project_space, cloud_project_id, parent_id,
                title, description, sequence_number, status, priority, sort_order,
                metadata, version, created_at, updated_at, completed_at,
                assignee_agent_id, assignee_user_id
             ) VALUES (?1, 'task', 'default', ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                       0, ?9, 1, ?10, ?10, ?11, ?12, ?13)",
            params![
                id,
                project_id,
                input.parent_id,
                input.title,
                input.description,
                sequence,
                status,
                input.priority,
                metadata.to_string(),
                now,
                completed_at,
                assigned_agent.as_ref().map(|agent| agent.id.as_str()),
                input.assignee_user_id,
            ],
        )?;
        assignment_receipts::sync_assignment_receipt(transaction, project_id, &id, &metadata)?;
        if let Some(group) = assigned_group.as_ref() {
            dispatch_collaboration_group_assignment(
                transaction,
                CollaborationGroupExecutionInput {
                    item_id: &id,
                    project: &project,
                    group,
                    issue_title: &input.title,
                    issue_description: &input.description,
                    issue_status: Some(&status),
                    prompt: None,
                    priority: &input.priority,
                    payload: Value::Null,
                },
            )?;
        } else if let Some(agent) = assigned_agent.as_ref() {
            create_local_execution(
                transaction,
                &id,
                project_id,
                &agent.id,
                agent,
                &input.priority,
                Value::Null,
            )?;
        }
        if let Some(parent_id) = parent_id.as_deref() {
            refresh_runtime_projection_additional_context(transaction, parent_id)?;
        }
        // Schedules, explicit assignments and bound workflows already own dispatch.
        if matches!(origin, TaskOrigin::Board(_))
            && !assignment_pending
            && input.assignee_user_id.is_none()
            && assigned_agent.is_none()
            && assigned_group.is_none()
            && metadata["workflow"]["stage_mode"] != "dag"
            && metadata["workflow"]["advancement_policy"] != "ai"
        {
            local_automation::on_project_event(
                transaction,
                &project,
                &id,
                local_automation::AutomationEvent::Created {
                    priority: &input.priority,
                    tags: &metadata["tags"],
                },
            )?;
        }
        let item =
            get_item_from(transaction, &id, "task")?.ok_or(TaskRuntimeError::TaskNotFound)?;
        if let TaskOrigin::Board(Some(receipt)) = origin {
            receipt.record(transaction, &item)?;
        }
        Ok(item)
    }

    pub fn update_task(
        &self,
        project_id: &str,
        task_id: &str,
        input: TaskUpdate,
    ) -> Result<LoopItem, TaskRuntimeError> {
        self.update_task_with_schedule(project_id, task_id, input, None, None)
    }

    pub fn update_task_with_schedule(
        &self,
        project_id: &str,
        task_id: &str,
        input: TaskUpdate,
        start_at: Option<Option<String>>,
        due_at: Option<Option<String>>,
    ) -> Result<LoopItem, TaskRuntimeError> {
        self.update_task_with_receipt(project_id, task_id, input, start_at, due_at, None)
    }

    pub fn redeliver_task(
        &self,
        project_id: &str,
        task_id: &str,
        input: TaskUpdate,
    ) -> Result<LoopItem, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current =
            get_item_from(&transaction, task_id, "task")?.ok_or(TaskRuntimeError::TaskNotFound)?;
        if current.cloud_project_id.as_deref() != Some(project_id) {
            return Err(TaskRuntimeError::TaskNotFound);
        }
        if current.version != input.version {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if current.assignee_user_id.is_none()
            || input.assignee_user_id.flatten() != current.assignee_user_id
            || current.assignee_agent_id.is_some()
            || current.metadata["collaboration_group"]["id"].is_string()
            || input.milestone_id.is_some()
            || input.position.is_some()
            || input.title.is_some()
            || input.description.is_some()
            || input.status.is_some()
            || input.priority.is_some()
            || input.parent_id.is_some()
            || input.tags.is_some()
            || input.assignee_agent_id.is_some()
            || input.assignee_group_id.is_some()
            || input.execution_payload.is_some()
            || input.workflow.is_some()
        {
            return Err(TaskRuntimeError::Invalid(
                "Redelivery requires only the current human assignee".to_owned(),
            ));
        }
        let user_id = current.assignee_user_id.expect("validated human assignee");
        let mut metadata = current.metadata;
        super::collaboration::record_assignment_redelivery(
            &mut metadata,
            current.created_by_user_id,
            &user_id.to_string(),
        );
        let changed = transaction.execute(
            "UPDATE loop_items
             SET metadata = ?1, version = version + 1, updated_at = ?2
             WHERE id = ?3 AND version = ?4",
            params![metadata.to_string(), now(), task_id, input.version],
        )?;
        if changed != 1 {
            return Err(TaskRuntimeError::VersionConflict);
        }
        assignment_receipts::sync_assignment_receipt(&transaction, project_id, task_id, &metadata)?;
        refresh_runtime_projection_additional_context(&transaction, task_id)?;
        let item =
            get_item_from(&transaction, task_id, "task")?.ok_or(TaskRuntimeError::TaskNotFound)?;
        let item = attach_execution(item, latest_execution(&transaction, task_id)?);
        transaction.commit()?;
        Ok(item)
    }

    pub fn update_task_with_receipt(
        &self,
        project_id: &str,
        task_id: &str,
        input: TaskUpdate,
        start_at: Option<Option<String>>,
        due_at: Option<Option<String>>,
        receipt: Option<&board_receipts::BoardWriteReceipt>,
    ) -> Result<LoopItem, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(receipt) = receipt {
            if let Some(result) = receipt.replay(&transaction)? {
                return Ok(result);
            }
        }
        let current =
            get_item_from(&transaction, task_id, "task")?.ok_or(TaskRuntimeError::TaskNotFound)?;
        if current.cloud_project_id.as_deref() != Some(project_id) {
            return Err(TaskRuntimeError::TaskNotFound);
        }
        if current.version != input.version {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if let Some(title) = input.title.as_deref() {
            validate_name(title, "task title")?;
        }
        if let Some(priority) = input.priority.as_deref() {
            validate_priority(priority)?;
        }
        if let Some(tags) = input.tags.as_ref() {
            crate::task_runtime::tagging::validate_tags(tags)?;
        }
        let requested_agent_id = input.assignee_agent_id.as_ref().and_then(Option::as_deref);
        let requested_group_id = input.assignee_group_id.as_ref().and_then(Option::as_deref);
        validate_assignment_target(
            input.assignee_user_id.flatten(),
            requested_agent_id,
            requested_group_id,
            false,
        )?;
        let selected_agent = requested_agent_id
            .map(|agent_id| collaboration_agent(&transaction, project_id, agent_id))
            .transpose()?;
        let assigning_person = input.assignee_user_id.flatten().is_some();
        let assignee_agent_id = match &selected_agent {
            Some(agent) => Some(agent.id.as_str()),
            None if input.assignee_agent_id.is_some()
                || assigning_person
                || requested_group_id.is_some() =>
            {
                None
            }
            None => current.assignee_agent_id.as_deref(),
        };
        let assignee_user_id = if assignee_agent_id.is_some() || requested_group_id.is_some() {
            None
        } else {
            input.assignee_user_id.unwrap_or(current.assignee_user_id)
        };
        let assignee_changed = assignee_agent_id != current.assignee_agent_id.as_deref();
        let user_changed = assignee_user_id != current.assignee_user_id;
        let added_tags = input
            .tags
            .as_ref()
            .map(|tags| {
                tags.iter()
                    .filter(|tag| {
                        !current.metadata["tags"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|existing| existing.as_str() == Some(tag.as_str()))
                    })
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let project_record = if input.status.is_some()
            || !added_tags.is_empty()
            || requested_group_id.is_some()
            || (assignee_changed && selected_agent.is_some())
        {
            get_item_from(&transaction, project_id, "project")?
        } else {
            None
        };
        let project = || {
            project_record
                .as_ref()
                .ok_or(TaskRuntimeError::ProjectNotFound)
        };
        if let Some(status) = input.status.as_deref() {
            project_status::validate(&project()?.metadata, status)?;
        }
        if let Some(Some(parent_id)) = input.parent_id.as_ref() {
            require_parent(&transaction, project_id, parent_id, Some(task_id))?;
        }
        let previous_parent_id = current.parent_id.clone();
        let content_updated = input.title.is_some() || input.description.is_some();
        let title = input.title.or(current.title);
        let description = input.description.unwrap_or(current.description);
        let mut status = input.status.or_else(|| current.status.clone());
        let priority = input.priority.clone().or_else(|| current.priority.clone());
        let parent_id = input.parent_id.unwrap_or(current.parent_id);
        let selected_collaboration_group = requested_group_id
            .map(|group_id| collaboration_group(project()?, group_id))
            .transpose()?;
        // An explicit assignment adopts the current roster, even if its ID is
        // unchanged. Older local rosters may have no revision. Unrelated edits
        // must keep the Issue and its pending execution on the same snapshot.
        let previous_group = &current.metadata["collaboration_group"];
        let collaboration_group_changed = match &selected_collaboration_group {
            Some(group) => previous_group != group,
            None => {
                previous_group["id"].is_string()
                    && (input.assignee_group_id.is_some()
                        || assigning_person
                        || selected_agent.is_some())
            }
        };
        let mut metadata = current.metadata;
        if let Some(milestone_id) = input.milestone_id {
            milestones::require_milestone(&transaction, project_id, milestone_id.as_deref())?;
            if let Some(milestone_id) = milestone_id {
                metadata["milestone_id"] = json!(milestone_id);
            } else if let Some(metadata) = metadata.as_object_mut() {
                metadata.remove("milestone_id");
            }
        }
        if content_updated {
            issue_badges::update_source(
                &mut metadata,
                "issue",
                &format!("{}\n{}", title.as_deref().unwrap_or_default(), description),
            );
        }
        if collaboration_group_changed {
            metadata["collaboration_group"] =
                selected_collaboration_group.clone().unwrap_or(Value::Null);
        }
        if let Some(tags) = input.tags {
            metadata["tags"] = json!(tags);
        }
        if let Some(workflow) = input.workflow {
            metadata["workflow"] = workflow.unwrap_or(Value::Null);
        }
        if let Some(start_at) = start_at {
            metadata["start_at"] = start_at.map_or(Value::Null, Value::String);
        }
        if let Some(due_at) = due_at {
            metadata["due_at"] = due_at.map_or(Value::Null, Value::String);
        }
        validate_schedule_range(metadata["start_at"].as_str(), metadata["due_at"].as_str())?;
        if let Some(group) = &selected_collaboration_group {
            if collaboration_group_changed {
                record_assignment_change(
                    &mut metadata,
                    current.created_by_user_id,
                    Some("group"),
                    requested_group_id,
                    group["name"].as_str(),
                );
            }
        } else if let Some(agent) = &selected_agent {
            if assignee_changed {
                super::collaboration::record_agent_assignment(
                    &mut metadata,
                    current.created_by_user_id,
                    agent,
                );
            }
        } else if let Some(Some(user_id)) = input.assignee_user_id {
            let target = user_id.to_string();
            let same_assignment = metadata["assignment_history"]
                .as_array()
                .and_then(|history| history.last())
                .is_some_and(|entry| {
                    entry["to_type"] == "user" && entry["to_id"].as_str() == Some(target.as_str())
                });
            if current.assignee_user_id != Some(user_id) || !same_assignment {
                record_assignment_change(
                    &mut metadata,
                    current.created_by_user_id,
                    Some("user"),
                    Some(&target),
                    None,
                );
            }
        } else if collaboration_group_changed || assignee_changed || user_changed {
            record_assignment_change(&mut metadata, current.created_by_user_id, None, None, None);
        }
        let starts_runtime_dispatch = (collaboration_group_changed
            && selected_collaboration_group.is_some())
            || (assignee_changed && assignee_agent_id.is_some());
        // With no replacement run, a coordination command loses its authority
        // here. Its reconciler must still see the claim to notify the runtime.
        let revoke_coordination =
            !starts_runtime_dispatch && metadata["collaboration_group_assignment_key"].is_string();
        if assignee_changed || collaboration_group_changed || user_changed {
            let object = metadata.as_object_mut().unwrap();
            object.remove("human_coordination_dispatch");
            object.remove("collaboration_group_assignment_key");
        }
        if starts_runtime_dispatch {
            let project = project()?;
            status = status.map(|status| {
                project_status::robot_assignment_status(&project.metadata, &status).to_owned()
            });
        }
        let status_changed = current.status.as_ref() != status.as_ref();
        let now = now();
        let completed_at = if status.as_deref() == Some("completed") {
            current.completed_at.or_else(|| Some(now.clone()))
        } else {
            None
        };
        let changed = transaction.execute(
            "UPDATE loop_items
             SET title = ?1, description = ?2, status = ?3, priority = ?4,
                 parent_id = ?5, metadata = ?6, completed_at = ?7,
                 assignee_agent_id = ?8, version = version + 1, updated_at = ?9,
                 assignee_user_id = ?12
             WHERE id = ?10 AND version = ?11",
            params![
                title,
                description,
                status,
                priority,
                parent_id,
                metadata.to_string(),
                completed_at,
                assignee_agent_id,
                now,
                task_id,
                input.version,
                assignee_user_id,
            ],
        )?;
        if changed != 1 {
            return Err(TaskRuntimeError::VersionConflict);
        }
        assignment_receipts::sync_assignment_receipt(&transaction, project_id, task_id, &metadata)?;
        if let Some(position) = input.position.as_ref() {
            ordering::move_task(
                &transaction,
                project_id,
                task_id,
                parent_id.as_deref(),
                position,
            )?;
        }
        refresh_runtime_projection_additional_context(&transaction, task_id)?;
        if previous_parent_id != parent_id {
            if let Some(previous_parent_id) = previous_parent_id.as_deref() {
                refresh_runtime_projection_additional_context(&transaction, previous_parent_id)?;
            }
            if let Some(parent_id) = parent_id.as_deref() {
                refresh_runtime_projection_additional_context(&transaction, parent_id)?;
            }
        }
        if (assignee_changed || collaboration_group_changed) && !revoke_coordination {
            cancel_active_executions(
                &transaction,
                task_id,
                current.priority.as_deref(),
                "Assignee changed before the run finished",
                "Stop the active Runtime task before changing its robot assignee",
            )?;
            if let Some(group) = selected_collaboration_group.as_ref() {
                dispatch_collaboration_group_assignment(
                    &transaction,
                    CollaborationGroupExecutionInput {
                        item_id: task_id,
                        project: project()?,
                        group,
                        issue_title: title.as_deref().unwrap_or(task_id),
                        issue_description: &description,
                        issue_status: status.as_deref(),
                        prompt: None,
                        priority: priority.as_deref().unwrap_or("none"),
                        payload: input.execution_payload.unwrap_or(Value::Null),
                    },
                )?;
            } else if let Some(agent) = selected_agent.as_ref() {
                create_local_execution(
                    &transaction,
                    task_id,
                    project_id,
                    &agent.id,
                    agent,
                    priority.as_deref().unwrap_or("none"),
                    input.execution_payload.unwrap_or(Value::Null),
                )?;
            }
        }
        if status_changed {
            let updated = get_item_from(&transaction, task_id, "task")?
                .ok_or(TaskRuntimeError::TaskNotFound)?;
            local_automation::on_task_status_changed(
                &transaction,
                project_record.as_ref(),
                &updated,
                current.status.as_deref(),
                None,
            )?;
        }
        if !added_tags.is_empty() {
            local_automation::on_project_event(
                &transaction,
                project()?,
                task_id,
                local_automation::AutomationEvent::TagsAdded {
                    priority: priority.as_deref().unwrap_or("none"),
                    added_tags: &added_tags,
                },
            )?;
        }
        let item =
            get_item_from(&transaction, task_id, "task")?.ok_or(TaskRuntimeError::TaskNotFound)?;
        let item = attach_execution(item, latest_execution(&transaction, task_id)?);
        if let Some(receipt) = receipt {
            receipt.record(&transaction, &item)?;
        }
        transaction.commit()?;
        Ok(item)
    }

    // ------------------------------------------------------------------
    // Local robot (chat_agent) CRUD
    // ------------------------------------------------------------------
}
