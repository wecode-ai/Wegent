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
use tokio::time::{Duration, Instant};
use wegent_executor_manager::executor_manager::{ExecutorManager, SandboxLookup};
use wegent_python_compat::json_compat::python_json_value;
use wegent_task_store::{
    task_store::{MessageEditTables, task_column_index, task_projection},
    task_store_delete::{
        BLOCKED_CHAT_DISPATCH, INPROCESS_CHAT_EXECUTORS, INPROCESS_CHAT_NAMESPACE,
        PROJECT_DELETION_CLAIM as CLAIM, ProjectDeletionRuntime, finish_task_delete,
        project_deletion_executor_refs,
    },
};

use wegent_task_store::sql_support::{
    StatementArg::{Int, Str},
    render_source_text,
};

const DELETING: i8 = 4;
const PROJECT_LOCK: &str = "SELECT projects.id AS projects_id \nFROM projects \nWHERE projects.id = ? AND projects.user_id = ? AND projects.client_origin = ? AND projects.is_active = true \n LIMIT 1 FOR SHARE NOWAIT ";

#[derive(Debug, PartialEq, Eq)]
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
    fn release(&mut self, token: &str) -> MysqlResult<bool> {
        if self.state != DELETING || self.payload[CLAIM]["token"].as_str() != Some(token) {
            return Err(input_error("deletion claim changed"));
        }
        let blocked_chat_dispatch =
            self.payload[CLAIM][BLOCKED_CHAT_DISPATCH].as_bool() == Some(true);
        self.payload
            .as_object_mut()
            .ok_or_else(|| input_error("invalid task payload"))?
            .remove(CLAIM);
        Ok(!blocked_chat_dispatch)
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
    refs: Vec<(Option<String>, String)>,
    cleanup_chat_sandbox: bool,
    target: device::Target,
}

fn project_lock_query(project: i64, owner: i64, origin: &str) -> MysqlResult<String> {
    render_source_text(
        PROJECT_LOCK,
        &[Int(project), Int(owner), Str(origin.to_owned())],
    )
}

fn inprocess_stage_has_finished(
    task_finished: bool,
    task_status: Option<&str>,
    runtime: ProjectDeletionRuntime,
) -> bool {
    // A pipeline at its confirmation boundary has no running Chat stage.
    match runtime {
        ProjectDeletionRuntime::Finished => {
            task_finished || task_status == Some("PENDING_CONFIRMATION")
        }
        ProjectDeletionRuntime::RunningExternal => true,
        ProjectDeletionRuntime::Unresolved => false,
    }
}

async fn claim(
    state: &TaskMutationsState,
    tables: &MessageEditTables,
    id: i64,
    owner: i64,
    project: i64,
    origin: &str,
    standalone: bool,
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
            let mut target = device::Target::from_payload(&task.payload);
            let runtime = project_deletion_executor_refs(tx, tables, id, owner).await?;
            if !standalone && runtime.has_unfinished_chat {
                // A cleared executor reference does not terminate the in-process run.
                skipped = Outcome::Queued;
                return Err(MysqlError::RowNotFound);
            }
            let (refs, cleanup_chat_sandbox) = match project_runtime_refs(
                standalone,
                runtime.pending,
                runtime.has_unfinished_chat,
                inprocess_stage_has_finished(
                    target.is_finished(),
                    task.payload["status"]["status"].as_str(),
                    runtime.runtime,
                ),
            ) {
                Ok(targets) => targets,
                Err(outcome) => {
                    // Keep the task visible to the active Chat completion callback.
                    skipped = outcome;
                    return Err(MysqlError::RowNotFound);
                }
            };
            let hosted_completed_chat = !standalone && cleanup_chat_sandbox;
            let has_running_external =
                hosted_completed_chat && runtime.runtime == ProjectDeletionRuntime::RunningExternal;
            if has_running_external {
                target.use_running_device_refs(runtime.running_devices);
            } else if hosted_completed_chat {
                // A verified confirmation boundary has no live stage, even
                // if a prior stage left its device route in the task payload.
                target.mark_run_finished();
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
            let sql = claim_update(&tables.tasks, id, &task, original, updated)?;
            tx.execute(sql, ()).await?;
            Ok(Lease {
                token,
                original,
                refs,
                cleanup_chat_sandbox,
                target,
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
    deadline: Instant,
    standalone: Option<&dyn crate::ProjectDeletionEffects>,
) -> Outcome {
    let (executors, devices) = project_cleanup_targets(std::mem::take(&mut lease.refs));
    let cleanup_chat_sandbox = lease.cleanup_chat_sandbox;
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
    }

    if let Some(effects) = standalone {
        let timeout = deadline
            .saturating_duration_since(Instant::now())
            .min(Duration::from_secs(5));
        let result = effects.stop_local_chat(id, timeout).await;
        if let Some(outcome) = local_chat_cleanup_outcome(result, executors.is_empty()) {
            return outcome;
        }
    }
    if !devices.is_empty() && executors.is_empty() && !cleanup_chat_sandbox {
        return Outcome::Deleted;
    }

    cleanup_runtime(&state.executor_manager, id, executors, cleanup_chat_sandbox).await
}

type RuntimeRefs = Vec<(Option<String>, String)>;

fn project_cleanup_targets(refs: RuntimeRefs) -> (Vec<(String, String)>, Vec<String>) {
    collect_cleanup_targets(
        refs.into_iter()
            .map(|(namespace, name)| SubtaskExecutorRow {
                executor_namespace: namespace,
                executor_name: Some(name),
                executor_deleted_at: 0,
            })
            .collect(),
    )
}

fn project_runtime_refs(
    standalone: bool,
    mut refs: RuntimeRefs,
    has_unfinished_chat: bool,
    finished: bool,
) -> Result<(RuntimeRefs, bool), Outcome> {
    if standalone {
        let original_count = refs.len();
        refs.retain(|(_, name)| !INPROCESS_CHAT_EXECUTORS.contains(&name.as_str()));
        // A mixed history may have a task sandbox and a distinct executor.
        let has_chat = has_unfinished_chat || refs.len() < original_count;
        let cleanup_chat_sandbox =
            has_chat && refs.iter().any(|(_, name)| !name.starts_with("device-"));
        return Ok((refs, cleanup_chat_sandbox));
    }
    filter_inprocess_chat(refs, finished)
}

fn local_chat_cleanup_outcome(stopped: Result<bool, ()>, no_executors: bool) -> Option<Outcome> {
    match stopped {
        Ok(true) if no_executors => Some(Outcome::Deleted),
        Ok(true) => None,
        Ok(false) => Some(Outcome::Failed),
        Err(()) => Some(Outcome::Unavailable),
    }
}

fn filter_inprocess_chat(
    mut executors: RuntimeRefs,
    finished: bool,
) -> Result<(RuntimeRefs, bool), Outcome> {
    let original_count = executors.len();
    executors.retain(|(namespace, name)| {
        namespace.as_deref() != Some(INPROCESS_CHAT_NAMESPACE)
            || !INPROCESS_CHAT_EXECUTORS.contains(&name.as_str())
    });
    let had_chat = executors.len() < original_count;
    if had_chat && !finished {
        // There is no executor Pod to stop. Let the in-process run finish
        // before retrying, without committing the project-deleting state.
        return Err(Outcome::Queued);
    }
    Ok((executors, had_chat))
}

async fn cleanup_runtime(
    manager: &ExecutorManager,
    id: i64,
    executors: Vec<(String, String)>,
    cleanup_chat_sandbox: bool,
) -> Outcome {
    if cleanup_chat_sandbox {
        // The Chat marker is not a Pod. A task-scoped sandbox record can
        // describe a different stage from a recorded named executor.
        let outcome = cleanup_named_executors(manager, executors).await;
        if outcome != Outcome::Deleted {
            return outcome;
        }
        return cleanup_by_task_id(manager, id).await;
    }
    let key = id.to_string();
    match tokio::time::timeout(Duration::from_secs(3), manager.get_sandbox(&key)).await {
        Err(_) | Ok(SandboxLookup::Failed) => return Outcome::Unavailable,
        Ok(SandboxLookup::Found) => {
            if manager.delete_sandbox(&key).await.0 {
                return Outcome::Deleted;
            }
        }
        Ok(SandboxLookup::NotFound) if !executors.is_empty() => {
            return cleanup_named_executors(manager, executors).await;
        }
        Ok(SandboxLookup::NotFound) => {}
    }
    cleanup_by_task_id(manager, id).await
}

async fn cleanup_named_executors(
    manager: &ExecutorManager,
    executors: Vec<(String, String)>,
) -> Outcome {
    let mut outcome = Outcome::Deleted;
    for (namespace, name) in executors {
        match tokio::time::timeout(
            Duration::from_secs(5),
            manager.delete_project_executor(&name, &namespace),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(_)) => outcome = Outcome::Failed,
            Err(_) => return Outcome::Unavailable,
        }
    }
    outcome
}

async fn cleanup_by_task_id(manager: &ExecutorManager, id: i64) -> Outcome {
    match manager.cleanup_sandbox_by_task(id).await {
        Ok(true) => Outcome::Deleted,
        Ok(false) => Outcome::Failed,
        Err(_) => Outcome::Unavailable,
    }
}

async fn cleanup_within_budget(
    deadline: Instant,
    cleanup: impl std::future::Future<Output = Outcome>,
) -> Option<Outcome> {
    if Instant::now() >= deadline {
        return None;
    }
    Some(
        tokio::time::timeout_at(deadline, cleanup)
            .await
            .unwrap_or(Outcome::Unavailable),
    )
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
    if Instant::now() >= *deadline {
        return Outcome::Unavailable;
    }
    let effects = state.project_deletion_effects.upgrade();
    let standalone = effects.as_deref().filter(|effects| effects.standalone());
    let mut lease = match claim(
        state,
        &tables,
        id,
        owner,
        project,
        origin,
        standalone.is_some(),
    )
    .await
    {
        Ok(lease) => lease,
        Err(outcome) => return outcome,
    };
    let attempted = cleanup_within_budget(
        *deadline,
        cleanup(state, id, owner, &mut lease, routes, *deadline, standalone),
    )
    .await;
    // If the claim used the remaining budget, no runtime cleanup was started.
    let restore_original = matches!(attempted, None | Some(Outcome::Queued));
    let outcome = attempted.unwrap_or(Outcome::Unavailable);
    let result = state
        .views
        .mysql
        .with_transaction(async |tx| {
            let mut task = lock(tx, &tables.tasks, id, owner, false).await?;
            let previous_state = task.state;
            let can_restore = task.release(&lease.token)?;
            let updated = Local::now();
            if matches!(outcome, Outcome::Deleted) {
                finish_task_delete(tx, &tables, id, owner, |at| {
                    mark_task_deleted_payload(&task.payload, at)
                })
                .await
                .map(Some)
            } else {
                if restore_original && can_restore {
                    task.state = lease.original;
                }
                let sql = claim_update(&tables.tasks, id, &task, previous_state, updated)?;
                tx.execute(sql, ()).await?;
                Ok(None)
            }
        })
        .await;
    match result {
        Ok(Some(deleted)) => {
            if let Some(effects) = effects {
                effects.enqueue_memory_cleanup(owner, id).await;
            }
            publish_delete_metrics(state, &deleted).await;
        }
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
    let mut results = ProjectResults::default();
    // Source checks one batch deadline before each task and limits runtime
    // cleanup to the same budget. A transaction already committing must finish.
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut routes = device::Routes::default();
    let mut budget = CleanupBudget {
        deadline,
        isolated: isolate_cleanup_budget,
        blocked: false,
    };
    let ids: Vec<_> = ids
        .iter()
        .enumerate()
        .filter_map(|(pos, &id)| (!ids[..pos].contains(&id)).then_some(id))
        .collect();
    for (pos, &id) in ids.iter().enumerate() {
        let outcome =
            if let Some(task_deadline) = budget.next_deadline(Instant::now(), ids.len() - pos) {
                delete_one(
                    state,
                    id,
                    owner,
                    project,
                    origin,
                    &task_deadline,
                    &mut routes,
                )
                .await
            } else {
                Outcome::Unavailable
            };
        budget.record(&outcome);
        match outcome {
            Outcome::Deleted => results.deleted_task_ids.push(id.to_string()),
            Outcome::Busy => results.busy_task_ids.push(id.to_string()),
            Outcome::Queued | Outcome::QueuedAfterClose => {
                results.queued_task_ids.push(id.to_string())
            }
            Outcome::Skip => {}
            Outcome::Unavailable | Outcome::Failed => {
                results.failed_task_ids.push(id.to_string());
            }
        }
    }
    TaskArchiveBatchResponse {
        message: "Project task deletion batch processed",
        count: results.deleted_task_ids.len() as i64,
        project: Some(results),
    }
}

struct CleanupBudget {
    deadline: Instant,
    isolated: bool,
    blocked: bool,
}

impl CleanupBudget {
    fn next_deadline(&self, now: Instant, remaining: usize) -> Option<Instant> {
        if self.blocked || now >= self.deadline {
            return None;
        }
        Some(if self.isolated {
            now + (self.deadline - now) / remaining as u32
        } else {
            self.deadline
        })
    }

    fn record(&mut self, outcome: &Outcome) {
        if !self.isolated && matches!(outcome, Outcome::Unavailable) {
            self.blocked = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::models::TaskBulkDeleteRequest;
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    async fn runtime_request(listener: &TcpListener, status: u16, body: &str) -> (String, Vec<u8>) {
        let (stream, _) = listener.accept().await.unwrap();
        let mut stream = BufReader::new(stream);
        let mut header = String::new();
        stream.read_line(&mut header).await.unwrap();
        let request_line = header.trim_end().to_owned();
        let mut length = 0;
        loop {
            header.clear();
            assert_ne!(stream.read_line(&mut header).await.unwrap(), 0);
            if header == "\r\n" {
                break;
            }
            if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                length = value.trim().parse().unwrap();
            }
        }
        let mut request_body = vec![0; length];
        stream.read_exact(&mut request_body).await.unwrap();
        let response = format!(
            "HTTP/1.1 {status} status\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len(),
        );
        stream.write_all(response.as_bytes()).await.unwrap();
        (request_line, request_body)
    }

    #[test]
    fn pipeline_confirmation_does_not_keep_a_finished_chat_stage_running() {
        assert!(inprocess_stage_has_finished(
            false,
            Some("PENDING_CONFIRMATION"),
            ProjectDeletionRuntime::Finished
        ));
        assert!(!inprocess_stage_has_finished(
            false,
            Some("PENDING_CONFIRMATION"),
            ProjectDeletionRuntime::Unresolved
        ));
        assert!(!inprocess_stage_has_finished(
            false,
            Some("PENDING"),
            ProjectDeletionRuntime::Finished
        ));
        assert!(!inprocess_stage_has_finished(
            false,
            Some("RUNNING"),
            ProjectDeletionRuntime::Finished
        ));
        assert!(inprocess_stage_has_finished(
            false,
            Some("RUNNING"),
            ProjectDeletionRuntime::RunningExternal
        ));
    }

    #[tokio::test]
    async fn completed_inprocess_chat_only_uses_confirmed_cleanup_by_task_id() {
        for (body, expected) in [
            (
                r#"{"reason":"sandbox_metadata_cleared","redis_cleared":true}"#,
                Outcome::Deleted,
            ),
            (
                r#"{"reason":"already_terminated","deleted":true}"#,
                Outcome::Deleted,
            ),
            (
                r#"{"reason":"lifecycle_busy","redis_cleared":false}"#,
                Outcome::Failed,
            ),
            (
                r#"{"reason":"sandbox_storage_unavailable","redis_cleared":false}"#,
                Outcome::Unavailable,
            ),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move { runtime_request(&listener, 200, body).await });
            let manager = ExecutorManager::new(format!("http://{address}")).unwrap();
            let (refs, had_completed_chat) = filter_inprocess_chat(
                vec![(Some("standalone".into()), "inprocess-chat".into())],
                true,
            )
            .unwrap();
            let (executors, _) = project_cleanup_targets(refs);
            let outcome = tokio::time::timeout(
                Duration::from_secs(3),
                cleanup_runtime(&manager, 42, executors, had_completed_chat),
            )
            .await
            .expect("runtime cleanup request did not finish");

            let (request, body) = tokio::time::timeout(Duration::from_secs(3), server)
                .await
                .expect("manager did not receive the cleanup request")
                .unwrap();
            assert_eq!(
                request,
                "POST /executor-manager/sandboxes/cleanup-by-task HTTP/1.1"
            );
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({"task_id":42,"dry_run":false,"archive_before_delete":false})
            );
            assert_eq!(outcome, expected);
        }
    }

    #[tokio::test]
    async fn mixed_chat_cleanup_requires_sandbox_confirmation_after_removing_real_executor() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (request, body) =
                runtime_request(&listener, 200, r#"{"status":"not_found"}"#).await;
            assert_eq!(request, "POST /executor-manager/executor/delete HTTP/1.1");
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({"executor_name":"job-42","executor_namespace":"worker"})
            );
            let (request, _) = runtime_request(
                &listener,
                200,
                r#"{"reason":"sandbox_lookup_failed","redis_cleared":false}"#,
            )
            .await;
            assert_eq!(
                request,
                "POST /executor-manager/sandboxes/cleanup-by-task HTTP/1.1"
            );
        });
        let manager = ExecutorManager::new(format!("http://{address}")).unwrap();
        let (refs, cleanup_chat_sandbox) = project_runtime_refs(
            true,
            vec![(Some("worker".into()), "job-42".into())],
            true,
            false,
        )
        .unwrap();
        let (executors, _) = project_cleanup_targets(refs);
        let outcome = tokio::time::timeout(Duration::from_secs(3), async {
            let outcome = cleanup_runtime(&manager, 42, executors, cleanup_chat_sandbox).await;
            server.await.unwrap();
            outcome
        })
        .await
        .expect("mixed runtime cleanup did not reach both requests");
        assert_eq!(outcome, Outcome::Unavailable);
    }

    #[tokio::test]
    async fn mixed_running_executor_is_cleaned_before_task_scoped_sandbox() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (request, body) = runtime_request(&listener, 200, r#"{"status":"success"}"#).await;
            assert_eq!(request, "POST /executor-manager/executor/delete HTTP/1.1");
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({"executor_name":"job-42","executor_namespace":"worker"})
            );
            let (request, _) = runtime_request(
                &listener,
                200,
                r#"{"reason":"sandbox_metadata_cleared","redis_cleared":true}"#,
            )
            .await;
            assert_eq!(
                request,
                "POST /executor-manager/sandboxes/cleanup-by-task HTTP/1.1"
            );
        });
        let manager = ExecutorManager::new(format!("http://{address}")).unwrap();
        let result = tokio::time::timeout(Duration::from_secs(3), async {
            let result =
                cleanup_runtime(&manager, 42, vec![("worker".into(), "job-42".into())], true).await;
            server.await.unwrap();
            result
        })
        .await
        .expect("mixed running executor and sandbox were not cleaned");
        assert_eq!(result, Outcome::Deleted);
    }

    #[test]
    fn completed_mixed_history_keeps_real_executor_targets() {
        let chat = (Some("standalone".into()), "inprocess-chat".into());
        let legacy_chat = (Some("standalone".into()), "inprocess_chat".into());
        let real = (Some("worker".into()), "job-42".into());
        let same_name_in_other_namespace = (Some("worker".into()), "inprocess-chat".into());
        let executors = vec![
            chat,
            legacy_chat,
            real.clone(),
            same_name_in_other_namespace.clone(),
        ];
        assert_eq!(
            filter_inprocess_chat(executors.clone(), true).unwrap(),
            (vec![real, same_name_in_other_namespace], true)
        );
        assert_eq!(
            filter_inprocess_chat(executors, false),
            Err(Outcome::Queued)
        );
        let other = vec![(Some("worker".into()), "inprocess-chat".into())];
        assert_eq!(
            filter_inprocess_chat(other.clone(), false).unwrap(),
            (other, false)
        );
    }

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
        assert!(task.release("owner").unwrap());
        assert_eq!(task.payload, json!({"spec":{}}));
        assert!(task.release("owner").is_err());
        task.payload[CLAIM] = json!({"token":"new", (BLOCKED_CHAT_DISPATCH):true});
        assert!(!task.release("new").unwrap());
        assert_eq!(task.state, DELETING);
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
    fn standalone_filters_local_markers_and_requires_a_stop_acknowledgment() {
        let refs = vec![
            (None, "inprocess_chat".into()),
            (Some("standalone".into()), "inprocess-chat".into()),
            (Some("executor".into()), "real-pod".into()),
        ];
        let (remaining, cleanup_chat_sandbox) =
            project_runtime_refs(true, refs.clone(), false, false).unwrap();
        assert_eq!(
            remaining,
            vec![(Some("executor".into()), "real-pod".into())]
        );
        assert!(cleanup_chat_sandbox);
        assert_eq!(
            project_runtime_refs(true, refs[..2].to_vec(), true, false).unwrap(),
            (vec![], false)
        );
        let device = (None, "device-route".into());
        assert_eq!(
            project_runtime_refs(true, vec![refs[0].clone(), device.clone()], true, false).unwrap(),
            (vec![device], false)
        );
        assert_eq!(
            local_chat_cleanup_outcome(Ok(true), true),
            Some(Outcome::Deleted)
        );
        assert_eq!(local_chat_cleanup_outcome(Ok(true), false), None);
        assert_eq!(
            local_chat_cleanup_outcome(Ok(false), true),
            Some(Outcome::Failed)
        );
        assert_eq!(
            local_chat_cleanup_outcome(Err(()), true),
            Some(Outcome::Unavailable)
        );
    }

    #[test]
    fn isolated_budget_reserves_time_for_later_tasks() {
        let start = Instant::now();
        let mut budget = CleanupBudget {
            deadline: start + Duration::from_secs(20),
            isolated: true,
            blocked: false,
        };
        let first = budget.next_deadline(start, 2).unwrap();
        assert_eq!(first, start + Duration::from_secs(10));
        budget.record(&Outcome::Unavailable);
        assert_eq!(budget.next_deadline(first, 1), Some(budget.deadline));
        assert_eq!(budget.next_deadline(budget.deadline, 1), None);
        budget.isolated = false;
        budget.record(&Outcome::Unavailable);
        assert_eq!(budget.next_deadline(first, 1), None);

        for (project, count, valid) in [(Some(1), 10, true), (Some(1), 11, false), (None, 1, false)]
        {
            let request: TaskBulkDeleteRequest = serde_json::from_value(json!({
                "project_id": project, "task_ids": vec![1; count], "isolate_cleanup_budget": true,
            }))
            .unwrap();
            assert_eq!(request.validate().is_ok(), valid);
        }
    }

    #[tokio::test]
    async fn exhausted_claim_budget_does_not_start_runtime_cleanup() {
        let attempted = cleanup_within_budget(Instant::now(), async {
            panic!("runtime must not be called with an expired deadline");
        })
        .await;
        assert_eq!(attempted, None);
        assert_eq!(
            cleanup_within_budget(Instant::now() + Duration::from_secs(1), async {
                Outcome::Deleted
            })
            .await,
            Some(Outcome::Deleted),
        );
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
