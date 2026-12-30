//! Serialize request admission, prerequisite binding and replay recognition.
use super::*;
use rusqlite::Transaction;

mod coordination;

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

// A legacy remote receipt can arrive before we know which attempt produced
// it. Until it matches the actual result it must not block a newer turn.
fn trigger_result_consumed(record: &Value, attempt: u64) -> bool {
    record["resultConsumedAttempt"].as_u64() == Some(attempt)
        || record["resultConsumedReceipt"]
            .as_str()
            .is_some_and(|receipt| {
                !receipt.is_empty()
                    && (record["resultReceipt"] == receipt
                        || record["pendingResult"]["resultId"] == receipt)
            })
}

enum PreparedStep<'a> {
    Reserve,
    Activate(&'a str),
    Replay(&'a str),
}

fn validate_prepared_coordination(
    tx: &Transaction<'_>,
    user: i64,
    id: &str,
    target: &Value,
    pending_intent: Option<&Value>,
    plan: &Value,
    step: PreparedStep<'_>,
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
        || !LocalTaskStore::prepared_coordination_scope_matches(
            id,
            intent,
            scope,
            "continue",
            pending_intent.is_some(),
        )
        || pending_intent.is_some_and(|next| {
            !LocalTaskStore::prepared_coordination_scope_matches(id, next, scope, "continue", false)
        })
    {
        return Err(invalid());
    }
    let mut rows = delegation_rows(tx, user, root)?;
    let record = rows.get(source).ok_or_else(invalid)?;
    let prior = &record["intent"];
    if cancellation::stopped(tx, user, source, attempt)?
        || prior["sourceDevice"] != intent["sourceDevice"]
        || prior["sourceTaskId"] != intent["sourceTaskId"]
        || prior["roleId"] == "@primary"
        || prior["roleDelegation"]["ancestors"] != json!([intent["sourceTaskId"]])
        || prior["issueDelegationGrant"]["userId"] != user
        || prior["issueDelegationGrant"]["rootTaskId"] != intent["sourceTaskId"]
        || prior["issueDelegationGrant"]["root"] != root
        || !LocalTaskStore::prepared_coordination_scope_matches(
            source, prior, scope, "status", false,
        )
    {
        return Err(invalid());
    }
    check_cancellation(&rows, source, prior)?;
    let current = record["attempt"].as_u64().unwrap_or_default();
    if current != attempt {
        // The new attempt has its own address and outcome. Only the receipt
        // already accepted on the target can outlive the original attempt.
        if current < attempt
            || !matches!(step, PreparedStep::Replay(_))
            || cancellation::stopped(tx, user, source, current)?
        {
            return Err(invalid());
        }
    } else {
        let ready = match step {
            PreparedStep::Reserve => !trigger_result_consumed(record, attempt),
            PreparedStep::Activate(receipt) | PreparedStep::Replay(receipt) => {
                record["taskAddress"].is_object()
                    && (prior["sourceRoute"].is_null()
                        || record["resultReceipt"] == receipt
                        || record["pendingResult"]["resultId"] == receipt)
            }
        };
        if !ready || record["terminalError"].is_string() {
            return Err(invalid());
        }
    }
    rows.remove(source).ok_or_else(invalid)
}

pub(super) fn block_prepared_targets(
    tx: &Transaction<'_>,
    user: i64,
    source: &str,
    attempt: u64,
    targets: &Value,
) -> Result<std::collections::HashSet<String>, TaskRuntimeError> {
    let mut cleared = std::collections::HashSet::new();
    let Some(targets) = targets.as_array() else {
        return Ok(cleared);
    };
    let mut retained = Vec::with_capacity(targets.len());
    let mut clear_target = tx.prepare_cached(
        "UPDATE loop_items SET metadata=json_remove(metadata,'$.pendingPreparedCoordination'),updated_at=?6
         WHERE id=?1 AND resource_type='stand_in_role_request' AND json_extract(metadata,'$.userId')=?2
           AND coalesce(json_extract(metadata,'$.attempt'),0)+1=?3
           AND json_extract(metadata,'$.pendingPreparedCoordination.intent.preparedCoordination.triggerTaskId')=?4
           AND json_extract(metadata,'$.pendingPreparedCoordination.intent.preparedCoordination.triggerAttempt')=?5",
    )?;
    for target in targets {
        if target["triggerAttempt"] != attempt {
            retained.push(target);
            continue;
        }
        let target_id = target["taskId"].as_str();
        let removed = clear_target.execute(params![
            target_id,
            user,
            target["attempt"].as_u64(),
            source,
            attempt,
            now()
        ])?;
        // Activated actions retain their reverse link for replay.
        if removed == 0 {
            retained.push(target);
        } else if let Some(id) = target_id {
            cleared.insert(id.to_owned());
        }
    }
    drop(clear_target);
    if retained.len() != targets.len() {
        tx.execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.preparedTargets',json(?4))
             WHERE id=?1 AND resource_type='stand_in_role_request' AND json_extract(metadata,'$.userId')=?2
               AND coalesce(json_extract(metadata,'$.attempt'),0)=?3",
            params![source, user, attempt, json!(retained).to_string()],
        )?;
    }
    Ok(cleared)
}

pub(super) fn unlink_prepared_targets_for_source(
    tx: &Transaction<'_>,
    user: i64,
    source: &str,
    trigger_root: &str,
    trigger_attempt: u64,
    removals: &[(String, u64)],
) -> Result<(), TaskRuntimeError> {
    if removals.is_empty() {
        return Ok(());
    }
    let targets: Option<String> = tx
        .query_row(
            "SELECT json_extract(metadata,'$.preparedTargets') FROM loop_items
         WHERE id=?1 AND resource_type='stand_in_role_request'
           AND json_extract(metadata,'$.userId')=?2 AND json_extract(metadata,'$.root')=?3
           AND coalesce(json_extract(metadata,'$.attempt'),0)=?4
           AND json_type(metadata,'$.preparedTargets')='array'",
            params![source, user, trigger_root, trigger_attempt],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(targets) = targets {
        let mut targets: Vec<Value> = serde_json::from_str(&targets)
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
        let previous_len = targets.len();
        targets.retain(|target| {
            target["triggerAttempt"].as_u64() != Some(trigger_attempt)
                || !removals.iter().any(|(id, attempt)| {
                    target["taskId"].as_str() == Some(id.as_str())
                        && target["attempt"].as_u64() == Some(*attempt)
                })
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

fn unlink_prepared_target(
    tx: &Transaction<'_>,
    user: i64,
    id: &str,
    attempt: u64,
    plan: &Value,
) -> Result<(), TaskRuntimeError> {
    let (Some(source), Some(root), Some(trigger_attempt)) = (
        plan["triggerTaskId"].as_str(),
        plan["triggerRoot"].as_str(),
        plan["triggerAttempt"].as_u64(),
    ) else {
        return Ok(());
    };
    unlink_prepared_targets_for_source(
        tx,
        user,
        source,
        root,
        trigger_attempt,
        &[(id.to_owned(), attempt)],
    )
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
        "coordinatedResult",
        "preparedTargets",
    ] {
        metadata.remove(key);
    }
    row["intent"]["message"] = intent["message"].clone();
    row["intent"]["followupRequestId"] = intent["followupRequestId"].clone();
    let saved = row["intent"].as_object_mut().unwrap();
    saved.remove("repositories");
    if let Some(grant) = intent.get("issueDelegationGrant") {
        saved.insert("issueDelegationGrant".into(), grant.clone());
    }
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

fn same_followup_target(saved: &Value, intent: &Value) -> bool {
    let membership = &saved["issueDelegationGrant"]["coordination"];
    if !membership.is_null() && *membership != intent["issueDelegationGrant"]["coordination"] {
        return false;
    }
    [
        "requestId",
        "roleId",
        "sourceDevice",
        "sourceTaskId",
        "sourceRoute",
        "targetDevice",
        "roleDelegation",
    ]
    .iter()
    .all(|key| saved[*key] == intent[*key])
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
    /// A manual retry retains the activated plan and evidence but has its own attempt.
    /// Older plans have no saved admission, so only an unretried current attempt is provable.
    pub fn matches_prepared_activation(row: &Value, expected: u64) -> bool {
        let plan = &row["preparedCoordination"];
        let Some(current) = row["attempt"].as_u64() else {
            return false;
        };
        if !plan["activatedReceipt"].is_string() {
            return false;
        }
        match plan.get("admission") {
            Some(admission) => {
                admission["attempt"] == expected
                    && (current == expected || (current > expected && row["retrying"] == true))
            }
            None => current == expected && row["retrying"] != true,
        }
    }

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
        let replayed = Self::matches_prepared_activation(&row, expected_attempt);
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
        if replayed {
            let current = row["attempt"]
                .as_u64()
                .ok_or(TaskRuntimeError::VersionConflict)?;
            if plan["activatedReceipt"] != receipt
                || row["dependencyEvidence"][0] != activation["evidence"]
                || cancellation::stopped(&tx, user, id, expected_attempt)?
                || (current != expected_attempt && cancellation::stopped(&tx, user, id, current)?)
            {
                return Err(TaskRuntimeError::VersionConflict);
            }
            validate_prepared_coordination(
                &tx,
                user,
                id,
                &row,
                None,
                &plan,
                PreparedStep::Replay(receipt),
            )?;
            return Ok((row, true));
        }
        let source = validate_prepared_coordination(
            &tx,
            user,
            id,
            &row,
            Some(&pending["intent"]),
            &plan,
            PreparedStep::Activate(receipt),
        )?;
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
        let mut admission = coordination::admission(id, &row);
        admission["preparedForTaskId"] = plan["triggerTaskId"].clone();
        row["preparedCoordination"] = plan;
        row["preparedCoordination"]["activatedReceipt"] = json!(receipt);
        row["preparedCoordination"]["admission"] = admission;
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
            || !same_followup_target(saved, intent)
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
            let mut source = validate_prepared_coordination(
                &tx,
                user,
                id,
                &row,
                Some(intent),
                plan,
                PreparedStep::Reserve,
            )?;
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
mod tests;
