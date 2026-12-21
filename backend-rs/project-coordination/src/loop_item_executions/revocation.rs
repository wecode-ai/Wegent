// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Revoke lost execution authority in the writer transaction. Runtime notifications
//! are deliberately returned to the caller and published only after commit.
use crate::project_execution::{COLUMNS, Execution, lock_execution_issues};
use crate::sql_support::{StatementArg, id_in_clause};
use brz_mysql::{MysqlResult, MysqlTransaction, MysqlTransactionService};
use chrono::Utc;
use futures_util::future::BoxFuture;

use super::{
    TransactionView,
    executions::{ExecutionRow, QueueExecution},
    runner_eligibility::{ChatAgentRow, RevocationChecks, check_execution},
};
use crate::{ProjectState, loop_tasks::loop_repository::EXECUTION_COLUMNS};

pub type CancellationPublication = BoxFuture<'static, MysqlResult<()>>;

#[async_trait::async_trait]
pub trait ExecutionCancellations: Send + Sync {
    async fn terminal_on(
        &self,
        tx: &mut MysqlTransactionService,
        row: &Execution,
        note: &str,
    ) -> MysqlResult<CancellationPublication>;

    async fn publish_runtime(&self, rows: &[Execution]);
}

#[derive(Default)]
#[must_use = "publish cancellation messages after committing the transaction"]
pub(crate) struct PendingCancellations {
    projections: Vec<CancellationPublication>,
    runtime: Vec<Execution>,
}

impl PendingCancellations {
    pub(crate) async fn publish(self, state: &ProjectState) -> MysqlResult<()> {
        let mut result = Ok(());
        for publication in self.projections {
            result = result.and(publication.await);
        }
        if !self.runtime.is_empty() {
            state
                .execution_cancellations
                .publish_runtime(&self.runtime)
                .await;
        }
        result
    }
}

/// Persisted by both permission changes and the background authority sweep.
/// A pending cancellation retains its cause while observations renew the lease.
pub const REVOCATION_NOTE_PREFIX: &str = "Collaboration authorization revoked: ";

const LIVE_STATUSES: &str =
    "('pending_approval', 'waiting_runtime', 'queued', 'claimed', 'running', 'cancel_requested')";

/// Group references block deletion before this point. Direct assignments can
/// use the binding ID, a legacy Team ID in agent_id, or the team_id column.
/// Keep agent/status and team/status probes separate and deduplicate only IDs.
pub(crate) fn deleted_agent_candidates(project: i64, agent: &str, team: Option<i64>) -> String {
    let id = wegent_backend_persistence::sql_support::quote_sql_literal(agent);
    let active = format!("status IN {LIVE_STATUSES} AND cloud_project_id='{project}'");
    match team.filter(|id| *id > 0) {
        Some(team) => format!(
            "SELECT id FROM loop_item_executions WHERE agent_id IN ({id},'{team}') AND {active}
            UNION DISTINCT SELECT id FROM loop_item_executions WHERE team_id={team} AND {active}"
        ),
        None => format!("SELECT id FROM loop_item_executions WHERE agent_id={id} AND {active}"),
    }
}

pub(crate) async fn revoke_deleted_agent_work(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    project: i64,
    caller: i32,
    agent: &str,
    team: Option<i64>,
) -> MysqlResult<PendingCancellations> {
    let ids = deleted_agent_candidates(project, agent, team);
    let sql = format!(
        "SELECT {EXECUTION_COLUMNS} FROM ({ids}) candidates
        STRAIGHT_JOIN loop_item_executions ON loop_item_executions.id=candidates.id"
    );
    revoke_candidates(tx, state, caller, None, sql).await
}

pub(crate) async fn revoke_unauthorized_project_work(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    project_id: i64,
    caller_id: i32,
    retained_agent: Option<&ChatAgentRow>,
    assigner_user_id: Option<i32>,
) -> MysqlResult<PendingCancellations> {
    let actor_filter = assigner_user_id
        .map(|uid| format!(" AND loop_item_executions.assigner_user_id = {uid}"))
        .unwrap_or_default();
    let sql = format!(
        "SELECT {EXECUTION_COLUMNS} FROM loop_item_executions \
         WHERE loop_item_executions.cloud_project_id = '{project_id}' \
         AND loop_item_executions.status IN {LIVE_STATUSES}{actor_filter}"
    );
    revoke_candidates(tx, state, caller_id, retained_agent, sql).await
}

async fn revoke_candidates(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    caller_id: i32,
    retained_agent: Option<&ChatAgentRow>,
    sql: String,
) -> MysqlResult<PendingCancellations> {
    // Already revoked executions are retried by the background sweep. Rechecking
    // and republishing them would duplicate both authority reads and stop RPCs.
    let sql = format!("{sql} AND (loop_item_executions.status <> 'cancel_requested'
        OR CAST(COALESCE(loop_item_executions.execution_note, '') AS BINARY) NOT LIKE CAST('{REVOCATION_NOTE_PREFIX}%' AS BINARY))");
    let rows: Vec<ExecutionRow> = tx.fetch_all(sql, ()).await?;
    let denied = denied_executions(
        TransactionView::new(tx, &state.mysql),
        state.redis.as_ref(),
        rows,
        caller_id,
        retained_agent,
    )
    .await?;
    let mut pending = PendingCancellations::default();
    for current in cancel_denied(tx, denied).await? {
        if current.status == "cancelled" {
            pending.projections.push(
                state
                    .execution_cancellations
                    .terminal_on(tx, &current, &current.execution_note)
                    .await?,
            );
        } else if current.status == "cancel_requested" {
            pending.runtime.push(current);
        }
    }
    Ok(pending)
}

async fn denied_executions(
    mysql: TransactionView<'_>,
    redis: Option<&brz_redis::RedisService>,
    rows: Vec<ExecutionRow>,
    caller_id: i32,
    retained_agent: Option<&ChatAgentRow>,
) -> MysqlResult<Vec<(Execution, String)>> {
    let mut checks = RevocationChecks {
        agent: retained_agent,
        ..Default::default()
    };
    let mut denied = Vec::new();
    for row in rows {
        let execution = QueueExecution::from_row(&row);
        let denial = check_execution(
            &mysql,
            redis,
            &execution,
            None,
            Some(caller_id),
            Some(&mut checks),
            false,
        )
        .await?;
        if let Some(reason) = denial {
            denied.push((
                Execution::from(row),
                format!("{REVOCATION_NOTE_PREFIX}{reason}"),
            ));
        }
    }
    Ok(denied)
}

async fn cancel_denied(
    tx: &mut impl MysqlTransaction,
    denied: Vec<(Execution, String)>,
) -> MysqlResult<Vec<Execution>> {
    lock_execution_issues(tx, denied.iter().map(|(row, _)| row.loop_item_id.as_str())).await?;
    let now = Utc::now().naive_utc();
    let mut changed = Vec::with_capacity(denied.len());
    for (row, note) in denied {
        if !row.request_cancellation(tx, &note, now).await? {
            // A heartbeat or Start acknowledgement may have won. Retry only
            // against the current locked version of this same execution.
            let Some(winner): Option<ExecutionRow> =
                tx.fetch_optional(winner_statement(row.id), ()).await?
            else {
                continue;
            };
            if !Execution::from(winner)
                .request_cancellation(tx, &note, now)
                .await?
            {
                continue;
            }
        }
        changed.push(row.id);
    }
    // Successful writes already hold the rows. Read back routing and
    // cancellation state in bounded batches before dispatching any effects.
    let mut refreshed = Vec::with_capacity(changed.len());
    for ids in changed.chunks(256) {
        let (sql, args) = refresh_statement(ids);
        let rows: Vec<Execution> = tx.fetch_all(sql, args).await?;
        refreshed.extend(rows);
    }
    Ok(refreshed)
}

fn winner_statement(id: i64) -> String {
    format!("{} FOR UPDATE", ExecutionRow::get_statement(id))
}

fn refresh_statement(ids: &[i64]) -> (String, Vec<StatementArg>) {
    let (predicate, args) = id_in_clause("id", ids);
    (
        format!("SELECT {COLUMNS} FROM loop_item_executions WHERE {predicate} ORDER BY id"),
        args,
    )
}

/// One revoked assigner or missing Issue must not cancel another authorized attempt.
#[cfg(feature = "test-support")]
pub async fn verify_revocation_scope(mysql: &brz_mysql::MysqlService) -> MysqlResult<()> {
    mysql.with_transaction(async |tx| {
        let first = tx.execute(
            "INSERT INTO loop_item_executions
             (loop_item_id,cloud_project_id,assigner_user_id,status,execution_environment,execution_payload,error_message)
             VALUES ('root','1001',7,'running','wegent',JSON_OBJECT(),''),
                    ('root','1001',8,'running','wegent',JSON_OBJECT(),''),
                    ('missing-issue','1001',7,'running','wegent',JSON_OBJECT(),'')",
            (),
        ).await?.last_insert_id;
        let rows = tx.fetch_all(
            format!("SELECT {EXECUTION_COLUMNS} FROM loop_item_executions WHERE id >= {first} ORDER BY id LIMIT 3"),
            (),
        ).await?;
        assert_eq!(rows.len(), 3);
        let denied = denied_executions(TransactionView::new(tx, mysql), None, rows, 7, None).await?;
        let cancelled = cancel_denied(tx, denied).await?;
        let identities: Vec<_> = cancelled.iter().map(|row| {
            assert_eq!(row.status, "cancel_requested");
            (row.assigner_user_id, row.loop_item_id.as_str())
        }).collect();
        assert_eq!(identities, [(8, "root"), (7, "missing-issue")]);
        Ok(())
    }).await
}

/// Exercise the real cancellation write after a competing observation wins.
#[cfg(feature = "test-support")]
pub async fn verify_revocation_request(
    mysql: &brz_mysql::MysqlService,
    id: i64,
    user_cancelled: bool,
) -> MysqlResult<()> {
    let before: ExecutionRow = mysql.fetch_one(ExecutionRow::get_statement(id), ()).await?;
    let status = if user_cancelled {
        "cancel_requested"
    } else {
        "running"
    };
    mysql
        .execute(
            "UPDATE loop_item_executions SET status=?,version=version+1 WHERE id=?",
            (status, id),
        )
        .await?;
    mysql
        .with_transaction(async |tx| {
            let note = format!("{REVOCATION_NOTE_PREFIX}issue_or_resource_unavailable");
            let pending = cancel_denied(tx, vec![(before.into(), note.clone())])
                .await?
                .pop()
                .expect("pending cancellation");
            assert!(
                !pending.terminal(),
                "a cancellation request cannot release capacity"
            );
            assert_eq!(pending.status, "cancel_requested");
            assert_eq!(pending.execution_note, note);
            Ok(())
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cancellation_races_lock_only_the_winning_row() {
        assert!(winner_statement(7).ends_with("id = 7 FOR UPDATE"));
        let (statement, args) = refresh_statement(&[7, 9]);
        assert!(statement.ends_with("WHERE id IN (?, ?) ORDER BY id"));
        assert_eq!(args.len(), 2);
    }
}
