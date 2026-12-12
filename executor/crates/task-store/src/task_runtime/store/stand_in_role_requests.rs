//! Reserve the task address before either executor can start the work.
use super::*;

mod admission;
mod ledger;
mod replica;

const ROLE_REQUESTS_FOR_CONVERSATION_SQL: &str = "SELECT id,created_at,metadata FROM loop_items
 WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
   AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.intent.sourceDevice')=?2
   AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
 ORDER BY json_extract(metadata,'$.resultReceipt') IS NULL DESC,created_at DESC,id DESC LIMIT 64";

fn effective_intent(intent: &Value) -> Value {
    let mut effective = intent.clone();
    if let Some(object) = effective.as_object_mut() {
        object.remove("requestBrief");
    }
    effective
}

impl LocalTaskStore {
    pub fn matching_stand_in_role_request(
        &self,
        id: &str,
        user: i64,
        intent: &Value,
        cancelling: Option<bool>,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        Ok(self.stand_in_role_request(id, user)?.filter(|row| {
            row["intent"] == *intent
                && row["terminalError"].is_null()
                && cancelling.is_none_or(|expected| (row["cancelRequested"] == true) == expected)
        }))
    }

    pub fn matching_verified_stand_in_role_request(
        &self,
        id: &str,
        user: i64,
        intent: &Value,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        self.matching_stand_in_role_request(id, user, &effective_intent(intent), Some(false))
    }

    pub fn record_stand_in_role_task_address(
        &self,
        id: &str,
        user: i64,
        attempt: u64,
        device: &str,
    ) -> Result<(), TaskRuntimeError> {
        let changed = self.connection()?.execute(
            "UPDATE loop_items SET metadata=json_remove(json_set(metadata,'$.taskAddress',json_object('deviceId',?3,'taskId',?1)),'$.lastError','$.retryAt'),updated_at=?4
             WHERE id=?1 AND resource_type='stand_in_role_request' AND json_extract(metadata,'$.userId')=?2
               AND coalesce(json_extract(metadata,'$.attempt'),0)=?5
               AND (json_type(metadata,'$.preparedCoordination') IS NULL
                    OR json_type(metadata,'$.preparedCoordination.activatedReceipt')='text')
               AND json_extract(metadata,'$.intent.targetDevice')=?3 AND json_extract(metadata,'$.terminalError') IS NULL",
            params![id, user, device, now(), attempt],
        )?;
        if changed == 0 {
            return Err(TaskRuntimeError::TaskNotFound);
        }
        Ok(())
    }

    pub fn pending_remote_stand_in_role_requests(
        &self,
        user: i64,
        device: &str,
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id,metadata FROM loop_items
             WHERE resource_type='stand_in_role_request'
               AND json_extract(metadata,'$.userId')=?1
               AND json_extract(metadata,'$.intent.sourceDevice')=?2
               AND json_extract(metadata,'$.intent.sourceRoute') IS NOT NULL
               AND json_extract(metadata,'$.taskAddress') IS NULL
               AND json_extract(metadata,'$.terminalError') IS NULL
               AND (json_type(metadata,'$.preparedCoordination') IS NULL
                    OR json_type(metadata,'$.preparedCoordination.activatedReceipt')='text')
               AND coalesce(json_extract(metadata,'$.cancelRequested'),0)=0
               AND (coalesce(json_array_length(metadata,'$.intent.dependsOn'),0)=0
                    OR json_type(metadata,'$.dependencyEvidence')='array')
               AND coalesce(json_extract(metadata,'$.retryAt'),0)<=?3
             ORDER BY coalesce(json_extract(metadata,'$.retryAt'),0),created_at,id LIMIT 4",
        )?;
        let rows = statement.query_map(params![user, device, Utc::now().timestamp()], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.map(|row| {
            let (id, raw) = row?;
            let metadata = serde_json::from_str(&raw)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            Ok((id, metadata))
        })
        .collect()
    }

    pub fn stand_in_role_request(
        &self,
        id: &str,
        user: i64,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        let raw: Option<String> = self.connection()?.query_row(
            "SELECT metadata FROM loop_items WHERE id=?1 AND resource_type='stand_in_role_request'
               AND json_extract(metadata,'$.userId')=?2",
            params![id,user], |row| row.get(0),
        ).optional()?;
        raw.map(|raw| serde_json::from_str(&raw))
            .transpose()
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
    }

    pub fn stand_in_role_requests_by_ids(
        &self,
        user: i64,
        ids: &[&str],
    ) -> Result<HashMap<String, Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare("SELECT item.id,item.metadata FROM json_each(?1) AS target CROSS JOIN loop_items AS item ON item.id=target.value WHERE target.type='text' AND item.resource_type='stand_in_role_request' AND json_extract(item.metadata,'$.userId')=?2")?;
        let rows = statement.query_map(params![json!(ids).to_string(), user], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.map(|row| {
            let (id, raw) = row?;
            let value = serde_json::from_str(&raw)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            Ok((id, value))
        })
        .collect()
    }

    pub fn pending_stand_in_role_dependencies(
        &self,
        device: &str,
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id,metadata FROM loop_items WHERE resource_type='stand_in_role_request'
               AND json_extract(metadata,'$.intent.sourceDevice')=?1
               AND (json_array_length(metadata,'$.intent.dependsOn')>0
                    OR (json_extract(metadata,'$.intent.sourceRoute') IS NULL
                        AND (json_extract(metadata,'$.intent.roleId')='@primary'
                            OR json_extract(metadata,'$.attempt')>0 OR json_extract(metadata,'$.lastError') IS NOT NULL
                            OR json_extract(metadata,'$.terminalError') IS NOT NULL)))
               AND (json_extract(metadata,'$.intent.sourceRoute') IS NULL
                    OR json_type(metadata,'$.dependencyEvidence') IS NULL)
               AND json_extract(metadata,'$.taskAddress') IS NULL
               AND (json_type(metadata,'$.preparedCoordination') IS NULL
                    OR json_type(metadata,'$.preparedCoordination.activatedReceipt')='text')
               AND (json_extract(metadata,'$.terminalError') IS NULL
                    OR (json_extract(metadata,'$.intent.sourceRoute') IS NULL
                        AND json_extract(metadata,'$.resultReceipt') IS NULL))
               AND coalesce(json_extract(metadata,'$.cancelRequested'),0)=0
               AND coalesce(json_extract(metadata,'$.dependencyCheckAt'),0)<=?2
               AND coalesce(json_extract(metadata,'$.retryAt'),0)<=?2
             ORDER BY coalesce(json_extract(metadata,'$.dependencyCheckAt'),0),created_at,id LIMIT 8",
        )?;
        let rows = statement.query_map(params![device, Utc::now().timestamp()], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.map(|row| {
            let (id, raw) = row?;
            let metadata = serde_json::from_str(&raw)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            Ok((id, metadata))
        })
        .collect()
    }

    pub fn record_stand_in_role_dependency_state(
        &self,
        id: &str,
        user: i64,
        attempt: u64,
        status: &str,
        evidence: Option<&Value>,
    ) -> Result<bool, TaskRuntimeError> {
        Ok(self.connection()?.execute(
            "UPDATE loop_items SET metadata=CASE WHEN ?4 IS NULL
                  THEN json_set(metadata,'$.dependencyStatus',?3,'$.dependencyCheckAt',?5)
                  ELSE json_set(metadata,'$.dependencyStatus',?3,'$.dependencyEvidence',json(?4))
                  END,updated_at=?6
              WHERE id=?1 AND resource_type='stand_in_role_request'
                AND json_extract(metadata,'$.userId')=?2
                AND coalesce(json_extract(metadata,'$.attempt'),0)=?7
                AND json_type(metadata,'$.dependencyEvidence') IS NULL
                AND coalesce(json_extract(metadata,'$.cancelRequested'),0)=0",
            params![
                id,
                user,
                status,
                evidence.map(Value::to_string),
                Utc::now().timestamp() + 5,
                now(),
                attempt
            ],
        )? == 1)
    }

    /// Latch cancellation before a queued dispatch can be reconciled again.
    /// Keep accepted addresses and immutable intents for delivery of the stop.
    pub fn request_stand_in_role_cancellation(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
        root: &str,
        branch: Option<&str>,
    ) -> Result<Vec<String>, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Pending continuations can belong to completed tasks. Cancel the plan
        // independently of the old result and release its trigger's quota.
        let mut statement = tx.prepare(
            "SELECT id,json_extract(metadata,'$.pendingPreparedCoordination') FROM loop_items
             WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
               AND json_extract(metadata,'$.userId')=?1
               AND json_extract(metadata,'$.intent.sourceDevice')=?2
               AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
               AND json_extract(metadata,'$.root')=?4
               AND json_type(metadata,'$.pendingPreparedCoordination')='object'
               AND (?5 IS NULL OR id=?5 OR EXISTS (
                   SELECT 1 FROM json_each(metadata,'$.intent.roleDelegation.ancestors')
                    WHERE value=?5 AND type='text'))",
        )?;
        let pending = statement
            .query_map(params![user, device, conversation, root, branch], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(statement);
        for (id, pending) in pending {
            let pending = serde_json::from_str(&pending)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            admission::unlink_pending_prepared_target(&tx, user, &id, &pending)?;
            tx.execute(
                "UPDATE loop_items SET metadata=json_remove(metadata,'$.pendingPreparedCoordination'),updated_at=?2 WHERE id=?1",
                params![id, now()],
            )?;
        }
        if branch.is_none() {
            // Preserve terminal results, but latch group cancellation for future admission.
            let mut statement = tx.prepare(
                "UPDATE loop_items SET metadata=json_set(metadata,'$.cancelGroup',json('true')), updated_at=?5
                  WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
                    AND json_extract(metadata,'$.userId')=?1
                    AND json_extract(metadata,'$.intent.sourceDevice')=?2
                    AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
                    AND json_extract(metadata,'$.root')=?4
                    AND (json_extract(metadata,'$.terminalError') IS NOT NULL OR json_extract(metadata,'$.resultReceipt') IS NOT NULL)
                    AND coalesce(json_extract(metadata,'$.cancelGroup'),0)=0
                  RETURNING id,coalesce(json_extract(metadata,'$.attempt'),0),json_extract(metadata,'$.preparedTargets')",
            )?;
            let rows = statement
                .query_map(params![user, device, conversation, root, now()], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, u64>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            drop(statement);
            for (source, attempt, targets) in rows {
                if let Some(targets) = targets {
                    let targets = serde_json::from_str(&targets)
                        .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
                    admission::block_prepared_targets(&tx, user, &source, attempt, &targets)?;
                }
            }
        }
        let mut statement = tx.prepare(
            "UPDATE loop_items SET metadata=json_remove(CASE WHEN ?5 IS NULL
                    THEN json_set(metadata,'$.cancelRequested',json('true'),'$.cancelGroup',json('true'))
                    ELSE json_set(metadata,'$.cancelRequested',json('true')) END,'$.retryAt'),
                                     updated_at=?6
             WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
               AND json_extract(metadata,'$.userId')=?1
               AND json_extract(metadata,'$.intent.sourceDevice')=?2
               AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
               AND json_extract(metadata,'$.root')=?4
               AND json_extract(metadata,'$.terminalError') IS NULL
               AND json_extract(metadata,'$.resultReceipt') IS NULL
               AND (coalesce(json_extract(metadata,'$.cancelRequested'),0)=0
                    OR (?5 IS NULL AND coalesce(json_extract(metadata,'$.cancelGroup'),0)=0))
               AND (?5 IS NULL OR id=?5 OR EXISTS (
                   SELECT 1 FROM json_each(metadata,'$.intent.roleDelegation.ancestors')
                    WHERE value=?5 AND type='text'))
             RETURNING id,coalesce(json_extract(metadata,'$.attempt'),0),json_extract(metadata,'$.preparedTargets')",
        )?;
        let rows = statement.query_map(
            params![user, device, conversation, root, branch, now()],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, u64>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )?;
        let rows = rows.collect::<Result<Vec<_>, _>>()?;
        drop(statement);
        let mut cancelled = Vec::with_capacity(rows.len());
        for (id, attempt, targets) in rows {
            if let Some(targets) = targets {
                let targets = serde_json::from_str(&targets)
                    .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
                admission::block_prepared_targets(&tx, user, &id, attempt, &targets)?;
            }
            cancelled.push(id);
        }
        tx.commit()?;
        Ok(cancelled)
    }

    pub fn owns_stand_in_role_branch(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
        root: &str,
        branch: &str,
    ) -> Result<bool, TaskRuntimeError> {
        Ok(self.connection()?.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM loop_items
                 WHERE id=?5 AND resource_type='stand_in_role_request'
                   AND json_extract(metadata,'$.userId')=?1
                   AND json_extract(metadata,'$.intent.sourceDevice')=?2
                   AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
                   AND json_extract(metadata,'$.root')=?4
             )",
            params![user, device, conversation, root, branch],
            |row| row.get(0),
        )?)
    }

    pub fn remote_stand_in_role_requests(
        &self,
        user: i64,
        device: &str,
        root: &str,
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        self.remote_stand_in_role_requests_for_roots(user, device, &[root])
    }

    pub fn remote_stand_in_role_requests_for_roots(
        &self,
        user: i64,
        device: &str,
        roots: &[&str],
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        self.stand_in_role_result_requests(user, device, roots, false)
    }

    pub fn role_completion_requests_for_roots(
        &self,
        user: i64,
        device: &str,
        roots: &[&str],
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        self.stand_in_role_result_requests(user, device, roots, true)
    }

    fn stand_in_role_result_requests(
        &self,
        user: i64,
        device: &str,
        roots: &[&str],
        include_local_retries: bool,
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id,metadata FROM loop_items WHERE resource_type='stand_in_role_request'
             AND json_valid(metadata) AND json_extract(metadata,'$.userId')=?1
             AND json_extract(metadata,'$.intent.sourceDevice')=?2
             AND json_extract(metadata,'$.root') IN (SELECT value FROM json_each(?3) WHERE type='text')
             AND (json_extract(metadata,'$.intent.sourceRoute') IS NOT NULL
                  OR (json_array_length(metadata,'$.intent.dependsOn')>0
                      AND json_extract(metadata,'$.taskAddress') IS NULL
                      AND coalesce(json_extract(metadata,'$.cancelRequested'),0)=0)
                  OR (?4 AND json_extract(metadata,'$.attempt')>0
                      AND (coalesce(json_extract(metadata,'$.cancelRequested'),0)=0
                           OR json_extract(metadata,'$.resultReceipt') IS NULL)))
             ORDER BY created_at,id",
        )?;
        let rows = statement.query_map(
            params![
                user,
                device,
                json!(roots).to_string(),
                include_local_retries
            ],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )?;
        rows.map(|row| {
            let (id, raw) = row?;
            let metadata = serde_json::from_str(&raw)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            Ok((id, metadata))
        })
        .collect()
    }

    pub fn mark_inbound_stand_in_role_cancellation(
        &self,
        id: &str,
        user: i64,
        attempt: u64,
    ) -> Result<(), TaskRuntimeError> {
        let changed = self.connection()?.execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.cancelRequested',json('true')),updated_at=?3
             WHERE id=?1 AND resource_type='stand_in_role_request' AND json_extract(metadata,'$.userId')=?2
               AND coalesce(json_extract(metadata,'$.attempt'),0)=?4",
            params![id, user, now(), attempt],
        )?;
        if changed == 0 {
            return Err(TaskRuntimeError::VersionConflict);
        }
        Ok(())
    }

    /// Returns whether the cancellation applies to the entire original request.
    pub fn stand_in_role_cancellation(
        &self,
        id: &str,
        user: i64,
    ) -> Result<Option<bool>, TaskRuntimeError> {
        Ok(self
            .connection()?
            .query_row(
                "SELECT coalesce(json_extract(metadata,'$.cancelGroup'),0) FROM loop_items
             WHERE id=?1 AND resource_type='stand_in_role_request'
               AND json_extract(metadata,'$.userId')=?2
               AND json_extract(metadata,'$.cancelRequested')=1",
                params![id, user],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn pending_local_stand_in_role_cancellations(
        &self,
        device: &str,
    ) -> Result<Vec<(String, i64, u64)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id,json_extract(metadata,'$.userId'),coalesce(json_extract(metadata,'$.attempt'),0) FROM loop_items
             WHERE resource_type='stand_in_role_request'
               AND json_extract(metadata,'$.intent.sourceDevice')=?1
               AND json_extract(metadata,'$.intent.targetDevice')=?1
               AND json_extract(metadata,'$.cancelRequested')=1
               AND json_extract(metadata,'$.resultReceipt') IS NULL
               AND coalesce(json_extract(metadata,'$.retryAt'),0)<=?2
             ORDER BY updated_at,id LIMIT 8",
        )?;
        let rows = statement.query_map(params![device, Utc::now().timestamp()], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn has_pending_stand_in_role_descendant_cancellations(
        &self,
        user: i64,
        device: &str,
        root: &str,
        branch: &str,
    ) -> Result<bool, TaskRuntimeError> {
        Ok(self.connection()?.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM loop_items
                 WHERE resource_type='stand_in_role_request'
                   AND json_extract(metadata,'$.userId')=?1
                   AND json_extract(metadata,'$.intent.sourceDevice')=?2
                   AND json_extract(metadata,'$.root')=?3
                   AND json_extract(metadata,'$.cancelRequested')=1
                   AND json_extract(metadata,'$.resultReceipt') IS NULL
                   AND EXISTS (SELECT 1 FROM json_each(metadata,'$.intent.roleDelegation.ancestors')
                               WHERE type='text' AND value=?4)
             )",
            params![user, device, root, branch],
            |row| row.get(0),
        )?)
    }

    pub fn record_stand_in_role_route_failure(
        &self,
        id: &str,
        user: i64,
        attempt: u64,
        code: &str,
        retryable: bool,
    ) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let targets: Option<Option<String>> = tx.query_row(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.lastError',?3,'$.retryAt',?4,'$.terminalError',?5),updated_at=?6
             WHERE id=?1 AND resource_type='stand_in_role_request' AND json_extract(metadata,'$.userId')=?2
               AND coalesce(json_extract(metadata,'$.attempt'),0)=?7
               AND json_extract(metadata,'$.taskAddress') IS NULL
               AND coalesce(json_extract(metadata,'$.cancelRequested'),0)=0
             RETURNING json_extract(metadata,'$.preparedTargets')",
            params![id, user, code, Utc::now().timestamp() + 15, (!retryable).then_some(code), now(), attempt],
            |row| row.get(0),
        ).optional()?;
        if !retryable {
            if let Some(Some(targets)) = targets {
                let targets = serde_json::from_str(&targets)
                    .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
                admission::block_prepared_targets(&tx, user, id, attempt, &targets)?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn role_requests_for_conversation(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
    ) -> Result<Vec<(String, String, Value)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(ROLE_REQUESTS_FOR_CONVERSATION_SQL)?;
        let rows = statement.query_map(params![user, device, conversation], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.map(|row| {
            let (id, created_at, raw) = row?;
            let metadata = serde_json::from_str(&raw)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            Ok((id, created_at, metadata))
        })
        .collect()
    }

    /// Read the identity of each direct assignment, including work routed to another device.
    pub fn direct_role_request_page(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
        before: Option<(&str, &str)>,
    ) -> Result<Value, TaskRuntimeError> {
        self.direct_role_request_page_with_details(user, device, conversation, before, false)
            .map(|(page, _)| page)
    }

    /// The caller projects the recorded requests into an authorized status view.
    pub fn direct_role_request_details_page(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
        before: Option<(&str, &str)>,
    ) -> Result<(Value, Vec<String>), TaskRuntimeError> {
        self.direct_role_request_page_with_details(user, device, conversation, before, true)
    }

    fn direct_role_request_page_with_details(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
        before: Option<(&str, &str)>,
        include_details: bool,
    ) -> Result<(Value, Vec<String>), TaskRuntimeError> {
        const PAGE: usize = 20;
        let range = if before.is_some() {
            "AND (created_at,id)<(?5,?6)"
        } else {
            ""
        };
        let details_column = if include_details { ",metadata" } else { "" };
        let connection = self.connection()?;
        let mut statement = connection.prepare(&format!(
            "SELECT id,created_at,json_extract(metadata,'$.intent.roleId'),json_extract(metadata,'$.intent.title'),
                    CASE WHEN json_extract(metadata,'$.resultReceipt') IS NOT NULL
                         THEN json_extract(metadata,'$.resultStatus') END {details_column}
             FROM loop_items WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
               AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.intent.sourceDevice')=?2
               AND json_extract(metadata,'$.intent.sourceTaskId')=?3
               AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
               {range} ORDER BY created_at DESC,id DESC LIMIT ?4"
        ))?;
        let mut rows = if let Some((created, id)) = before {
            statement.query(params![user, device, conversation, PAGE + 1, created, id])?
        } else {
            statement.query(params![user, device, conversation, PAGE + 1])?
        };
        let mut tasks = Vec::new();
        let mut details = Vec::new();
        let mut next_cursor = None;
        while let Some(row) = rows.next()? {
            if tasks.len() == PAGE {
                let last: &Value = &tasks[PAGE - 1];
                next_cursor = Some(json!([last["createdAt"], last["taskId"]]).to_string());
                break;
            }
            let mut task = json!({"taskId":row.get::<_, String>(0)?, "createdAt":row.get::<_, String>(1)?,
                "roleId":row.get::<_, String>(2)?, "title":row.get::<_, Option<String>>(3)?});
            if let Some(status) = row.get::<_, Option<String>>(4)? {
                task["recordedResultStatus"] = json!(status);
            }
            if include_details {
                details.push(row.get::<_, String>(5)?);
            }
            tasks.push(task);
        }
        Ok((json!({"tasks":tasks,"nextCursor":next_cursor}), details))
    }

    /// Indexed lookup of unsettled direct role requests spawned from a parent conversation.
    pub fn direct_role_requests_for_parent(
        &self,
        user: i64,
        device: &str,
        parent: &str,
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id,metadata FROM loop_items WHERE resource_type='stand_in_role_request'
             AND json_valid(metadata)
             AND json_extract(metadata,'$.userId')=?1
             AND json_extract(metadata,'$.intent.sourceDevice')=?2
             AND json_extract(metadata,'$.intent.sourceTaskId')=?3
             AND (json_extract(metadata,'$.resultReceipt') IS NULL
                  OR coalesce(json_extract(metadata,'$.resultConsumedReceipt'),'')
                     != json_extract(metadata,'$.resultReceipt'))
             ORDER BY created_at DESC,id DESC",
        )?;
        let rows = statement.query_map(params![user, device, parent], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.map(|item| {
            let (id, raw) = item?;
            let metadata = serde_json::from_str(&raw)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            Ok((id, metadata))
        })
        .collect()
    }

    pub fn mark_stand_in_role_result_consumed(
        &self,
        user: i64,
        device: &str,
        parent: &str,
        child: Option<&str>,
        receipt: &str,
        expected_attempt: Option<u64>,
    ) -> Result<usize, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut statement = tx.prepare(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.resultConsumedReceipt',?5),updated_at=?6
             WHERE resource_type='stand_in_role_request'
               AND json_valid(metadata)
               AND json_extract(metadata,'$.userId')=?1
               AND json_extract(metadata,'$.intent.sourceDevice')=?2
               AND json_extract(metadata,'$.intent.sourceTaskId')=?3
               AND ((?4 IS NOT NULL AND id=?4)
                    OR json_extract(metadata,'$.resultReceipt')=?5)
             RETURNING id,coalesce(json_extract(metadata,'$.attempt'),0),json_extract(metadata,'$.preparedTargets'),
               CASE WHEN json_extract(metadata,'$.intent.sourceRoute') IS NOT NULL AND
               (json_extract(metadata,'$.resultReceipt')=?5 OR json_extract(metadata,'$.pendingResult.resultId')=?5) THEN 1 ELSE 0 END",
        )?;
        let rows = statement
            .query_map(
                params![user, device, parent, child, receipt, now()],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, u64>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, bool>(3)?,
                    ))
                },
            )?
            .collect::<Result<Vec<_>, _>>()?;
        drop(statement);
        for (id, attempt, targets, remote_receipt_matches) in &rows {
            if expected_attempt == Some(*attempt) || *remote_receipt_matches {
                if let Some(targets) = targets {
                    let targets = serde_json::from_str(targets)
                        .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
                    admission::block_prepared_targets(&tx, user, id, *attempt, &targets)?;
                }
            }
        }
        tx.commit()?;
        Ok(rows.len())
    }

    pub fn due_remote_stand_in_role_results(
        &self,
        user: i64,
        device: &str,
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id,metadata FROM loop_items WHERE resource_type='stand_in_role_request'
             AND json_extract(metadata,'$.userId')=?1
             AND json_extract(metadata,'$.intent.sourceDevice')=?2
             AND json_extract(metadata,'$.intent.sourceRoute') IS NOT NULL
             AND (json_extract(metadata,'$.taskAddress') IS NOT NULL
                  OR json_extract(metadata,'$.terminalError') IS NOT NULL
                  OR json_extract(metadata,'$.cancelRequested')=1)
             AND json_extract(metadata,'$.resultReceipt') IS NULL
             AND coalesce(json_extract(metadata,'$.retryAt'),0)<=?3
             ORDER BY coalesce(json_extract(metadata,'$.retryAt'),0),created_at,id LIMIT 4",
        )?;
        let rows = statement.query_map(params![user, device, Utc::now().timestamp()], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.map(|row| {
            let (id, raw) = row?;
            let metadata = serde_json::from_str(&raw)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            Ok((id, metadata))
        })
        .collect()
    }

    pub fn wake_remote_stand_in_role_result(
        &self,
        id: &str,
        user: i64,
        source: &str,
        target: [&str; 2],
        attempt: u64,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        let row: Option<String> = self.connection()?.query_row(
            "UPDATE loop_items SET metadata=json_remove(json_set(metadata,'$.wokenResultAttempt',?6),'$.retryAt')
             WHERE id=?1 AND resource_type='stand_in_role_request'
               AND json_extract(metadata,'$.userId')=?2
               AND json_extract(metadata,'$.intent.sourceDevice')=?3
               AND json_extract(metadata,'$.intent.sourceRoute') IS NOT NULL
               AND json_extract(metadata,'$.intent.targetDevice') IN (?4,?5)
               AND json_extract(metadata,'$.taskAddress.deviceId')=json_extract(metadata,'$.intent.targetDevice')
               AND coalesce(json_extract(metadata,'$.attempt'),0)=?6
               AND coalesce(json_extract(metadata,'$.wokenResultAttempt'),-1)<>?6
               AND coalesce(json_extract(metadata,'$.cancelRequested'),0)=0
               AND json_extract(metadata,'$.resultReceipt') IS NULL RETURNING metadata",
            params![id, user, source, target[0], target[1], attempt],
            |row| row.get(0),
        ).optional()?;
        row.map(|raw| serde_json::from_str(&raw))
            .transpose()
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
    }

    pub fn record_remote_stand_in_role_result(
        &self,
        id: &str,
        user: i64,
        attempt: u64,
        status: &str,
        receipt: Option<&str>,
    ) -> Result<(), TaskRuntimeError> {
        // An initial status read can race a fast completion. Recheck once before
        // using the normal backoff in case the terminal hint was lost.
        let current_time = Utc::now().timestamp();
        const FIRST_RUNNING_RECHECK_SECONDS: i64 = 1;
        const RESULT_RETRY_SECONDS: i64 = 15;
        self.connection()?.execute(
            "UPDATE loop_items SET metadata=CASE WHEN ?5 IS NOT NULL
               THEN json_remove(json_set(metadata,'$.resultStatus',?3,'$.resultReceipt',?5,
                   '$.resolvedResult',json_extract(metadata,'$.pendingResult')),'$.pendingResult','$.retryAt')
               ELSE json_set(metadata,'$.resultStatus',?3,'$.retryAt',
                   CASE WHEN ?3='running' AND json_extract(metadata,'$.resultStatus') IS NULL
                        THEN ?8 ELSE ?4 END) END,updated_at=?6
             WHERE id=?1 AND resource_type='stand_in_role_request' AND json_extract(metadata,'$.userId')=?2 AND coalesce(json_extract(metadata,'$.attempt'),0)=?7
               AND json_extract(metadata,'$.resultReceipt') IS NULL",
            params![
                id,
                user,
                status,
                current_time + RESULT_RETRY_SECONDS,
                receipt,
                now(),
                attempt,
                current_time + FIRST_RUNNING_RECHECK_SECONDS,
            ],
        )?;
        Ok(())
    }

    pub fn stage_remote_stand_in_role_result(
        &self,
        id: &str,
        user: i64,
        attempt: u64,
        result: &Value,
    ) -> Result<bool, TaskRuntimeError> {
        Ok(self.connection()?.execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.pendingResult',json(?3),'$.resultStatus',?4),updated_at=?5
             WHERE id=?1 AND resource_type='stand_in_role_request' AND json_extract(metadata,'$.userId')=?2
               AND coalesce(json_extract(metadata,'$.attempt'),0)=?6
               AND json_extract(metadata,'$.resultReceipt') IS NULL
               AND (json_extract(metadata,'$.pendingResult') IS NULL
                    OR json_extract(metadata,'$.pendingResult')=json(?3))",
            params![id,user,result.to_string(),result["status"].as_str(),now(),attempt],
        )? == 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reservation_survives_reopen_and_binds_retries_to_the_original_target() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.sqlite");
        let intent = json!({"sourceDevice":"desktop","targetDevice":"cloud","roleId":"writer"});
        LocalTaskStore::open(&path)
            .unwrap()
            .reserve_stand_in_role_request("first", 7, "request", &intent, 1)
            .unwrap();
        let store = LocalTaskStore::open(path).unwrap();
        assert!(matches!(
            store.record_stand_in_role_task_address("first", 7, 0, "another-device"),
            Err(TaskRuntimeError::TaskNotFound)
        ));
        store
            .record_stand_in_role_task_address("first", 7, 0, "cloud")
            .unwrap();
        store
            .reserve_stand_in_role_request("first", 7, "request", &intent, 1)
            .unwrap();
        let mut other_target = intent.clone();
        other_target["targetDevice"] = json!("another-device");
        assert!(matches!(
            store.reserve_stand_in_role_request("first", 7, "request", &other_target, 1),
            Err(TaskRuntimeError::VersionConflict)
        ));
        assert!(matches!(
            store.reserve_stand_in_role_request("second", 7, "request", &intent, 1),
            Err(TaskRuntimeError::StandInRoleRequestLimit)
        ));
        store
            .reserve_stand_in_role_request("unrelated", 8, "request", &intent, 1)
            .unwrap();
    }

    #[test]
    fn prerequisites_must_already_exist_in_the_requesters_delegation_scope() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let predecessor = json!({"sourceDevice":"desktop","sourceTaskId":"conversation",
            "roleDelegation":{"ancestors":["conversation"]}});
        store
            .reserve_stand_in_role_request("prerequisite", 7, "root", &predecessor, 16)
            .unwrap();
        let mut dependent = predecessor.clone();
        dependent["dependsOn"] = json!(["prerequisite"]);
        store
            .reserve_stand_in_role_request("consumer", 7, "root", &dependent, 16)
            .unwrap();
        for (owner, root, device, parent) in [
            (8, "root", "desktop", "conversation"),
            (7, "other-root", "desktop", "conversation"),
            (7, "root", "remote", "conversation"),
            (7, "root", "desktop", "unrelated-worker"),
        ] {
            dependent["sourceDevice"] = json!(device);
            dependent["sourceTaskId"] = json!(parent);
            assert!(matches!(
                store.reserve_stand_in_role_request("unauthorized", owner, root, &dependent, 16),
                Err(TaskRuntimeError::StandInRoleDependencyInvalid)
            ));
        }
    }

    #[test]
    fn branch_cancellation_survives_reopen_and_excludes_other_branches_and_owners() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.sqlite");
        let backend = "https://192.0.2.1";
        let store = LocalTaskStore::open(&path).unwrap();
        for (id, owner, root, ancestors) in [
            ("engineering", 7, "root", json!(["conversation"])),
            (
                "database",
                7,
                "root",
                json!(["conversation", "engineering"]),
            ),
            ("announcement", 7, "root", json!(["conversation"])),
            ("new-request", 7, "other", json!(["conversation"])),
            ("foreign", 8, "root", json!(["conversation", "engineering"])),
        ] {
            let intent = json!({"sourceDevice":"desktop","sourceRoute":"desktop-route",
                "targetDevice":"cloud","backendUrl":backend,"roleDelegation":{"ancestors":ancestors}});
            store
                .reserve_stand_in_role_request(id, owner, root, &intent, 16)
                .unwrap();
        }
        store
            .record_stand_in_role_task_address("engineering", 7, 0, "cloud")
            .unwrap();
        let mut cancelled = store
            .request_stand_in_role_cancellation(
                7,
                "desktop",
                "conversation",
                "root",
                Some("engineering"),
            )
            .unwrap();
        cancelled.sort();
        assert_eq!(cancelled, ["database", "engineering"]);
        drop(store);

        let store = LocalTaskStore::open(path).unwrap();
        assert!(store
            .request_stand_in_role_cancellation(
                7,
                "desktop",
                "conversation",
                "root",
                Some("engineering")
            )
            .unwrap()
            .is_empty());
        let queued = store
            .pending_remote_stand_in_role_requests(7, "desktop")
            .unwrap();
        assert_eq!(queued.len(), 2);
        assert!(queued
            .iter()
            .all(|(id, _)| matches!(id.as_str(), "announcement" | "new-request")));
        let branches = store
            .remote_stand_in_role_requests(7, "desktop", "root")
            .unwrap();
        let mut batch = store
            .remote_stand_in_role_requests_for_roots(7, "desktop", &["root", "other", "root"])
            .unwrap()
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>();
        batch.sort();
        assert_eq!(
            batch,
            ["announcement", "database", "engineering", "new-request"]
        );
        assert!(branches.iter().any(|(id, row)| id == "engineering"
            && row["cancelRequested"] == true
            && row["taskAddress"]["deviceId"] == "cloud"));
        assert_eq!(
            store
                .pending_remote_stand_in_role_requests(8, "desktop")
                .unwrap()[0]
                .0,
            "foreign"
        );
        let database = branches.iter().find(|(id, _)| id == "database").unwrap();
        assert!(store
            .matching_stand_in_role_request("database", 7, &database.1["intent"], Some(false))
            .unwrap()
            .is_none());
        assert!(matches!(
            store.reserve_stand_in_role_request("late-child", 7, "root", &database.1["intent"], 16),
            Err(TaskRuntimeError::StandInRoleRequestCancelled)
        ));

        assert!(!store
            .request_stand_in_role_cancellation(7, "desktop", "conversation", "root", None)
            .unwrap()
            .is_empty());
        let announcement = branches
            .iter()
            .find(|(id, _)| id == "announcement")
            .unwrap();
        assert!(matches!(
            store.reserve_stand_in_role_request(
                "late-sibling",
                7,
                "root",
                &announcement.1["intent"],
                16
            ),
            Err(TaskRuntimeError::StandInRoleRequestCancelled)
        ));
    }

    #[test]
    fn direct_role_history_pages_across_groups_within_the_original_conversation() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let save = |id: &str, user, device, parent, ancestors| {
            let intent = json!({"sourceTaskId":parent,"sourceDevice":device,"roleId":"writer",
                "title":id,"roleDelegation":{"root":id,"ancestors":ancestors}});
            store
                .reserve_stand_in_role_request(id, user, id, &intent, 1)
                .unwrap();
        };
        for index in 0..21 {
            save(
                &format!("draft-{index:02}"),
                7,
                "mac",
                "assistant",
                json!(["assistant"]),
            );
        }
        save("other-user", 8, "mac", "assistant", json!(["assistant"]));
        save(
            "other-device",
            7,
            "cloud",
            "assistant",
            json!(["assistant"]),
        );
        save("other-parent", 7, "mac", "teammate", json!(["teammate"]));
        save(
            "nested",
            7,
            "mac",
            "draft-00",
            json!(["assistant", "draft-00"]),
        );
        store
            .record_remote_stand_in_role_result("draft-20", 7, 0, "cancelled", Some("receipt"))
            .unwrap();
        store
            .record_remote_stand_in_role_result("draft-19", 7, 0, "done", None)
            .unwrap();
        // A timestamp tie must not lose the last branch on the next page.
        store.connection().unwrap().execute(
            "UPDATE loop_items SET created_at='2026-01-01' WHERE resource_type='stand_in_role_request'", [],
        ).unwrap();
        let first = store
            .direct_role_request_page(7, "mac", "assistant", None)
            .unwrap();
        let (details_page, details) = store
            .direct_role_request_details_page(7, "mac", "assistant", None)
            .unwrap();
        assert_eq!(details_page, first);
        assert_eq!(details.len(), 20);
        for (detail, task) in details.iter().zip(first["tasks"].as_array().unwrap()) {
            let detail: Value = serde_json::from_str(detail).unwrap();
            assert_eq!(detail["intent"]["title"], task["title"]);
        }
        let tasks = first["tasks"].as_array().unwrap();
        assert_eq!(tasks[0]["recordedResultStatus"], "cancelled");
        assert!(tasks[1].get("recordedResultStatus").is_none());
        let ids: Vec<_> = tasks
            .iter()
            .map(|item| item["taskId"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            (1..=20)
                .rev()
                .map(|i| format!("draft-{i:02}"))
                .collect::<Vec<_>>()
        );
        let cursor: (String, String) =
            serde_json::from_str(first["nextCursor"].as_str().unwrap()).unwrap();
        let last = store
            .direct_role_request_page(7, "mac", "assistant", Some((&cursor.0, &cursor.1)))
            .unwrap();
        assert_eq!(
            last,
            json!({"tasks":[{"createdAt":"2026-01-01","taskId":"draft-00","title":"draft-00","roleId":"writer"}],"nextCursor":null})
        );
    }

    #[test]
    fn reconnect_recovers_only_the_scoped_unacknowledged_dispatches() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.sqlite");
        let backend = "https://192.0.2.1";
        let intent = json!({"sourceDevice":"desktop","sourceRoute":"desktop-route",
            "targetDevice":"cloud","backendUrl":backend,
            "roleDelegation":{"ancestors":["original-conversation","source-task"]}});
        let store = LocalTaskStore::open(&path).unwrap();
        for id in ["pending", "accepted", "denied", "offline"] {
            store
                .reserve_stand_in_role_request(id, 7, "root", &intent, 4)
                .unwrap();
        }
        store
            .record_stand_in_role_task_address("accepted", 7, 0, "cloud")
            .unwrap();
        store
            .record_stand_in_role_route_failure("denied", 7, 0, "permission_denied", false)
            .unwrap();
        store
            .record_stand_in_role_route_failure("offline", 7, 0, "device_offline", true)
            .unwrap();
        store
            .connection()
            .unwrap()
            .execute_batch("DROP INDEX ix_stand_in_role_request_conversation")
            .unwrap();
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        let pending = store
            .pending_remote_stand_in_role_requests(7, "desktop")
            .unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].0, "pending");
        assert_eq!(pending[0].1["intent"], intent);
        // Recovery is scoped by account and source device, so the recorded HTTP
        // entry point no longer decides whether a queued request is eligible.
        assert_eq!(pending[0].1["intent"]["backendUrl"], backend);
        assert!(store
            .pending_remote_stand_in_role_requests(8, "desktop")
            .unwrap()
            .is_empty());
        assert!(store
            .pending_remote_stand_in_role_requests(7, "cloud")
            .unwrap()
            .is_empty());
        let details = {
            let connection = store.connection().unwrap();
            let mut explain = connection
                .prepare(&format!(
                    "EXPLAIN QUERY PLAN {ROLE_REQUESTS_FOR_CONVERSATION_SQL}"
                ))
                .unwrap();
            let rows = explain
                .query_map(params![7, "desktop", "original-conversation"], |row| {
                    row.get::<_, String>(3)
                })
                .unwrap();
            rows.collect::<Result<Vec<_>, _>>().unwrap()
        };
        assert_eq!(details.len(), 1, "{details:?}");
        assert!(
            details[0]
                .contains("SEARCH loop_items USING INDEX ix_stand_in_role_request_conversation"),
            "{details:?}"
        );
        let branches = store
            .role_requests_for_conversation(7, "desktop", "original-conversation")
            .unwrap();
        assert_eq!(branches.len(), 4);
        assert!(branches
            .iter()
            .any(|(id, _, row)| { id == "accepted" && row["taskAddress"]["deviceId"] == "cloud" }));
        for (user, device, conversation) in [
            (8, "desktop", "original-conversation"),
            (7, "cloud", "original-conversation"),
            (7, "desktop", "source-task"),
        ] {
            assert!(store
                .role_requests_for_conversation(user, device, conversation)
                .unwrap()
                .is_empty());
        }
        assert!(store
            .matching_stand_in_role_request("accepted", 8, &intent, Some(false))
            .unwrap()
            .is_none());
        assert!(store
            .matching_stand_in_role_request("accepted", 7, &intent, Some(false))
            .unwrap()
            .is_some());
        store.connection().unwrap().execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.retryAt',0) WHERE id='offline'",
            [],
        ).unwrap();
        let recovered = store
            .pending_remote_stand_in_role_requests(7, "desktop")
            .unwrap();
        assert_eq!(recovered.len(), 2);
        assert!(recovered
            .iter()
            .any(|(id, saved)| id == "offline" && saved["intent"] == intent));
        assert!(matches!(
            store.record_stand_in_role_task_address("denied", 7, 0, "cloud"),
            Err(TaskRuntimeError::TaskNotFound)
        ));
        let local_intent = json!({"sourceDevice":"desktop","targetDevice":"desktop"});
        store
            .reserve_stand_in_role_request("local-account-outage", 7, "local", &local_intent, 4)
            .unwrap();
        store
            .record_stand_in_role_route_failure(
                "local-account-outage",
                7,
                0,
                "cloud_unavailable",
                true,
            )
            .unwrap();
        assert!(store
            .pending_stand_in_role_dependencies("desktop")
            .unwrap()
            .is_empty());
        store.connection().unwrap().execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.retryAt',0) WHERE id='local-account-outage'",
            [],
        ).unwrap();
        let recovered = store.pending_stand_in_role_dependencies("desktop").unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].0, "local-account-outage");
        assert!(recovered[0].1["terminalError"].is_null());

        let primary = json!({
            "sourceDevice":"desktop","targetDevice":"desktop","roleId":"@primary"
        });
        store
            .reserve_stand_in_role_request("primary-before-dispatch", 7, "local", &primary, 4)
            .unwrap();
        let recovered = store.pending_stand_in_role_dependencies("desktop").unwrap();
        let (_, pending) = recovered
            .iter()
            .find(|(id, _)| id == "primary-before-dispatch")
            .expect("a durable primary intent must be dispatchable after restart");
        assert_eq!(pending["intent"], primary);
        assert!(pending["taskAddress"].is_null());
        store
            .record_stand_in_role_task_address("primary-before-dispatch", 7, 0, "desktop")
            .unwrap();
        assert!(!store
            .pending_stand_in_role_dependencies("desktop")
            .unwrap()
            .iter()
            .any(|(id, _)| id == "primary-before-dispatch"));
    }

    #[test]
    fn result_ready_wakes_only_the_matching_remote_attempt() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let backend = "https://192.0.2.1";
        let intent = json!({"sourceDevice":"desktop","sourceRoute":"desktop-route",
            "targetDevice":"cloud","backendUrl":backend});
        for id in ["task", "other"] {
            store
                .reserve_stand_in_role_request(id, 7, "root", &intent, 2)
                .unwrap();
            store
                .record_stand_in_role_task_address(id, 7, 0, "cloud")
                .unwrap();
            let before = Utc::now().timestamp();
            store
                .record_remote_stand_in_role_result(id, 7, 0, "running", None)
                .unwrap();
            let after = Utc::now().timestamp();
            let row = store.stand_in_role_request(id, 7).unwrap().unwrap();
            let first_retry = row["retryAt"].as_i64().unwrap();
            assert!((before + 1..=after + 1).contains(&first_retry));
            let before = Utc::now().timestamp();
            store
                .record_remote_stand_in_role_result(id, 7, 0, "running", None)
                .unwrap();
            let row = store.stand_in_role_request(id, 7).unwrap().unwrap();
            assert!(row["retryAt"].as_i64().unwrap() >= before + 15);
        }
        assert!(!store
            .wake_remote_stand_in_role_result("task", 7, "desktop", ["peer-instance", "peer"], 0,)
            .unwrap()
            .is_some());
        assert!(!store
            .wake_remote_stand_in_role_result("task", 7, "desktop", ["cloud-instance", "cloud"], 1,)
            .unwrap()
            .is_some());
        assert!(store
            .due_remote_stand_in_role_results(7, "desktop")
            .unwrap()
            .is_empty());
        assert!(store
            .wake_remote_stand_in_role_result("task", 7, "desktop", ["cloud-instance", "cloud"], 0,)
            .unwrap()
            .is_some());
        assert!(!store
            .wake_remote_stand_in_role_result("task", 7, "desktop", ["cloud-instance", "cloud"], 0,)
            .unwrap()
            .is_some());
        let due = store
            .due_remote_stand_in_role_results(7, "desktop")
            .unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].0, "task");
        assert!(due[0].1["pendingResult"].is_null());
    }

    #[test]
    fn remote_result_is_immutable_until_delivered_and_receipt_survives_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.sqlite");
        let backend = "https://192.0.2.1";
        let intent = json!({"sourceDevice":"desktop","sourceRoute":"desktop-route",
            "targetDevice":"cloud","backendUrl":backend});
        let store = LocalTaskStore::open(&path).unwrap();
        store
            .reserve_stand_in_role_request("task", 7, "root", &intent, 1)
            .unwrap();
        store
            .record_stand_in_role_task_address("task", 7, 0, "cloud")
            .unwrap();
        let result = json!({"status":"done","resultId":"first","conclusion":"Verified result"});
        assert!(store
            .stage_remote_stand_in_role_result("task", 7, 0, &result)
            .unwrap());
        assert!(store
            .stage_remote_stand_in_role_result("task", 7, 0, &result)
            .unwrap());
        assert!(!store
            .stage_remote_stand_in_role_result(
                "task",
                7,
                0,
                &json!({"status":"failed","resultId":"later"}),
            )
            .unwrap());
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        let pending = store
            .due_remote_stand_in_role_results(7, "desktop")
            .unwrap();
        assert_eq!(pending[0].1["pendingResult"], result);
        store
            .record_remote_stand_in_role_result("task", 7, 0, "done", Some("first"))
            .unwrap();
        assert!(store
            .due_remote_stand_in_role_results(7, "desktop")
            .unwrap()
            .is_empty());
        let requests = store
            .remote_stand_in_role_requests(7, "desktop", "root")
            .unwrap();
        assert_eq!(requests[0].1["resultReceipt"], "first");
        assert!(requests[0].1["pendingResult"].is_null());
        assert_eq!(requests[0].1["resolvedResult"], result);
    }

    #[test]
    fn cancelled_group_preserves_terminal_result_and_refuses_retry() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let intent = json!({"sourceDevice":"desktop","targetDevice":"cloud","roleDelegation":{"ancestors":["conversation"]}});
        store
            .reserve_stand_in_role_request("failed", 7, "root", &intent, 2)
            .unwrap();
        store
            .record_remote_stand_in_role_result("failed", 7, 0, "failed", Some("receipt"))
            .unwrap();
        assert!(store
            .request_stand_in_role_cancellation(7, "desktop", "conversation", "root", None)
            .unwrap()
            .is_empty());
        let row = store.stand_in_role_request("failed", 7).unwrap().unwrap();
        assert_eq!(row["resultReceipt"], "receipt");
        assert_eq!(row["cancelGroup"], true);
        assert!(matches!(
            store.retry_stand_in_role_request("failed", 7, 0),
            Err(TaskRuntimeError::StandInRoleRequestCancelled)
        ));
    }

    #[test]
    fn retry_uses_the_same_intent_and_accepts_each_attempt_only_once() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let intent = json!({"sourceDevice":"desktop","sourceRoute":"owned-desktop",
            "targetDevice":"cloud","backendUrl":"backend"});
        store
            .reserve_stand_in_role_request("task", 7, "root", &intent, 1)
            .unwrap();
        store
            .record_stand_in_role_task_address("task", 7, 0, "cloud")
            .unwrap();
        store
            .stage_remote_stand_in_role_result("task", 7, 0, &json!({"status":"failed"}))
            .unwrap();
        store
            .record_remote_stand_in_role_result("task", 7, 0, "failed", Some("first"))
            .unwrap();
        assert!(!store.retry_stand_in_role_request("task", 8, 0).unwrap());
        assert!(store.retry_stand_in_role_request("task", 7, 0).unwrap());
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        assert!(!store.retry_stand_in_role_request("task", 7, 0).unwrap());
        let row = store.stand_in_role_request("task", 7).unwrap().unwrap();
        assert_eq!(row["attempt"], 1);
        assert_eq!(row["intent"], intent);
        assert!(row["taskAddress"].is_null() && row["resolvedResult"].is_null());
        assert_eq!(
            store
                .pending_remote_stand_in_role_requests(7, "desktop")
                .unwrap(),
            vec![("task".into(), row)]
        );
    }
}
