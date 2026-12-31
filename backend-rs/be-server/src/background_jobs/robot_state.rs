//! Conditional lifecycle writes preserve process liveness and the winning outcome.
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use wegent_project_notifications::IssueImRecipientResolver;
use wegent_runtime_execution::runtime_projection::lifecycle::lock_issue_version;

use anyhow::Result;
use brz_mysql::MysqlTransaction;
use chrono::Utc;
use serde_json::json;
use wegent_project_coordination::loop_item_executions::{
    ExecutionRow, queue_targets::execution_columns,
};
use wegent_project_coordination::project_execution::progress::output_probe;

use super::projection::Effects;
use super::{
    model::{COLUMNS, Execution, unset},
    projection,
};
use crate::sql_support::{StatementArg, render_source_text};

pub(crate) async fn cancel(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    row: &Execution,
    note: &str,
) -> Result<Option<Execution>> {
    if row.terminal() {
        return Ok(None);
    }
    let (changed, messages) = mysql
        .with_transaction(async |tx| {
            let terminal = row.can_cancel_without_runtime();
            if terminal {
                // A pending comment can already have an activity on the Issue.
                lock_issue_version(tx, Some(&row.loop_item_id)).await?;
            }
            if note == wegent_project_coordination::project_execution::STALL_NOTE
                && !confirmed_no_output(tx, row).await?
            {
                return Ok((false, Effects::default()));
            }
            let now = Utc::now().naive_utc();
            let changed = row.request_cancellation(tx, note, now).await?;
            let effects = if changed && terminal {
                projection::terminal_on(tx, mysql, row, "cancelled", note, note, now, true).await?
            } else {
                Effects::default()
            };
            Ok((changed, effects))
        })
        .await?;
    projection::publish(mysql, redis, issue_im_recipient, messages).await?;
    if !changed {
        return Ok(None);
    }
    tracing::info!(execution_id = row.id, previous_status = %row.status, reason = note, "Robot execution cancellation recorded");
    Ok(mysql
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

/// Scanning also checks active assignments and stops revoked runtimes.
pub(crate) struct QueueScan {
    pub queue: Arc<super::QueueContext>,
    pub kind_cache_redis: Option<RedisService>,
    pub attachment_http: brz_http::Client,
    pub internal_chat: crate::config::InternalChatConfig,
}

#[async_trait::async_trait]
impl ExecutionCancellations for QueueScan {
    async fn terminal_on(
        &self,
        tx: &mut brz_mysql::MysqlTransactionService,
        row: &Execution,
        note: &str,
    ) -> brz_mysql::MysqlResult<CancellationPublication> {
        let at = row
            .completed_at
            .ok_or_else(|| brz_mysql::MysqlError::InvalidQuery {
                reason: "Cancelled execution missing completion time".into(),
            })?;
        let messages = projection::terminal_on(
            tx,
            &self.queue.mysql,
            row,
            "cancelled",
            note,
            note,
            at,
            true,
        )
        .await?;
        let queue = Arc::clone(&self.queue);
        Ok(Box::pin(async move {
            projection::publish(
                &queue.mysql,
                queue.redis.as_ref(),
                queue.recipient.as_deref(),
                messages,
            )
            .await
            .map_err(|error| {
                tracing::error!(%error, "execution cancellation publication failed");
                brz_mysql::MysqlError::InvalidQuery {
                    reason: "Execution cancellation publication failed".into(),
                }
            })
        }))
    }

    async fn publish_runtime(&self, rows: &[Execution]) {
        super::wake::cancels(
            &self.queue.mysql,
            &self.attachment_http,
            &self.internal_chat,
            rows,
            "project",
        )
        .await;
    }
}

/// Preserve a queued execution when its immutable calendar cannot classify today.
pub(crate) async fn defer_workday(
    mysql: &MysqlService,
    row: &Execution,
    error: &str,
) -> Result<()> {
    if row.error_message == error {
        return Ok(());
    }
    mysql.execute(
        "UPDATE loop_item_executions SET error_message=?,execution_note='workday_calendar_unavailable',updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status=? AND version=?",
        (error,row.id,row.status.as_str(),row.version),
    ).await?;
    Ok(())
}

pub(crate) async fn fail_preparation(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    row: &Execution,
    error: &str,
) -> Result<()> {
    let detail: String = error.chars().take(2000).collect();
    let messages=mysql.with_transaction(async|tx|{
        let now=Utc::now().naive_utc();
        let result=tx.execute("UPDATE loop_item_executions SET status='failed',completed_at=?,lease_expires_at='1970-01-01 00:00:01',observed_state='failed',observed_at=?,sync_state='in_sync',termination_reason='runtime_failed',error_message=?,execution_note='execution_configuration_unavailable',version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status='queued' AND version=?",(now,now,detail.as_str(),row.id,row.version)).await?;
        if result.rows_affected==0{return Ok(Effects::default());}
        projection::terminal_on(tx,mysql,row,"failed",&detail,"execution_configuration_unavailable",now,true).await
    }).await?;
    projection::publish(mysql, redis, issue_im_recipient, messages).await
}

/// Commit the retry reservation before any RPC, without holding a connection
/// or database locks while waiting for a Runtime acknowledgement.
async fn begin_recovery(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    attachment_http: &brz_http::Client,
    internal_chat: &crate::config::InternalChatConfig,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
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
        let rows = mysql
            .with_transaction(async |tx| refresh_cancellations(tx, revoked).await)
            .await?;
        super::wake::cancels(mysql, attachment_http, internal_chat, &rows, "queue_sweep").await;
    }
    if context.cancellation.is_cancelled() {
        anyhow::bail!("Robot queue scan cancelled");
    }
    let mut probe_terminal = true;
    loop {
        let phase = transaction_outcome::run(
            mysql,
            async |tx| {
                if probe_terminal {
                    probe_terminal = false;
                    let runs = tx.fetch_all(projection::terminal_runs(), ()).await?;
                    if !runs.is_empty() {
                        return Ok(Completion::Rollback(Phase::Terminal(runs)));
                    }
                }
                let threshold = Utc::now().naive_utc() - chrono::Duration::seconds(60);
                let batch = super::manager_failures::Batch::begin(tx, mysql, threshold).await?;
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
                projection::repair_terminal(mysql, redis, issue_im_recipient, runs).await?;
            }
            Phase::Managers(batch) => return Ok(batch),
        }
    }
}

pub(super) async fn recover(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    attachment_http: &brz_http::Client,
    internal_chat: &crate::config::InternalChatConfig,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    context: &super::JobContext,
    revoked: &[i64],
) -> Result<(usize, usize)> {
    let batch = begin_recovery(
        mysql,
        redis,
        attachment_http,
        internal_chat,
        issue_im_recipient,
        context,
        revoked,
    )
    .await?;
    let threshold = batch.before;
    batch.finish(mysql, redis, issue_im_recipient).await?;
    let columns = execution_columns();
    let cutoff = render_source_text("?", &[StatementArg::DateTime(threshold)])?;
    let sql = format!(
        "SELECT {columns} FROM loop_item_executions WHERE loop_item_executions.status IN ('claimed', 'cancel_requested', 'running') AND NOT (loop_item_executions.lease_expires_at IS NULL OR loop_item_executions.lease_expires_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND loop_item_executions.lease_expires_at < {cutoff} AND (loop_item_executions.sync_state != 'stale' OR loop_item_executions.status = 'claimed' AND (loop_item_executions.start_requested_at IS NULL OR loop_item_executions.start_requested_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')))"
    );
    let rows: Vec<ExecutionRow> = mysql.fetch_all(sql, ()).await?;
    let (mut requeued, mut unknown) = (0, 0);
    for (index, row) in rows.into_iter().enumerate() {
        let mut row = Execution::from(row);
        // Each recovery ends a transaction. SQLAlchemy expires the remaining
        // candidates, so use their current state and version for the next CAS.
        if index != 0 {
            let Some(current) = load_execution(mysql, row.id).await? else {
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
            if mark_expired_dispatch_unknown(mysql, row.id, row.version, threshold).await? {
                unknown += 1;
            }
            continue;
        }
        let (changed,messages)=mysql.with_transaction(async|tx|{
            let result=tx.execute("UPDATE loop_item_executions SET status='queued',queued_at=UTC_TIMESTAMP(6),lease_expires_at='1970-01-01 00:00:01',start_requested_at='1970-01-01 00:00:01',observed_state='unconfirmed',observed_at='1970-01-01 00:00:01',sync_state='pending',termination_reason='',error_message='Claim lease expired before Runtime dispatch',execution_note='claim_lease_expired_before_start',version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status='claimed' AND version=? AND lease_expires_at > '1970-01-01 00:00:01' AND lease_expires_at < ? AND (start_requested_at IS NULL OR start_requested_at<='1970-01-01 00:00:01')",(row.id,row.version,threshold)).await?;
            if result.rows_affected==0{return Ok((false,Effects::default()));}
            Ok((true, Effects::from(projection::requeued_on(tx,&row).await?)))
        }).await?;
        projection::publish(mysql, redis, issue_im_recipient, messages).await?;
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
        AND lease_expires_at > '1970-01-01 00:00:01' AND lease_expires_at < ? \
        AND loop_item_executions.status IN ('claimed', 'cancel_requested', 'running')"
    )
}

/// A late snapshot may already have renewed the lease, even if a later
/// candidate was reloaded with its new version. Recheck both in the write.
async fn mark_expired_dispatch_unknown(
    mysql: &MysqlService,
    id: i64,
    version: i64,
    before: chrono::NaiveDateTime,
) -> Result<bool> {
    let result = mysql
        .execute(mark_unknown_statement(id, version), (before,))
        .await?;
    Ok(result.rows_affected == 1)
}

async fn load_execution(mysql: &MysqlService, id: i64) -> Result<Option<ExecutionRow>> {
    Ok(mysql
        .fetch_optional(
            format!(
                "SELECT {} FROM loop_item_executions WHERE loop_item_executions.id = {id}",
                execution_columns()
            ),
            (),
        )
        .await?)
}

/// A scan may use a replica. A stop requires a fresh primary read under the
/// same version fence as the stop. A new turn or progress always wins.
async fn confirmed_no_output(
    tx: &mut impl MysqlTransaction,
    row: &Execution,
) -> brz_mysql::MysqlResult<bool> {
    let cutoff = stall_cutoff();
    let live: Option<(i64,)> = tx
        .fetch_optional(
            format!(
                "SELECT id FROM loop_item_executions WHERE id=? AND version=? AND {} FOR UPDATE",
                stall_candidate("?", "?")
            ),
            (row.id, row.version, cutoff, cutoff),
        )
        .await?;
    if live.is_none() {
        return Ok(false);
    }
    let mut args = Vec::new();
    let Some(probe) = output_probe(row, &mut args) else {
        return Ok(false);
    };
    let evidence: Option<(i64,)> = tx.fetch_optional(probe, args).await?;
    Ok(evidence.is_none())
}

fn stall_cutoff() -> chrono::NaiveDateTime {
    Utc::now().naive_utc() - chrono::Duration::minutes(20)
}

// A recent observation must be about this task. Device connectivity and
// lease renewals alone do not demonstrate that its turn is still running.
fn stall_candidate(start: &str, observation: &str) -> String {
    format!(
        "status='running' AND started_at > '1970-01-01 00:00:01' AND started_at < {start} \
        AND NOT (observed_state <=> 'running' AND observed_at IS NOT NULL AND observed_at >= {observation})"
    )
}

pub(super) async fn stalled(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
) -> Result<Vec<Execution>> {
    let threshold = stall_cutoff();
    let columns = execution_columns();
    let cutoff = render_source_text("?", &[StatementArg::DateTime(threshold)])?;
    const PAGE: usize = 64;
    let mut after = 0;
    let mut stalled = Vec::new();
    let candidate = stall_candidate(&cutoff, &cutoff);
    loop {
        let sql = format!(
            "SELECT {columns} FROM loop_item_executions WHERE {candidate} \
             AND loop_item_executions.id > {after} ORDER BY loop_item_executions.id LIMIT {PAGE}"
        );

        let rows: Vec<ExecutionRow> = mysql.fetch_all(sql, ()).await?;
        let full = rows.len() == PAGE;
        let mut candidates = Vec::new();
        let mut probes = Vec::new();
        let mut args = Vec::new();
        for row in rows {
            let row = Execution::from(row);
            after = row.id;
            if let Some(query) = output_probe(&row, &mut args) {
                probes.push(query);
                candidates.push(row);
            }
        }
        // One bounded batch of indexed existence checks, without loading messages.
        if !probes.is_empty() {
            let found: Vec<(i64,)> = mysql.fetch_all(probes.join(" UNION ALL "), args).await?;
            let active: std::collections::BTreeSet<_> = found.into_iter().map(|v| v.0).collect();
            for row in candidates {
                if !active.contains(&row.id)
                    && let Some(cancelled) = cancel(
                        mysql,
                        redis,
                        issue_im_recipient,
                        &row,
                        wegent_project_coordination::project_execution::STALL_NOTE,
                    )
                    .await?
                {
                    stalled.push(cancelled);
                }
            }
        }
        if !full {
            break;
        }
    }
    Ok(stalled)
}

#[cfg(test)]
pub(crate) async fn verify_stall_guard(mysql: &brz_mysql::MysqlService) -> Result<()> {
    use wegent_project_coordination::project_execution::STALL_NOTE;
    let app = crate::app_test_support::app(mysql.clone());
    let mut ids = Vec::new();
    for task in [
        "tool",
        "question",
        "live",
        "start-only",
        "retry",
        "racing",
        "legacy-full",
    ] {
        let id = mysql.execute(
            "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,executor_owner_user_id,status,observed_state,sync_state,started_at,observed_at,heartbeat_at,runtime_device_id,runtime_task_id,execution_payload,error_message)
             VALUES ('root','1001','member',7,'running','running','in_sync',UTC_TIMESTAMP()-INTERVAL 23 MINUTE,UTC_TIMESTAMP()-INTERVAL 22 MINUTE,UTC_TIMESTAMP(),'device',?,JSON_OBJECT('origin_context',JSON_OBJECT('dispatch_role','member')),'')",
            (task,)).await?.last_insert_id as i64;
        ids.push(id);
    }
    mysql.execute("UPDATE loop_item_executions SET execution_payload=JSON_SET(execution_payload,'$.origin_context.runtime_output_execution_id',?) WHERE id IN (?,?)", (ids[0],ids[0],ids[4])).await?;
    mysql.execute("UPDATE loop_item_executions SET execution_payload=JSON_SET(execution_payload,'$.origin_context.public_output_execution_id',?) WHERE id=?", (ids[1],ids[1])).await?;
    mysql.execute("UPDATE loop_item_executions SET lease_expires_at=UTC_TIMESTAMP()-INTERVAL 5 MINUTE,sync_state='stale' WHERE id=?",(ids[2],)).await?;
    mysql
        .with_transaction(async |tx| {
            let row = wegent_runtime_execution::runtime_projection::reload_execution(tx, ids[2])
                .await?
                .unwrap();
            wegent_runtime_execution::device_reconcile::apply_snapshot(
                tx,
                &crate::socketio::runtime_projection::ProjectActivities,
                &row,
                "running",
                true,
                None,
            )
            .await?;
            Ok(())
        })
        .await?;
    let (version,): (i64,) = mysql.fetch_one("SELECT version FROM loop_item_executions WHERE id=? AND lease_expires_at > UTC_TIMESTAMP() AND sync_state='in_sync'",(ids[2],)).await?;
    assert!(
        !mark_expired_dispatch_unknown(&app.mysql, ids[2], version, Utc::now().naive_utc()).await?
    );
    let (_sender, stop) = tokio::sync::watch::channel(false);
    let context = super::JobContext::for_process("robot", stop);
    assert_eq!(
        recover(
            &app.mysql,
            app.redis.as_ref(),
            &app.attachment_http,
            &app.internal_chat,
            app.issue_im_recipient.as_deref(),
            &context,
            &[]
        )
        .await?,
        (0, 0)
    );
    mysql.execute("INSERT INTO project_chat_messages(message_id,project_id,task_id,sender_type,runtime_device_id,runtime_task_id,content,metadata)
        VALUES ('start','1001','root','agent','device','start-only','开始处理',JSON_OBJECT('collaboration_turn_start',true))", ()).await?;

    // A legacy row may have been admitted before progress space was reserved.
    let mut legacy = json!({"origin_context":{"dispatch_role":"member"}, "text":""});
    legacy["text"] = json!("x".repeat(u16::MAX as usize - legacy.to_string().len()));
    mysql
        .execute(
            "UPDATE loop_item_executions SET execution_payload=? WHERE id=?",
            (legacy.to_string(), ids[6]),
        )
        .await?;

    let stale: Execution = mysql
        .fetch_one(
            format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=?"),
            (ids[5],),
        )
        .await?;
    mysql.execute("UPDATE loop_item_executions SET version=version+1, observed_at=UTC_TIMESTAMP() WHERE id=?", (ids[5],)).await?;
    assert!(
        cancel(
            &app.mysql,
            app.redis.as_ref(),
            app.issue_im_recipient.as_deref(),
            &stale,
            STALL_NOTE
        )
        .await?
        .is_none()
    );

    let stopped = stalled(
        &app.mysql,
        app.redis.as_ref(),
        app.issue_im_recipient.as_deref(),
    )
    .await?;
    assert_eq!(
        stopped.iter().map(|row| row.id).collect::<Vec<_>>(),
        ids[3..5]
    );
    assert!(stopped.iter().all(|row| row.status == "cancel_requested"));
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn prepared_on(
    tx: &mut impl MysqlTransaction,
    mysql: &MysqlService,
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
    let result=tx.execute("UPDATE loop_item_executions SET executor_owner_user_id=?,team_id=?,execution_environment=?,execution_device_id=?,runtime_device_id=?,execution_payload=?,status=?,approval_status=CASE WHEN ?='pending_approval' THEN 'pending' ELSE approval_status END,execution_note=?,dispatch_device_id=0,next_dispatch_at='1970-01-01 00:00:00',version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status='queued' AND version=?",(owner,team,environment,device,row.runtime_device_id.as_str(),wegent_project_coordination::project_execution::dispatch::encode(payload)?,status,status,note,row.id,row.version)).await?;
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
        && let Some(notice) = projection::notify_on(tx, mysql, row, status, "").await?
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
        assert_eq!(
            recover(
                &app.mysql,
                app.redis.as_ref(),
                &app.attachment_http,
                &app.internal_chat,
                app.issue_im_recipient.as_deref(),
                &context,
                &[]
            )
            .await
            .unwrap(),
            (0, 0)
        );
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
        assert!(
            stalled(
                &app.mysql,
                app.redis.as_ref(),
                app.issue_im_recipient.as_deref()
            )
            .await
            .unwrap()
            .is_empty()
        );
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
        assert!(
            recover(
                &app.mysql,
                app.redis.as_ref(),
                &app.attachment_http,
                &app.internal_chat,
                app.issue_im_recipient.as_deref(),
                &context,
                &[17, 19]
            )
            .await
            .is_err()
        );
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
