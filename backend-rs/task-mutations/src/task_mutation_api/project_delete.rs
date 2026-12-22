// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Project deletion releases the row locks during runtime cleanup. Only the
//! worker still owning the claim may commit the final soft delete.
mod device;
use super::{
    delete_task::{
        SubtaskExecutorRow, collect_cleanup_targets, mark_task_deleted_payload,
        publish_delete_metrics,
    },
    models::{ProjectResults, TaskArchiveBatchResponse},
};
use crate::TaskMutationsState;
use brz_mysql::{Json, MysqlError, MysqlResult, MysqlRow, MysqlTransaction};

use chrono::Local;
use serde_json::{Value, json};
use std::collections::HashSet;
use tokio::time::{Duration, Instant};
use wegent_executor_manager::executor_manager::SandboxLookup;
use wegent_python_compat::json_compat::python_json_value;
use wegent_task_store::{
    task_store::{MessageEditTables, task_column_index, task_projection},
    task_store_delete::{finish_task_delete, pending_executor_refs},
};

use wegent_task_store::sql_support::{
    StatementArg::{Int, Str},
    render_source_text,
};

const CLAIM: &str = "_project_deletion_claim";
const DELETING: i8 = 4;
const PROJECT_LOCK: &str = "SELECT projects.id AS projects_id \nFROM projects \nWHERE projects.id = ? AND projects.user_id = ? AND projects.client_origin = ? AND projects.is_active = true \n LIMIT 1 FOR SHARE NOWAIT ";

enum Outcome {
    Skip,
    Deleted,
    Busy,
    Queued,
    QueuedAfterClose,
    Failed,
    Unavailable,
}

struct Task {
    state: i8,
    payload: Value,
    project: Option<i64>,
    kind: String,
    origin: Option<String>,
}

impl Task {
    fn release(&mut self, token: &str) -> MysqlResult<()> {
        if self.state != DELETING || self.payload[CLAIM]["token"].as_str() != Some(token) {
            return Err(input_error("deletion claim changed"));
        }
        self.payload
            .as_object_mut()
            .ok_or_else(|| input_error("invalid task payload"))?
            .remove(CLAIM);
        Ok(())
    }
}

async fn lock(
    tx: &mut impl MysqlTransaction,
    table: &str,
    id: i64,
    owner: i64,
    nowait: bool,
) -> MysqlResult<Task> {
    let wait = if nowait { " NOWAIT" } else { "" };
    let query = format!(
        "SELECT {} \nFROM {table} \n\
        WHERE {table}.id = ? AND {table}.user_id = ? FOR UPDATE{wait}",
        task_projection(table)
    );
    let sql = render_source_text(&query, &[Int(id), Int(owner)])?;
    let row: MysqlRow = tx.fetch_one(sql, ()).await?;
    let col = |key| task_column_index(key).unwrap();
    Ok(Task {
        state: row.get_at(col("is_active"))?,
        payload: row.get_at::<Json<Value>>(col("json"))?.0,
        project: row.get_at(col("project_id"))?,
        kind: row.get_at(col("kind"))?,
        origin: row.get_at(col("client_origin"))?,
    })
}

fn input_error(error: impl ToString) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: error.to_string(),
    }
}

// As with ORM dirty-column tracking, renewing an existing claim or
// releasing one without restoring the task only changes the JSON and time.
fn claim_update(
    table: &str,
    id: i64,
    task: &Task,
    previous_state: i8,
    updated: chrono::DateTime<Local>,
) -> MysqlResult<String> {
    let payload = Str(python_json_value(&task.payload));
    let updated = Str(updated.format("%Y-%m-%d %H:%M:%S%.6f").to_string());
    if task.state == previous_state {
        return render_source_text(
            &format!("UPDATE {table} SET json=?, updated_at=? WHERE {table}.id = ?"),
            &[payload, updated, Int(id)],
        );
    }
    render_source_text(
        &format!("UPDATE {table} SET json=?, is_active=?, updated_at=? WHERE {table}.id = ?"),
        &[payload, Int(task.state.into()), updated, Int(id)],
    )
}

struct Lease {
    token: String,
    original: i8,
    refs: Vec<SubtaskExecutorRow>,
    target: device::Target,
}

fn project_lock_query(project: i64, owner: i64, origin: &str) -> MysqlResult<String> {
    render_source_text(
        PROJECT_LOCK,
        &[Int(project), Int(owner), Str(origin.to_owned())],
    )
}

async fn claim(
    state: &TaskMutationsState,
    tables: &MessageEditTables,
    id: i64,
    owner: i64,
    project: i64,
    origin: &str,
) -> Result<Lease, Outcome> {
    let mut skipped = Outcome::Skip;
    let result = state
        .views
        .mysql
        .with_transaction(async |tx| {
            let mut task = lock(tx, &tables.tasks, id, owner, true).await?;
            if task.kind != "Task"
                || task.project != Some(project)
                || task.origin.as_deref() != Some(origin)
            {
                return Err(MysqlError::RowNotFound);
            }
            if !matches!(task.state, 1 | 3 | DELETING) {
                if task.state == 0 {
                    skipped = Outcome::Deleted;
                }
                return Err(MysqlError::RowNotFound);
            }
            let _: MysqlRow = tx
                .fetch_one(project_lock_query(project, owner, origin)?, ())
                .await?;
            let token = wegent_socket_events::socketio_emit::uuid4_hex();
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs_f64();
            if task.payload[CLAIM]["expires_at"]
                .as_f64()
                .is_some_and(|expires| expires > now)
            {
                skipped = Outcome::Busy;
                return Err(MysqlError::RowNotFound);
            }
            let original = task.state;
            task.state = DELETING;
            task.payload
                .as_object_mut()
                .ok_or_else(|| input_error("invalid task payload"))?
                .insert(
                    CLAIM.to_owned(),
                    json!({"token":token,"expires_at":now+600.0}),
                );
            let updated = Local::now();
            let rows = pending_executor_refs(tx, tables, id, owner).await?;
            let refs = rows
                .iter()
                .map(|row| {
                    Ok(SubtaskExecutorRow {
                        executor_namespace: row.get_at(0)?,
                        executor_name: row.get_at(1)?,
                        executor_deleted_at: 0,
                    })
                })
                .collect::<MysqlResult<_>>()?;
            let sql = claim_update(&tables.tasks, id, &task, original, updated)?;
            tx.execute(sql, ()).await?;
            Ok(Lease {
                token,
                original,
                refs,
                target: device::Target::from_payload(&task.payload),
            })
        })
        .await;
    match result {
        Ok(lease) => Ok(lease),
        Err(MysqlError::RowNotFound) => Err(skipped),
        Err(e) if e.database_code() == Some(3572) => Err(Outcome::Busy),
        Err(_) => Err(Outcome::Failed),
    }
}

async fn cleanup(
    state: &TaskMutationsState,
    id: i64,
    owner: i64,
    lease: &mut Lease,
    routes: &mut device::Routes,
) -> Outcome {
    let (executors, devices) = collect_cleanup_targets(std::mem::take(&mut lease.refs));
    if !devices.is_empty() || lease.target.has_live_device() {
        match tokio::time::timeout(
            Duration::from_secs(5),
            routes.close(state, owner, id, lease, &devices),
        )
        .await
        {
            Err(_) => return Outcome::Unavailable,
            Ok(Err(outcome)) => return outcome,
            Ok(Ok(())) => {}
        }
        if !devices.is_empty() && executors.is_empty() {
            return Outcome::Deleted;
        }
    }
    let manager = &state.executor_manager;
    let key = id.to_string();
    match tokio::time::timeout(Duration::from_secs(3), manager.get_sandbox(&key)).await {
        Err(_) | Ok(SandboxLookup::Failed) => return Outcome::Unavailable,
        Ok(SandboxLookup::Found) => {
            if manager.delete_sandbox(&key).await.0 {
                return Outcome::Deleted;
            }
        }
        Ok(SandboxLookup::NotFound) if !executors.is_empty() => {
            let mut ok = true;
            for (ns, name) in executors {
                match tokio::time::timeout(
                    Duration::from_secs(5),
                    manager.delete_executor_task(&name, &ns),
                )
                .await
                {
                    Ok(Ok(())) => {}
                    Ok(Err(_)) => ok = false,
                    Err(_) => return Outcome::Unavailable,
                }
            }
            return if ok {
                Outcome::Deleted
            } else {
                Outcome::Failed
            };
        }
        Ok(SandboxLookup::NotFound) => {}
    }
    match manager.cleanup_sandbox_by_task(id).await {
        Ok(true) => Outcome::Deleted,
        Ok(false) => Outcome::Failed,
        Err(_) => Outcome::Unavailable,
    }
}

async fn delete_one(
    state: &TaskMutationsState,
    id: i64,
    owner: i64,
    project: i64,
    origin: &str,
    deadline: &Instant,
    routes: &mut device::Routes,
) -> Outcome {
    let Ok(tables) = state.views.task_store.message_edit_tables(id).await else {
        return Outcome::Failed;
    };
    let mut lease = match claim(state, &tables, id, owner, project, origin).await {
        Ok(lease) => lease,
        Err(outcome) => return outcome,
    };
    let outcome = if Instant::now() >= *deadline {
        Outcome::Unavailable
    } else {
        tokio::time::timeout_at(*deadline, cleanup(state, id, owner, &mut lease, routes))
            .await
            .unwrap_or(Outcome::Unavailable)
    };
    let result = state
        .views
        .mysql
        .with_transaction(async |tx| {
            let mut task = lock(tx, &tables.tasks, id, owner, false).await?;
            let previous_state = task.state;
            task.release(&lease.token)?;
            let updated = Local::now();
            if matches!(outcome, Outcome::Deleted) {
                finish_task_delete(tx, &tables, id, owner, |at| {
                    mark_task_deleted_payload(&task.payload, at)
                })
                .await
                .map(Some)
            } else {
                if matches!(outcome, Outcome::Queued) {
                    task.state = lease.original;
                }
                let sql = claim_update(&tables.tasks, id, &task, previous_state, updated)?;
                tx.execute(sql, ()).await?;
                Ok(None)
            }
        })
        .await;
    match result {
        Ok(Some(deleted)) => publish_delete_metrics(state, &deleted).await,
        Ok(None) => {}
        Err(_) => return Outcome::Failed,
    }
    outcome
}

pub(super) async fn batch(
    state: &TaskMutationsState,
    owner: i64,
    project: i64,
    origin: &str,
    ids: &[i64],
    isolate_cleanup_budget: bool,
) -> TaskArchiveBatchResponse {
    let deadline = Instant::now() + Duration::from_secs(20);
    let results = run_batch(
        ids,
        deadline,
        isolate_cleanup_budget,
        device::Routes::default(),
        |id, task_deadline, mut routes| async move {
            let outcome = delete_one(
                state,
                id,
                owner,
                project,
                origin,
                &task_deadline,
                &mut routes,
            )
            .await;
            (routes, outcome)
        },
    )
    .await;
    TaskArchiveBatchResponse {
        message: "Project task deletion batch processed",
        count: results.deleted_task_ids.len() as i64,
        project: Some(results),
    }
}

async fn run_batch<S, F>(
    ids: &[i64],
    deadline: Instant,
    isolate_cleanup_budget: bool,
    mut cleanup_state: S,
    mut delete: impl FnMut(i64, Instant, S) -> F,
) -> ProjectResults
where
    F: Future<Output = (S, Outcome)>,
{
    let mut seen = HashSet::with_capacity(ids.len());
    let ids: Vec<_> = ids.iter().copied().filter(|id| seen.insert(*id)).collect();
    let mut results = ProjectResults::default();
    let mut unavailable = false;
    for (position, &id) in ids.iter().enumerate() {
        let now = Instant::now();
        let outcome = if unavailable || now >= deadline {
            Outcome::Unavailable
        } else {
            // Divide only the remaining runtime budget among unique pending tasks.
            // A task's final transaction still runs to completion.
            let task_deadline = if isolate_cleanup_budget {
                now + (deadline - now) / (ids.len() - position) as u32
            } else {
                deadline
            };
            let (next_state, outcome) = delete(id, task_deadline, cleanup_state).await;
            cleanup_state = next_state;
            outcome
        };
        match outcome {
            Outcome::Deleted => results.deleted_task_ids.push(id.to_string()),
            Outcome::Busy => results.busy_task_ids.push(id.to_string()),
            Outcome::Queued | Outcome::QueuedAfterClose => {
                results.queued_task_ids.push(id.to_string())
            }
            Outcome::Skip => {}
            Outcome::Unavailable | Outcome::Failed => {
                unavailable = !isolate_cleanup_budget && matches!(outcome, Outcome::Unavailable);
                results.failed_task_ids.push(id.to_string());
            }
        }
    }
    results
}

#[cfg(test)]
mod tests {
    use super::super::models::TaskBulkDeleteRequest;
    use super::*;
    #[test]
    fn claim_writes_only_changed_state_and_keeps_json_and_timestamp() {
        use chrono::TimeZone;
        let now = Local.with_ymd_and_hms(2025, 5, 15, 12, 0, 0).unwrap();
        let mut task = Task {
            state: DELETING,
            project: Some(9),
            origin: Some("frontend".into()),
            kind: "Task".into(),
            payload: json!({(CLAIM):{"token":"worker"}}),
        };
        let update =
            |task: &Task, before| claim_update("tasks_0007", 18, task, before, now).unwrap();
        let renewing = update(&task, DELETING);
        assert_eq!(
            renewing,
            r#"UPDATE tasks_0007 SET json='{"_project_deletion_claim": {"token": "worker"}}', updated_at='2025-05-15 12:00:00.000000' WHERE tasks_0007.id = 18"#
        );
        for before in [1, 3] {
            assert_eq!(
                update(&task, before),
                renewing.replace(", updated_at=", ", is_active=4, updated_at=")
            );
        }
        task.release("worker").unwrap();
        assert!(update(&task, DELETING).contains("SET json='{}', updated_at="));
        task.state = 3;
        assert!(update(&task, DELETING).contains("SET json='{}', is_active=3, updated_at="));
    }

    #[test]
    fn project_lock_escapes_origin_and_preserves_nowait() {
        let sql = project_lock_query(12, 34, "user's").unwrap();
        assert!(sql.contains(
            r"projects.id = 12 AND projects.user_id = 34 AND projects.client_origin = 'user\'s'"
        ));
        assert!(sql.ends_with(" LIMIT 1 FOR SHARE NOWAIT "));
    }

    #[test]
    fn project_delete_requires_current_claim() {
        let mut task = Task {
            state: 1,
            project: Some(1),
            origin: None,
            kind: "Task".into(),
            payload: json!({(CLAIM):{"token":"owner"},"spec":{}}),
        };
        assert!(task.release("owner").is_err());
        task.state = DELETING;
        assert!(task.release("other").is_err());
        task.release("owner").unwrap();
        assert_eq!(task.payload, json!({"spec":{}}));
        assert!(task.release("owner").is_err());
    }

    #[test]
    fn project_delete_request() {
        let request: TaskBulkDeleteRequest =
            serde_json::from_value(json!({"project_id":1,"task_ids":["42",43]})).unwrap();
        assert_eq!(request.project_id, Some(1));
        assert_eq!(request.task_ids, [42, 43]);
        assert!(request.validate().is_ok());
        assert!(
            TaskBulkDeleteRequest {
                project_id: Some(0),
                ..request
            }
            .validate()
            .is_err()
        );
    }
    #[test]
    fn isolated_cleanup_is_limited_to_a_project_batch_of_ten() {
        for (project_id, count, valid) in
            [(Some(1), 10, true), (Some(1), 11, false), (None, 1, false)]
        {
            let body = json!({
                "project_id": project_id,
                "task_ids": vec![1; count],
                "isolate_cleanup_budget": "t",
            });
            let result = TaskBulkDeleteRequest::decode(body.clone());
            if valid {
                assert!(result.unwrap().isolate_cleanup_budget);
            } else {
                let error = result.unwrap_err();
                assert_eq!(
                    error.status(),
                    brz_http_server::StatusCode::UNPROCESSABLE_ENTITY
                );
                let details = error.body_json();
                assert_eq!(details["errors"][0]["input"], body);
                assert_eq!(details["errors"][0]["type"], "value_error");
                assert_eq!(details["errors"][0]["loc"], json!(["body"]));
            }
        }
    }

    #[test]
    fn cleanup_budget_flag_uses_pydantic_boolean_coercion() {
        for (flag, isolate) in [(json!(true), true), (json!(1), true), (json!("f"), false)] {
            let request = TaskBulkDeleteRequest::decode(json!({
                "project_id": 1, "task_ids": [1], "isolate_cleanup_budget": flag,
            }))
            .unwrap();
            assert_eq!(request.isolate_cleanup_budget, isolate);
        }
        let error = TaskBulkDeleteRequest::decode(json!({
            "project_id": 1, "task_ids": [1], "isolate_cleanup_budget": null,
        }))
        .unwrap_err();
        assert_eq!(
            error.body_json()["errors"][0]["loc"],
            json!(["body", "isolate_cleanup_budget"])
        );
    }

    #[tokio::test]
    async fn isolated_cleanup_attempts_later_unique_ids_after_a_timeout() {
        for isolate in [false, true] {
            let deadline = Instant::now() + Duration::from_secs(20);
            let result = run_batch(
                &[1, 1, 2],
                deadline,
                isolate,
                (),
                |id, task_deadline, ()| async move {
                    let outcome = if id == 1 {
                        if isolate {
                            // The first task receives half the budget even though the input repeats it.
                            assert!(task_deadline >= deadline - Duration::from_secs(10));
                            assert!(task_deadline < deadline);
                        } else {
                            assert_eq!(task_deadline, deadline);
                        }
                        Outcome::Unavailable
                    } else {
                        assert_eq!(task_deadline, deadline);
                        Outcome::Deleted
                    };
                    ((), outcome)
                },
            )
            .await;
            if isolate {
                assert_eq!(result.failed_task_ids, ["1"]);
                assert_eq!(result.deleted_task_ids, ["2"]);
            } else {
                assert_eq!(result.failed_task_ids, ["1", "2"]);
                assert!(result.deleted_task_ids.is_empty());
            }
        }
    }

    #[test]
    fn project_delete_response() {
        let mut response = TaskArchiveBatchResponse {
            message: "Tasks deleted successfully",
            count: 1,
            project: None,
        };
        assert_eq!(
            serde_json::to_value(&response).unwrap(),
            json!({"message":"Tasks deleted successfully","count":1})
        );
        response.project = Some(ProjectResults {
            deleted_task_ids: vec!["42".into()],
            ..Default::default()
        });
        let body = serde_json::to_value(&response).unwrap();
        assert_eq!(body["deleted_task_ids"], json!(["42"]));
        for k in ["busy_task_ids", "failed_task_ids", "queued_task_ids"] {
            assert_eq!(body[k], json!([]));
        }
    }
}
