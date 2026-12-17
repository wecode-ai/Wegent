//! Reserve the task address before either executor can start the work.
use super::*;

mod admission;
mod cancellation;
mod history;
mod ledger;
mod replica;
mod results;

fn effective_intent(intent: &Value) -> Value {
    let mut effective = intent.clone();
    if let Some(object) = effective.as_object_mut() {
        object.remove("requestBrief");
    }
    effective
}

impl LocalTaskStore {
    pub fn issue_role_attempt_stopped(
        &self,
        user: i64,
        id: &str,
        attempt: u64,
    ) -> Result<bool, TaskRuntimeError> {
        let connection = self.connection()?;
        cancellation::stopped(&connection, user, id, attempt)
    }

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
            "SELECT id,metadata FROM loop_items INDEXED BY ix_stand_in_role_remote_dispatch_due
             WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
               AND json_extract(metadata,'$.userId')=?1
               AND json_extract(metadata,'$.intent.sourceDevice')=?2
               AND json_extract(metadata,'$.intent.sourceRoute') IS NOT NULL
               AND json_extract(metadata,'$.resultReceipt') IS NULL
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
        Ok(self
            .stand_in_role_request_with_created_at(id, user)?
            .map(|(row, _)| row))
    }

    pub fn stand_in_role_request_with_created_at(
        &self,
        id: &str,
        user: i64,
    ) -> Result<Option<(Value, String)>, TaskRuntimeError> {
        let row: Option<(String, String)> = self.connection()?.query_row(
            "SELECT metadata,created_at FROM loop_items WHERE id=?1 AND resource_type='stand_in_role_request'
               AND json_extract(metadata,'$.userId')=?2",
            params![id,user], |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?;
        row.map(|(raw, created)| serde_json::from_str(&raw).map(|record| (record, created)))
            .transpose()
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
    }

    pub fn stand_in_role_requests_by_ids(
        &self,
        user: i64,
        ids: &[&str],
    ) -> Result<HashMap<String, Value>, TaskRuntimeError> {
        self.role_requests_by_ids(user, ids, false)
    }

    pub fn prepared_role_targets(
        &self,
        user: i64,
        targets: &[Value],
    ) -> Result<HashMap<String, (Value, String)>, TaskRuntimeError> {
        let ids: Vec<_> = targets
            .iter()
            .filter_map(|target| target["taskId"].as_str())
            .collect();
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let connection = self.connection()?;
        let metadata = cancellation::metadata_with_stop();
        let mut statement = connection.prepare(&format!(
            "SELECT loop_items.id,{metadata},loop_items.created_at FROM json_each(?1) AS target
             CROSS JOIN loop_items ON loop_items.id=target.value
             WHERE target.type='text' AND resource_type='stand_in_role_request'
               AND json_extract(metadata,'$.userId')=?2"
        ))?;
        let rows = statement.query_map(params![json!(ids).to_string(), user], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.map(|row| {
            let (id, raw, created) = row?;
            let value = serde_json::from_str(&raw)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            Ok((id, (value, created)))
        })
        .collect()
    }

    fn role_requests_by_ids(
        &self,
        user: i64,
        ids: &[&str],
        include_stops: bool,
    ) -> Result<HashMap<String, Value>, TaskRuntimeError> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let connection = self.connection()?;
        let metadata = if include_stops {
            cancellation::metadata_with_stop()
        } else {
            "metadata".to_owned()
        };
        let mut statement = connection.prepare(&format!(
            "SELECT loop_items.id,{metadata} FROM json_each(?1) AS target
             CROSS JOIN loop_items ON loop_items.id=target.value
             WHERE target.type='text' AND resource_type='stand_in_role_request'
               AND json_extract(metadata,'$.userId')=?2"
        ))?;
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
            "SELECT id,metadata FROM loop_items INDEXED BY ix_stand_in_role_pending_dispatch WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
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

    pub fn owned_stand_in_role_branch(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
        root: &str,
        branch: &str,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        Ok(self.stand_in_role_request(branch, user)?.filter(|row| {
            row["intent"]["sourceDevice"] == device
                && row["intent"]["roleDelegation"]["ancestors"][0] == conversation
                && row["root"] == root
        }))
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
            "SELECT id,json_extract(metadata,'$.userId'),coalesce(json_extract(metadata,'$.attempt'),0) FROM loop_items INDEXED BY ix_stand_in_role_cancel_due
             WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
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
}

#[cfg(test)]
mod tests {
    use super::history::ROLE_REQUESTS_FOR_CONVERSATION_SQL;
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
            .execute_batch(
                "DROP INDEX ix_stand_in_role_request_conversation;
                 DROP INDEX ix_stand_in_role_remote_dispatch_due;
                 DROP INDEX ix_stand_in_role_remote_result_due;",
            )
            .unwrap();
        drop(store);
        let store = LocalTaskStore::open(&path).unwrap();
        assert!(store
            .due_remote_stand_in_role_results(7, "desktop")
            .unwrap()
            .iter()
            .any(|(id, _)| id == "accepted"));
        // Opening an older build can reinstall the obsolete index alongside both new ones.
        store
            .connection()
            .unwrap()
            .execute_batch("CREATE INDEX ix_stand_in_role_remote_due ON loop_items(created_at,id)")
            .unwrap();
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        let obsolete: bool = store.connection().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name='ix_stand_in_role_remote_due')",
            [], |row| row.get(0),
        ).unwrap();
        assert!(!obsolete);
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
