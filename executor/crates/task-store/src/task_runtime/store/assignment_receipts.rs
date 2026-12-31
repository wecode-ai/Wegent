//! Local assignment receipts use the same history ordinal as stand-in task identity.
use super::*;
use sha2::{Digest, Sha256};

const OUTBOX_PREFIX: &str = "assignment-receipt:v2:";
const ASSIGNMENT_RECEIPT_BATCH: usize = 32;
const BACKEND: &str = "json_extract(metadata,'$.backendUrl')";
const OWNER: &str = "json_extract(metadata,'$.userId')";
const DUE: &str = "COALESCE(julianday(json_extract(metadata,'$.nextAttemptAt')),0)";
const RECEIPT: &str = "resource_type='assignment_receipt' AND json_valid(metadata)";

// Visibility is checked before dispatch validation. Once a target returns
// 404, its timestamped states share a retry slot until delivery succeeds.
// SQLite encodes the tuple unambiguously, including null task IDs.
const MISSING_TARGET: &str = "CASE WHEN json_type(metadata,'$.dispatch.observedAt')='text'
    THEN 'assignment-receipt:v2:missing:' || json_extract(metadata,
        '$.backendUrl','$.userId','$.issueId','$.assignmentId','$.taskId','$.deviceId') END";

// Both legacy and current outboxes keep the owner, device and state in metadata.
// Match their empty relational fields so SQLite can seek straight to the time range.
const EXPIRED_RECEIPTS: &str = "resource_type='assignment_receipt'
    AND user_id IS NULL AND device_id IS NULL AND status IS NULL AND created_at < ?1";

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

// The backend orders observations by observedAt. It is a version, not a
// separate delivery: repeating the same state must not bypass its backoff.
fn outbox_id(receipt: &Value) -> String {
    let mut dispatch = receipt["dispatch"].clone();
    if let Some(fields) = dispatch.as_object_mut() {
        fields.remove("observedAt");
    }
    let identity = json!([
        receipt["backendUrl"],
        receipt["userId"],
        receipt["issueId"],
        receipt["assignmentId"],
        receipt["taskId"],
        receipt["deviceId"],
        dispatch
    ]);
    format!(
        "{OUTBOX_PREFIX}{:x}",
        Sha256::digest(identity.to_string().as_bytes())
    )
}

// Observations are emitted in UTC with variable fractional precision.
// Keep the retry schedule even when the latest observation replaces the old one.
static QUEUE_RECEIPT: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!(
        "
    INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at)
    VALUES (COALESCE((SELECT id FROM loop_items
        WHERE id=(SELECT {MISSING_TARGET} FROM (SELECT ?2 AS metadata))
          AND resource_type='assignment_receipt'),?1),'assignment_receipt',?2,?3,?3)
    ON CONFLICT(id) DO UPDATE SET
        metadata=json_set(metadata,'$.dispatch',json_extract(excluded.metadata,'$.dispatch')),
        created_at=max(created_at,excluded.created_at),updated_at=excluded.updated_at
    WHERE resource_type='assignment_receipt'
      AND rtrim(json_extract(excluded.metadata,'$.dispatch.observedAt'),'Z')
          > rtrim(json_extract(metadata,'$.dispatch.observedAt'),'Z')"
    )
});

impl LocalTaskStore {
    pub fn queue_assignment_receipt(&self, receipt: &Value) -> Result<(), TaskRuntimeError> {
        self.connection()?.execute(
            &QUEUE_RECEIPT,
            params![outbox_id(receipt), receipt.to_string(), now()],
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
        let mut connection = self.connection()?;
        let mut folds = HashMap::new();
        let mut page = Self::read_assignment_receipts(
            &connection,
            &format!(
                "SELECT page.id,page.metadata,held.id FROM (
                    SELECT id,metadata,created_at,{MISSING_TARGET} AS target
                    FROM loop_items WHERE {RECEIPT}
                      AND {BACKEND}=?1 AND {OWNER}=?2 AND {DUE} <= julianday(?3)
                    ORDER BY {DUE},id LIMIT {ASSIGNMENT_RECEIPT_BATCH}
                ) AS page LEFT JOIN loop_items AS held
                  ON held.id=page.target AND held.resource_type='assignment_receipt'
                WHERE page.created_at >= ?4"
            ),
            params![backend, owner, at, cutoff],
            |id, receipt, row| {
                if let Some(target) = row.get::<_, Option<String>>(2)? {
                    if target != id {
                        folds.insert(id.to_owned(), target);
                    }
                } else if !id.starts_with(OUTBOX_PREFIX) {
                    folds.insert(id.to_owned(), outbox_id(receipt));
                }
                Ok(())
            },
        )?;
        if folds.is_empty() {
            return Ok(page);
        }

        // Fold only this page. A missing target takes precedence over the
        // per-state key, including for older timestamp-keyed observations.
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (id, _) in &mut page {
            if let Some(canonical) = folds.remove(id) {
                fold_receipt(&tx, id, &canonical, at)?;
                *id = canonical;
            }
        }
        let placeholders = vec!["?"; page.len()].join(",");
        let keys = page.iter().map(|(id, _)| id.as_str());
        // Bound the primary-key lookups before filtering. Otherwise SQLite may
        // choose the resource_type index and scan the entire receipt outbox.
        let due = Self::read_assignment_receipts(
            &tx,
            &format!(
                "SELECT id,metadata FROM (
                     SELECT id,metadata,created_at,resource_type FROM loop_items
                     WHERE id IN ({placeholders}) LIMIT {ASSIGNMENT_RECEIPT_BATCH}
                 ) WHERE {RECEIPT} AND {DUE} <= julianday(?) AND created_at >= ?"
            ),
            params_from_iter(keys.chain([at, cutoff])),
            |_, _, _| Ok(()),
        )?;
        tx.commit()?;
        Ok(due)
    }

    pub fn pending_assignment_receipts(&self) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        let connection = self.connection()?;
        Self::read_assignment_receipts(
            &connection,
            "SELECT id,metadata FROM loop_items WHERE resource_type='assignment_receipt'",
            [],
            |_, _, _| Ok(()),
        )
    }

    fn read_assignment_receipts(
        connection: &Connection,
        sql: &str,
        parameters: impl rusqlite::Params,
        mut inspect: impl FnMut(&str, &Value, &Row) -> rusqlite::Result<()>,
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        let mut statement = connection.prepare_cached(sql)?;
        let mut rows = statement.query(parameters)?;
        let mut receipts = Vec::new();
        while let Some(row) = rows.next()? {
            let id = row.get::<_, String>(0)?;
            let raw: String = row.get(1)?;
            let receipt = serde_json::from_str(&raw)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            inspect(&id, &receipt, row)?;
            receipts.push((id, receipt));
        }
        Ok(receipts)
    }

    pub fn complete_assignment_receipt(
        &self,
        id: &str,
        receipt: &Value,
    ) -> Result<(), TaskRuntimeError> {
        self.connection()?.execute(
            // A newer observation may have arrived while this POST was in flight.
            "DELETE FROM loop_items WHERE id=?1 AND resource_type='assignment_receipt'
             AND json_extract(metadata,'$.dispatch.observedAt') IS ?2",
            params![id, receipt["dispatch"]["observedAt"].as_str()],
        )?;
        Ok(())
    }

    pub fn defer_assignment_receipt(
        &self,
        id: &str,
        attempts: u32,
        retry_at: &str,
        missing: bool,
    ) -> Result<(), TaskRuntimeError> {
        let move_slot = if missing {
            format!("id=COALESCE({MISSING_TARGET},id),")
        } else {
            String::new()
        };
        self.connection()?.execute(
            &format!(
                "UPDATE loop_items SET {move_slot}
                metadata=json_set(metadata,'$.retryCount',?2,'$.nextAttemptAt',?3)
                WHERE id=?1 AND resource_type='assignment_receipt'"
            ),
            params![id, attempts, retry_at],
        )?;
        Ok(())
    }

    pub fn expire_assignment_receipts(&self, before: &str) -> Result<usize, TaskRuntimeError> {
        let connection = self.connection()?;
        let expired = connection.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM loop_items WHERE {EXPIRED_RECEIPTS})"),
            [before],
            |row| row.get::<_, bool>(0),
        )?;
        if !expired {
            return Ok(0);
        }
        Ok(connection.execute(
            &format!(
                "DELETE FROM loop_items WHERE id IN (
                    SELECT id FROM loop_items WHERE {EXPIRED_RECEIPTS}
                    ORDER BY created_at,id LIMIT ?2
                )"
            ),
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

fn fold_receipt(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    canonical: &str,
    at: &str,
) -> Result<(), TaskRuntimeError> {
    let row: Option<(String, String, u32)> = tx
        .prepare_cached(&format!(
            "DELETE FROM loop_items WHERE id=?1 AND {RECEIPT} AND {DUE} <= julianday(?2)
             RETURNING metadata,created_at,COALESCE(json_extract(metadata,'$.retryCount'),0)"
        ))?
        .query_row(params![id, at], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .optional()?;
    if let Some((metadata, created, attempts)) = row {
        tx.prepare_cached(&QUEUE_RECEIPT)?
            .execute(params![canonical, metadata, created])?;
        if attempts > 0 {
            // The latest observation and the furthest retry can come from different rows.
            tx.prepare_cached(
                "UPDATE loop_items SET metadata=json_set(metadata,'$.retryCount',?2)
                 WHERE id=?1 AND COALESCE(json_extract(metadata,'$.retryCount'),0) < ?2",
            )?
            .execute(params![canonical, attempts])?;
        }
    }
    Ok(())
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
                    false,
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
    fn repeated_dispatch_preserves_backoff_and_in_flight_updates() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let mut receipt = json!({"backendUrl":"backend","userId":7,"assignmentId":"one",
            "issueId":"issue","taskId":"task","deviceId":"device",
            "dispatch":{"state":"running","observedAt":"2026-12-27T00:00:01Z"}});
        let retry_at = (Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        let insert_legacy = |id: &str, row: &Value| {
            store
                .connection()
                .unwrap()
                .execute(
                    "INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at)
                 VALUES (?1,'assignment_receipt',?2,?3,?3)",
                    params![id, row.to_string(), now()],
                )
                .unwrap();
        };
        let due = || {
            store
                .due_assignment_receipts("backend", 7, &now(), "")
                .unwrap()
        };
        insert_legacy("assignment-receipt:first", &receipt);
        receipt["dispatch"]["observedAt"] = json!("2026-12-27T00:00:01.001Z");
        let mut retried = receipt.clone();
        retried["retryCount"] = json!(9);
        insert_legacy("assignment-receipt:second", &retried);
        let batch = sqlite_budget::check(&store, "legacy receipt page", 2, 5, due);
        assert_eq!(batch.len(), 1, "fold legacy observations before the POST");
        let (id, sent) = &batch[0];
        assert_eq!(sent["dispatch"], receipt["dispatch"]);
        assert_eq!(sent["retryCount"], 9);
        store
            .defer_assignment_receipt(id, 10, &retry_at, false)
            .unwrap();
        receipt["dispatch"]["observedAt"] = json!("2026-12-27T00:00:01.010Z");
        insert_legacy("assignment-receipt:third", &receipt);
        assert!(due().is_empty(), "an old outbox cannot bypass v2 backoff");
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        let pending = store.pending_assignment_receipts().unwrap();
        assert_eq!(pending.len(), 1);
        let (id, sent) = &pending[0];
        assert_eq!(sent["dispatch"], receipt["dispatch"]);
        receipt["dispatch"]["observedAt"] = json!("2026-12-27T00:00:01.011Z");
        store.queue_assignment_receipt(&receipt).unwrap();
        store.complete_assignment_receipt(id, sent).unwrap();
        let pending = store.pending_assignment_receipts().unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].1["dispatch"], receipt["dispatch"]);
        assert_eq!(pending[0].1["retryCount"], 10);
        assert_eq!(pending[0].1["nextAttemptAt"], retry_at);

        let mut other_device = receipt.clone();
        other_device["deviceId"] = json!("other");
        store.queue_assignment_receipt(&other_device).unwrap();
        receipt["dispatch"]["state"] = json!("failed");
        store.queue_assignment_receipt(&receipt).unwrap();
        let independent = sqlite_budget::check(&store, "v2 receipt page", 1, 0, || {
            store
                .due_assignment_receipts("backend", 7, &now(), "")
                .unwrap()
        });
        assert_eq!(independent.len(), 2);
        assert!(independent.iter().any(|(_, row)| *row == other_device));
        assert!(independent.iter().any(|(_, row)| *row == receipt));
        assert_eq!(store.expire_assignment_receipts(&retry_at).unwrap(), 3);
    }

    #[test]
    fn missing_assignment_folds_other_states_without_deferring_other_devices() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let mut receipt = json!({"backendUrl":"backend","userId":7,"assignmentId":"one",
            "issueId":"issue","taskId":"task","deviceId":"device",
            "dispatch":{"state":"queued","observedAt":"2026-12-27T00:00:01Z"}});
        let due = || {
            store
                .due_assignment_receipts("backend", 7, &now(), "")
                .unwrap()
        };
        store.queue_assignment_receipt(&receipt).unwrap();
        let id = &due()[0].0;
        // A new state arrived while the first request was in flight.
        receipt["dispatch"] = json!({"state":"running","observedAt":"2026-12-27T00:00:02Z"});
        store.queue_assignment_receipt(&receipt).unwrap();
        let retry = (Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        store.defer_assignment_receipt(id, 4, &retry, true).unwrap();
        let mut other = receipt.clone();
        other["deviceId"] = json!("other");
        store.queue_assignment_receipt(&other).unwrap();
        let independent = sqlite_budget::check(&store, "missing assignment fold", 2, 2, due);
        assert_eq!(independent.len(), 1);
        assert_eq!(independent[0].1, other);
        store
            .complete_assignment_receipt(&independent[0].0, &other)
            .unwrap();
        let latest = || {
            store
                .due_assignment_receipts("backend", 7, &retry, "")
                .unwrap()
        };
        let sent = latest();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].1["dispatch"], receipt["dispatch"]);
        assert_eq!(sent[0].1["retryCount"], 4);
        receipt["dispatch"] = json!({"state":"completed","publicMessageId":"result","observedAt":"2026-12-27T00:00:03Z"});
        store.queue_assignment_receipt(&receipt).unwrap();
        store
            .complete_assignment_receipt(&sent[0].0, &sent[0].1)
            .unwrap();
        assert!(sqlite_budget::check(&store, "missing assignment backoff", 1, 0, due).is_empty());
        let pending = latest();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].1["dispatch"], receipt["dispatch"]);
        assert_eq!(pending[0].1["nextAttemptAt"], retry);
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
        store
            .complete_assignment_receipt(&pending[0].0, &receipt)
            .unwrap();
        assert!(store.pending_assignment_receipts().unwrap().is_empty());
    }
}
