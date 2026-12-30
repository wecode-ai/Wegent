//! Record, deliver and settle specialist results for the matching attempt.
use super::*;

impl LocalTaskStore {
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
        // A known child must be an exact primary-key lookup. Only historical
        // callbacks without the task ID need to identify a child by receipt.
        let selector = if child.is_some() {
            "id=?4"
        } else {
            "json_extract(metadata,'$.resultReceipt')=?5"
        };
        let mut statement = tx.prepare(&format!(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.resultConsumedReceipt',?5,
                   '$.resultConsumedAttempt',coalesce(json_extract(metadata,'$.attempt'),0)),updated_at=?6
             WHERE resource_type='stand_in_role_request'
               AND json_valid(metadata)
               AND json_extract(metadata,'$.userId')=?1
               AND json_extract(metadata,'$.intent.sourceDevice')=?2
               AND json_extract(metadata,'$.intent.sourceTaskId')=?3
               AND {selector}
               AND (?7 IS NULL OR coalesce(json_extract(metadata,'$.attempt'),0)=?7)
               AND ((?7 IS NOT NULL AND json_extract(metadata,'$.intent.sourceRoute') IS NULL)
                    OR json_extract(metadata,'$.resultReceipt')=?5 OR json_extract(metadata,'$.pendingResult.resultId')=?5)
             RETURNING id,coalesce(json_extract(metadata,'$.attempt'),0),json_extract(metadata,'$.preparedTargets'),
               CASE WHEN json_extract(metadata,'$.intent.sourceRoute') IS NOT NULL AND
               (json_extract(metadata,'$.resultReceipt')=?5 OR json_extract(metadata,'$.pendingResult.resultId')=?5) THEN 1 ELSE 0 END",
        ))?;
        let rows = statement
            .query_map(
                params![
                    user,
                    device,
                    parent,
                    child,
                    receipt,
                    now(),
                    expected_attempt
                ],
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
        // Older relays can finish the parent turn before the remote receipt has
        // reached this store. Remember its identity only. It cannot settle a
        // generation or discard a plan until the actual remote receipt matches.
        if rows.is_empty()
            && expected_attempt.is_none()
            && child.is_some()
            && receipt.starts_with("stand-in-role-result:")
        {
            let early = tx.execute(
                "UPDATE loop_items SET metadata=json_set(metadata,'$.resultConsumedReceipt',?5),updated_at=?6
                 WHERE id=?4 AND resource_type='stand_in_role_request' AND json_valid(metadata)
                   AND json_extract(metadata,'$.userId')=?1
                   AND json_extract(metadata,'$.intent.sourceDevice')=?2
                   AND json_extract(metadata,'$.intent.sourceTaskId')=?3
                   AND json_extract(metadata,'$.intent.sourceRoute') IS NOT NULL
                   AND json_extract(metadata,'$.resultReceipt') IS NULL
                   AND json_extract(metadata,'$.pendingResult.resultId') IS NULL",
                params![user, device, parent, child, receipt, now()],
            )?;
            tx.commit()?;
            return Ok(early);
        }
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
            "SELECT id,metadata FROM loop_items INDEXED BY ix_stand_in_role_remote_result_due WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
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
        let mut connection = self.connection()?;
        let Some(receipt) = receipt else {
            connection.execute(
                "UPDATE loop_items SET metadata=json_set(metadata,'$.resultStatus',?3,'$.retryAt',
                   CASE WHEN ?3='running' AND json_extract(metadata,'$.resultStatus') IS NULL
                        THEN ?4 ELSE ?5 END),updated_at=?6
                 WHERE id=?1 AND resource_type='stand_in_role_request' AND json_extract(metadata,'$.userId')=?2
                   AND coalesce(json_extract(metadata,'$.attempt'),0)=?7 AND json_extract(metadata,'$.resultReceipt') IS NULL",
                params![id,user,status,current_time+FIRST_RUNNING_RECHECK_SECONDS,current_time+RESULT_RETRY_SECONDS,now(),attempt],
            )?;
            return Ok(());
        };
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let confirmed = tx.query_row(
            "UPDATE loop_items SET metadata=json_remove(json_set(metadata,'$.resultStatus',?3,'$.resultReceipt',?4,
               '$.resolvedResult',json_extract(metadata,'$.pendingResult')),'$.pendingResult','$.retryAt'),updated_at=?5
             WHERE id=?1 AND resource_type='stand_in_role_request' AND json_extract(metadata,'$.userId')=?2
               AND coalesce(json_extract(metadata,'$.attempt'),0)=?6 AND json_extract(metadata,'$.resultReceipt') IS NULL
             RETURNING json_extract(metadata,'$.resultConsumedReceipt') IS ?4
                       AND json_extract(metadata,'$.resultConsumedAttempt') IS NOT ?6,
                       json_extract(metadata,'$.preparedTargets')",
            params![id,user,status,receipt,now(),attempt],
            |row| Ok((row.get::<_, bool>(0)?,row.get::<_, Option<String>>(1)?)),
        ).optional()?;
        if let Some((true, targets)) = confirmed {
            tx.execute(
                "UPDATE loop_items SET metadata=json_set(metadata,'$.resultConsumedAttempt',?2) WHERE id=?1",
                params![id,attempt],
            )?;
            if let Some(targets) = targets {
                let targets = serde_json::from_str(&targets)
                    .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
                admission::block_prepared_targets(&tx, user, id, attempt, &targets)?;
            }
        }
        tx.commit()?;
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
}
