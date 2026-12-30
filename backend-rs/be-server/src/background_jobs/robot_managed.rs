//! Managed Teams consume the existing execution queue through ordinary Tasks.
use crate::config::AuthConfig;
use crate::permissions::ResourceLookup;
use crate::task_store::TaskStore;
use crate::task_view_state::CompletionHooks;
use anyhow::{Context, Result, bail};
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_project_notifications::IssueImRecipientResolver;

use super::super::project::{managed, profile, store};
use super::{
    authority,
    model::{COLUMNS, Execution},
    projection,
};
use crate::{
    responses::create::{resolution, session},
    task_creation::{TaskCrdInput, WorkspaceRepository},
};

#[path = "robot_managed_round.rs"]
mod rounds;
#[path = "robot_managed_session.rs"]
mod sessions;

const JOB: &str = super::managed_jobs::EXECUTE;

pub(super) async fn prepare(
    app: &wegent_execution_request::RequestServices,
    hooks: &CompletionHooks,
) -> Result<()> {
    let rows: Vec<Execution> = app.mysql.fetch_all(format!(
        "SELECT {COLUMNS} FROM loop_item_executions WHERE execution_environment='wegent' AND team_id<>0 AND status IN ('queued','claimed','running','cancel_requested') ORDER BY id"
    ), ()).await?;
    for row in rows {
        if row.assignment_pending() {
            continue;
        }
        if row.status == "queued" {
            if !authority::authorized(app.resource_lookup(), &app.auth.jwt_key, &row).await? {
                continue;
            }
            if let Err(error) = sessions::create(
                app.resource_lookup(),
                &app.task_store,
                &app.erp,
                hooks.issue_im_recipient.as_deref(),
                &row,
            )
            .await
            {
                if authority::infrastructure(&error) {
                    return Err(error);
                }
                super::state::fail_preparation(
                    &app.mysql,
                    app.redis.as_ref(),
                    hooks.issue_im_recipient.as_deref(),
                    &row,
                    &error.to_string(),
                )
                .await?;
                continue;
            }
        }
        reconcile(hooks, row.id).await?;
    }
    Ok(())
}

#[derive(FromMysqlRow)]
struct TaskState {
    task_id: i64,
    user_id: i64,
    status: String,
    progress: i64,
    json: Json<Value>,
}

async fn reconcile(hooks: &CompletionHooks, execution_id: i64) -> Result<()> {
    let views = &hooks.mutations.views;
    let Some(row): Option<Execution> = views
        .mysql
        .fetch_optional(
            format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=?"),
            (execution_id,),
        )
        .await?
    else {
        return Ok(());
    };
    if row.status == "queued" {
        return Ok(());
    }
    let Some(task_id) = row.runtime_task_id.parse::<i64>().ok() else {
        return Ok(());
    };
    let tables = views.task_store.table_templates();
    let routed = views
        .mysql
        .route(crate::task_routing::ByTaskId(task_id as u64));
    let Some(task): Option<TaskState> = routed.fetch_optional(format!(
        "SELECT t.id AS task_id,t.user_id,s.status,COALESCE(s.progress,0) AS progress,t.json FROM {} t JOIN {} s ON s.task_id=t.id AND s.user_id=t.user_id AND s.id=? AND s.role='ASSISTANT' WHERE t.id=? AND t.user_id=? AND t.kind='Task'",
        tables.tasks, tables.subtasks
    ), (row.intent()["managed_task"]["assistant_subtask_id"].as_i64().unwrap_or(0),task_id,row.executor_owner_user_id)).await? else { return Ok(()) };
    if !owns(&row, &task) {
        bail!("Managed execution Task identity changed");
    }
    let team_status = task.json.0["status"]["status"].as_str().unwrap_or("");
    if row.status == "cancel_requested"
        && !matches!(team_status, "COMPLETED" | "FAILED" | "CANCELLED")
    {
        cancel_task(hooks, &row, task_id, &task.status).await?;
        return Ok(());
    }
    match task.status.as_str() {
        "PENDING" if row.status == "claimed" => {
            let intent = row.intent();
            let mut binding = intent["managed_task"].clone();
            if binding.get("prompt").is_none() {
                let user_turn = binding["user_subtask_id"]
                    .as_i64()
                    .context("Missing user turn")?;
                let (prompt,):(String,)=routed.fetch_one(format!(
                    "SELECT prompt FROM {} WHERE id=? AND task_id=? AND user_id=? AND role='USER'", tables.subtasks
                ),(user_turn,task_id,row.executor_owner_user_id)).await?;
                binding["prompt"] = Value::String(prompt);
                binding["developer_instruction"] = json!(
                    intent["origin_context"]["system_prompt"]
                        .as_str()
                        .unwrap_or_default()
                );
            }
            let input: managed::Execute = serde_json::from_value(binding)?;
            hooks
                .background_jobs
                .submit(
                    JOB,
                    serde_json::to_value(&input)?,
                    None,
                    Some(format!(
                        "managed-project-execution:{}:{}",
                        row.id, input.assistant_subtask_id
                    )),
                )
                .await?;
        }
        _ if matches!(team_status, "COMPLETED" | "FAILED" | "CANCELLED") => {
            if team_status == "COMPLETED"
                && row.status != "cancel_requested"
                && rounds::await_round(&views.mysql, &row, &task).await?
            {
                return Ok(());
            }
            settle(
                ResourceLookup {
                    mysql: &views.mysql,
                    redis: views.redis.as_ref(),
                    entity_resolvers: &views.entity_resolvers,
                },
                hooks.issue_im_recipient.as_deref(),
                &row,
                &task,
                team_status,
            )
            .await?;
        }
        _ if row.status == "running"
            && row.observed_state.as_deref() != Some("running")
            && team_status == "RUNNING"
            && (task.progress > 0 || task.status == "COMPLETED") =>
        {
            // A claimed Task can be RUNNING before dispatch. Only persisted
            // assistant progress or a finished stage confirms runtime activity.
            views.mysql.execute(
                "UPDATE loop_item_executions SET observed_state='running',observed_at=UTC_TIMESTAMP(6),sync_state='in_sync',version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND version=? AND status='running' AND NOT (observed_state <=> 'running')",
                (row.id, row.version),
            ).await?;
        }
        _ => {}
    }
    Ok(())
}

async fn cancel_task(
    hooks: &CompletionHooks,
    row: &Execution,
    task_id: i64,
    status: &str,
) -> Result<()> {
    if status != "PENDING" {
        wegent_task_mutations::cancel_task(&hooks.mutations, row.executor_owner_user_id, task_id)
            .await
            .map_err(|error| anyhow::anyhow!("Managed cancellation failed: {error:?}"))?;
        return Ok(());
    }
    let views = &hooks.mutations.views;
    let redis = views
        .redis
        .as_ref()
        .context("Managed cancellation requires Redis")?;
    let context = hooks.completion(redis);
    crate::internal_callback::completion::complete_terminal(
        &context,
        task_id,
        row.intent()["managed_task"]["assistant_subtask_id"]
            .as_i64()
            .context("Managed assistant turn unavailable")?,
        "CANCELLED",
        None,
        None,
        None,
        None,
        None,
    )
    .await?;
    Ok(())
}

fn owns(row: &Execution, task: &TaskState) -> bool {
    task.user_id == row.executor_owner_user_id
        && row.runtime_task_id == task.task_id.to_string()
        && task.json.0["metadata"]["labels"]["projectRobotExecutionId"]
            .as_str()
            .and_then(|id| id.parse::<i64>().ok())
            == Some(row.id)
}

pub(crate) async fn source_matches(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    row: &Execution,
    metadata: &Value,
) -> brz_mysql::MysqlResult<bool> {
    let Some(task_id) = row.runtime_task_id.parse::<i64>().ok().filter(|id| *id > 0) else {
        return Ok(false);
    };
    if row.team_id <= 0 || metadata["backend_task_id"].as_i64() != Some(task_id) {
        return Ok(false);
    }
    let tables = task_store.table_templates();
    let routed = mysql.route(crate::task_routing::ByTaskId(task_id as u64));
    let document: Option<(Json<Value>,)> = routed
        .fetch_optional(
            format!(
                "SELECT json FROM {} WHERE id=? AND user_id=? AND kind='Task'",
                tables.tasks
            ),
            (task_id, row.executor_owner_user_id),
        )
        .await?;
    Ok(document.is_some_and(|(document,)| source_labels_match(row, &document.0)))
}

fn source_labels_match(row: &Execution, document: &Value) -> bool {
    let labels = &document["metadata"]["labels"];
    labels["weworkSpaceProjectId"] == row.cloud_project_id
        && labels["weworkSpaceTaskId"] == row.loop_item_id
        && labels["projectAutomationTeamId"]
            .as_str()
            .and_then(|id| id.parse::<i64>().ok())
            == Some(row.team_id)
}

/// The ordinary completion event is primary; the queue scan repairs missed events.
pub(crate) async fn complete(
    hooks: &CompletionHooks,
    event: &crate::internal_callback::completion::TaskCompletedEvent<'_>,
    document: &Value,
) -> Result<bool> {
    if !matches!(event.status, "COMPLETED" | "FAILED" | "CANCELLED") {
        return Ok(false);
    }
    let Some(id) = document["metadata"]["labels"]["projectRobotExecutionId"]
        .as_str()
        .and_then(|id| id.parse::<i64>().ok())
    else {
        return Ok(false);
    };
    // The callback and recovery scan both observe the committed Team decision.
    // A later stage can finish this execution after the initial assistant has exited.
    let linked: Option<(i64,)> = hooks.mutations.views.mysql.fetch_optional(
        "SELECT id FROM loop_item_executions WHERE id=? AND backend_task_id=? AND executor_owner_user_id=? AND execution_environment='wegent' AND status IN ('claimed','running','cancel_requested')",
        (id, event.task_id, event.user_id),
    ).await?;
    if linked.is_none() {
        return Ok(false);
    }
    reconcile(hooks, id).await?;
    Ok(true)
}

pub(crate) async fn authorize_task(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    task_store: &Arc<dyn TaskStore>,
    task_id: i64,
    owner: i64,
) -> Result<bool> {
    let tables = task_store.table_templates();
    let routed = lookup
        .mysql
        .route(crate::task_routing::ByTaskId(task_id as u64));
    let (document,): (Json<Value>,) = routed
        .fetch_one(
            format!(
                "SELECT json FROM {} WHERE id=? AND user_id=? AND kind='Task'",
                tables.tasks
            ),
            (task_id, owner),
        )
        .await?;
    let Some(id) = document.0["metadata"]["labels"]["projectRobotExecutionId"]
        .as_str()
        .and_then(|id| id.parse::<i64>().ok())
    else {
        return Ok(true);
    };
    authorize_turn(lookup, auth_config, task_id, owner, id, &document.0).await
}

pub(crate) async fn authorize_turn(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    task_id: i64,
    owner: i64,
    id: i64,
    task: &Value,
) -> Result<bool> {
    let row: Option<Execution> = lookup.mysql.fetch_optional(format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? AND executor_owner_user_id=? AND runtime_task_id=? AND execution_environment='wegent' AND status IN ('claimed','running')"),(id,owner,task_id.to_string())).await?;
    let Some(row) = row.filter(|row| source_labels_match(row, task)) else {
        return Ok(false);
    };
    authority::authorized(lookup, &auth_config.jwt_key, &row).await
}

fn may_deliver(row: &Execution) -> bool {
    !super::model::revoked_cancellation(&row.status, &row.execution_note)
}

async fn settle(
    lookup: ResourceLookup<'_>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    row: &Execution,
    task: &TaskState,
    team_status: &str,
) -> Result<()> {
    let status = match team_status {
        "COMPLETED" => "completed",
        "CANCELLED" => "cancelled",
        _ => "failed",
    };
    let parent = &task.json.0["status"];
    let result = super::super::project::completion::final_text(parent.get("result"));
    let detail = if status == "failed" {
        parent["errorMessage"].as_str().unwrap_or_default()
    } else {
        result.as_deref().unwrap_or_default()
    };
    let effects = lookup.mysql.with_transaction(async |tx| {
        let Some(issue) = store::locked(tx,"task",&row.loop_item_id).await? else { return Ok(projection::Effects::default()) };
        let current: Option<Execution> = tx.fetch_optional(format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? FOR UPDATE"),(row.id,)).await?;
        let Some(current) = current.filter(|current| current.version == row.version && current.runtime_task_id == row.runtime_task_id && matches!(current.status.as_str(),"claimed"|"running"|"cancel_requested")) else { return Ok(projection::Effects::default()) };
        // Regranting a resource cannot revive a revoked attempt.
        let authorized = may_deliver(&current) && authority::authorized_on(lookup, tx, &current, &issue).await
            .map_err(|error|brz_mysql::MysqlError::InvalidQuery{reason:error.to_string()})?;
        let observed = if status == "completed" { "succeeded" } else { status };
        let mut current = current;
        let (status, detail, note) = if authorized {
            (status, detail, "managed_task_completed")
        } else {
            if may_deliver(&current) {
                current.execution_note = format!("{}issue_or_resource_unavailable", wegent_project_coordination::loop_item_executions::REVOCATION_NOTE_PREFIX);
            }
            ("cancelled", "", super::model::AUTHORIZATION_REVOKED)
        };
        tx.execute("UPDATE loop_item_executions SET status=?,completed_at=UTC_TIMESTAMP(6),observed_state=?,observed_at=UTC_TIMESTAMP(6),sync_state='in_sync',execution_note=?,termination_reason=IF(?,termination_reason,?),version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=?",(status,observed,current.execution_note.as_str(),authorized,note,current.id)).await?;
        projection::terminal_on(tx,lookup.mysql,&current,status,detail,note,chrono::Utc::now().naive_utc(),true).await
    }).await?;
    projection::publish(lookup.mysql, lookup.redis, issue_im_recipient, effects).await
}

pub(crate) async fn mark_started(
    lookup: ResourceLookup<'_>,
    task_store: &Arc<dyn TaskStore>,
    task_id: i64,
    owner: i64,
    chat: bool,
) -> Result<bool> {
    let tables = task_store.table_templates();
    let routed = lookup
        .mysql
        .route(crate::task_routing::ByTaskId(task_id as u64));
    let transport = if chat {
        "JSON_SET(json,'$.metadata.labels.managedTransport','chat_shell')"
    } else {
        "JSON_REMOVE(json,'$.metadata.labels.managedTransport')"
    };
    routed
        .execute(
            format!(
                "UPDATE {} SET json={transport} WHERE id=? AND user_id=?",
                tables.tasks
            ),
            (task_id, owner),
        )
        .await?;
    let row: Option<Execution> = lookup.mysql.fetch_optional(format!("SELECT {COLUMNS} FROM loop_item_executions WHERE execution_environment='wegent' AND runtime_task_id=? AND executor_owner_user_id=? ORDER BY id DESC LIMIT 1"),(task_id.to_string(),owner)).await?;
    let Some(row) = row else { return Ok(true) };
    lookup.mysql.with_transaction(async |tx| {
        let Some(issue) = store::locked(tx,"task",&row.loop_item_id).await? else { return Ok(false) };
        let current: Option<Execution> = tx.fetch_optional(format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? FOR UPDATE"),(row.id,)).await?;
        let Some(current) = current.filter(|row|matches!(row.status.as_str(),"claimed"|"running")) else { return Ok(false) };
        if !authority::authorized_on(lookup, tx, &current, &issue).await.map_err(|error|brz_mysql::MysqlError::InvalidQuery{reason:error.to_string()})? { return Ok(false) }
        tx.execute("UPDATE loop_item_executions SET status='running',started_at=UTC_TIMESTAMP(6),start_requested_at=UTC_TIMESTAMP(6),version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status='claimed'",(current.id,)).await?;
        Ok(true)
    }).await.map_err(Into::into)
}

pub(super) enum Continuation {
    Native,
    Waiting,
    Ready(Option<i64>, i64),
}

pub(super) async fn continuation(
    mysql: &MysqlService,
    row: &Execution,
    source: &Value,
) -> Result<Continuation> {
    let Some(id) = super::super::project::authority::integer(&source["execution_id"]) else {
        return Ok(Continuation::Native);
    };
    let original: Option<Execution> = mysql
        .fetch_optional(
            format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=?"),
            (id,),
        )
        .await?;
    let Some(original) = original else {
        return Ok(Continuation::Native);
    };
    continuation_for(row, &original)
}

fn continuation_for(row: &Execution, original: &Execution) -> Result<Continuation> {
    if original.execution_environment != "wegent" {
        return Ok(Continuation::Native);
    }
    if original.cloud_project_id != row.cloud_project_id
        || original.loop_item_id != row.loop_item_id
        || original.agent_id != row.agent_id
    {
        bail!("Managed source belongs to another Issue or Agent");
    }
    if !original.terminal() {
        return Ok(Continuation::Waiting);
    }
    let task = if original.runtime_task_id.is_empty() {
        None
    } else {
        Some(
            original
                .runtime_task_id
                .parse::<i64>()
                .context("The original managed Task identity is invalid")?,
        )
    };
    Ok(Continuation::Ready(task, original.executor_owner_user_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn execution() -> Execution {
        Execution {
            id: 1,
            loop_item_id: "issue".into(),
            cloud_project_id: "project".into(),
            executor_owner_user_id: 7,
            assigner_user_id: 7,
            agent_id: "agent".into(),
            team_id: 42,
            automation_run_id: String::new(),
            execution_environment: "wegent".into(),
            execution_device_id: String::new(),
            runtime_device_id: String::new(),
            runtime_task_id: "101".into(),
            status: "completed".into(),
            approval_status: "approved".into(),
            execution_payload: "{}".into(),
            error_message: String::new(),
            execution_note: String::new(),
            version: 1,
            observed_state: None,
            start_requested_at: None,
            completed_at: None,
        }
    }

    #[test]
    fn regranting_access_cannot_publish_a_revoked_managed_attempt() {
        let mut row = execution();
        row.status = "cancel_requested".into();
        row.execution_note = "Runtime cancellation requested".into();
        assert!(may_deliver(&row));
        row.execution_note =
            "Collaboration authorization revoked: issue_or_resource_unavailable".into();
        assert!(!may_deliver(&row));
    }

    #[test]
    fn managed_replies_wait_then_reuse_the_original_task_with_exact_scope() {
        let current = execution();
        let mut original = execution();
        assert!(matches!(
            continuation_for(&current, &original).unwrap(),
            Continuation::Ready(Some(101), 7)
        ));
        original.status = "running".into();
        assert!(matches!(
            continuation_for(&current, &original).unwrap(),
            Continuation::Waiting
        ));
        original.status = "failed".into();
        original.runtime_task_id.clear();
        assert!(matches!(
            continuation_for(&current, &original).unwrap(),
            Continuation::Ready(None, 7)
        ));
        original.loop_item_id = "another-issue".into();
        assert!(continuation_for(&current, &original).is_err());
        original = execution();
        original.agent_id = "another-agent".into();
        assert!(continuation_for(&current, &original).is_err());
        original = execution();
        original.cloud_project_id = "another-project".into();
        assert!(continuation_for(&current, &original).is_err());
    }

    #[test]
    fn managed_results_require_the_exact_task_owner_and_execution_label() {
        let row = execution();
        let mut task = TaskState {
            task_id: 101,
            user_id: 7,
            status: "COMPLETED".into(),
            progress: 100,
            json: Json(json!({"metadata":{"labels":{"projectRobotExecutionId":"1"}}})),
        };
        assert!(owns(&row, &task));
        task.user_id = 8;
        assert!(!owns(&row, &task));
        task.user_id = 7;
        task.task_id = 102;
        assert!(!owns(&row, &task));
        task.task_id = 101;
        task.json.0["metadata"]["labels"]["projectRobotExecutionId"] = json!("2");
        assert!(!owns(&row, &task));
    }

    #[test]
    fn managed_sources_cannot_cross_project_issue_or_team() {
        let row = execution();
        let mut document = json!({"metadata":{"labels":{
            "weworkSpaceProjectId":"project","weworkSpaceTaskId":"issue","projectAutomationTeamId":"42"
        }}});
        assert!(source_labels_match(&row, &document));
        for (key, value) in [
            ("weworkSpaceProjectId", "other-project"),
            ("weworkSpaceTaskId", "other-issue"),
            ("projectAutomationTeamId", "43"),
        ] {
            let previous = document["metadata"]["labels"][key].clone();
            document["metadata"]["labels"][key] = json!(value);
            assert!(!source_labels_match(&row, &document));
            document["metadata"]["labels"][key] = previous;
        }
    }
}
