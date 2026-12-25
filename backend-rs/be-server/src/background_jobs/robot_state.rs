//! Conditional lifecycle writes preserve process liveness and the winning outcome.
use wegent_runtime_execution::runtime_projection::lifecycle::lock_issue_version;

use crate::project_activity_comments::ACTIVITY_COLUMNS;
use anyhow::Result;
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use chrono::Utc;
use serde_json::json;
use wegent_project_coordination::loop_item_executions::{
    ExecutionRow, queue_targets::execution_columns,
};

use super::projection::Effects;
use super::{
    model::{COLUMNS, Execution, unset},
    projection,
};
use crate::{
    AppState,
    sql_support::{StatementArg, render_source_text},
};

pub(crate) async fn cancel(
    state: &AppState,
    row: &Execution,
    note: &str,
) -> Result<Option<Execution>> {
    if row.terminal() {
        return Ok(None);
    }
    let (changed, messages) = state
        .mysql
        .with_transaction(async |tx| {
            let terminal = row.can_cancel_without_runtime();
            if terminal {
                // A pending comment can already have an activity on the Issue.
                lock_issue_version(tx, Some(&row.loop_item_id)).await?;
            }
            let now = Utc::now().naive_utc();
            let changed = row.request_cancellation(tx, note, now).await?;
            let effects = if changed && terminal {
                projection::terminal_on(tx, state, row, "cancelled", note, note, now, true).await?
            } else {
                Effects::default()
            };
            Ok((changed, effects))
        })
        .await?;
    projection::publish(state, messages).await?;
    if !changed {
        return Ok(None);
    }
    tracing::info!(execution_id = row.id, previous_status = %row.status, reason = note, "Robot execution cancellation recorded");
    Ok(state
        .mysql
        .fetch_optional(
            format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=?"),
            (row.id,),
        )
        .await?)
}

use std::sync::Arc;
use wegent_project_coordination::loop_item_executions::{
    CancellationPublication, ExecutionCancellations,
};

pub(crate) struct ProjectCancellations(pub(crate) Arc<AppState>);

#[async_trait::async_trait]
impl ExecutionCancellations for ProjectCancellations {
    async fn terminal_on(
        &self,
        tx: &mut brz_mysql::MysqlTransactionService,
        row: &Execution,
        note: &str,
    ) -> brz_mysql::MysqlResult<CancellationPublication> {
        let app = Arc::clone(&self.0);
        let at = row
            .completed_at
            .ok_or_else(|| brz_mysql::MysqlError::InvalidQuery {
                reason: "Cancelled execution missing completion time".into(),
            })?;
        let messages =
            projection::terminal_on(tx, &app, row, "cancelled", note, note, at, true).await?;
        Ok(Box::pin(async move {
            projection::publish(&app, messages).await.map_err(|error| {
                tracing::error!(%error, "execution cancellation publication failed");
                brz_mysql::MysqlError::InvalidQuery {
                    reason: "Execution cancellation publication failed".into(),
                }
            })
        }))
    }

    async fn publish_runtime(&self, rows: &[Execution]) {
        super::wake::cancels(&self.0, rows, "project").await;
    }
}

/// Preserve a queued execution when its immutable calendar cannot classify today.
pub(crate) async fn defer_workday(state: &AppState, row: &Execution, error: &str) -> Result<()> {
    if row.error_message == error {
        return Ok(());
    }
    state.mysql.execute(
        "UPDATE loop_item_executions SET error_message=?,execution_note='workday_calendar_unavailable',updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status=? AND version=?",
        (error,row.id,row.status.as_str(),row.version),
    ).await?;
    Ok(())
}

pub(crate) async fn fail_preparation(state: &AppState, row: &Execution, error: &str) -> Result<()> {
    let detail: String = error.chars().take(2000).collect();
    let messages=state.mysql.with_transaction(async|tx|{
        let now=Utc::now().naive_utc();
        let result=tx.execute("UPDATE loop_item_executions SET status='failed',completed_at=?,lease_expires_at='1970-01-01 00:00:01',observed_state='failed',observed_at=?,sync_state='in_sync',termination_reason='runtime_failed',error_message=?,execution_note='execution_configuration_unavailable',version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status='queued' AND version=?",(now,now,detail.as_str(),row.id,row.version)).await?;
        if result.rows_affected==0{return Ok(Effects::default());}
        projection::terminal_on(tx,state,row,"failed",&detail,"execution_configuration_unavailable",now,true).await
    }).await?;
    projection::publish(state, messages).await
}

/// Commit the retry reservation before any RPC, without holding a connection
/// or database locks while waiting for a Runtime acknowledgement.
async fn begin_recovery(
    state: &AppState,
    context: &super::JobContext,
    revoked: &[i64],
) -> Result<super::manager_failures::Batch> {
    use crate::transaction_outcome::{self, Completion};
    use wegent_project_coordination::loop_item_executions::refresh_cancellations;

    enum Phase {
        Terminal(Vec<(String,)>),
        Managers(super::manager_failures::Batch),
    }

    if !revoked.is_empty() {
        let rows = state
            .mysql
            .with_transaction(async |tx| refresh_cancellations(tx, revoked).await)
            .await?;
        super::wake::cancels(state, &rows, "queue_sweep").await;
    }
    if context.cancellation.is_cancelled() {
        anyhow::bail!("Robot queue scan cancelled");
    }
    let mut probe_terminal = true;
    loop {
        let phase = transaction_outcome::run(
            &state.mysql,
            async |tx| {
                if probe_terminal {
                    probe_terminal = false;
                    let runs = tx.fetch_all(projection::terminal_runs(), ()).await?;
                    if !runs.is_empty() {
                        return Ok(Completion::Rollback(Phase::Terminal(runs)));
                    }
                }
                let threshold = Utc::now().naive_utc() - chrono::Duration::seconds(60);
                let batch = super::manager_failures::Batch::begin(tx, state, threshold).await?;
                Ok(if batch.changed() {
                    Completion::Commit(Phase::Managers(batch))
                } else {
                    Completion::Rollback(Phase::Managers(batch))
                })
            },
            || anyhow::anyhow!("robot recovery transaction failed"),
        )
        .await?;
        match phase {
            Phase::Terminal(runs) => {
                projection::repair_terminal(state, runs).await?;
            }
            Phase::Managers(batch) => return Ok(batch),
        }
    }
}

pub(super) async fn recover(
    state: &AppState,
    context: &super::JobContext,
    revoked: &[i64],
) -> Result<(usize, usize)> {
    let batch = begin_recovery(state, context, revoked).await?;
    let threshold = batch.before;
    batch.finish(state).await?;
    let columns = execution_columns();
    let cutoff = render_source_text("?", &[StatementArg::DateTime(threshold)])?;
    let sql = format!(
        "SELECT {columns} FROM loop_item_executions WHERE loop_item_executions.status IN ('claimed', 'cancel_requested', 'running') AND NOT (loop_item_executions.lease_expires_at IS NULL OR loop_item_executions.lease_expires_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND loop_item_executions.lease_expires_at < {cutoff} AND (loop_item_executions.sync_state != 'stale' OR loop_item_executions.status = 'claimed' AND (loop_item_executions.start_requested_at IS NULL OR loop_item_executions.start_requested_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')))"
    );
    let rows: Vec<ExecutionRow> = state.mysql.fetch_all(sql, ()).await?;
    let (mut requeued, mut unknown) = (0, 0);
    for (index, row) in rows.into_iter().enumerate() {
        let mut row = Execution::from(row);
        // Each recovery ends a transaction. SQLAlchemy expires the remaining
        // candidates, so use their current state and version for the next CAS.
        if index != 0 {
            let Some(current) = load_execution(state, row.id).await? else {
                continue;
            };
            row = Execution::from(current);
            if !matches!(
                row.status.as_str(),
                "claimed" | "cancel_requested" | "running"
            ) {
                continue;
            }
        }
        let requeue = row.status == "claimed" && unset(row.start_requested_at);
        if !requeue {
            mark_expired_dispatch_unknown(state, row.id, row.version).await?;
            unknown += 1;
            continue;
        }
        let (changed,messages)=state.mysql.with_transaction(async|tx|{
            let result=tx.execute("UPDATE loop_item_executions SET status='queued',queued_at=UTC_TIMESTAMP(6),lease_expires_at='1970-01-01 00:00:01',start_requested_at='1970-01-01 00:00:01',observed_state='unconfirmed',observed_at='1970-01-01 00:00:01',sync_state='pending',termination_reason='',error_message='Claim lease expired before Runtime dispatch',execution_note='claim_lease_expired_before_start',version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status='claimed' AND version=? AND (start_requested_at IS NULL OR start_requested_at<='1970-01-01 00:00:01')",(row.id,row.version)).await?;
            if result.rows_affected==0{return Ok((false,Effects::default()));}
            Ok((true, Effects::from(projection::requeued_on(tx,&row).await?)))
        }).await?;
        projection::publish(state, messages).await?;
        if changed {
            requeued += 1;
        }
    }
    Ok((requeued, unknown))
}

fn mark_unknown_statement(id: i64, version: i64) -> String {
    format!(
        "UPDATE loop_item_executions SET sync_state='stale', \
        termination_reason='start_confirmation_timeout', \
        error_message='Runtime state must be reconciled after lease expiry', \
        version=(loop_item_executions.version + 1), updated_at=now() \
        WHERE loop_item_executions.id = {id} AND loop_item_executions.version = {version} \
        AND loop_item_executions.status IN ('claimed', 'cancel_requested', 'running')"
    )
}

/// A dispatched execution may still own capacity. Reload the winning version
/// after both a successful write and an optimistic concurrency conflict.
async fn mark_expired_dispatch_unknown(state: &AppState, id: i64, version: i64) -> Result<()> {
    use wegent_backend_persistence::transaction_outcome::{self, Completion};
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let result = tx.execute(mark_unknown_statement(id, version), ()).await?;
            Ok(if result.rows_affected == 1 {
                Completion::Commit(())
            } else {
                Completion::Rollback(())
            })
        },
        || anyhow::anyhow!("marking expired execution stale failed"),
    )
    .await?;
    load_execution(state, id).await?;
    Ok(())
}

async fn load_execution(state: &AppState, id: i64) -> Result<Option<ExecutionRow>> {
    Ok(state
        .mysql
        .fetch_optional(
            format!(
                "SELECT {} FROM loop_item_executions WHERE loop_item_executions.id = {id}",
                execution_columns()
            ),
            (),
        )
        .await?)
}

pub(super) async fn stalled(state: &AppState) -> Result<Vec<Execution>> {
    let threshold = Utc::now().naive_utc() - chrono::Duration::minutes(20);
    let columns = execution_columns();
    let cutoff = render_source_text("?", &[StatementArg::DateTime(threshold)])?;
    let sql = format!(
        "SELECT {columns} FROM loop_item_executions WHERE loop_item_executions.status = 'running' AND NOT (loop_item_executions.started_at IS NULL OR loop_item_executions.started_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND loop_item_executions.started_at < {cutoff}"
    );
    let rows: Vec<ExecutionRow> = state.mysql.fetch_all(sql, ()).await?;
    let mut stalled = Vec::new();
    for row in rows {
        let row = Execution::from(row);
        let Some(produced) = has_text(state, &row).await? else {
            continue;
        };
        if produced {
            continue;
        }
        if let Some(cancelled) = cancel(
            state,
            &row,
            "AI 执行超过 20 分钟未产生任何输出，已自动停止（疑似卡死）",
        )
        .await?
        {
            stalled.push(cancelled);
        }
    }
    Ok(stalled)
}

async fn has_text(state: &AppState, row: &Execution) -> Result<Option<bool>> {
    #[derive(FromMysqlRow)]
    struct Found {
        #[mysql(rename = "project_chat_messages_id")]
        id: i64,
    }
    let mut args = Vec::new();
    let trigger = row.context()["comment_trigger_message_id"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    let extra = if trigger.is_empty() {
        ""
    } else {
        args.push(StatementArg::Str(trigger));
        "project_chat_messages.trigger_message_id=? AND "
    };
    let identity = if !row.runtime_device_id.is_empty() && !row.runtime_task_id.is_empty() {
        args.push(StatementArg::Str(row.runtime_device_id.clone()));
        args.push(StatementArg::Str(row.conversation_id()));
        "project_chat_messages.runtime_device_id=? AND project_chat_messages.runtime_task_id=?"
    } else if !row.agent_id.is_empty() {
        args.push(StatementArg::Str(row.loop_item_id.clone()));
        args.push(StatementArg::Str(row.agent_id.clone()));
        "project_chat_messages.task_id=? AND project_chat_messages.agent_id=?"
    } else {
        return Ok(None);
    };
    let found: Option<Found> = state.mysql.fetch_optional(format!(
        "SELECT {ACTIVITY_COLUMNS} FROM project_chat_messages WHERE {extra}{identity} \
         AND project_chat_messages.sender_type='agent' AND (project_chat_messages.deleted_at IS NULL \
         OR project_chat_messages.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND length(trim(project_chat_messages.content)) > 0 LIMIT 1"
    ), args).await?;
    Ok(Some(found.is_some_and(|row| row.id != 0)))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn prepared_on(
    tx: &mut impl MysqlTransaction,
    app: &AppState,
    row: &Execution,
    status: &str,
    payload: &serde_json::Value,
    owner: i64,
    team: i64,
    environment: &str,
    device: &str,
) -> brz_mysql::MysqlResult<Effects> {
    let note = if status == "waiting_runtime" {
        "Select a model or workspace before this execution can start"
    } else {
        row.execution_note.as_str()
    };
    let result=tx.execute("UPDATE loop_item_executions SET executor_owner_user_id=?,team_id=?,execution_environment=?,execution_device_id=?,runtime_device_id=?,execution_payload=?,status=?,approval_status=CASE WHEN ?='pending_approval' THEN 'pending' ELSE approval_status END,execution_note=?,dispatch_device_id=0,next_dispatch_at='1970-01-01 00:00:00',version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status='queued' AND version=?",(owner,team,environment,device,row.runtime_device_id.as_str(),payload.to_string(),status,status,note,row.id,row.version)).await?;
    if result.rows_affected == 0 {
        return Ok(Effects::default());
    }
    tracing::info!(
        execution_id = row.id,
        item_id = row.loop_item_id,
        status,
        environment,
        device,
        routed = payload["runtime_selection"]["runner_routing"].is_object(),
        "Queued assignment prepared"
    );
    let mut effects = Effects::default();
    if let Some(mut message) = projection::linked(tx, row).await? {
        if !message.metadata.0.is_object() {
            message.metadata.0 = json!({});
        }
        message.metadata.0["run_status"] = json!(status);
        message.updated_at =
            crate::socketio::project_chat_messages::database_timestamp(Utc::now().naive_utc());
        tx.execute("UPDATE project_chat_messages SET runtime_device_id=?,runtime_task_id=?,metadata=?,updated_at=? WHERE id=?",(row.runtime_device_id.as_str(),row.runtime_task_id.as_str(),brz_mysql::Json(&message.metadata.0),message.updated_at,message.id)).await?;
        effects.messages.push(message);
    }
    if matches!(status, "pending_approval" | "waiting_runtime")
        && let Some(notice) = projection::notify_on(tx, app, row, status, "").await?
    {
        effects.notices.push(notice);
    }
    Ok(effects)
}

#[cfg(test)]
mod recovery_tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value};

    #[test]
    fn expired_dispatch_keeps_capacity_until_runtime_confirms_outcome() {
        let query = mark_unknown_statement(42, 7);
        assert!(query.contains("sync_state='stale'"));
        assert!(
            query.contains("loop_item_executions.id = 42 AND loop_item_executions.version = 7")
        );
        assert!(query.ends_with("status IN ('claimed', 'cancel_requested', 'running')"));
        assert!(!query.contains("status="));
    }

    #[tokio::test]
    async fn missing_manager_rolls_back_before_expiry_scan_with_the_same_cutoff() {
        let fixture = MysqlRows::start_results(|sql| {
            if sql.contains("EXISTS (SELECT 1") {
                let pair = vec![
                    ("loop_item_executions_id", Value::I64(7)),
                    (
                        "loop_item_executions_loop_item_id",
                        Value::Text("issue".into()),
                    ),
                ];
                return (pair.clone(), vec![pair]);
            }
            if sql.contains("loop_items.id = 'issue'") {
                let row = vec![("loop_items_id", Value::Text("issue".into()))];
                return (row.clone(), vec![row]);
            }
            (vec![("id", Value::I64(1))], vec![])
        })
        .await;
        let app = crate::app_test_support::app(fixture.mysql.clone());
        let (_, stop) = tokio::sync::watch::channel(false);
        let context = super::super::JobContext::for_process("robot", stop);
        assert_eq!(recover(&app, &context, &[]).await.unwrap(), (0, 0));
        let commands: Vec<_> = fixture
            .requests()
            .into_iter()
            .map(|q| q.sql)
            .skip_while(|s| s != "BEGIN")
            // The pool can initialize a new physical connection after rollback.
            .filter(|s| !s.starts_with("SET sql_mode="))
            .collect();
        assert_eq!(commands.len(), 8, "{commands:?}");
        assert!(commands[1].contains("automation_run_id"));
        assert!(commands[2].contains("EXISTS (SELECT 1"));
        assert!(commands[3].contains("loop_items.id = 'issue'"));
        assert!(commands[4].ends_with("FOR UPDATE"));
        assert!(commands[5].contains("loop_item_executions.id = 7 FOR UPDATE"));
        assert_eq!(commands[6], "ROLLBACK");
        let cutoff = commands[2]
            .split("lease_expires_at < '")
            .nth(1)
            .unwrap()
            .split('\'')
            .next()
            .unwrap();
        assert!(commands[7].contains(&format!("lease_expires_at < '{cutoff}'")));
    }

    #[tokio::test]
    async fn stall_scan_uses_a_separate_twenty_minute_cutoff() {
        let fixture = MysqlRows::start_results(|_| (vec![("id", Value::I64(1))], vec![])).await;
        let app = crate::app_test_support::app(fixture.mysql.clone());
        let before = Utc::now().naive_utc() - chrono::Duration::minutes(20);
        assert!(stalled(&app).await.unwrap().is_empty());
        let after = Utc::now().naive_utc() - chrono::Duration::minutes(20);
        let query = fixture
            .requests()
            .into_iter()
            .find(|q| q.sql.contains("started_at < '"))
            .unwrap();
        let cutoff = query
            .sql
            .split("started_at < '")
            .nth(1)
            .unwrap()
            .split('\'')
            .next()
            .unwrap();
        let cutoff = chrono::NaiveDateTime::parse_from_str(cutoff, "%Y-%m-%d %H:%M:%S%.f").unwrap();
        assert!(
            (before.and_utc().timestamp_micros()..=after.and_utc().timestamp_micros())
                .contains(&cutoff.and_utc().timestamp_micros())
        );
    }

    #[tokio::test]
    async fn missing_post_commit_row_aborts_recovery_before_locks() {
        let fixture = MysqlRows::start_results(|_| {
            let count = vec![("COUNT(*)", Value::I64(0))];
            (count.clone(), vec![count])
        })
        .await;
        let app = crate::app_test_support::app(fixture.mysql.clone());
        let (_, stop) = tokio::sync::watch::channel(false);
        let context = super::super::JobContext::for_process("robot", stop);
        assert!(recover(&app, &context, &[17, 19]).await.is_err());
        let commands: Vec<_> = fixture
            .requests()
            .into_iter()
            .skip_while(|q| q.sql != "BEGIN")
            .collect();
        assert_eq!(commands.len(), 3, "{commands:?}");
        assert!(commands[1].sql.ends_with("WHERE id IN (?, ?)"));
        assert_eq!(commands[1].first_integer, Some(17));
        assert_eq!(commands[2].sql, "ROLLBACK");
    }
}
