//! Serialize request admission, prerequisite binding and replay recognition.
use super::*;
use rusqlite::Transaction;

fn delegation_rows(
    tx: &Transaction<'_>,
    user: i64,
    root: &str,
) -> Result<HashMap<String, Value>, TaskRuntimeError> {
    let mut statement = tx.prepare(
        "SELECT id,metadata FROM loop_items WHERE resource_type='stand_in_role_request'
         AND json_valid(metadata) AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.root')=?2",
    )?;
    let rows = statement.query_map(params![user, root], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    rows.map(|item| {
        let (id, raw) = item?;
        let row =
            serde_json::from_str(&raw).map_err(|e| TaskRuntimeError::Invalid(e.to_string()))?;
        Ok((id, row))
    })
    .collect()
}

fn check_cancellation(
    rows: &HashMap<String, Value>,
    id: &str,
    intent: &Value,
) -> Result<(), TaskRuntimeError> {
    let ancestors = intent["roleDelegation"]["ancestors"].as_array();
    for (branch, row) in rows {
        if (row["cancelRequested"] != true && row["cancelGroup"] != true)
            || row["intent"]["sourceDevice"] != intent["sourceDevice"]
        {
            continue;
        }
        let same_group = row["intent"]["roleDelegation"]["ancestors"][0]
            == intent["roleDelegation"]["ancestors"][0];
        let ancestor =
            ancestors.is_some_and(|path| path.iter().any(|parent| parent == branch.as_str()));
        if branch == id || (same_group && (row["cancelGroup"] == true || ancestor)) {
            return Err(TaskRuntimeError::StandInRoleRequestCancelled);
        }
    }
    Ok(())
}

/// Each bound is the minimum prerequisite attempt for this turn. Until evidence
/// is captured, a newer attempt supersedes the earlier result, including on failure.
fn dependency_bounds(
    rows: &HashMap<String, Value>,
    id: &str,
    intent: &Value,
) -> Result<Value, TaskRuntimeError> {
    let mut bounds = json!({});
    let Some(dependencies) = intent.get("dependsOn") else {
        return Ok(bounds);
    };
    let invalid = || TaskRuntimeError::StandInRoleDependencyInvalid;
    let mut pending = Vec::new();
    for input in dependencies.as_array().ok_or_else(invalid)? {
        let dependency = input.as_str().ok_or_else(invalid)?;
        let row = rows.get(dependency).ok_or_else(invalid)?;
        let prior = &row["intent"];
        if !bounds[dependency].is_null()
            || prior["sourceDevice"] != intent["sourceDevice"]
            || !prior["roleDelegation"]["ancestors"]
                .as_array()
                .is_some_and(|ancestors| ancestors.contains(&intent["sourceTaskId"]))
        {
            return Err(invalid());
        }
        bounds[dependency] = json!(row["attempt"].as_u64().unwrap_or(0));
        pending.push(dependency);
    }
    // Only unresolved waits can block this turn. Captured evidence closes the
    // edge, allowing a completed reviewer to be a prerequisite for rework.
    let mut visited = HashSet::new();
    while let Some(node) = pending.pop() {
        if node == id {
            return Err(invalid());
        }
        if !visited.insert(node) {
            continue;
        }
        let row = rows.get(node).ok_or_else(invalid)?;
        if row["taskAddress"].is_null()
            && row["dependencyEvidence"].is_null()
            && row["terminalError"].is_null()
            && row["resultReceipt"].is_null()
            && row["cancelRequested"] != true
        {
            if let Some(edges) = row["intent"]["dependsOn"].as_array() {
                pending.extend(edges.iter().filter_map(Value::as_str));
            }
        }
    }
    Ok(bounds)
}

fn branch_root(intent: &Value) -> Result<&str, TaskRuntimeError> {
    intent["roleDelegation"]["root"]
        .as_str()
        .ok_or(TaskRuntimeError::VersionConflict)
}

fn validate_prepared_coordination(
    tx: &Transaction<'_>,
    user: i64,
    target: &Value,
    plan: &Value,
    dispatched: bool,
) -> Result<Value, TaskRuntimeError> {
    let invalid = || TaskRuntimeError::VersionConflict;
    let intent = &target["intent"];
    let source = plan["triggerTaskId"].as_str().ok_or_else(invalid)?;
    let root = plan["triggerRoot"].as_str().ok_or_else(invalid)?;
    let attempt = plan["triggerAttempt"].as_u64().ok_or_else(invalid)?;
    let scope = &plan["scope"];
    if target["root"] == root
        || target["cancelRequested"] == true
        || target["cancelGroup"] == true
        || intent["roleId"] == "@primary"
        || intent["roleDelegation"]["ancestors"] != json!([intent["sourceTaskId"]])
        || intent["issueDelegationGrant"]["userId"] != user
        || intent["issueDelegationGrant"]["rootTaskId"] != intent["sourceTaskId"]
        || intent["issueDelegationGrant"]["root"] != target["root"]
        || scope["userId"] != user
        || scope["deviceId"] != intent["sourceDevice"]
        || scope["runtimeTaskId"] != intent["sourceTaskId"]
        || !scope["humanAssignmentId"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
    {
        return Err(invalid());
    }
    let rows = delegation_rows(tx, user, root)?;
    let record = rows.get(source).ok_or_else(invalid)?;
    let prior = &record["intent"];
    if record["attempt"].as_u64().unwrap_or(0) != attempt
        || (dispatched && !record["taskAddress"].is_object())
        || record["terminalError"].is_string()
        || prior["sourceDevice"] != intent["sourceDevice"]
        || prior["sourceTaskId"] != intent["sourceTaskId"]
        || prior["roleId"] == "@primary"
        || prior["roleDelegation"]["ancestors"] != json!([intent["sourceTaskId"]])
        || prior["issueDelegationGrant"]["userId"] != user
        || prior["issueDelegationGrant"]["rootTaskId"] != intent["sourceTaskId"]
        || prior["issueDelegationGrant"]["root"] != root
    {
        return Err(invalid());
    }
    check_cancellation(&rows, source, prior)?;
    Ok(record.clone())
}

pub(super) fn block_prepared_targets(
    tx: &Transaction<'_>,
    user: i64,
    source: &str,
    attempt: u64,
    targets: &Value,
) -> Result<(), TaskRuntimeError> {
    for target in targets.as_array().into_iter().flatten() {
        if target["triggerAttempt"] != attempt {
            continue;
        }
        tx.execute(
            "UPDATE loop_items SET metadata=json_remove(metadata,'$.pendingPreparedCoordination'),updated_at=?6
             WHERE id=?1 AND resource_type='stand_in_role_request' AND json_extract(metadata,'$.userId')=?2
               AND coalesce(json_extract(metadata,'$.attempt'),0)+1=?3
               AND json_extract(metadata,'$.pendingPreparedCoordination.intent.preparedCoordination.triggerTaskId')=?4
               AND json_extract(metadata,'$.pendingPreparedCoordination.intent.preparedCoordination.triggerAttempt')=?5",
            params![target["taskId"].as_str(), user, target["attempt"].as_u64(), source, attempt, now()],
        )?;
    }
    Ok(())
}

fn unlink_prepared_target(
    tx: &Transaction<'_>,
    user: i64,
    id: &str,
    attempt: u64,
    plan: &Value,
) -> Result<(), TaskRuntimeError> {
    let Some(source) = plan["triggerTaskId"].as_str() else {
        return Ok(());
    };
    let targets: Option<String> = tx
        .query_row(
            "SELECT json_extract(metadata,'$.preparedTargets') FROM loop_items
         WHERE id=?1 AND resource_type='stand_in_role_request'
           AND json_extract(metadata,'$.userId')=?2 AND json_extract(metadata,'$.root')=?3
           AND coalesce(json_extract(metadata,'$.attempt'),0)=?4
           AND json_type(metadata,'$.preparedTargets')='array'",
            params![
                source,
                user,
                plan["triggerRoot"].as_str(),
                plan["triggerAttempt"].as_u64()
            ],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(targets) = targets {
        let mut targets: Vec<Value> = serde_json::from_str(&targets)
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
        let previous_len = targets.len();
        targets.retain(|target| {
            target["taskId"] != id
                || target["attempt"] != attempt
                || target["triggerAttempt"] != plan["triggerAttempt"]
        });
        if targets.len() != previous_len {
            tx.execute(
                "UPDATE loop_items SET metadata=json_set(metadata,'$.preparedTargets',json(?2)) WHERE id=?1",
                params![source, json!(targets).to_string()],
            )?;
        }
    }
    Ok(())
}

pub(super) fn unlink_pending_prepared_target(
    tx: &Transaction<'_>,
    user: i64,
    id: &str,
    pending: &Value,
) -> Result<(), TaskRuntimeError> {
    if let Some(attempt) = pending["baseAttempt"]
        .as_u64()
        .and_then(|attempt| attempt.checked_add(1))
    {
        unlink_prepared_target(
            tx,
            user,
            id,
            attempt,
            &pending["intent"]["preparedCoordination"],
        )?;
    }
    Ok(())
}

fn advance_followup(
    tx: &Transaction<'_>,
    user: i64,
    id: &str,
    row: &mut Value,
    intent: &Value,
    bounds: Value,
) -> Result<(), TaskRuntimeError> {
    let attempt = row["attempt"].as_u64().unwrap_or(0);
    let next = attempt
        .checked_add(1)
        .ok_or(TaskRuntimeError::VersionConflict)?;
    unlink_prepared_target(tx, user, id, attempt, &row["preparedCoordination"])?;
    block_prepared_targets(tx, user, id, attempt, &row["preparedTargets"])?;
    row["attempt"] = json!(next);
    row["retrying"] = json!(false);
    let metadata = row.as_object_mut().unwrap();
    for key in [
        "resultStatus",
        "resultReceipt",
        "pendingResult",
        "resolvedResult",
        "lastError",
        "retryAt",
        "terminalError",
        "taskAddress",
        "dependencyStatus",
        "dependencyEvidence",
        "dependencyCheckAt",
        "dependencyBounds",
        "preparedCoordination",
        "pendingPreparedCoordination",
        "preparedTargets",
    ] {
        metadata.remove(key);
    }
    row["intent"]["message"] = intent["message"].clone();
    row["intent"]["followupRequestId"] = intent["followupRequestId"].clone();
    let saved = row["intent"].as_object_mut().unwrap();
    saved.remove("repositories");
    if let Some(owner) = intent.get("followupOwnerRequest") {
        saved.insert("followupOwnerRequest".into(), owner.clone());
    }
    if intent["followupSourcePolicy"] == true {
        saved.insert("followupSourcePolicy".into(), json!(true));
    } else {
        saved.remove("followupSourcePolicy");
    }
    if let Some(dependencies) = intent.get("dependsOn") {
        saved.insert("dependsOn".into(), dependencies.clone());
        row["dependencyBounds"] = bounds;
    } else {
        saved.remove("dependsOn");
    }
    Ok(())
}

fn replayed_followup(
    tx: &Transaction<'_>,
    rows: &HashMap<String, Value>,
    id: &str,
    user: i64,
    request_root: &str,
    intent: &Value,
) -> Result<bool, TaskRuntimeError> {
    let root = branch_root(intent)?;
    check_cancellation(rows, id, intent)?;
    let accepted = ledger::replayed(tx, rows, id, user, root, intent, true)?;
    if root != request_root {
        let current_rows = delegation_rows(tx, user, request_root)?;
        check_cancellation(&current_rows, id, intent)?;
        let recorded = ledger::replayed(tx, &current_rows, id, user, request_root, intent, true)?;
        if accepted && !recorded {
            ledger::bind_followup_to_request(tx, id, user, root, request_root, intent)?;
        } else if recorded && !accepted {
            return Err(TaskRuntimeError::VersionConflict);
        }
    }
    Ok(accepted)
}

impl LocalTaskStore {
    /// Release an already admitted continuation. A result can only select its
    /// immutable plan; it cannot provide a new instruction or task authority.
    pub fn activate_prepared_role_task(
        &self,
        id: &str,
        user: i64,
        expected_attempt: u64,
        activation: &Value,
    ) -> Result<(Value, bool), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let raw: Option<String> = tx.query_row(
            "SELECT metadata FROM loop_items WHERE id=?1 AND resource_type='stand_in_role_request'
             AND json_extract(metadata,'$.userId')=?2",
            params![id, user],
            |row| row.get(0),
        ).optional()?;
        let mut row: Value = serde_json::from_str(&raw.ok_or(TaskRuntimeError::TaskNotFound)?)
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
        let pending = row["pendingPreparedCoordination"].clone();
        let replayed = row["preparedCoordination"]["activatedReceipt"].is_string()
            && row["attempt"].as_u64() == Some(expected_attempt);
        let plan = if replayed {
            row["preparedCoordination"].clone()
        } else {
            pending["intent"]["preparedCoordination"].clone()
        };
        let receipt = activation["receipt"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or(TaskRuntimeError::VersionConflict)?;
        if (!replayed
            && (row["attempt"].as_u64().unwrap_or(0).checked_add(1) != Some(expected_attempt)
                || pending["baseAttempt"].as_u64() != Some(expected_attempt - 1)))
            || !plan.is_object()
            || ["scope", "triggerTaskId", "triggerRoot", "triggerAttempt"]
                .iter()
                .any(|key| plan[*key] != activation[*key])
            || activation["evidence"]["taskId"] != plan["triggerTaskId"]
            || activation["evidence"]["attempt"] != plan["triggerAttempt"]
        {
            return Err(TaskRuntimeError::VersionConflict);
        }
        let root = row["root"]
            .as_str()
            .ok_or(TaskRuntimeError::VersionConflict)?;
        let rows = delegation_rows(&tx, user, root)?;
        check_cancellation(&rows, id, &row["intent"])?;
        let source = validate_prepared_coordination(&tx, user, &row, &plan, true)?;
        if !source["intent"]["sourceRoute"].is_null()
            && source["resultReceipt"] != receipt
            && source["pendingResult"]["resultId"] != receipt
        {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if replayed {
            if plan["activatedReceipt"] != receipt {
                return Err(TaskRuntimeError::VersionConflict);
            }
            return Ok((row, true));
        }
        if source["resultConsumedReceipt"] == receipt {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if !row["taskAddress"].is_object()
            || row["terminalError"].is_string()
            || (!row["intent"]["sourceRoute"].is_null()
                && (row["resultStatus"] != "done" || !row["resultReceipt"].is_string()))
        {
            return Err(TaskRuntimeError::VersionConflict);
        }
        let request_root = pending["requestRoot"]
            .as_str()
            .ok_or(TaskRuntimeError::VersionConflict)?;
        if request_root != root {
            check_cancellation(
                &delegation_rows(&tx, user, request_root)?,
                id,
                &row["intent"],
            )?;
        }
        advance_followup(&tx, user, id, &mut row, &pending["intent"], json!({}))?;
        row["preparedCoordination"] = plan;
        row["preparedCoordination"]["activatedReceipt"] = json!(receipt);
        row["dependencyEvidence"] = json!([activation["evidence"]]);
        tx.execute(
            "UPDATE loop_items SET metadata=?2,updated_at=?3 WHERE id=?1",
            params![id, row.to_string(), now()],
        )?;
        tx.commit()?;
        Ok((row, false))
    }

    /// Avoid preparing a native turn for an already recorded request. Admission
    /// repeats the check inside its write transaction after any asynchronous work.
    pub fn replayed_stand_in_role_followup(
        &self,
        id: &str,
        user: i64,
        request_root: &str,
        intent: &Value,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let root = branch_root(intent)?;
        let behavior = if root != request_root {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        };
        let tx = connection.transaction_with_behavior(behavior)?;
        let mut rows = delegation_rows(&tx, user, root)?;
        if !replayed_followup(&tx, &rows, id, user, request_root, intent)? {
            return Ok(None);
        }
        let mut result = rows.remove(id).ok_or(TaskRuntimeError::TaskNotFound)?;
        result["alreadyAccepted"] = json!(true);
        tx.commit()?;
        Ok(Some(result))
    }

    pub fn reserve_stand_in_role_request(
        &self,
        id: &str,
        user: i64,
        root: &str,
        intent: &Value,
        limit: usize,
    ) -> Result<Value, TaskRuntimeError> {
        self.reserve_role_request(id, user, root, intent, limit, None)
    }

    /// A receiver may mirror only a generation verified by the source.
    pub fn reserve_verified_stand_in_role_request(
        &self,
        id: &str,
        user: i64,
        root: &str,
        intent: &Value,
        limit: usize,
        attempt: u64,
    ) -> Result<Value, TaskRuntimeError> {
        self.reserve_role_request(id, user, root, intent, limit, Some(attempt))
    }

    fn reserve_role_request(
        &self,
        id: &str,
        user: i64,
        root: &str,
        intent: &Value,
        limit: usize,
        replica_attempt: Option<u64>,
    ) -> Result<Value, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let rows = delegation_rows(&tx, user, root)?;
        let effective = effective_intent(intent);
        if let (Some(saved), Some(attempt)) = (rows.get(id), replica_attempt) {
            let row =
                replica::verified_request(&tx, id, user, root, &effective, attempt, saved.clone())?;
            tx.commit()?;
            return Ok(row);
        }
        if replica_attempt.is_none() {
            let replay = ledger::replayed(&tx, &rows, id, user, root, intent, false)?;
            if let Some(saved) = rows.get(id) {
                if replay || (intent["requestId"].is_null() && saved["intent"] == effective) {
                    let mut result = saved.clone();
                    result["alreadyAccepted"] = json!(true);
                    return Ok(result);
                }
                return Err(TaskRuntimeError::VersionConflict);
            }
        }
        if rows.len() >= limit {
            return Err(TaskRuntimeError::StandInRoleRequestLimit);
        }
        check_cancellation(&rows, id, intent)?;
        let mut row = json!({"userId":user, "root":root,"intent":effective});
        if let Some(attempt) = replica_attempt {
            row["attempt"] = json!(attempt);
        } else if intent.get("dependsOn").is_some() {
            row["dependencyBounds"] = dependency_bounds(&rows, id, intent)?;
        }
        let inserted = tx.execute(
            "INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at)
             VALUES (?1,'stand_in_role_request',?2,?3,?3) ON CONFLICT(id) DO NOTHING",
            params![id, row.to_string(), now()],
        )?;
        if inserted != 1 {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if replica_attempt.is_none() {
            ledger::record(&tx, id, &row, intent, false, false)?;
        }
        tx.commit()?;
        Ok(row)
    }

    pub fn retry_stand_in_role_request(
        &self,
        id: &str,
        user: i64,
        attempt: u64,
    ) -> Result<bool, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let root: Option<String> = tx
            .query_row(
                "SELECT json_extract(metadata,'$.root') FROM loop_items WHERE id=?1
             AND resource_type='stand_in_role_request' AND json_extract(metadata,'$.userId')=?2",
                params![id, user],
                |row| row.get(0),
            )
            .optional()?;
        let Some(root) = root else { return Ok(false) };
        let rows = delegation_rows(&tx, user, &root)?;
        let Some(row) = rows.get(id) else {
            return Ok(false);
        };
        if row["attempt"].as_u64().unwrap_or(0) != attempt
            || row["cancelRequested"] == true
            || (row["preparedCoordination"].is_object()
                && row["preparedCoordination"]["activatedReceipt"].is_null())
        {
            return Ok(false);
        }
        check_cancellation(&rows, id, &row["intent"])?;
        // A dispatch can fail while still waiting for its prerequisites. A retry
        // must not restore an edge that would now deadlock with another turn.
        if row["dependencyEvidence"].is_null() {
            dependency_bounds(&rows, id, &row["intent"])?;
        }
        unlink_pending_prepared_target(&tx, user, id, &row["pendingPreparedCoordination"])?;
        unlink_prepared_target(&tx, user, id, attempt, &row["preparedCoordination"])?;
        block_prepared_targets(&tx, user, id, attempt, &row["preparedTargets"])?;
        let changed = tx.execute(
            "UPDATE loop_items SET metadata=json_remove(json_set(metadata,'$.attempt',?3+1,'$.retrying',json('true')),
                   '$.resultStatus','$.resultReceipt','$.pendingResult','$.resolvedResult',
                   '$.lastError','$.retryAt','$.terminalError','$.taskAddress','$.pendingPreparedCoordination','$.preparedTargets'),updated_at=?4
             WHERE id=?1 AND resource_type='stand_in_role_request'
               AND json_extract(metadata,'$.userId')=?2
               AND coalesce(json_extract(metadata,'$.attempt'),0)=?3
               AND coalesce(json_extract(metadata,'$.cancelRequested'),0)=0",
            params![id, user, attempt, now()],
        )?;
        tx.commit()?;
        Ok(changed == 1)
    }

    /// None means the caller observed no eligible completed execution. Historical
    /// requests still replay, but only a new, eligible generation can be admitted.
    pub fn continue_stand_in_role_request(
        &self,
        id: &str,
        user: i64,
        request_root: &str,
        intent: &Value,
        expected_attempt: Option<u64>,
    ) -> Result<(Value, bool), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let root = branch_root(intent)?;
        let rows = delegation_rows(&tx, user, root)?;
        let mut row = rows
            .get(id)
            .cloned()
            .ok_or(TaskRuntimeError::TaskNotFound)?;
        let saved = &row["intent"];
        if !intent["followupRequestId"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
            || [
                "requestId",
                "roleId",
                "sourceDevice",
                "sourceTaskId",
                "sourceRoute",
                "targetDevice",
                "roleDelegation",
            ]
            .iter()
            .any(|key| saved[*key] != intent[*key])
        {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if replayed_followup(&tx, &rows, id, user, request_root, intent)? {
            tx.commit()?;
            return Ok((row, true));
        }
        let attempt = row["attempt"].as_u64().unwrap_or(0);
        if !saved["sourceRoute"].is_null()
            && (row["resultStatus"] != "done" || !row["resultReceipt"].is_string())
        {
            return Err(TaskRuntimeError::StandInRoleTurnIncomplete);
        }
        if Some(attempt) != expected_attempt
            || !row["taskAddress"].is_object()
            || row["terminalError"].is_string()
        {
            return Err(TaskRuntimeError::VersionConflict);
        }
        let bounds = dependency_bounds(&rows, id, intent)?;
        let plan = intent
            .get("preparedCoordination")
            .filter(|value| !value.is_null());
        if let Some(plan) = plan {
            if !plan["activatedReceipt"].is_null() || !intent["dependsOn"].is_null() {
                return Err(TaskRuntimeError::VersionConflict);
            }
            // Only the immutable admission record is created here. A completed
            // specialist remains available for ordinary owner follow-ups.
            let previous = &row["pendingPreparedCoordination"]["intent"]["preparedCoordination"];
            if previous.is_object() && previous == plan {
                return Err(TaskRuntimeError::VersionConflict);
            }
            unlink_pending_prepared_target(&tx, user, id, &row["pendingPreparedCoordination"])?;
            let mut source = validate_prepared_coordination(&tx, user, &row, plan, false)?;
            let targets = source["preparedTargets"].as_array_mut();
            let entry = json!({"taskId":id,"attempt":attempt.checked_add(1).ok_or(TaskRuntimeError::VersionConflict)?,"triggerAttempt":plan["triggerAttempt"]});
            if let Some(targets) = targets {
                targets.retain(|item| {
                    item["triggerAttempt"] == plan["triggerAttempt"] && item["taskId"] != id
                });
                if targets.len() >= 16 {
                    return Err(TaskRuntimeError::VersionConflict);
                }
                targets.push(entry);
            } else {
                source["preparedTargets"] = json!([entry]);
            }
            tx.execute(
                "UPDATE loop_items SET metadata=?2 WHERE id=?1",
                params![plan["triggerTaskId"].as_str(), source.to_string()],
            )?;
            if saved["followupRequestId"].is_null() {
                ledger::record(&tx, id, &row, saved, false, true)?;
            }
            row["pendingPreparedCoordination"] =
                json!({"baseAttempt":attempt,"requestRoot":request_root,"intent":intent});
            tx.execute(
                "UPDATE loop_items SET metadata=?2,updated_at=?3 WHERE id=?1",
                params![id, row.to_string(), now()],
            )?;
            let mut receipt_row = row.clone();
            receipt_row["attempt"] = json!(attempt
                .checked_add(1)
                .ok_or(TaskRuntimeError::VersionConflict)?);
            ledger::record(&tx, id, &receipt_row, intent, true, false)?;
            if request_root != root {
                ledger::bind_followup_to_request(&tx, id, user, root, request_root, intent)?;
            }
            tx.commit()?;
            return Ok((row, false));
        }
        if saved["followupRequestId"].is_null() {
            ledger::record(&tx, id, &row, saved, false, true)?;
        }
        unlink_pending_prepared_target(&tx, user, id, &row["pendingPreparedCoordination"])?;
        advance_followup(&tx, user, id, &mut row, intent, bounds)?;
        tx.execute(
            "UPDATE loop_items SET metadata=?2,updated_at=?3 WHERE id=?1",
            params![id, row.to_string(), now()],
        )?;
        ledger::record(&tx, id, &row, intent, true, false)?;
        if request_root != root {
            ledger::bind_followup_to_request(&tx, id, user, root, request_root, intent)?;
        }
        tx.commit()?;
        Ok((row, false))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn intent(role: &str, request: &str) -> Value {
        json!({"requestId":request,"roleId":role,"sourceDevice":"mac","targetDevice":"mac",
            "sourceTaskId":"lead","title":role,"message":"original",
            "roleDelegation":{"ancestors":["lead"],"root":"root"}})
    }

    #[test]
    fn prepared_issue_continuation_waits_and_releases_one_admitted_attempt() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
        let mut target = intent("test", "initial");
        target["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead","root":"root"});
        let mut trigger = intent("dev", "build");
        trigger["roleDelegation"]["root"] = json!("build-root");
        trigger["issueDelegationGrant"] =
            json!({"userId":7,"rootTaskId":"lead","root":"build-root"});
        for (id, root, request) in [("test", "root", &target), ("build", "build-root", &trigger)] {
            store
                .reserve_stand_in_role_request(id, 7, root, request, 16)
                .unwrap();
            if id == "test" {
                store
                    .record_stand_in_role_task_address(id, 7, 0, "mac")
                    .unwrap();
            }
        }
        target["followupRequestId"] = json!("test-after-build");
        target["message"] = json!("Run the originally planned test");
        let plan = json!({"scope":{"userId":7,"deviceId":"mac","runtimeTaskId":"lead","humanAssignmentId":"assignment"},
            "triggerTaskId":"build","triggerRoot":"build-root","triggerAttempt":0});
        target["preparedCoordination"] = plan.clone();
        let (reserved, repeated) = store
            .continue_stand_in_role_request("test", 7, "build-root", &target, Some(0))
            .unwrap();
        assert!(!repeated);
        assert_eq!(reserved["attempt"].as_u64().unwrap_or(0), 0);
        assert_eq!(reserved["intent"]["message"], "original");
        assert!(reserved["taskAddress"].is_object());
        assert!(reserved["pendingPreparedCoordination"].is_object());
        assert_eq!(
            store.stand_in_role_request("build", 7).unwrap().unwrap()["preparedTargets"],
            json!([{"taskId":"test","attempt":1,"triggerAttempt":0}])
        );
        assert!(store
            .record_stand_in_role_task_address("test", 7, 1, "mac")
            .is_err());
        assert!(!store.retry_stand_in_role_request("test", 7, 1).unwrap());
        assert!(store
            .pending_stand_in_role_dependencies("mac")
            .unwrap()
            .is_empty());
        let mut activation = plan;
        activation["receipt"] = json!("verified-result");
        activation["evidence"] =
            json!({"taskId":"build","attempt":0,"status":"done","conclusion":"Build finished"});
        assert!(store
            .activate_prepared_role_task("test", 7, 1, &activation)
            .is_err());
        store
            .record_stand_in_role_task_address("build", 7, 0, "mac")
            .unwrap();
        let mut unrelated = activation.clone();
        unrelated["scope"]["humanAssignmentId"] = json!("other-assignment");
        assert!(store
            .activate_prepared_role_task("test", 7, 1, &unrelated)
            .is_err());
        assert!(store
            .activate_prepared_role_task("test", 7, 0, &activation)
            .is_err());
        assert!(store
            .pending_stand_in_role_dependencies("mac")
            .unwrap()
            .is_empty());
        let (released, repeated) = store
            .activate_prepared_role_task("test", 7, 1, &activation)
            .unwrap();
        assert!(!repeated);
        assert_eq!(
            released["intent"]["message"],
            "Run the originally planned test"
        );
        assert_eq!(
            released["dependencyEvidence"],
            json!([activation["evidence"]])
        );
        assert_eq!(
            store
                .activate_prepared_role_task("test", 7, 1, &activation)
                .unwrap(),
            (released, true)
        );
        assert_eq!(
            store.stand_in_role_request("build", 7).unwrap().unwrap()["preparedTargets"],
            json!([{"taskId":"test","attempt":1,"triggerAttempt":0}])
        );
        assert_eq!(
            store
                .pending_stand_in_role_dependencies("mac")
                .unwrap()
                .len(),
            1
        );
        activation["receipt"] = json!("different-result");
        assert!(store
            .activate_prepared_role_task("test", 7, 1, &activation)
            .is_err());

        let mut second = intent("test", "second-initial");
        second["issueDelegationGrant"] = target["issueDelegationGrant"].clone();
        store
            .reserve_stand_in_role_request("second", 7, "root", &second, 16)
            .unwrap();
        store
            .record_stand_in_role_task_address("second", 7, 0, "mac")
            .unwrap();
        second["followupRequestId"] = json!("second-prepared");
        second["preparedCoordination"] = target["preparedCoordination"].clone();
        store
            .continue_stand_in_role_request("second", 7, "build-root", &second, Some(0))
            .unwrap();
        store
            .request_stand_in_role_cancellation(7, "mac", "lead", "build-root", None)
            .unwrap();
        assert_eq!(
            store.stand_in_role_request("second", 7).unwrap().unwrap()
                ["pendingPreparedCoordination"],
            Value::Null
        );
        activation["receipt"] = json!("verified-result");
        assert!(store
            .activate_prepared_role_task("second", 7, 1, &activation)
            .is_err());
        let mut ordinary = second.clone();
        ordinary
            .as_object_mut()
            .unwrap()
            .remove("preparedCoordination");
        ordinary["followupRequestId"] = json!("ordinary-after-cancel");
        let (resumed, _) = store
            .continue_stand_in_role_request("second", 7, "root", &ordinary, Some(0))
            .unwrap();
        assert_eq!(resumed["attempt"], 1);
    }

    #[test]
    fn consumed_or_failed_trigger_discards_pending_action_without_changing_target() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
        let mut target = intent("test", "initial");
        target["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead","root":"root"});
        store
            .reserve_stand_in_role_request("test", 7, "root", &target, 16)
            .unwrap();
        store
            .record_stand_in_role_task_address("test", 7, 0, "mac")
            .unwrap();
        let original = store.stand_in_role_request("test", 7).unwrap().unwrap();
        let mut trigger = intent("build", "build");
        trigger["roleDelegation"]["root"] = json!("build-root");
        trigger["issueDelegationGrant"] =
            json!({"userId":7,"rootTaskId":"lead","root":"build-root"});
        trigger["sourceRoute"] = json!("mac-route");
        trigger["targetDevice"] = json!("remote");
        store
            .reserve_stand_in_role_request("build", 7, "build-root", &trigger, 16)
            .unwrap();
        target["followupRequestId"] = json!("optional-first");
        target["preparedCoordination"] = json!({"scope":{"userId":7,"deviceId":"mac","runtimeTaskId":"lead","humanAssignmentId":"assignment"},"triggerTaskId":"build","triggerRoot":"build-root","triggerAttempt":0});
        store
            .continue_stand_in_role_request("test", 7, "build-root", &target, Some(0))
            .unwrap();
        store
            .record_stand_in_role_route_failure("build", 7, 0, "role_unavailable", false)
            .unwrap();
        assert_eq!(
            store.stand_in_role_request("test", 7).unwrap().unwrap(),
            original
        );
        assert!(store.retry_stand_in_role_request("build", 7, 0).unwrap());
        target["followupRequestId"] = json!("optional-second");
        target["preparedCoordination"]["triggerAttempt"] = json!(1);
        store
            .continue_stand_in_role_request("test", 7, "build-root", &target, Some(0))
            .unwrap();
        store
            .record_stand_in_role_task_address("build", 7, 1, "remote")
            .unwrap();
        // A delayed result for attempt zero must not clear the plan for attempt one.
        store
            .mark_stand_in_role_result_consumed(
                7,
                "mac",
                "lead",
                Some("build"),
                "old-result",
                Some(0),
            )
            .unwrap();
        assert!(store.stand_in_role_request("test", 7).unwrap().unwrap()
            ["pendingPreparedCoordination"]
            .is_object());
        store
            .record_remote_stand_in_role_result("build", 7, 1, "done", Some("current-result"))
            .unwrap();
        store
            .mark_stand_in_role_result_consumed(
                7,
                "mac",
                "lead",
                Some("build"),
                "current-result",
                None,
            )
            .unwrap();
        assert_eq!(
            store.stand_in_role_request("test", 7).unwrap().unwrap(),
            original
        );
        target
            .as_object_mut()
            .unwrap()
            .remove("preparedCoordination");
        target["followupRequestId"] = json!("ordinary");
        assert_eq!(
            store
                .continue_stand_in_role_request("test", 7, "root", &target, Some(0))
                .unwrap()
                .0["attempt"],
            1
        );
    }

    #[test]
    fn discarding_prepared_continuations_releases_trigger_capacity() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
        for source in ["build", "replacement"] {
            let mut trigger = intent("dev", source);
            trigger["roleDelegation"]["root"] = json!(source);
            trigger["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead","root":source});
            store
                .reserve_stand_in_role_request(source, 7, source, &trigger, 16)
                .unwrap();
            store
                .record_stand_in_role_task_address(source, 7, 0, "mac")
                .unwrap();
        }
        let plan = json!({"scope":{"userId":7,"deviceId":"mac","runtimeTaskId":"lead","humanAssignmentId":"assignment"},
            "triggerTaskId":"build","triggerRoot":"build","triggerAttempt":0});
        let mut requests = Vec::new();
        for index in 0..17 {
            let id = format!("target-{index}");
            let mut target = intent("test", &id);
            target["roleDelegation"]["root"] = json!(id);
            target["issueDelegationGrant"] = json!({"userId":7,"rootTaskId":"lead","root":id});
            target["sourceRoute"] = json!("mac-route");
            target["targetDevice"] = json!("remote");
            store
                .reserve_stand_in_role_request(&id, 7, &id, &target, 16)
                .unwrap();
            store
                .record_stand_in_role_task_address(&id, 7, 0, "remote")
                .unwrap();
            store
                .record_remote_stand_in_role_result(&id, 7, 0, "done", Some("old-result"))
                .unwrap();
            target["followupRequestId"] = json!(format!("{id}-prepared"));
            target["preparedCoordination"] = plan.clone();
            let result = store.continue_stand_in_role_request(&id, 7, "build", &target, Some(0));
            assert_eq!(result.is_ok(), index < 16);
            requests.push(target);
        }
        let count = |source: &str| {
            store.stand_in_role_request(source, 7).unwrap().unwrap()["preparedTargets"]
                .as_array()
                .unwrap()
                .len()
        };
        assert_eq!(count("build"), 16);

        let mut completed = store.stand_in_role_request("target-0", 7).unwrap().unwrap();
        completed
            .as_object_mut()
            .unwrap()
            .remove("pendingPreparedCoordination");
        assert!(store
            .request_stand_in_role_cancellation(7, "mac", "lead", "target-0", Some("target-0"))
            .unwrap()
            .is_empty());
        assert_eq!(
            store.stand_in_role_request("target-0", 7).unwrap().unwrap(),
            completed
        );
        assert_eq!(count("build"), 15);
        let mut activation = plan.clone();
        activation["receipt"] = json!("build-result");
        activation["evidence"] = json!({"taskId":"build","attempt":0,"status":"done"});
        assert!(store
            .activate_prepared_role_task("target-0", 7, 1, &activation)
            .is_err());

        let mut ordinary = requests[1].clone();
        ordinary
            .as_object_mut()
            .unwrap()
            .remove("preparedCoordination");
        ordinary["followupRequestId"] = json!("ordinary");
        assert_eq!(
            store
                .continue_stand_in_role_request("target-1", 7, "target-1", &ordinary, Some(0))
                .unwrap()
                .0["attempt"],
            1
        );
        assert_eq!(count("build"), 14);

        let mut replacement = requests[2].clone();
        replacement["followupRequestId"] = json!("replacement-prepared");
        replacement["preparedCoordination"]["triggerTaskId"] = json!("replacement");
        replacement["preparedCoordination"]["triggerRoot"] = json!("replacement");
        let mut invalid = replacement.clone();
        invalid["preparedCoordination"]["triggerAttempt"] = json!(1);
        assert!(store
            .continue_stand_in_role_request("target-2", 7, "replacement", &invalid, Some(0))
            .is_err());
        assert_eq!(count("build"), 14);
        assert_eq!(
            store.stand_in_role_request("target-2", 7).unwrap().unwrap()
                ["pendingPreparedCoordination"]["intent"]["preparedCoordination"],
            plan
        );
        store
            .continue_stand_in_role_request("target-2", 7, "replacement", &replacement, Some(0))
            .unwrap();
        assert_eq!(count("build"), 13);
        assert_eq!(count("replacement"), 1);
        assert!(store
            .activate_prepared_role_task("target-2", 7, 1, &activation)
            .is_err());
        store
            .continue_stand_in_role_request("target-16", 7, "build", &requests[16], Some(0))
            .unwrap();
        assert_eq!(count("build"), 14);
    }

    #[test]
    fn legacy_creation_and_followups_share_the_same_scoped_request_ids_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let original = intent("author", "first");
        // Persist exactly the record an older runtime would have produced.
        let row = json!({"userId":7,"root":"root","intent":original,
            "taskAddress":{"deviceId":"mac","taskId":"A"}});
        store
            .connection()
            .unwrap()
            .execute(
                "INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at)
             VALUES ('A','stand_in_role_request',?1,?2,?2)",
                params![row.to_string(), now()],
            )
            .unwrap();
        let mut followup = original.clone();
        followup["followupRequestId"] = json!("rework");
        followup["followupSourcePolicy"] = json!(true);
        followup["requestBrief"] = json!("apply review");
        followup["message"] = json!("Team duty: design\n\napply review");
        let (accepted, replayed) = store
            .continue_stand_in_role_request("A", 7, "root", &followup, Some(0))
            .unwrap();
        assert!(!replayed);
        assert_eq!(accepted["attempt"], 1);
        assert_eq!(accepted["intent"]["requestId"], "first");
        assert_eq!(accepted["intent"]["message"], followup["message"]);
        assert!(accepted["taskAddress"].is_null());
        drop(store);

        let store = LocalTaskStore::open(path).unwrap();
        assert_eq!(
            store.stand_in_role_request("A", 7).unwrap().unwrap()["intent"]["followupSourcePolicy"],
            true
        );
        let mut newer_duty = followup.clone();
        newer_duty["message"] = json!("Team duty: testing\n\napply review");
        assert!(
            store
                .continue_stand_in_role_request("A", 7, "root", &newer_duty, None)
                .unwrap()
                .1
        );
        assert_eq!(
            store
                .reserve_stand_in_role_request("A", 7, "root", &original, 16)
                .unwrap()["alreadyAccepted"],
            true
        );
        let mut other = original.clone();
        other["title"] = json!("a different title");
        assert!(matches!(
            store.reserve_stand_in_role_request("A", 7, "root", &other, 16),
            Err(TaskRuntimeError::VersionConflict)
        ));
        other["requestId"] = json!("rework");
        assert!(matches!(
            store.reserve_stand_in_role_request("B", 7, "root", &other, 16),
            Err(TaskRuntimeError::VersionConflict)
        ));
        newer_duty["followupRequestId"] = json!("third");
        assert!(matches!(
            store.continue_stand_in_role_request("A", 7, "root", &newer_duty, Some(0)),
            Err(TaskRuntimeError::VersionConflict)
        ));
        assert_eq!(
            store.stand_in_role_request("A", 7).unwrap().unwrap()["attempt"],
            1
        );
        store
            .record_stand_in_role_task_address("A", 7, 1, "mac")
            .unwrap();
        newer_duty
            .as_object_mut()
            .unwrap()
            .remove("followupSourcePolicy");
        let (owner_followup, _) = store
            .continue_stand_in_role_request("A", 7, "root", &newer_duty, Some(1))
            .unwrap();
        assert!(owner_followup["intent"]
            .get("followupSourcePolicy")
            .is_none());
    }

    #[test]
    fn cancelling_parent_rejects_followup_of_previously_settled_child() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
        let parent = intent("manager", "manager");
        store
            .reserve_stand_in_role_request("parent", 7, "root", &parent, 16)
            .unwrap();
        let mut child = intent("writer", "draft");
        child["sourceTaskId"] = json!("parent");
        child["roleDelegation"]["ancestors"] = json!(["lead", "parent"]);
        child["targetDevice"] = json!("cloud");
        child["sourceRoute"] = json!("mac-route");
        store
            .reserve_stand_in_role_request("child", 7, "root", &child, 16)
            .unwrap();
        store
            .record_stand_in_role_task_address("child", 7, 0, "cloud")
            .unwrap();
        store
            .record_remote_stand_in_role_result("child", 7, 0, "done", Some("done"))
            .unwrap();
        assert_eq!(
            store
                .request_stand_in_role_cancellation(7, "mac", "lead", "root", Some("parent"))
                .unwrap(),
            ["parent"]
        );
        child["followupRequestId"] = json!("revise");
        assert!(matches!(
            store.continue_stand_in_role_request("child", 7, "root", &child, Some(0)),
            Err(TaskRuntimeError::StandInRoleRequestCancelled)
        ));
    }

    #[test]
    fn later_message_shares_receipts_and_honors_cancellation_in_both_groups() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
        let mut author = intent("writer", "draft");
        store
            .reserve_stand_in_role_request("A", 7, "root", &author, 16)
            .unwrap();
        store
            .record_stand_in_role_task_address("A", 7, 0, "mac")
            .unwrap();
        let mut other = intent("writer", "independent");
        other["roleDelegation"]["root"] = json!("later");
        store
            .reserve_stand_in_role_request("B", 7, "later", &other, 16)
            .unwrap();

        // A create in the later message already owns this request ID.
        author["followupRequestId"] = json!("independent");
        assert!(matches!(
            store.continue_stand_in_role_request("A", 7, "later", &author, Some(0)),
            Err(TaskRuntimeError::VersionConflict)
        ));
        author["followupRequestId"] = json!("revise");
        let (row, replay) = store
            .continue_stand_in_role_request("A", 7, "later", &author, Some(0))
            .unwrap();
        assert!(!replay);
        assert_eq!(row["root"], "root");
        assert_eq!(row["attempt"], 1);

        // A matching replay from another message binds its ID there as well.
        for root in ["root", "later", "third"] {
            let replay = store
                .replayed_stand_in_role_followup("A", 7, root, &author)
                .unwrap()
                .unwrap();
            assert_eq!(replay["attempt"], 1);
            other["requestId"] = json!("revise");
            other["roleDelegation"]["root"] = json!(root);
            assert!(matches!(
                store.reserve_stand_in_role_request("C", 7, root, &other, 16),
                Err(TaskRuntimeError::VersionConflict)
            ));
        }

        store
            .record_stand_in_role_task_address("A", 7, 1, "mac")
            .unwrap();
        assert_eq!(
            store
                .request_stand_in_role_cancellation(7, "mac", "lead", "later", None)
                .unwrap(),
            ["B"]
        );
        author["followupRequestId"] = json!("new-turn");
        assert!(matches!(
            store.continue_stand_in_role_request("A", 7, "later", &author, Some(1)),
            Err(TaskRuntimeError::StandInRoleRequestCancelled)
        ));
        assert_eq!(
            store
                .request_stand_in_role_cancellation(7, "mac", "lead", "root", Some("A"))
                .unwrap(),
            ["A"]
        );
        assert!(matches!(
            store.continue_stand_in_role_request("A", 7, "third", &author, Some(1)),
            Err(TaskRuntimeError::StandInRoleRequestCancelled)
        ));
    }

    #[test]
    fn failed_dispatch_cannot_restore_an_unresolved_cycle_by_retrying() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
        let mut author = intent("dev", "first");
        store
            .reserve_stand_in_role_request("A", 7, "root", &author, 16)
            .unwrap();
        store
            .record_stand_in_role_task_address("A", 7, 0, "mac")
            .unwrap();
        let mut review = intent("review", "second");
        review["dependsOn"] = json!(["A"]);
        store
            .reserve_stand_in_role_request("B", 7, "root", &review, 16)
            .unwrap();
        store
            .record_stand_in_role_route_failure("B", 7, 0, "role_unavailable", false)
            .unwrap();
        author["followupRequestId"] = json!("third");
        author["dependsOn"] = json!(["B"]);
        store
            .continue_stand_in_role_request("A", 7, "root", &author, Some(0))
            .unwrap();
        assert!(matches!(
            store.retry_stand_in_role_request("B", 7, 0),
            Err(TaskRuntimeError::StandInRoleDependencyInvalid)
        ));
        assert_eq!(
            store.stand_in_role_request("B", 7).unwrap().unwrap()["terminalError"],
            "role_unavailable"
        );
    }

    #[test]
    fn completed_dependencies_allow_rework_but_unresolved_cycles_do_not() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
        let first = intent("dev", "r1");
        store
            .reserve_stand_in_role_request("A", 7, "root", &first, 16)
            .unwrap();
        let mut review = intent("review", "r2");
        review["dependsOn"] = json!(["A"]);
        let reviewer = store
            .reserve_stand_in_role_request("B", 7, "root", &review, 16)
            .unwrap();
        assert_eq!(reviewer["dependencyBounds"], json!({"A":0}));
        store
            .record_stand_in_role_task_address("A", 7, 0, "mac")
            .unwrap();
        let mut rework = first;
        rework["followupRequestId"] = json!("r3");
        rework["dependsOn"] = json!(["B"]);
        assert!(matches!(
            store.continue_stand_in_role_request("A", 7, "root", &rework, Some(0)),
            Err(TaskRuntimeError::StandInRoleDependencyInvalid)
        ));
        assert!(store
            .record_stand_in_role_dependency_state(
                "B",
                7,
                0,
                "ready",
                Some(&json!([{"taskId":"A"}]))
            )
            .unwrap());
        store
            .record_stand_in_role_task_address("B", 7, 0, "mac")
            .unwrap();
        let (resumed, _) = store
            .continue_stand_in_role_request("A", 7, "root", &rework, Some(0))
            .unwrap();
        assert_eq!(resumed["dependencyBounds"], json!({"B":0}));
        review["followupRequestId"] = json!("r4");
        assert!(matches!(
            store.continue_stand_in_role_request("B", 7, "root", &review, Some(0)),
            Err(TaskRuntimeError::StandInRoleDependencyInvalid)
        ));
        store
            .record_stand_in_role_dependency_state(
                "A",
                7,
                1,
                "ready",
                Some(&json!([{"taskId":"B"}])),
            )
            .unwrap();
        store
            .record_stand_in_role_task_address("A", 7, 1, "mac")
            .unwrap();
        let (second_review, _) = store
            .continue_stand_in_role_request("B", 7, "root", &review, Some(0))
            .unwrap();
        assert_eq!(second_review["dependencyBounds"], json!({"A":1}));
    }

    #[test]
    fn repository_selection_participates_in_replay_fingerprint_and_clears_on_followup() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
        let mut initial = intent("dev", "req-repos-1");
        initial["repositories"] = json!([
            {"path": "/tmp/example-a", "branch": "develop"},
            {"path": "/tmp/example-b", "branch": "main"}
        ]);
        store
            .reserve_stand_in_role_request("T1", 7, "root", &initial, 16)
            .unwrap();

        // Exact replay succeeds.
        let replayed = store
            .reserve_stand_in_role_request("T1", 7, "root", &initial, 16)
            .unwrap();
        assert_eq!(replayed["alreadyAccepted"], true);

        // Reordered repositories with same requestId must conflict.
        let mut reordered = initial.clone();
        reordered["repositories"] = json!([
            {"path": "/tmp/example-b", "branch": "main"},
            {"path": "/tmp/example-a", "branch": "develop"}
        ]);
        assert!(matches!(
            store.reserve_stand_in_role_request("T1", 7, "root", &reordered, 16),
            Err(TaskRuntimeError::VersionConflict)
        ));

        // Follow-up without repositories clears the stored initial repositories selection.
        store
            .record_stand_in_role_task_address("T1", 7, 0, "mac")
            .unwrap();
        let mut followup = initial.clone();
        followup.as_object_mut().unwrap().remove("repositories");
        followup["followupRequestId"] = json!("req-repos-2");
        followup["message"] = json!("Continue work");
        let (continued, replayed) = store
            .continue_stand_in_role_request("T1", 7, "root", &followup, Some(0))
            .unwrap();
        assert!(!replayed);
        assert!(continued["intent"].get("repositories").is_none());
    }
}
