//! Cancel work and discard pending continuations in the same transaction.
use super::*;
use rusqlite::Transaction;

// A branch stop can revoke a completed attempt without changing its outcome.
// The primary key also lets paginated history check cancellation in one query.
const CANCELLATION_KEY: &str = "'stand-in-role-stop:' || json_extract(loop_items.metadata,'$.userId') || ':' || loop_items.id || ':' || coalesce(json_extract(loop_items.metadata,'$.attempt'),0)";

pub(super) fn metadata_with_stop() -> String {
    format!(
        "CASE WHEN EXISTS(SELECT 1 FROM loop_items AS stop
                   WHERE stop.id={CANCELLATION_KEY} AND stop.resource_type='stand_in_role_turn')
              THEN json_set(metadata,'$.coordinationCancelled',json('true')) ELSE metadata END"
    )
}

pub(super) fn stopped(
    tx: &rusqlite::Connection,
    user: i64,
    id: &str,
    attempt: u64,
) -> Result<bool, TaskRuntimeError> {
    Ok(tx.query_row("SELECT EXISTS(SELECT 1 FROM loop_items WHERE id=?1 AND resource_type='stand_in_role_turn')",
        [format!("stand-in-role-stop:{user}:{id}:{attempt}")], |row| row.get(0))?)
}

// The admitting owner request may differ from both specialist groups.
// Keep the two lookups separate so each can use its own root index.
const PREPARED_FOR_CANCELLATION: &str = "
    SELECT id, coalesce(json_extract(metadata,'$.attempt'),0),
           json_extract(metadata,'$.preparedTargets'),
           json_extract(metadata,'$.pendingPreparedCoordination')
      FROM loop_items INDEXED BY ix_stand_in_role_request_root
     WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
       AND json_extract(metadata,'$.userId')=?1
       AND json_extract(metadata,'$.intent.sourceDevice')=?2
       AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
       AND json_extract(metadata,'$.root')=?4
       AND (json_type(metadata,'$.pendingPreparedCoordination')='object'
            OR json_array_length(metadata,'$.preparedTargets')>0)
       AND (?5 IS NULL OR id=?5 OR EXISTS (
           SELECT 1 FROM json_each(metadata,'$.intent.roleDelegation.ancestors')
            WHERE value=?5 AND type='text'))
    UNION ALL
    SELECT id, 0, NULL, json_extract(metadata,'$.pendingPreparedCoordination')
      FROM loop_items INDEXED BY ix_stand_in_prepared_request_root
     WHERE ?5 IS NULL AND resource_type='stand_in_role_request' AND json_valid(metadata)
       AND json_type(metadata,'$.pendingPreparedCoordination')='object'
       AND json_extract(metadata,'$.userId')=?1
       AND json_extract(metadata,'$.intent.sourceDevice')=?2
       AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
       AND json_extract(metadata,'$.pendingPreparedCoordination.requestRoot')=?4
       AND json_extract(metadata,'$.root')<>?4";

fn discard_prepared_actions(
    tx: &Transaction<'_>,
    user: i64,
    device: &str,
    conversation: &str,
    root: &str,
    branch: Option<&str>,
) -> Result<(), TaskRuntimeError> {
    let mut statement = tx.prepare(PREPARED_FOR_CANCELLATION)?;
    let rows = statement
        .query_map(params![user, device, conversation, root, branch], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, u64>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    let parse = |raw: &str| {
        serde_json::from_str(raw).map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
    };
    // A completed prerequisite may have a receipt but still have pending targets.
    let mut cleared_targets = std::collections::HashSet::new();
    for (id, attempt, targets, _) in &rows {
        if let Some(targets) = targets {
            cleared_targets.extend(admission::block_prepared_targets(
                tx,
                user,
                id,
                *attempt,
                &parse(targets)?,
            )?);
        }
    }
    let mut unlinks: std::collections::BTreeMap<(String, String, u64), Vec<(String, u64)>> =
        std::collections::BTreeMap::new();
    let mut clear_pending = tx.prepare_cached(
        "UPDATE loop_items SET metadata=json_remove(CASE
            WHEN json_extract(metadata,'$.root')=?3 AND json_extract(metadata,'$.intent.sourceRoute') IS NULL
              AND json_extract(metadata,'$.pendingPreparedCoordination.baseAttempt')=coalesce(json_extract(metadata,'$.attempt'),0)
            THEN json_set(metadata,'$.resultStatus','done') ELSE metadata END,
            '$.pendingPreparedCoordination'),updated_at=?2 WHERE id=?1",
    )?;
    for (id, _, _, pending) in rows {
        let Some(pending) = pending else { continue };
        if cleared_targets.contains(&id) {
            continue;
        }
        let pending: Value = parse(&pending)?;
        let plan = &pending["intent"]["preparedCoordination"];
        if let (Some(attempt), Some(source), Some(trigger_root), Some(trigger_attempt)) = (
            pending["baseAttempt"]
                .as_u64()
                .and_then(|attempt| attempt.checked_add(1)),
            plan["triggerTaskId"].as_str(),
            plan["triggerRoot"].as_str(),
            plan["triggerAttempt"].as_u64(),
        ) {
            unlinks
                .entry((source.to_owned(), trigger_root.to_owned(), trigger_attempt))
                .or_default()
                .push((id.clone(), attempt));
        }
        // Local admission verified completion on the native task. Keep that
        // status for repeated cancellation without manufacturing a receipt.
        clear_pending.execute(params![id, now(), root])?;
    }
    drop(clear_pending);
    for ((source, trigger_root, trigger_attempt), removals) in unlinks {
        admission::unlink_prepared_targets_for_source(
            tx,
            user,
            &source,
            &trigger_root,
            trigger_attempt,
            &removals,
        )?;
    }
    Ok(())
}

impl LocalTaskStore {
    /// Preserve terminal results and only enqueue stops for active attempts.
    pub fn request_stand_in_role_cancellation(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
        root: &str,
        branch: Option<&str>,
    ) -> Result<Vec<String>, TaskRuntimeError> {
        self.request_stand_in_role_cancellation_with_completion(
            user,
            device,
            conversation,
            root,
            branch,
            None,
        )
    }

    /// Recheck the native completion against the stored attempt under the write
    /// lock. A newer turn must still be cancelled if the branch has advanced.
    pub fn request_stand_in_role_cancellation_with_completion(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
        root: &str,
        branch: Option<&str>,
        completed_local_attempt: Option<u64>,
    ) -> Result<Vec<String>, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        discard_prepared_actions(&tx, user, device, conversation, root, branch)?;
        if let Some(task) = branch {
            // A completed attempt has no running worker to stop. Do not let its
            // outstanding result authorize another automatic cross-batch action.
            tx.execute(&format!(
                "INSERT INTO loop_items(id,resource_type,parent_id,metadata,created_at,updated_at)
                 SELECT {CANCELLATION_KEY},'stand_in_role_turn',id,
                     json_object('operation','cancel','attempt',coalesce(json_extract(metadata,'$.attempt'),0)),?6,?6
                 FROM loop_items WHERE id=?5 AND resource_type='stand_in_role_request' AND json_valid(metadata)
                   AND json_extract(metadata,'$.userId')=?1
                   AND json_extract(metadata,'$.intent.sourceDevice')=?2
                   AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
                   AND json_extract(metadata,'$.root')=?4
                   AND (json_extract(metadata,'$.resultReceipt') IS NOT NULL OR json_extract(metadata,'$.resultStatus')='done'
                        OR (coalesce(json_extract(metadata,'$.attempt'),0)=?7
                            AND json_extract(metadata,'$.intent.sourceRoute') IS NULL
                            AND json_extract(metadata,'$.intent.targetDevice')=?2
                            AND json_extract(metadata,'$.terminalError') IS NULL
                            AND coalesce(json_extract(metadata,'$.cancelRequested'),0)=0))
                 ON CONFLICT(id) DO NOTHING"),
                params![user,device,conversation,root,task,now(),completed_local_attempt],
            )?;
        }
        let mut statement = tx.prepare(&format!(
            "UPDATE loop_items INDEXED BY ix_stand_in_role_request_root SET metadata=json_remove(CASE WHEN ?5 IS NULL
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
               AND (json_extract(metadata,'$.intent.sourceRoute') IS NOT NULL
                    OR (json_extract(metadata,'$.resultStatus') IS NOT 'done'
                        AND (id IS NOT ?5 OR NOT EXISTS (
                            SELECT 1 FROM loop_items AS stop
                             WHERE stop.id={CANCELLATION_KEY} AND stop.resource_type='stand_in_role_turn'))))
               AND (coalesce(json_extract(metadata,'$.cancelRequested'),0)=0
                    OR (?5 IS NULL AND coalesce(json_extract(metadata,'$.cancelGroup'),0)=0))
               AND (?5 IS NULL OR id=?5 OR EXISTS (
                   SELECT 1 FROM json_each(metadata,'$.intent.roleDelegation.ancestors')
                    WHERE value=?5 AND type='text'))
             RETURNING id"
        ))?;
        let cancelled = statement
            .query_map(
                params![user, device, conversation, root, branch, now()],
                |row| row.get(0),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        drop(statement);
        if branch.is_none() {
            tx.execute(
                "UPDATE loop_items INDEXED BY ix_stand_in_role_request_root SET metadata=json_set(metadata,'$.cancelGroup',json('true')), updated_at=?5
                  WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
                    AND json_extract(metadata,'$.userId')=?1
                    AND json_extract(metadata,'$.intent.sourceDevice')=?2
                    AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
                    AND json_extract(metadata,'$.root')=?4
                    AND coalesce(json_extract(metadata,'$.cancelGroup'),0)=0",
                params![user, device, conversation, root, now()],
            )?;
        }
        tx.commit()?;
        Ok(cancelled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelling_a_prepared_action_respects_each_of_its_three_groups() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let request = |id: &str, root: &str| {
            json!({"requestId":id,"roleId":id,"sourceDevice":"mac","targetDevice":"mac",
                "sourceTaskId":"lead","message":"initial",
                "roleDelegation":{"ancestors":["lead"],"root":root},
                "issueDelegationGrant":{"userId":7,"rootTaskId":"lead","root":root}})
        };
        let mut build = request("build", "build-root");
        build["sourceRoute"] = json!("mac-route");
        build["targetDevice"] = json!("remote");
        let mut test = request("test", "test-root");
        let owner = request("other", "owner-root");
        for (id, root, intent) in [
            ("build", "build-root", &build),
            ("test", "test-root", &test),
            ("other", "owner-root", &owner),
        ] {
            store
                .reserve_stand_in_role_request(id, 7, root, intent, 16)
                .unwrap();
            store
                .record_stand_in_role_task_address(
                    id,
                    7,
                    0,
                    intent["targetDevice"].as_str().unwrap(),
                )
                .unwrap();
        }
        let plan = json!({"scope":{"userId":7,"deviceId":"mac","runtimeTaskId":"lead","humanAssignmentId":"issue-1"},
            "triggerTaskId":"build","triggerRoot":"build-root","triggerAttempt":0});
        test["preparedCoordination"] = plan.clone();
        let row = |id| store.stand_in_role_request(id, 7).unwrap().unwrap();
        let cancel = |root, branch| {
            store
                .request_stand_in_role_cancellation(7, "mac", "lead", root, branch)
                .unwrap()
        };
        let mut prepare = |root: &str, key: &str| {
            test["followupRequestId"] = json!(key);
            store
                .continue_stand_in_role_request("test", 7, root, &test, Some(0))
                .unwrap();
            assert_eq!(row("build")["preparedTargets"].as_array().unwrap().len(), 1);
        };

        // Only group cancellation applies to a plan admitted by a different task.
        prepare("owner-root", "first");
        assert_eq!(cancel("owner-root", Some("other")), ["other"]);
        assert!(row("test")["pendingPreparedCoordination"].is_object());
        cancel("owner-root", None);
        assert!(row("test")["pendingPreparedCoordination"].is_null());
        assert_eq!(row("build")["preparedTargets"], json!([]));

        // Local completion is recorded on the native link, not the request row.
        prepare("later", "second");
        assert!(row("test")["resultReceipt"].is_null());
        for _ in 0..2 {
            assert!(cancel("test-root", Some("test")).is_empty());
            assert!(row("test")["cancelRequested"].is_null());
            assert!(row("test")["resultReceipt"].is_null());
        }
        assert!(store
            .pending_local_stand_in_role_cancellations("mac")
            .unwrap()
            .iter()
            .all(|(id, _, _)| id != "test"));
        assert_eq!(row("build")["preparedTargets"], json!([]));
        prepare("later", "third");

        // A remote result may be delivered before the parent consumes it.
        let receipt = "stand-in-role-result:build";
        let result = json!({"taskId":"build","attempt":0,"status":"done","resultId":receipt});
        assert!(store
            .stage_remote_stand_in_role_result("build", 7, 0, &result)
            .unwrap());
        store
            .record_remote_stand_in_role_result("build", 7, 0, "done", Some(receipt))
            .unwrap();
        assert!(cancel("build-root", Some("build")).is_empty());
        assert_eq!(row("build")["resolvedResult"], result);
        assert_eq!(row("build")["resultReceipt"], receipt);
        assert_eq!(row("build")["preparedTargets"], json!([]));
        assert!(row("test")["pendingPreparedCoordination"].is_null());
        test["followupRequestId"] = json!("replaced-after-cancel");
        assert!(store
            .continue_stand_in_role_request("test", 7, "later", &test, Some(0))
            .is_err());
        let mut activation = plan;
        activation["receipt"] = json!(receipt);
        activation["evidence"] = result;
        assert!(store
            .activate_prepared_role_task("test", 7, 1, &activation)
            .is_err());
        test.as_object_mut().unwrap().remove("preparedCoordination");
        test["followupRequestId"] = json!("ordinary");
        let (resumed, _) = store
            .continue_stand_in_role_request("test", 7, "later", &test, Some(0))
            .unwrap();
        assert_eq!(resumed["attempt"], 1);
        assert_eq!(cancel("test-root", Some("test")), ["test"]);
    }
}
