use super::*;

mod related;

impl LocalTaskStore {
    pub fn bind_task(
        &self,
        project_id: &str,
        item_id: Option<&str>,
        external_item_id: Option<&str>,
        input: RuntimeTaskAddress,
        dispatch: Option<&Value>,
    ) -> Result<TaskBinding, TaskRuntimeError> {
        self.bind_task_if_current(project_id, item_id, external_item_id, input, dispatch, None)
    }

    pub fn bind_task_if_current(
        &self,
        project_id: &str,
        item_id: Option<&str>,
        external_item_id: Option<&str>,
        input: RuntimeTaskAddress,
        dispatch: Option<&Value>,
        expected_binding_id: Option<&str>,
    ) -> Result<TaskBinding, TaskRuntimeError> {
        validate_name(&input.device_id, "device id")?;
        validate_name(&input.task_id, "task id")?;
        self.get_project(project_id)?;
        if let Some(item_id) = item_id {
            self.get_task(project_id, item_id)?;
        }
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let system_binding = project_id == DEFAULT_WORK_ITEM_PROJECT_ID;
        let active = get_binding_by_kind(
            &transaction,
            &input.device_id,
            &input.task_id,
            system_binding,
        )?;
        if expected_binding_id
            .is_some_and(|expected| active.as_ref().map_or("", |row| row.id.as_str()) != expected)
        {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if let (Some(item_id), Some(workflow_node_id)) =
            (item_id, input.workflow_node_id.as_deref())
        {
            validate_local_workflow_task_binding(
                &transaction,
                item_id,
                workflow_node_id,
                &input.device_id,
                &input.task_id,
            )?;
        }
        let workflow_stage_input = match (item_id, input.workflow_node_id.as_deref()) {
            (Some(item_id), Some(workflow_node_id)) => Some(local_workflow_stage_snapshot(
                &transaction,
                item_id,
                workflow_node_id,
            )?),
            _ => None,
        };
        let local_project_id = transaction
            .query_row(
                "SELECT id FROM loop_items
                 WHERE id = ?1 AND resource_type = 'project' AND deleted_at IS NULL",
                [project_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let mut metadata = json!({
            "external_item_id": external_item_id,
            "project_id": project_id,
            "workflow_node_id": input.workflow_node_id,
            "workflow_stage_input": workflow_stage_input,
        });
        // A member's own task carries the collaboration dispatch it was started
        // from so a delivery can settle the exact round assignment. Absent
        // fields are omitted: the rebind below merges with a JSON patch where
        // null values would delete the stored identity.
        if let Some(dispatch) = dispatch {
            if let Some(pending) = dispatch
                .get("standInPending")
                .or_else(|| dispatch.get("stand_in_pending"))
                .and_then(Value::as_bool)
            {
                metadata["stand_in_pending"] = json!(pending);
            }
            for (metadata_key, value) in [
                (
                    "human_assignment_id",
                    dispatch
                        .get("humanAssignmentId")
                        .or_else(|| dispatch.get("human_assignment_id")),
                ),
                (
                    "dispatch_id",
                    dispatch
                        .get("dispatchId")
                        .or_else(|| dispatch.get("dispatch_id")),
                ),
                (
                    "dispatch_round_id",
                    dispatch
                        .get("dispatchRoundId")
                        .or_else(|| dispatch.get("dispatch_round_id")),
                ),
                (
                    "assignment_id",
                    dispatch
                        .get("assignmentId")
                        .or_else(|| dispatch.get("assignment_id")),
                ),
            ] {
                if let Some(value) = value
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    metadata[metadata_key] = json!(value);
                }
            }
        }
        if let Some(model_selection) = input.model_selection.as_ref() {
            metadata["model_selection"] = model_selection.clone();
        }
        if let Some(execution_context) = input.execution_context.as_ref() {
            metadata["execution_context"] = execution_context.clone();
        }
        if let Some(active) = active {
            let target_item_id = item_id.or(external_item_id);
            let same_target = active.cloud_project_id == project_id
                && active.loop_item_id.as_deref() == target_item_id
                && active.workflow_node_id == input.workflow_node_id;
            if same_target {
                transaction.execute(
                    "UPDATE loop_items SET task_title = ?1, backend_task_id = ?2,
                            metadata = json_patch(COALESCE(metadata, '{}'), ?3),
                            updated_at = ?4
                     WHERE id = ?5",
                    params![
                        input.task_title,
                        input.backend_task_id,
                        metadata.to_string(),
                        now(),
                        active.id
                    ],
                )?;
                transaction.commit()?;
                drop(connection);
                return self.get_binding(&active.id);
            }
            let retain = !system_binding
                && active.loop_item_id.is_some()
                && target_item_id.is_some()
                && input.workflow_node_id.is_none()
                && dispatch.is_none()
                && active.workflow_node_id.is_none()
                && active.dispatch_id.is_none()
                && active.human_assignment_id.is_none();
            related::release(&transaction, &active, retain)?;
        }
        if !system_binding && input.workflow_node_id.is_none() && dispatch.is_none() {
            if let Some(target) = item_id.or(external_item_id) {
                if let Some(id) = related::target(
                    &transaction,
                    &input.device_id,
                    &input.task_id,
                    project_id,
                    target,
                )? {
                    related::activate(&transaction, &id, true)?;
                    transaction.commit()?;
                    drop(connection);
                    return self.get_binding(&id);
                }
            }
        }
        let id = insert_task_binding(
            &transaction,
            local_project_id.as_deref(),
            item_id,
            &input,
            &metadata,
            &now(),
        )?;
        transaction.commit()?;
        drop(connection);
        self.get_binding(&id)
    }

    pub fn ensure_default_work_item_binding(
        &self,
        device_id: &str,
        task_id: &str,
        task_title: &str,
        description: &str,
    ) -> Result<TaskBinding, TaskRuntimeError> {
        validate_name(device_id, "device id")?;
        validate_name(task_id, "task id")?;
        validate_name(task_title, "task title")?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(active) = get_binding_by_kind(&transaction, device_id, task_id, true)? {
            transaction.execute(
                "UPDATE loop_items SET task_title = ?1, updated_at = ?2 WHERE id = ?3",
                params![task_title, now(), active.id],
            )?;
            transaction.commit()?;
            drop(connection);
            return self.get_binding(&active.id);
        }

        let project = get_item_from(&transaction, DEFAULT_WORK_ITEM_PROJECT_ID, "project")?
            .ok_or(TaskRuntimeError::ProjectNotFound)?;
        let sequence = project.next_item_number.unwrap_or(1);
        let item_id = format!("{DEFAULT_WORK_ITEM_PROJECT_KEY}-{sequence}");
        let timestamp = now();
        let mut task_metadata = json!({
            "tags": [],
            "has_additional_context": false,
        });
        task_metadata[RUNTIME_PROJECTION_METADATA_KEY] = json!({
            "source_title": task_title,
            "source_description": description,
        });
        transaction.execute(
            "UPDATE loop_items SET next_item_number = ?1,
                    updated_at = ?2 WHERE id = ?3",
            params![sequence + 1, timestamp, DEFAULT_WORK_ITEM_PROJECT_ID],
        )?;
        transaction.execute(
            "INSERT INTO loop_items (
                id, resource_type, project_space, cloud_project_id, title, description,
                sequence_number, status, priority, sort_order, metadata, version,
                created_at, updated_at
             ) VALUES (?1, 'task', 'default', ?2, ?3, ?4, ?5, 'inbox', 'none',
                       0, ?6, 1, ?7, ?7)",
            params![
                item_id,
                DEFAULT_WORK_ITEM_PROJECT_ID,
                task_title,
                description,
                sequence,
                task_metadata.to_string(),
                timestamp,
            ],
        )?;
        let binding_id = numeric_id();
        let metadata = json!({
            "external_item_id": Value::Null,
            "project_id": DEFAULT_WORK_ITEM_PROJECT_ID,
            "workflow_node_id": Value::Null,
            "workflow_stage_input": Value::Null,
        });
        transaction.execute(
            "INSERT INTO loop_items (
                id, resource_type, project_space, cloud_project_id, loop_item_id,
                task_user_id, device_id, task_id, task_title, linked_by_user_id,
                linked_at, metadata, version, created_at, updated_at
             ) VALUES (?1, 'execution', 'default', ?2, ?3, 0, ?4, ?5, ?6, 0,
                       ?7, ?8, 1, ?7, ?7)",
            params![
                binding_id,
                DEFAULT_WORK_ITEM_PROJECT_ID,
                item_id,
                device_id,
                task_id,
                task_title,
                timestamp,
                metadata.to_string(),
            ],
        )?;
        transaction.commit()?;
        drop(connection);
        self.get_binding(&binding_id)
    }

    pub fn rename_derived_work_item(
        &self,
        device_id: &str,
        task_id: &str,
        source_title: &str,
        title: &str,
    ) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(binding) = get_binding_by_kind(&transaction, device_id, task_id, true)? else {
            return Ok(());
        };
        let Some(item_id) = binding.loop_item_id else {
            return Ok(());
        };
        let changed = transaction.execute(
            "UPDATE loop_items SET title = ?1, updated_at = ?2, version = version + 1,
                 metadata = json_set(metadata, '$.runtime_projection.source_title', ?1)
             WHERE id = ?3 AND resource_type = 'task' AND cloud_project_id = ?4
               AND deleted_at IS NULL AND title = ?5
               AND json_extract(metadata, '$.runtime_projection.source_title') = ?5",
            params![
                title,
                now(),
                item_id,
                DEFAULT_WORK_ITEM_PROJECT_ID,
                source_title
            ],
        )?;
        if changed > 0 {
            transaction.execute(
                "UPDATE loop_items SET task_title = ?1, updated_at = ?2 WHERE id = ?3",
                params![title, now(), binding.id],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn project_bound_task_status(
        &self,
        device_id: &str,
        task_id: &str,
        execution_status: &str,
        observed_at_ms: i64,
    ) -> Result<usize, TaskRuntimeError> {
        self.project_bound_task_statuses(device_id, &[(task_id, execution_status, observed_at_ms)])
    }

    pub fn project_bound_task_statuses(
        &self,
        device_id: &str,
        observations: &[(&str, &str, i64)],
    ) -> Result<usize, TaskRuntimeError> {
        if observations.is_empty() {
            return Ok(0);
        }
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let timestamp = now();
        if observations.len() > 1
            && Self::advance_unchanged_bound_task_observations(
                &transaction,
                device_id,
                observations,
            )?
        {
            transaction.commit()?;
            return Ok(0);
        }
        let mut changed = 0;
        for &(task_id, status, observed_at) in observations {
            changed += Self::project_bound_task_status_in(
                &transaction,
                device_id,
                task_id,
                status,
                observed_at,
                &timestamp,
            )?;
        }
        transaction.commit()?;
        Ok(changed)
    }

    pub fn project_bound_task_status_if_current(
        &self,
        device_id: &str,
        task_id: &str,
        execution_status: &str,
        observed_at_ms: i64,
        revision: Option<&[u8]>,
    ) -> Result<usize, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(revision) = revision {
            let current = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM local_binding_reconciliation
                 WHERE device_id = ?1 AND task_id = ?2 AND revision = ?3)",
                params![device_id, task_id, revision],
                |row| row.get::<_, bool>(0),
            )?;
            if !current {
                return Ok(0);
            }
        }
        let changed = Self::project_bound_task_status_in(
            &transaction,
            device_id,
            task_id,
            execution_status,
            observed_at_ms,
            &now(),
        )?;
        transaction.commit()?;
        Ok(changed)
    }

    /// List refreshes frequently only advance the durable observation watermark.
    /// If an Issue can transition, keep applying observations in order so a
    /// transition and its automations can affect subsequent observations.
    fn advance_unchanged_bound_task_observations(
        transaction: &Connection,
        device_id: &str,
        observations: &[(&str, &str, i64)],
    ) -> Result<bool, TaskRuntimeError> {
        use rusqlite::StatementStatus::{Run, VmStep};

        let profile = std::env::var_os("WEWORK_PROFILE_BOUND_TASK_REFRESH").is_some();
        let mut seen = HashSet::new();
        let mut batch = Vec::with_capacity(observations.len());
        for &(task_id, status, observed_at) in observations {
            if observed_at <= 0 || !seen.insert(task_id) {
                return Ok(false);
            }
            let Some(target) = runtime_observation_target(status) else {
                return Ok(false);
            };
            batch.push((task_id, observed_at, target));
        }
        // Keep bound parameters below the bundled SQLite limit even for large inventories.
        const BATCH_SIZE: usize = 1_000;
        let mut updates = Vec::new();
        let mut running_tasks = HashSet::new();
        let mut statements = 0;
        let mut vm_steps = 0;
        for observations in batch.chunks(BATCH_SIZE) {
            let values = std::iter::repeat_n("(?, ?, ?)", observations.len())
                .collect::<Vec<_>>()
                .join(",");
            let mut lookup = transaction.prepare_cached(&format!(
                "WITH observations(task_id, observed_at, target) AS (VALUES {values})
                 SELECT binding.id, observation.observed_at, observation.target,
                        task.status, observation.task_id
                 FROM observations observation
                 CROSS JOIN loop_items binding INDEXED BY ix_current_task_link
                   ON binding.task_id = observation.task_id
                   AND binding.resource_type = 'execution' AND binding.device_id = ?
                   AND binding.unlinked_at IS NULL AND binding.is_default IS NOT 0 AND binding.loop_item_id IS NOT NULL
                 LEFT JOIN binding_runtime_observations seen ON seen.binding_id=binding.id
                 LEFT JOIN loop_items task ON task.id=binding.loop_item_id AND task.resource_type='task'
                 WHERE json_extract(binding.metadata, '$.workflow_node_id') IS NULL
                   AND (json_type(binding.metadata, '$.execution_id') IS NULL OR NOT EXISTS (
                       SELECT 1 FROM loop_item_executions dispatch_execution
                       WHERE dispatch_execution.id = CAST(
                           json_extract(binding.metadata, '$.execution_id') AS INTEGER
                       )
                   ))
                   AND MAX(COALESCE(seen.observed_at_ms, 0), CAST(COALESCE(
                       json_extract(binding.metadata, '$.runtime_status_observed_at_ms'), 0
                   ) AS INTEGER)) < observation.observed_at",
            ))?;
            if profile {
                lookup.reset_status(Run);
                lookup.reset_status(VmStep);
            }
            let params = observations
                .iter()
                .flat_map(|(id, at, target)| [id as &dyn rusqlite::ToSql, at, target])
                .chain(std::iter::once(&device_id as &dyn rusqlite::ToSql));
            let mut rows = lookup.query(params_from_iter(params))?;
            let mut can_transition = false;
            while let Some(row) = rows.next()? {
                let target = row.get::<_, String>(2)?;
                let current = row.get::<_, Option<String>>(3)?;
                if current.as_deref().is_some_and(|current| {
                    current != target
                        && (target != "in_review" || !matches!(current, "completed" | "in_review"))
                }) {
                    can_transition = true;
                    break;
                }
                updates.push((row.get::<_, String>(0)?, row.get::<_, i64>(1)?));
                if profile && target == "in_progress" {
                    running_tasks.insert(row.get::<_, String>(4)?);
                }
            }
            drop(rows);
            if profile {
                statements += lookup.reset_status(Run);
                vm_steps += lookup.reset_status(VmStep);
            }
            if can_transition {
                if profile {
                    crate::logging::log_executor_event(
                        "bound task status observation probe",
                        &[
                            (
                                "request_id",
                                super::sqlite_request_profile::sqlite_profile_request_id(),
                            ),
                            ("sqlite_statements", statements.to_string()),
                            ("sqlite_vm_steps", vm_steps.to_string()),
                        ],
                    );
                }
                return Ok(false);
            }
        }
        for observations in updates.chunks(BATCH_SIZE) {
            let values = std::iter::repeat_n("(?, ?)", observations.len())
                .collect::<Vec<_>>()
                .join(",");
            let mut update = transaction.prepare_cached(&format!(
                "INSERT INTO binding_runtime_observations(binding_id, observed_at_ms)
                 VALUES {values}
                 ON CONFLICT(binding_id) DO UPDATE SET observed_at_ms=excluded.observed_at_ms",
            ))?;
            if profile {
                update.reset_status(Run);
                update.reset_status(VmStep);
            }
            let params = observations
                .iter()
                .flat_map(|(id, at)| [id as &dyn rusqlite::ToSql, at]);
            update.execute(params_from_iter(params))?;
            if profile {
                statements += update.reset_status(Run);
                vm_steps += update.reset_status(VmStep);
            }
        }
        if profile && !updates.is_empty() {
            crate::logging::log_executor_event(
                "bound task status observation batch",
                &[
                    (
                        "request_id",
                        super::sqlite_request_profile::sqlite_profile_request_id(),
                    ),
                    ("sqlite_statements", statements.to_string()),
                    ("sqlite_vm_steps", vm_steps.to_string()),
                    (
                        "running_task_ids",
                        running_tasks.into_iter().collect::<Vec<_>>().join(","),
                    ),
                ],
            );
        }
        Ok(true)
    }

    fn project_bound_task_status_in(
        transaction: &Connection,
        device_id: &str,
        task_id: &str,
        execution_status: &str,
        observed_at_ms: i64,
        timestamp: &str,
    ) -> Result<usize, TaskRuntimeError> {
        if observed_at_ms <= 0 {
            return Err(TaskRuntimeError::Invalid(
                "runtime task status observation requires a positive timestamp".to_owned(),
            ));
        }
        let next_status = runtime_observation_target(execution_status).ok_or_else(|| {
            TaskRuntimeError::Invalid(format!(
                "unsupported runtime task status '{execution_status}'"
            ))
        })?;
        let preserve_reviewed = next_status == "in_review";
        let candidate_tasks = {
            let mut statement = transaction.prepare_cached(
                "INSERT INTO binding_runtime_observations(binding_id, observed_at_ms)
                 SELECT binding.id, ?1 FROM loop_items binding INDEXED BY ix_current_task_link
                 LEFT JOIN binding_runtime_observations seen ON seen.binding_id=binding.id
                 WHERE binding.resource_type = 'execution'
                   AND binding.device_id = ?2 AND binding.task_id = ?3
                   AND binding.unlinked_at IS NULL AND binding.is_default IS NOT 0 AND binding.loop_item_id IS NOT NULL
                   AND json_extract(binding.metadata, '$.workflow_node_id') IS NULL
                   AND NOT EXISTS (
                       SELECT 1
                       FROM loop_item_executions dispatch_execution
                       WHERE dispatch_execution.id = CAST(
                           json_extract(binding.metadata, '$.execution_id') AS INTEGER
                       )
                   )
                   AND MAX(COALESCE(seen.observed_at_ms, 0), CAST(COALESCE(
                       json_extract(binding.metadata, '$.runtime_status_observed_at_ms'),
                       0
                   ) AS INTEGER)) < ?1
                 ON CONFLICT(binding_id) DO UPDATE SET observed_at_ms=excluded.observed_at_ms
                 RETURNING (
                     SELECT task.id FROM loop_items binding
                     JOIN loop_items task ON task.id=binding.loop_item_id AND task.resource_type='task'
                     WHERE binding.id=binding_runtime_observations.binding_id
                       AND task.status != ?4
                       AND (NOT ?5 OR task.status NOT IN ('completed', 'in_review'))
                 )",
            )?;
            let rows = statement.query_map(
                params![
                    observed_at_ms,
                    device_id,
                    task_id,
                    next_status,
                    preserve_reviewed
                ],
                |row| row.get::<_, Option<String>>(0),
            )?;
            let candidates = rows
                .filter_map(Result::transpose)
                .collect::<Result<std::collections::BTreeSet<_>, _>>()?;
            if std::env::var_os("WEWORK_PROFILE_BOUND_TASK_REFRESH").is_some() {
                crate::logging::log_executor_event(
                    "bound task status lookup",
                    &[
                        (
                            "request_id",
                            super::sqlite_request_profile::sqlite_profile_request_id(),
                        ),
                        ("task_id", task_id.to_owned()),
                        ("execution_status", execution_status.to_owned()),
                        (
                            "sqlite_vm_steps",
                            statement
                                .reset_status(rusqlite::StatementStatus::VmStep)
                                .to_string(),
                        ),
                    ],
                );
            }
            candidates
        };
        let mut changed_tasks = Vec::new();
        for item_id in candidate_tasks {
            let (previous_status, project_id, project_metadata, completed_at) = transaction
                .prepare_cached(
                    "SELECT task.status, project.id, project.metadata, task.completed_at
                     FROM loop_items task
                     LEFT JOIN loop_items project ON project.id = task.cloud_project_id
                       AND project.resource_type = 'project' AND project.deleted_at IS NULL
                     WHERE task.id = ?1 AND task.resource_type = 'task'
                       AND task.deleted_at IS NULL",
                )?
                .query_row([&item_id], |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                    ))
                })
                .optional()?
                .ok_or(TaskRuntimeError::TaskNotFound)?;
            if project_id.is_none() {
                return Err(TaskRuntimeError::ProjectNotFound);
            }
            let project_metadata: Value = serde_json::from_str(
                project_metadata
                    .as_deref()
                    .ok_or(TaskRuntimeError::ProjectNotFound)?,
            )
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            let status = previous_status.as_deref().map(|current| {
                project_status::runtime_transition_status(&project_metadata, current, next_status)
            });
            if status == previous_status.as_deref() {
                continue;
            }
            transaction
                .prepare_cached(
                    "UPDATE loop_items
                 SET status = ?1,
                     completed_at = CASE WHEN ?1 = 'completed' THEN ?2 ELSE NULL END,
                     metadata = CASE
                         WHEN ?4 AND cloud_project_id != ?5
                             THEN json_set(metadata, '$.is_unread', json('true'))
                         ELSE metadata
                     END,
                     sort_order = 0, version = version + 1, updated_at = ?2
                 WHERE id = ?3",
                )?
                .execute(params![
                    status,
                    timestamp,
                    item_id,
                    preserve_reviewed,
                    DEFAULT_WORK_ITEM_PROJECT_ID
                ])?;
            if status == Some("in_progress")
                && project_id.as_deref() != Some(DEFAULT_WORK_ITEM_PROJECT_ID)
            {
                transaction.execute(
                    "INSERT INTO local_issue_progress(item_id, previous_status, completed_at)
                     VALUES (?1,?2,?3)",
                    params![item_id, previous_status, completed_at],
                )?;
            }
            changed_tasks.push((item_id, previous_status));
        }
        for (item_id, previous) in &changed_tasks {
            local_automation::on_status_changed(transaction, item_id, previous.as_deref(), None)?;
        }
        Ok(changed_tasks.len())
    }

    pub fn list_task_bindings(&self, item_id: &str) -> Result<Vec<TaskBinding>, TaskRuntimeError> {
        self.list_task_bindings_batch(&[item_id.to_owned()])
    }

    pub fn list_task_bindings_batch(
        &self,
        item_ids: &[String],
    ) -> Result<Vec<TaskBinding>, TaskRuntimeError> {
        let connection = self.connection()?;
        Self::list_task_bindings_from(&connection, item_ids)
    }

    pub(super) fn list_task_bindings_from(
        connection: &Connection,
        item_ids: &[String],
    ) -> Result<Vec<TaskBinding>, TaskRuntimeError> {
        let item_ids = item_ids
            .iter()
            .map(|item_id| item_id.trim())
            .filter(|item_id| !item_id.is_empty())
            .collect::<HashSet<_>>();
        if item_ids.is_empty() {
            return Ok(Vec::new());
        }
        let placeholders = std::iter::repeat_n("?", item_ids.len())
            .collect::<Vec<_>>()
            .join(", ");
        let mut statement = connection.prepare(&format!(
            "SELECT {TASK_BINDING_COLUMNS}
             FROM loop_items INDEXED BY ix_issue_link_target
             WHERE resource_type = 'execution' AND unlinked_at IS NULL
               AND COALESCE(loop_item_id,CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.external_item_id') END) IN ({placeholders})
             ORDER BY linked_at DESC"
        ))?;
        let parameters = item_ids.iter().copied();
        let rows = statement.query_map(params_from_iter(parameters), map_task_binding)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(TaskRuntimeError::from)
    }

    pub fn find_task_binding(
        &self,
        device_id: &str,
        task_id: &str,
    ) -> Result<TaskBinding, TaskRuntimeError> {
        let connection = self.connection()?;
        get_effective_binding(&connection, device_id, task_id)?
            .ok_or(TaskRuntimeError::TaskNotFound)
    }

    pub fn find_system_task_binding(
        &self,
        device_id: &str,
        task_id: &str,
    ) -> Result<TaskBinding, TaskRuntimeError> {
        let connection = self.connection()?;
        get_binding_by_kind(&connection, device_id, task_id, true)?
            .ok_or(TaskRuntimeError::TaskNotFound)
    }

    pub fn find_user_task_binding(
        &self,
        device_id: &str,
        task_id: &str,
    ) -> Result<TaskBinding, TaskRuntimeError> {
        let connection = self.connection()?;
        get_binding_by_kind(&connection, device_id, task_id, false)?
            .ok_or(TaskRuntimeError::TaskNotFound)
    }

    pub fn unlink_issue(
        &self,
        device_id: &str,
        task_id: &str,
        project: &str,
        item: &str,
    ) -> Result<bool, TaskRuntimeError> {
        if project == DEFAULT_WORK_ITEM_PROJECT_ID {
            return Err(TaskRuntimeError::Invalid(
                "Cannot unlink a system Issue".into(),
            ));
        }
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(id) = related::target(&tx, device_id, task_id, project, item)? else {
            return Ok(false);
        };
        if let Some(active) =
            get_binding_by_kind(&tx, device_id, task_id, false)?.filter(|b| b.id == id)
        {
            related::remove_current(&tx, &active)?;
        } else {
            tx.execute(
                "UPDATE loop_items SET unlinked_at=?1,updated_at=?1 WHERE id=?2 AND is_default=0 AND unlinked_at IS NULL",
                params![now(),id],
            )?;
        }
        tx.commit()?;
        Ok(true)
    }

    pub fn unbind_task(
        &self,
        device_id: &str,
        task_id: &str,
        item_id: Option<&str>,
    ) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(active) = get_binding_by_kind(&tx, device_id, task_id, false)? {
            if item_id.is_none() || active.loop_item_id.as_deref() == item_id {
                related::remove_current(&tx, &active)?;
            } else if let Some(item) = item_id {
                tx.execute(
                    "UPDATE loop_items INDEXED BY ix_issue_link_target SET unlinked_at=?1,updated_at=?1
                         WHERE resource_type='execution' AND device_id=?2 AND task_id=?3
                         AND is_default=0 AND unlinked_at IS NULL AND
                         COALESCE(loop_item_id,CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.external_item_id') END)=?4",
                    params![now(), device_id, task_id, item],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    fn get_binding(&self, id: &str) -> Result<TaskBinding, TaskRuntimeError> {
        let connection = self.connection()?;
        connection
            .query_row(
                &format!(
                    "SELECT {TASK_BINDING_COLUMNS}
                 FROM loop_items WHERE id = ?1 AND resource_type = 'execution'",
                ),
                [id],
                map_task_binding,
            )
            .optional()?
            .ok_or(TaskRuntimeError::TaskNotFound)
    }
}

fn runtime_observation_target(status: &str) -> Option<&'static str> {
    match status {
        "queued" | "pending" => Some("pending"),
        "running" => Some("in_progress"),
        "done" | "completed" | "succeeded" | "failed" | "cancelled" | "canceled"
        | "interrupted" | "error" => Some("in_review"),
        "archived" => Some("completed"),
        _ => None,
    }
}
