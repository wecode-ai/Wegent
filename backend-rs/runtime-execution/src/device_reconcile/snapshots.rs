// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::HashMap;

use serde_json::{Value, json};
use wegent_runtime_work::call_runtime_method_envelope;

use super::{ReconcileExecution, ReconcileServices};

#[derive(Debug, PartialEq)]
pub(super) struct Snapshot {
    task_id: String,
    execution_id: i64,
    pub(super) status: String,
    pub(super) running: bool,
    pub(super) turn_status: Option<String>,
    execution_outcome: Option<Value>,
}

impl Snapshot {
    pub(super) fn confirms_turn(&self, turn: &str, status: &str) -> bool {
        self.execution_outcome.as_ref().is_some_and(|result| {
            result["executionId"] == self.execution_id
                && result["turnId"] == turn
                && result["status"] == status
        })
    }

    pub(super) fn member_result(&self, reference: &ReconcileExecution) -> Option<&str> {
        member_outcome(
            self.execution_outcome.as_ref()?,
            reference.id,
            reference
                .member_turn_id
                .as_deref()
                .filter(|_| !reference.revoked)?,
        )
    }
}

pub(super) async fn read_snapshots(
    state: &ReconcileServices<'_>,
    user_id: i64,
    device_id: &str,
    socket_id: &str,
    executions: &[ReconcileExecution],
) -> Option<HashMap<i64, Snapshot>> {
    let mut pending = vec![(executions, true)];
    let mut snapshots = HashMap::with_capacity(executions.len());
    while let Some((batch, include_outcomes)) = pending.pop() {
        let tasks: Vec<_> = batch
            .iter()
            .map(|execution| {
                json!({
                    "taskId": execution.task_id,
                    "turnId": include_outcomes.then_some(execution.requested_outcome()).flatten(),
                    "executionId": execution.id,
                })
            })
            .collect();
        let response = match call_runtime_method_envelope(
            state.transport,
            user_id,
            socket_id,
            json!({"method":"runtime.tasks.reconcile","payload":{"userId":user_id,"tasks":tasks}}),
            15,
        )
        .await
        {
            Ok(response) => response,
            Err(error) => {
                tracing::error!(
                    %error,
                    user_id,
                    device_id,
                    socket_id,
                    batch_size = batch.len(),
                    include_outcomes,
                    "scoped execution reconcile RPC failed"
                );
                return None;
            }
        };
        if response["success"] == false && response["code"] == "runtime_rpc_response_too_large" {
            if batch.len() > 1 {
                let (first, second) = batch.split_at(batch.len() / 2);
                pending.extend([(second, include_outcomes), (first, include_outcomes)]);
                continue;
            }
            if include_outcomes {
                // A single report cannot block other tasks' status. An omitted member
                // report leaves completion to the authenticated terminal event.
                pending.push((batch, false));
                continue;
            }
        }
        snapshots.extend(reported_snapshots(response, batch)?);
    }
    Some(snapshots)
}

/// Only a complete, valid RPC response can establish that a requested task is missing.
pub(super) fn reported_snapshots(
    mut response: Value,
    executions: &[ReconcileExecution],
) -> Option<HashMap<i64, Snapshot>> {
    if response["success"] != true {
        return None;
    }
    let rows = response.get_mut("tasks")?.as_array_mut()?;
    if rows.len() > executions.len() {
        return None;
    }
    let expected: HashMap<_, _> = executions
        .iter()
        .map(|execution| (execution.id, execution.task_id.as_str()))
        .collect();
    let mut snapshots = HashMap::with_capacity(rows.len());
    for row in rows {
        let snapshot = Snapshot {
            task_id: row["taskId"].as_str()?.to_owned(),
            execution_id: row["executionId"].as_i64()?,
            status: row["status"].as_str()?.to_owned(),
            running: row["running"].as_bool()?,
            turn_status: match &row["turnStatus"] {
                Value::Null => None,
                value => Some(value.as_str()?.to_owned()),
            },
            execution_outcome: row.get_mut("executionOutcome").map(Value::take),
        };
        let id = snapshot.execution_id;
        if expected.get(&id).copied() != Some(snapshot.task_id.as_str())
            || snapshots.insert(id, snapshot).is_some()
        {
            return None;
        }
    }
    Some(snapshots)
}

pub(super) fn member_outcome<'a>(
    result: &'a Value,
    execution_id: i64,
    turn_id: &str,
) -> Option<&'a str> {
    if result["executionId"] == execution_id
        && result["turnId"] == turn_id
        && result["status"] == "completed"
    {
        result["content"].as_str()
    } else {
        None
    }
}
