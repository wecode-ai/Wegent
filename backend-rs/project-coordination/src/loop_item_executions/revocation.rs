// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Revoke lost execution authority in the writer transaction. Runtime notifications
//! are deliberately returned to the caller and published only after commit.
use crate::project_execution::{Execution, unset};
use brz_mysql::{MysqlResult, MysqlTransaction, MysqlTransactionService};
use chrono::Utc;
use futures_util::future::BoxFuture;
use wegent_backend_persistence::sql_support::StatementArg::{DateTime, Int, Str};
use wegent_python_compat::py_str_set_order::PyStrSetOrder;

use super::{
    TransactionView,
    executions::{ExecutionRow, QueueExecution},
    runner_eligibility::{ChatAgentRow, execution_denial},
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

const LIVE_STATUSES: &str =
    "('pending_approval', 'waiting_runtime', 'queued', 'claimed', 'running')";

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
    let rows: Vec<ExecutionRow> = tx.fetch_all(sql, ()).await?;
    let mut pending = PendingCancellations::default();
    for row in rows {
        let execution = QueueExecution::from_row(&row);
        let denial = execution_denial(
            &TransactionView::new(tx, &state.mysql),
            state.redis.as_ref(),
            &execution,
            None,
            Some(caller_id),
            retained_agent,
        )
        .await?;
        if let Some(reason) = denial {
            let note = format!("Collaboration authorization revoked: {reason}");
            let row = Execution::from(row);
            let Some((current, terminal)) = cancel_denied(tx, row, &note).await? else {
                continue;
            };
            if terminal {
                pending.projections.push(
                    state
                        .execution_cancellations
                        .terminal_on(tx, &current, &note)
                        .await?,
                );
            } else if current.status == "cancel_requested" {
                pending.runtime.push(current);
            }
        }
    }
    Ok(pending)
}

// A revoked assignment may not release runtime capacity once Start was delivered.
fn before_start(status: &str, requested: Option<chrono::NaiveDateTime>) -> bool {
    matches!(status, "pending_approval" | "waiting_runtime" | "queued")
        || (status == "claimed" && unset(requested))
}

async fn cancel_denied(
    tx: &mut impl MysqlTransaction,
    row: Execution,
    note: &str,
) -> MysqlResult<Option<(Execution, bool)>> {
    let now = Utc::now().naive_utc();
    let note = Str(note.chars().take(500).collect());
    let terminal = before_start(&row.status, row.start_requested_at);
    let update = if terminal {
        tx.execute("UPDATE loop_item_executions SET status=?, completed_at=?, lease_expires_at=?, \
            observed_state=?, sync_state=?, observed_at=?, termination_reason=?, error_message=?, \
            execution_note=?, version=(loop_item_executions.version + ?), updated_at=now() \
            WHERE loop_item_executions.id = ? AND loop_item_executions.status = ? AND loop_item_executions.version = ?",
            vec![Str("cancelled".into()),DateTime(now),DateTime(chrono::DateTime::UNIX_EPOCH.naive_utc()),
                Str("cancelled".into()),Str("in_sync".into()),DateTime(now),Str("cancelled_before_start".into()),
                Str(String::new()),note,Int(1),Int(row.id),Str(row.status),Int(row.version)]).await?
    } else {
        let statuses = PyStrSetOrder::from_values(["claimed", "running"]).order();
        tx.execute("UPDATE loop_item_executions SET status=?, sync_state=?, cancel_requested_at=?, \
            execution_note=?, version=(loop_item_executions.version + ?), updated_at=now() \
            WHERE loop_item_executions.id = ? AND loop_item_executions.status IN (?, ?) AND loop_item_executions.version = ?",
            vec![Str("cancel_requested".into()),Str("pending".into()),DateTime(now),note,Int(1),Int(row.id),
                Str(statuses[0].clone()),Str(statuses[1].clone()),Int(row.version)]).await?
    };
    let Some(query) = refresh_statement(row.id, terminal, update.rows_affected == 1) else {
        return Ok(None);
    };
    let current: ExecutionRow = tx.fetch_one(query, ()).await?;
    Ok(Some((
        current.into(),
        terminal && update.rows_affected == 1,
    )))
}

fn refresh_statement(id: i64, terminal: bool, changed: bool) -> Option<String> {
    // Only a lost terminal CAS needs a locking read of the winner under REPEATABLE READ.
    if !changed && !terminal {
        return None;
    }
    let mut statement = ExecutionRow::get_statement(id);
    if !changed {
        statement.push_str(" FOR UPDATE");
    }
    Some(statement)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_terminal_races_lock_the_winning_row() {
        for terminal in [true, false] {
            assert_eq!(
                refresh_statement(7, terminal, true),
                Some(ExecutionRow::get_statement(7))
            );
        }
        assert!(refresh_statement(7, false, false).is_none());
        assert!(
            refresh_statement(7, true, false)
                .unwrap()
                .ends_with("id = 7 FOR UPDATE")
        );
    }

    #[test]
    fn delivery_controls_when_claimed_work_can_be_terminalized() {
        let started = Some(Utc::now().naive_utc());
        assert!(before_start("queued", None));
        assert!(before_start("claimed", None));
        assert!(before_start(
            "claimed",
            Some(chrono::DateTime::UNIX_EPOCH.naive_utc())
        ));
        assert!(!before_start("claimed", started));
        assert!(!before_start("running", None));
    }
}
