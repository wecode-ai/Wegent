//! Local assignment receipts use the same history ordinal as stand-in task identity.
use super::*;
use sha2::{Digest, Sha256};

const ASSIGNMENT_RECEIPT_BATCH: usize = 32;
const BACKEND: &str = "json_extract(metadata,'$.backendUrl')";
const OWNER: &str = "json_extract(metadata,'$.userId')";
const DUE: &str = "COALESCE(julianday(json_extract(metadata,'$.nextAttemptAt')),0)";
const RECEIPT: &str = "resource_type='assignment_receipt' AND json_valid(metadata)";

pub(super) fn ensure_assignment_receipt_indexes(
    connection: &Connection,
) -> Result<(), rusqlite::Error> {
    connection.execute_batch(&format!(
        "CREATE INDEX IF NOT EXISTS ix_assignment_receipts_due
        ON loop_items({BACKEND},{OWNER},{DUE},id) WHERE {RECEIPT};
        CREATE INDEX IF NOT EXISTS ix_assignment_receipts_expiry
        ON loop_items(created_at,id) WHERE resource_type='assignment_receipt';"
    ))
}

impl LocalTaskStore {
    pub fn queue_assignment_receipt(&self, receipt: &Value) -> Result<(), TaskRuntimeError> {
        let identity = json!([
            receipt["backendUrl"],
            receipt["userId"],
            receipt["issueId"],
            receipt["assignmentId"],
            receipt["taskId"],
            receipt["dispatch"]
        ]);
        let id = format!(
            "assignment-receipt:{:x}",
            Sha256::digest(identity.to_string().as_bytes())
        );
        self.connection()?.execute(
            "INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at) VALUES (?1,'assignment_receipt',?2,?3,?3) ON CONFLICT(id) DO NOTHING",
            params![id, receipt.to_string(), now()],
        )?;
        Ok(())
    }

    pub fn due_assignment_receipts(
        &self,
        backend: &str,
        owner: i64,
        at: &str,
        cutoff: &str,
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        self.read_assignment_receipts(
            &format!(
                "SELECT id,metadata FROM (
                    SELECT id,metadata,created_at FROM loop_items WHERE {RECEIPT}
                      AND {BACKEND}=?1 AND {OWNER}=?2 AND {DUE} <= julianday(?3)
                    ORDER BY {DUE},id LIMIT {ASSIGNMENT_RECEIPT_BATCH}
                ) WHERE created_at >= ?4"
            ),
            params![backend, owner, at, cutoff],
        )
    }

    pub fn pending_assignment_receipts(&self) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        self.read_assignment_receipts(
            "SELECT id,metadata FROM loop_items WHERE resource_type='assignment_receipt'",
            [],
        )
    }

    fn read_assignment_receipts(
        &self,
        sql: &str,
        parameters: impl rusqlite::Params,
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare_cached(sql)?;
        let rows = statement.query_map(parameters, |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.map(|row| {
            let (id, raw) = row?;
            Ok((
                id,
                serde_json::from_str(&raw)
                    .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?,
            ))
        })
        .collect()
    }

    pub fn complete_assignment_receipt(&self, id: &str) -> Result<(), TaskRuntimeError> {
        self.connection()?.execute(
            "DELETE FROM loop_items WHERE id=?1 AND resource_type='assignment_receipt'",
            [id],
        )?;
        Ok(())
    }

    pub fn defer_assignment_receipt(
        &self,
        id: &str,
        attempts: u32,
        retry_at: &str,
    ) -> Result<(), TaskRuntimeError> {
        self.connection()?.execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.retryCount',?2,'$.nextAttemptAt',?3) WHERE id=?1 AND resource_type='assignment_receipt'",
            params![id,attempts,retry_at],
        )?;
        Ok(())
    }

    pub fn expire_assignment_receipts(&self, before: &str) -> Result<usize, TaskRuntimeError> {
        let connection = self.connection()?;
        let expired = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM loop_items WHERE resource_type='assignment_receipt' AND created_at < ?1)",
            [before],
            |row| row.get::<_, bool>(0),
        )?;
        if !expired {
            return Ok(0);
        }
        Ok(connection.execute(
            "DELETE FROM loop_items WHERE id IN (
                SELECT id FROM loop_items WHERE resource_type='assignment_receipt' AND created_at < ?1
                ORDER BY created_at,id LIMIT ?2
            )",
            params![before, ASSIGNMENT_RECEIPT_BATCH],
        )?)
    }

    pub fn assignment_receipts(
        &self,
        project: &str,
        issue: &str,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction()?;
        require_receipt_issue(&tx, project, issue)?;
        Ok(current_receipt(&tx, project, issue)?
            .into_iter()
            .filter(|row| row["id"].is_string())
            .collect())
    }

    pub fn acknowledge_assignment(
        &self,
        project: &str,
        issue: &str,
        assignment: &str,
        user: i64,
        stand_in: bool,
    ) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        require_receipt_issue(&connection, project, issue)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current =
            current_receipt(&transaction, project, issue)?.ok_or(TaskRuntimeError::TaskNotFound)?;
        if current["id"].as_str() != Some(assignment) {
            return Err(TaskRuntimeError::Invalid(
                "Assignment is no longer active".into(),
            ));
        }
        if current["target_id"].as_str() != Some(&user.to_string()) {
            return Err(TaskRuntimeError::Invalid(
                "Only the recipient can acknowledge an assignment".into(),
            ));
        }
        persist_receipt(&transaction, project, issue, &current)?;
        let field = if stand_in {
            "$.stand_in_received_at"
        } else {
            "$.human_read_at"
        };
        transaction.execute(
            "UPDATE loop_items SET metadata=json_set(metadata,?2,?3) WHERE id=?1 AND resource_type='issue_receipt' AND json_type(metadata,?2) IS NOT 'text'",
            params![receipt_id(issue),field,now()],
        )?;
        transaction.commit()?;
        Ok(())
    }
}

fn receipt_id(issue: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("issue-receipt:{issue}").as_bytes())
    )
}

fn require_receipt_issue(
    connection: &Connection,
    project: &str,
    issue: &str,
) -> Result<(), TaskRuntimeError> {
    let exists: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM loop_items WHERE id=?1 AND cloud_project_id=?2 AND resource_type='task' AND deleted_at IS NULL)",
        params![issue,project], |row| row.get(0),
    )?;
    if exists {
        Ok(())
    } else {
        Err(TaskRuntimeError::TaskNotFound)
    }
}

fn read_receipt(
    connection: &Connection,
    project: &str,
    issue: &str,
) -> Result<Option<Value>, TaskRuntimeError> {
    let raw: Option<String> = connection.query_row(
        "SELECT metadata FROM loop_items WHERE id=?1 AND cloud_project_id=?2 AND resource_type='issue_receipt'",
        params![receipt_id(issue),project], |row| row.get(0),
    ).optional()?;
    raw.map(|raw| {
        serde_json::from_str(&raw).map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
    })
    .transpose()
}

fn current_receipt(
    connection: &Connection,
    project: &str,
    issue: &str,
) -> Result<Option<Value>, TaskRuntimeError> {
    if let Some(row) = read_receipt(connection, project, issue)?.filter(|row| row["id"].is_string())
    {
        return Ok(Some(row));
    }
    let item = get_item_from(connection, issue, "task")?.ok_or(TaskRuntimeError::TaskNotFound)?;
    Ok(Some(project_receipt(issue, &item.metadata)))
}

pub(super) fn sync_assignment_receipt(
    connection: &Connection,
    project: &str,
    issue: &str,
    metadata: &Value,
) -> Result<(), TaskRuntimeError> {
    persist_receipt(
        connection,
        project,
        issue,
        &project_receipt(issue, metadata),
    )
}

fn project_receipt(issue: &str, metadata: &Value) -> Value {
    let history = metadata["assignment_history"].as_array();
    history
        .and_then(|rows| {
            let entry = rows.last()?;
            let leader = &metadata["collaboration_group"]["leader"];
            let (target_id, target_name) = match entry["to_type"].as_str() {
                Some("user") => (&entry["to_id"], &entry["to_name"]),
                Some("group") if leader["kind"] == "human" => (&leader["id"], &leader["name"]),
                _ => return None,
            };
            Some(json!({
                "id": format!("{issue}-{}", rows.len()),
                "target_type": "human",
                "target_id": target_id,
                "target_name": target_name,
                "receipt_tracking": entry["receipt_tracking"] == true,
                "human_read_at": entry["human_read_at"],
                "stand_in_received_at": entry["stand_in_received_at"],
            }))
        })
        .unwrap_or_else(|| json!({}))
}

fn persist_receipt(
    connection: &Connection,
    project: &str,
    issue: &str,
    row: &Value,
) -> Result<(), TaskRuntimeError> {
    connection.execute(
        "INSERT INTO loop_items(id,resource_type,cloud_project_id,parent_id,metadata,created_at,updated_at)
         VALUES (?1,'issue_receipt',?2,?3,?4,?5,?5)
         ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata
         WHERE json_extract(loop_items.metadata,'$.id') IS NOT json_extract(excluded.metadata,'$.id')",
        params![receipt_id(issue),project,issue,row.to_string(),now()],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_redelivery_replaces_only_the_current_assignment_receipt() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let project = store
            .create_project(
                serde_json::from_value(json!({"name":"Redeliver","project_key":"RED"})).unwrap(),
            )
            .unwrap();
        let issue = store
            .create_task(
                &project.id,
                serde_json::from_value(json!({"title":"Review","assignee_user_id":7})).unwrap(),
            )
            .unwrap();
        let initial = store.assignment_receipts(&project.id, &issue.id).unwrap();
        let first_assignment = initial[0]["id"].as_str().unwrap();
        assert!(issue.metadata["assignment_history"][0]
            .get("redeliver")
            .is_none());
        store
            .acknowledge_assignment(&project.id, &issue.id, first_assignment, 7, true)
            .unwrap();
        let received = store.assignment_receipts(&project.id, &issue.id).unwrap();
        let unchanged = store
            .update_task(
                &project.id,
                &issue.id,
                serde_json::from_value(json!({"version":issue.version,"assignee_user_id":7}))
                    .unwrap(),
            )
            .unwrap();
        assert_eq!(
            unchanged.metadata["assignment_history"],
            issue.metadata["assignment_history"]
        );
        assert_eq!(
            store.assignment_receipts(&project.id, &issue.id).unwrap(),
            received
        );

        let patch = |version, assignee| {
            serde_json::from_value(json!({"version":version,"assignee_user_id":assignee})).unwrap()
        };
        assert!(matches!(
            store.redeliver_task(&project.id, &issue.id, patch(issue.version, 7)),
            Err(TaskRuntimeError::VersionConflict)
        ));
        assert!(matches!(
            store.redeliver_task(&project.id, &issue.id, patch(unchanged.version, 8)),
            Err(TaskRuntimeError::Invalid(_))
        ));
        assert!(matches!(
            store.redeliver_task(
                &project.id,
                &issue.id,
                serde_json::from_value(
                    json!({"version":unchanged.version,"assignee_user_id":7,"title":"Extra"})
                )
                .unwrap()
            ),
            Err(TaskRuntimeError::Invalid(_))
        ));

        let updated = store
            .redeliver_task(&project.id, &issue.id, patch(unchanged.version, 7))
            .unwrap();
        assert_eq!(updated.title, issue.title);
        assert_eq!(updated.status, issue.status);
        assert_eq!(updated.assignee_user_id, issue.assignee_user_id);
        assert_eq!(
            updated.metadata["assignment_history"][0],
            issue.metadata["assignment_history"][0]
        );
        assert_eq!(
            updated.metadata["assignment_history"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            updated.metadata["assignment_history"][1]["action"],
            "reassign"
        );
        assert_eq!(updated.metadata["assignment_history"][1]["redeliver"], true);
        let latest = store.assignment_receipts(&project.id, &issue.id).unwrap();
        assert_ne!(latest[0]["id"], first_assignment);
        assert_eq!(latest[0]["target_id"], "7");
        assert_eq!(latest[0]["stand_in_received_at"], Value::Null);
        assert!(store
            .acknowledge_assignment(&project.id, &issue.id, first_assignment, 7, true)
            .is_err());
        assert_eq!(
            store.assignment_receipts(&project.id, &issue.id).unwrap(),
            latest
        );
    }

    #[test]
    fn legacy_receipts_initialize_once_and_survive_unrelated_issue_updates() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let project = store
            .create_project(
                serde_json::from_value(json!({"name":"Legacy","project_key":"LEG"})).unwrap(),
            )
            .unwrap();
        let issue = store
            .create_task(
                &project.id,
                serde_json::from_value(json!({"title":"Legacy receipt","assignee_user_id":7}))
                    .unwrap(),
            )
            .unwrap();
        {
            let connection = store.connection().unwrap();
            connection.execute("UPDATE loop_items SET metadata=json_set(metadata,'$.assignment_history[0].human_read_at','2026-10-27T00:00:00Z') WHERE id=?1", [&issue.id]).unwrap();
            connection
                .execute(
                    "DELETE FROM loop_items WHERE id=?1",
                    [receipt_id(&issue.id)],
                )
                .unwrap();
        }
        drop(store);
        let store = LocalTaskStore::open(&path).unwrap();
        let initial = store.assignment_receipts(&project.id, &issue.id).unwrap();
        assert_eq!(initial[0]["human_read_at"], "2026-10-27T00:00:00Z");
        let assignment = initial[0]["id"].as_str().unwrap();
        store
            .acknowledge_assignment(&project.id, &issue.id, assignment, 7, true)
            .unwrap();
        let both = store.assignment_receipts(&project.id, &issue.id).unwrap();
        store
            .update_task(
                &project.id,
                &issue.id,
                serde_json::from_value(json!({"version":issue.version,"title":"Updated"})).unwrap(),
            )
            .unwrap();
        assert_eq!(
            both,
            store.assignment_receipts(&project.id, &issue.id).unwrap()
        );
        drop(store);
        assert_eq!(
            both,
            LocalTaskStore::open(path)
                .unwrap()
                .assignment_receipts(&project.id, &issue.id)
                .unwrap()
        );
    }

    #[test]
    fn receipt_requests_do_not_decode_issue_metadata_and_use_primary_keys() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let project = store
            .create_project(
                serde_json::from_value(json!({"name":"Indexed","project_key":"IDX"})).unwrap(),
            )
            .unwrap();
        let issue = store
            .create_task(
                &project.id,
                serde_json::from_value(json!({"title":"Large history","assignee_user_id":7}))
                    .unwrap(),
            )
            .unwrap();
        let assignment = store.assignment_receipts(&project.id, &issue.id).unwrap()[0]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let connection = store.connection().unwrap();
        // An unreadable history proves that receipt access never deserializes the Issue.
        connection
            .execute(
                "UPDATE loop_items SET metadata='unreadable-history' WHERE id=?1",
                [&issue.id],
            )
            .unwrap();
        let plan: String = connection
            .query_row(
                "EXPLAIN QUERY PLAN SELECT metadata FROM loop_items WHERE id=?1",
                [receipt_id(&issue.id)],
                |row| row.get(3),
            )
            .unwrap();
        assert!(plan.contains("SEARCH") && plan.contains("INDEX"), "{plan}");
        drop(connection);
        store
            .acknowledge_assignment(&project.id, &issue.id, &assignment, 7, false)
            .unwrap();
        store
            .acknowledge_assignment(&project.id, &issue.id, &assignment, 7, true)
            .unwrap();
        let row = store.assignment_receipts(&project.id, &issue.id).unwrap();
        assert!(row[0]["human_read_at"].is_string());
        assert!(row[0]["stand_in_received_at"].is_string());
    }

    #[test]
    fn assignment_receipts_are_independent_durable_and_reset_on_reassignment() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let project = store
            .create_project(
                serde_json::from_value::<ProjectCreate>(
                    json!({"name":"Receipts","project_key":"READ"}),
                )
                .unwrap(),
            )
            .unwrap();
        let issue = store
            .create_task(
                &project.id,
                serde_json::from_value::<TaskCreate>(
                    json!({"title":"Read me","assignee_user_id":7}),
                )
                .unwrap(),
            )
            .unwrap();
        let initial = store.assignment_receipts(&project.id, &issue.id).unwrap();
        let assignment = initial[0]["id"].as_str().unwrap();
        assert!(initial[0]["human_read_at"].is_null());
        assert!(initial[0]["stand_in_received_at"].is_null());
        assert!(store
            .acknowledge_assignment(&project.id, &issue.id, assignment, 8, false)
            .is_err());
        assert!(store
            .acknowledge_assignment("other", &issue.id, assignment, 7, false)
            .is_err());
        store
            .acknowledge_assignment(&project.id, &issue.id, assignment, 7, true)
            .unwrap();
        let received = store.assignment_receipts(&project.id, &issue.id).unwrap();
        assert!(received[0]["human_read_at"].is_null());
        assert!(received[0]["stand_in_received_at"].is_string());
        store
            .acknowledge_assignment(&project.id, &issue.id, assignment, 7, false)
            .unwrap();
        let both = store.assignment_receipts(&project.id, &issue.id).unwrap();
        store
            .acknowledge_assignment(&project.id, &issue.id, assignment, 7, false)
            .unwrap();
        assert_eq!(
            both,
            store.assignment_receipts(&project.id, &issue.id).unwrap()
        );
        assert_eq!(
            store.get_task(&project.id, &issue.id).unwrap().version,
            issue.version
        );
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        assert_eq!(
            both,
            store.assignment_receipts(&project.id, &issue.id).unwrap()
        );
        let changed = store
            .update_task(
                &project.id,
                &issue.id,
                serde_json::from_value::<TaskUpdate>(
                    json!({"version":issue.version,"assignee_user_id":8}),
                )
                .unwrap(),
            )
            .unwrap();
        let reassigned = store.assignment_receipts(&project.id, &issue.id).unwrap();
        assert_ne!(reassigned[0]["id"], assignment);
        assert!(reassigned[0]["human_read_at"].is_null());
        assert!(reassigned[0]["stand_in_received_at"].is_null());
        assert!(store
            .acknowledge_assignment(&project.id, &issue.id, assignment, 7, true)
            .is_err());
        store
            .update_task(
                &project.id,
                &issue.id,
                serde_json::from_value::<TaskUpdate>(
                    json!({"version":changed.version,"assignee_user_id":null}),
                )
                .unwrap(),
            )
            .unwrap();
        assert!(store
            .assignment_receipts(&project.id, &issue.id)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn assignment_receipt_due_page_filters_backend_owner_and_backoff() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.sqlite");
        let open = || LocalTaskStore::open(&path).unwrap();
        let store = open();
        for n in 0..70 {
            store
                .queue_assignment_receipt(
                    &json!({"backendUrl":"backend","userId":7,"assignmentId":n}),
                )
                .unwrap();
            store
                .queue_assignment_receipt(
                    &json!({"backendUrl":"other","userId":7,"assignmentId":n}),
                )
                .unwrap();
            store
                .queue_assignment_receipt(
                    &json!({"backendUrl":"backend","userId":8,"assignmentId":n}),
                )
                .unwrap();
        }
        let at = now();
        let cutoff = (Utc::now() - chrono::Duration::days(30)).to_rfc3339();
        let due = store
            .due_assignment_receipts("backend", 7, &at, &cutoff)
            .unwrap();
        assert_eq!(due.len(), ASSIGNMENT_RECEIPT_BATCH);
        assert!(due
            .iter()
            .all(|(_, row)| row["backendUrl"] == "backend" && row["userId"] == 7));
        for (id, _) in &due {
            store
                .defer_assignment_receipt(
                    id,
                    1,
                    &(Utc::now() + chrono::Duration::hours(1)).to_rfc3339(),
                )
                .unwrap();
        }
        drop(store);
        let next = open()
            .due_assignment_receipts("backend", 7, &at, &cutoff)
            .unwrap();
        assert_eq!(next.len(), ASSIGNMENT_RECEIPT_BATCH);
        assert!(next
            .iter()
            .all(|(id, _)| due.iter().all(|(previous, _)| previous != id)));
    }

    #[test]
    fn assignment_receipt_outbox_survives_restart_and_deduplicates() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let receipt = json!({"assignmentId":"one","taskId":"task","userId":7});
        store.queue_assignment_receipt(&receipt).unwrap();
        store.queue_assignment_receipt(&receipt).unwrap();
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        let pending = store.pending_assignment_receipts().unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].1, receipt);
        store.complete_assignment_receipt(&pending[0].0).unwrap();
        assert!(store.pending_assignment_receipts().unwrap().is_empty());
    }
}
