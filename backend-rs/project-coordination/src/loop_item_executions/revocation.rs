// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Revoke lost execution authority in the writer transaction. Runtime notifications
//! are deliberately returned to the caller and published only after commit.
mod authority_batch;
use super::runner_eligibility::{IssueSource, RevocationChecks, check_execution};
use crate::project_execution::{Execution, cancel_locked_executions, unset};
pub(super) use authority_batch::{
    AuthorityBatch, DeviceChecks, SweepAgents, SweepGrants, SweepRoles, SweepRows,
};
use brz_mysql::{MysqlResult, MysqlService, MysqlTransaction, MysqlTransactionService};
use chrono::Utc;
use futures_util::future::BoxFuture;
use wegent_backend_persistence::sql_support::StatementArg::{DateTime, Int, Str};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_python_compat::py_str_set_order::PyStrSetOrder;

use super::{
    TransactionView,
    executions::{ExecutionRow, QueueExecution},
    runner_eligibility::ChatAgentRow,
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
pub struct PendingCancellations {
    projections: Vec<CancellationPublication>,
    runtime: Vec<Execution>,
}

impl PendingCancellations {
    pub async fn publish(self, state: &ProjectState) -> MysqlResult<()> {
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

const ACTIVE: &str = "loop_item_executions.status IN ('pending_approval', 'waiting_runtime', 'queued', 'claimed', 'running')";
const PROJECTS: &str = "SELECT DISTINCT loop_item_executions.cloud_project_id AS loop_item_executions_cloud_project_id \nFROM loop_item_executions";

fn scan_statement(predicate: &str) -> String {
    let columns = super::queue_targets::execution_columns();
    format!("SELECT {columns} \nFROM loop_item_executions \nWHERE {predicate}")
}

fn execution_selection(predicate: &str) -> String {
    format!("SELECT {EXECUTION_COLUMNS} \nFROM loop_item_executions \nWHERE {predicate}")
}

fn project_filter(project: &str, actor: Option<i32>) -> String {
    let project = quote_sql_literal(project);
    let actor = actor
        .map(|uid| format!(" AND loop_item_executions.assigner_user_id = {uid}"))
        .unwrap_or_default();
    format!("loop_item_executions.cloud_project_id = {project} AND {ACTIVE}{actor}")
}

#[async_trait::async_trait]
pub trait SweepAuthority: ExecutionCancellations {
    async fn binding_current(&self, execution: &Execution) -> MysqlResult<bool>;
    async fn team_ready(
        &self,
        team: &wegent_resource_store::kind_rows::KindRow,
        user_id: i32,
    ) -> MysqlResult<bool>;
}

/// Read pending intents and revoke unauthorized work in one transaction.
/// Return the identities that need a post-commit refresh. The caller performs
/// that read in the same session as the next recovery checks.
pub async fn sweep_revoked_work(
    pool: &MysqlService,
    redis: Option<&brz_redis::RedisService>,
    authority: &dyn SweepAuthority,
) -> MysqlResult<Vec<i64>> {
    sweep_on(pool, redis, authority).await
}

async fn sweep_on(
    pool: &MysqlService,
    redis: Option<&brz_redis::RedisService>,
    authority: &dyn SweepAuthority,
) -> MysqlResult<Vec<i64>> {
    let (mut ids, pending) = pool
        .with_transaction(async |tx| {
            let ids: Vec<i64> = tx.fetch_all(due_cancellations(), ()).await?;
            let mut pending = PendingCancellations::default();
            let projects: Vec<(String,)> = tx
                .fetch_all(format!("{PROJECTS} \nWHERE {ACTIVE}"), ())
                .await?;
            for (project,) in projects {
                let rows: Vec<ExecutionRow> = tx
                    .fetch_all(scan_statement(&project_filter(&project, None)), ())
                    .await?;
                let mut roles = SweepRoles::default();
                let mut issues = SweepRows::default();
                let mut agents = SweepAgents::default();
                for row in rows {
                    let execution = QueueExecution::from_row(&row);
                    let row = Execution::from(row);
                    let denial = if !authority.binding_current(&row).await? {
                        Some("project_coordination_revoked")
                    } else {
                        let mysql = TransactionView::new(tx, pool);
                        let role = match execution.cloud_project_id.parse::<i64>() {
                            Ok(id) => roles.lookup(&mysql, id, execution.assigner_user_id).await?,
                            Err(_) => None,
                        };
                        check_execution(
                            &mysql,
                            redis,
                            &execution,
                            IssueSource::Sweep(authority, &mut issues, &mut agents, role),
                            None,
                            None,
                            false,
                        )
                        .await?
                    };
                    if let Some(reason) = denial {
                        pending.revoke(tx, authority, row, reason).await?;
                    }
                }
            }
            Ok((ids, pending))
        })
        .await?;
    for publication in pending.projections {
        publication.await?;
    }
    // Leave extra revocations due in the indexed queue for the next sweep.
    // Eight retries plus four new requests fit in two waves of six RPCs.
    ids.extend(pending.runtime.into_iter().take(4).map(|row| row.id));
    Ok(ids)
}

// Each branch is a bounded range on the existing dispatch index. Include
// the legacy empty environment and keep busy environments from starving others.
fn due_cancellations() -> String {
    ["local", "cloud", "wegent", ""]
        .map(|environment| {
            format!(
                "(SELECT id FROM loop_item_executions
          WHERE status='cancel_requested' AND execution_environment='{environment}'
            AND next_dispatch_at<=UTC_TIMESTAMP(6)
          ORDER BY next_dispatch_at,id LIMIT 2)"
            )
        })
        .join(" UNION ALL ")
}

/// Reserve retries before sending. Dispatch and cancellation are mutually
/// exclusive states, so both can use the same durable delivery deadline.
/// Runtime activity must not reset the backoff or release capacity.
pub async fn refresh_cancellations(
    tx: &mut impl MysqlTransaction,
    ids: &[i64],
) -> MysqlResult<Vec<Execution>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    // Preserve the post-commit integrity check before taking any locks.
    // A terminal row is expected during a race, a missing execution is not.
    let (predicate, args) = id_in_clause("id", ids);
    let (found,): (i64,) = tx
        .fetch_one(
            format!("SELECT COUNT(*) FROM loop_item_executions WHERE {predicate}"),
            args,
        )
        .await?;
    if found != ids.len() as i64 {
        return Err(brz_mysql::MysqlError::InvalidQuery {
            reason: "Missing execution during cancellation recovery".into(),
        });
    }
    // Lock in ID order even when the optimizer sorts the result after the join.
    let mut ids = ids.to_vec();
    ids.sort_unstable();
    let rows: Vec<Execution> = tx
        .fetch_all(
            format!(
                "SELECT {COLUMNS} FROM {ID_BATCH} STRAIGHT_JOIN loop_item_executions ON id=targets.target_id
         WHERE status='cancel_requested'
           AND next_dispatch_at<=UTC_TIMESTAMP(6) ORDER BY id FOR UPDATE OF loop_item_executions"
            ),
            (brz_mysql::Json(ids),),
        )
        .await?;
    if rows.is_empty() {
        return Ok(rows);
    }
    let reserved = rows.iter().map(|row| row.id).collect::<Vec<_>>();
    tx.execute(
        format!(
            "UPDATE {ID_BATCH} STRAIGHT_JOIN loop_item_executions ON id=targets.target_id
         SET next_dispatch_at=TIMESTAMPADD(SECOND, CASE
           WHEN cancel_requested_at >= UTC_TIMESTAMP() - INTERVAL 1 MINUTE THEN 15
           WHEN cancel_requested_at >= UTC_TIMESTAMP() - INTERVAL 5 MINUTE THEN 60
           WHEN cancel_requested_at >= UTC_TIMESTAMP() - INTERVAL 1 HOUR THEN 300
           ELSE 3600 END, UTC_TIMESTAMP(6))
         WHERE status='cancel_requested'"
        ),
        (brz_mysql::Json(reserved),),
    )
    .await?;
    Ok(rows)
}

impl PendingCancellations {
    async fn revoke(
        &mut self,
        tx: &mut MysqlTransactionService,
        cancellations: &dyn ExecutionCancellations,
        row: Execution,
        reason: &str,
    ) -> MysqlResult<()> {
        let note = format!("Collaboration authorization revoked: {reason}");
        if let Some((current, terminal)) = cancel_one(tx, row, &note).await? {
            if terminal {
                self.projections
                    .push(cancellations.terminal_on(tx, &current, &note).await?);
            } else if current.status == "cancel_requested" {
                self.runtime.push(current);
            }
        }
        Ok(())
    }
}

/// Revalidate every affected project inside the Workspace mutation transaction.
/// A member grant affects work assigned by that member; removing an Agent can
/// affect work assigned by any member. Publish only after the grant commits.
pub async fn revoke_workspace_work(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    projects: Vec<String>,
    caller_id: i32,
    member: Option<i32>,
) -> MysqlResult<PendingCancellations> {
    let mut batch = PendingCancellations::default();
    for id in projects {
        let project = id
            .parse::<i64>()
            .map_err(|_| brz_mysql::MysqlError::Decode {
                column: "loop_items_id".into(),
                expected: "project id",
            })?;
        let pending =
            revoke_unauthorized_project_work(tx, state, project, caller_id, None, member).await?;
        batch.projections.extend(pending.projections);
        batch.runtime.extend(pending.runtime);
    }
    Ok(batch)
}

/// A project belongs to this workspace only if it has exactly one approved parent.
pub fn workspace_project_ids(workspace: i64) -> String {
    format!(
        "SELECT p.id FROM resource_members link
 JOIN loop_items p ON p.id=CAST(link.resource_id AS CHAR CHARACTER SET ascii) AND p.resource_type='project'
 WHERE link.resource_type='CloudProject' AND link.entity_type='workspace'
 AND link.entity_id='{workspace}' AND link.status='approved' AND NOT EXISTS (
 SELECT 1 FROM resource_members other WHERE other.resource_type='CloudProject'
 AND other.resource_id=link.resource_id AND other.entity_type='workspace'
 AND other.status='approved' AND other.entity_id<>link.entity_id)"
    )
}

/// Runtime routing supersedes the requested device. The disjoint probes use
/// their respective owner/device indexes even when the workspace is large.
fn device_candidates(workspace: i64, owner: i32, aliases: &[String]) -> Option<String> {
    if aliases.is_empty() {
        return None;
    }
    let ids = aliases
        .iter()
        .map(|s| quote_sql_literal(s))
        .collect::<Vec<_>>()
        .join(",");
    let projects = workspace_project_ids(workspace);
    let active =
        format!("{ACTIVE} AND executor_owner_user_id={owner} AND execution_environment<>'wegent'");
    Some(format!("SELECT {EXECUTION_COLUMNS} FROM (
        SELECT id AS target_id FROM loop_item_executions WHERE {active} AND runtime_device_id IN ({ids})
        UNION ALL
        SELECT id AS target_id FROM loop_item_executions WHERE {active} AND runtime_device_id='' AND execution_device_id IN ({ids})
    ) targets STRAIGHT_JOIN loop_item_executions ON loop_item_executions.id=targets.target_id
    WHERE loop_item_executions.cloud_project_id IN ({projects})"))
}

pub async fn recheck_workspace_device(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    workspace: i64,
    caller: i32,
    owner: i32,
    aliases: &[String],
) -> MysqlResult<PendingCancellations> {
    let Some(sql) = device_candidates(workspace, owner, aliases) else {
        return Ok(PendingCancellations::default());
    };
    revoke_candidates(tx, state, caller, None, sql).await
}

/// A departing user can be the actor or the owner of another actor’s runner.
pub async fn recheck_removed_member(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    workspace: i64,
    caller: i32,
    user: i32,
) -> MysqlResult<PendingCancellations> {
    let sql = removed_member_candidates(workspace, user);
    revoke_candidates(tx, state, caller, None, sql).await
}

fn removed_member_candidates(workspace: i64, user: i32) -> String {
    let projects = workspace_project_ids(workspace);
    execution_selection(&format!(
        "{ACTIVE} AND (loop_item_executions.assigner_user_id={user} OR loop_item_executions.executor_owner_user_id={user}) AND loop_item_executions.cloud_project_id IN ({projects})"
    ))
}

pub async fn recheck_workspace_scope(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    workspace: i64,
    caller: i32,
    member: Option<i32>,
) -> MysqlResult<PendingCancellations> {
    let projects = workspace_project_ids(workspace);
    let actor = member
        .map(|id| format!(" AND loop_item_executions.assigner_user_id={id}"))
        .unwrap_or_default();
    let sql = execution_selection(&format!(
        "{ACTIVE}{actor} AND loop_item_executions.cloud_project_id IN ({projects})"
    ));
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
    let sql = project_candidates(project_id, assigner_user_id);
    revoke_candidates(tx, state, caller_id, retained_agent, sql).await
}

/// The project UPDATE already established the row exists and holds its write lock.
pub(crate) async fn recheck_updated_project(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    project_id: i64,
    caller_id: i32,
) -> MysqlResult<PendingCancellations> {
    let sql = project_candidates(project_id, None);
    revoke_candidates(tx, state, caller_id, None, sql).await
}

fn project_candidates(project_id: i64, assigner_user_id: Option<i32>) -> String {
    let predicate = project_filter(&project_id.to_string(), assigner_user_id);
    execution_selection(&predicate)
}

async fn revoke_candidates(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    caller_id: i32,
    retained_agent: Option<&ChatAgentRow>,
    sql: String,
) -> MysqlResult<PendingCancellations> {
    let denied = denied_pages(
        tx,
        &state.mysql,
        state.redis.as_ref(),
        caller_id,
        retained_agent,
        sql,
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

async fn denied_pages(
    tx: &mut MysqlTransactionService,
    pool: &MysqlService,
    redis: Option<&brz_redis::RedisService>,
    caller_id: i32,
    retained_agent: Option<&ChatAgentRow>,
    sql: String,
) -> MysqlResult<Vec<(Execution, String)>> {
    // Already revoked executions are retried by the background sweep. Rechecking
    // and republishing them would duplicate both authority reads and stop RPCs.
    let sql = format!("{sql} AND (loop_item_executions.status <> 'cancel_requested'
        OR CAST(COALESCE(loop_item_executions.execution_note, '') AS BINARY) NOT LIKE CAST('{REVOCATION_NOTE_PREFIX}%' AS BINARY))");
    let mut denied = Vec::new();
    let mut after = None;
    loop {
        let cursor = after
            .map(|id: i64| format!(" AND loop_item_executions.id>{id}"))
            .unwrap_or_default();
        let rows: Vec<ExecutionRow> = tx
            .fetch_all(
                format!("{sql}{cursor} ORDER BY loop_item_executions.id LIMIT 128"),
                (),
            )
            .await?;
        if rows.is_empty() {
            break;
        }
        after = rows.last().map(ExecutionRow::id);
        let last_page = rows.len() < 128;
        denied.extend(
            denied_executions(
                TransactionView::new(tx, pool),
                redis,
                rows,
                caller_id,
                retained_agent,
            )
            .await?,
        );
        if last_page {
            break;
        }
    }
    Ok(denied)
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
    let batch: Vec<_> = rows
        .into_iter()
        .map(|row| (QueueExecution::from_row(&row), row))
        .collect();
    let authority = AuthorityBatch::load(&mysql, &batch, retained_agent).await?;
    for (execution, row) in batch {
        let denial = check_execution(
            &mysql,
            redis,
            &execution,
            IssueSource::Revocation(&authority),
            Some(caller_id),
            Some(&mut checks),
            false,
        )
        .await?;
        if let Some(reason) = denial {
            // The cancellation CAS needs only state and routing keys. Never retain
            // task prompts or errors while scanning later candidate pages.
            let mut current = Execution::from(row);
            current.execution_payload = String::new();
            current.error_message = String::new();
            denied.push((current, format!("{REVOCATION_NOTE_PREFIX}{reason}")));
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
    for batch in denied.chunks(256) {
        let [(row, note)] = batch else {
            cancel_batch(tx, batch, now, &mut changed).await?;
            continue;
        };
        if !row.request_cancellation(tx, note, now).await? {
            // A heartbeat or Start acknowledgement may have won. Retry only
            // against the current locked version of this same execution.
            let Some(winner): Option<ExecutionRow> =
                tx.fetch_optional(winner_statement(row.id), ()).await?
            else {
                continue;
            };
            if !Execution::from(winner)
                .request_cancellation(tx, note, now)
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

// Lock winners in key order under the Issue locks. A claimed execution may
// have started or finished since the authority check. Group only current,
// cancellable rows by cause before applying the versioned transitions.
async fn cancel_batch(
    tx: &mut impl MysqlTransaction,
    batch: &[(Execution, String)],
    now: chrono::NaiveDateTime,
    changed: &mut Vec<i64>,
) -> MysqlResult<()> {
    use std::collections::BTreeMap;
    let targets: BTreeMap<_, _> = batch
        .iter()
        .map(|(row, note)| (row.id, (row, note)))
        .collect();
    let ids = targets.keys().copied().collect::<Vec<_>>();
    let (predicate, args) = id_in_clause("id", &ids);
    let locked: Vec<(i64, i64, String)> = tx.fetch_all(
        format!("SELECT id, COALESCE(version,0), COALESCE(status,'') FROM loop_item_executions WHERE {predicate} ORDER BY id FOR UPDATE"), args,
    ).await?;
    // Compare the same key, version and state as the cancellation CAS.
    // Only a competing observation requires a fresh execution before writing.
    let mut changed_ids = Vec::new();
    let mut winners = BTreeMap::new();
    for (id, version, status) in locked {
        let row = targets[&id].0;
        if row.version == version && row.status == status {
            winners.insert(id, row);
        } else {
            changed_ids.push(id);
        }
    }
    let refreshed: Vec<Execution>;
    if !changed_ids.is_empty() {
        let (sql, args) = refresh_statement(&changed_ids);
        refreshed = tx.fetch_all(format!("{sql} FOR UPDATE"), args).await?;
        winners.extend(refreshed.iter().map(|row| (row.id, row)));
    }
    let mut groups = BTreeMap::<&str, Vec<_>>::new();
    for winner in winners.into_values() {
        let (original, note) = targets[&winner.id];
        if winner.loop_item_id != original.loop_item_id
            || winner.cloud_project_id != original.cloud_project_id
            || !winner.can_revoke()
        {
            continue;
        }
        groups.entry(note).or_default().push(winner);
        changed.push(winner.id);
    }
    for (note, group) in groups {
        cancel_locked_executions(tx, group.into_iter(), note, now).await?;
    }
    Ok(())
}

async fn cancel_one(
    tx: &mut impl MysqlTransaction,
    row: Execution,
    note: &str,
) -> MysqlResult<Option<(Execution, bool)>> {
    update_cancellation(tx, row, note, None).await
}

pub async fn cancel_archived(
    tx: &mut MysqlTransactionService,
    row: Execution,
    note: &str,
) -> MysqlResult<Option<(Execution, bool)>> {
    let times = if before_start(&row.status, row.start_requested_at) {
        let observed = Utc::now().naive_utc();
        let completed = Utc::now().naive_utc();
        (completed, observed)
    } else {
        let requested = Utc::now().naive_utc();
        (requested, requested)
    };
    if matches!(row.status.as_str(), "cancel_requested" | "waiting_device") {
        return Ok(Some((row, false)));
    }
    update_cancellation(tx, row, note, Some(times)).await
}

async fn update_cancellation(
    tx: &mut impl MysqlTransaction,
    row: Execution,
    note: &str,
    clock: Option<(chrono::NaiveDateTime, chrono::NaiveDateTime)>,
) -> MysqlResult<Option<(Execution, bool)>> {
    let (now, observed) = clock.unwrap_or_else(|| {
        let now = Utc::now().naive_utc();
        (now, now)
    });
    let note = Str(note.chars().take(500).collect());
    let terminal = before_start(&row.status, row.start_requested_at);
    let update = if terminal {
        tx.execute("UPDATE loop_item_executions SET status=?, completed_at=?, lease_expires_at=?, \
            observed_state=?, sync_state=?, observed_at=?, termination_reason=?, error_message=?, \
            execution_note=?, version=(loop_item_executions.version + ?), updated_at=now() \
            WHERE loop_item_executions.id = ? AND loop_item_executions.status = ? AND loop_item_executions.version = ?",
            vec![Str("cancelled".into()),DateTime(now),DateTime(chrono::DateTime::UNIX_EPOCH.naive_utc()),
                Str("cancelled".into()),Str("in_sync".into()),DateTime(observed),Str("cancelled_before_start".into()),
                Str(String::new()),note,Int(1),Int(row.id),Str(row.status),Int(row.version)]).await?
    } else {
        let statuses = PyStrSetOrder::from_values(["claimed", "running"]).order();
        tx.execute("UPDATE loop_item_executions SET status=?, sync_state=?, cancel_requested_at=?, next_dispatch_at=UTC_TIMESTAMP(6), \
            execution_note=?, version=(loop_item_executions.version + ?), updated_at=now() \
            WHERE loop_item_executions.id = ? AND loop_item_executions.status IN (?, ?) AND loop_item_executions.version = ?",
            vec![Str("cancel_requested".into()),Str("pending".into()),DateTime(now),note,Int(1),Int(row.id),
                Str(statuses[0].clone()),Str(statuses[1].clone()),Int(row.version)]).await?
    };
    let Some(query) = refresh_one(row.id, terminal, update.rows_affected == 1) else {
        return Ok(None);
    };
    let current: ExecutionRow = tx.fetch_one(query, ()).await?;
    Ok(Some((
        current.into(),
        terminal && update.rows_affected == 1,
    )))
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
        verify_removed_device_batches(tx, mysql).await
    }).await
}

#[cfg(feature = "test-support")]
async fn verify_removed_device_batches(
    tx: &mut MysqlTransactionService,
    mysql: &MysqlService,
) -> MysqlResult<()> {
    tx.execute("INSERT INTO users (id,user_name,password_hash,role,auth_source,preferences,is_active) VALUES (18,'qa-runner','fixture','user','local','{}',true)", ()).await?;
    tx.execute(
        "INSERT INTO kinds (id,user_id,name,kind,namespace,json,is_active)
        VALUES (2002,18,'departed-runner','Device','default',JSON_OBJECT(),true)",
        (),
    )
    .await?;
    tx.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,role,status,requested_at,created_at,updated_at)
        VALUES ('Device',2002,'workspace','2001','Developer','rejected',NOW(),NOW(),NOW()),
               ('Device',2002,'project','1001','Developer','approved',NOW(),NOW(),NOW())", ()).await?;
    let mut single = 0;
    for count in [1, 12, 128, 129] {
        let entries = vec![
            "('root','1001',7,18,'running','local','departed-runner',JSON_OBJECT(),'')";
            count
        ]
        .join(",");
        tx.execute(format!(
            "INSERT INTO loop_item_executions
            (loop_item_id,cloud_project_id,assigner_user_id,executor_owner_user_id,status,execution_environment,runtime_device_id,execution_payload,error_message)
            VALUES {entries}"
        ), ()).await?;
        let (reads, writes) = statement_counts(tx).await?;
        let targets = denied_pages(
            tx,
            mysql,
            None,
            7,
            None,
            removed_member_candidates(2001, 18),
        )
        .await?;
        let changed = cancel_denied(tx, targets).await?;
        let (after_reads, after_writes) = statement_counts(tx).await?;
        let reads = after_reads - reads;
        assert_eq!(changed.len(), count);
        assert!(changed.iter().all(|row| row.status == "cancel_requested"
            && row.assigner_user_id == 7
            && row.executor_owner_user_id == 18
            && row.execution_note.ends_with("device_authorization_revoked")));
        assert_eq!(
            after_writes - writes,
            1,
            "same transition and reason, {count} revocations"
        );
        if count == 1 {
            single = reads;
        }
        // One additional lock query per multi-row batch, plus a page boundary probe.
        assert!(
            reads <= single * count.div_ceil(128) as u64 + 2,
            "{reads} reads for {count} revocations"
        );
        eprintln!("revoked device: {count} executions, {reads} selects, 1 update");
    }
    Ok(())
}

#[cfg(feature = "test-support")]
async fn statement_counts(tx: &mut impl MysqlTransaction) -> MysqlResult<(u64, u64)> {
    let rows: Vec<(String, String)> = tx.fetch_all(
        "SHOW SESSION STATUS WHERE Variable_name IN ('Com_select','Com_update','Com_update_multi')", ()
    ).await?;
    let (mut reads, mut writes) = (0, 0);
    for (name, value) in rows {
        let count = value.parse::<u64>().expect("numeric session counter");
        if name == "Com_select" {
            reads = count;
        } else {
            writes += count;
        }
    }
    Ok((reads, writes))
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
    #[test]
    fn sweep_projects_and_pending_intents_use_full_entities() {
        let sql = scan_statement(&project_filter("alpha'\\test", None));
        assert_eq!(sql.matches(" AS loop_item_executions_").count(), 46);
        assert!(sql.contains(
            "loop_item_executions.next_dispatch_at AS loop_item_executions_next_dispatch_at"
        ));
        assert!(sql.ends_with(&format!(
            "cloud_project_id = 'alpha\\'\\\\test' AND {ACTIVE}"
        )));
        assert!(
            project_filter("7", Some(19))
                .ends_with(" AND loop_item_executions.assigner_user_id = 19")
        );
        assert!(!ACTIVE.contains("cancel_requested"));
    }

    #[test]
    fn only_terminal_races_lock_the_winning_row() {
        for terminal in [true, false] {
            assert_eq!(
                refresh_one(7, terminal, true),
                Some(ExecutionRow::get_statement(7))
            );
        }
        assert!(refresh_one(7, false, false).is_none());
        assert!(
            refresh_one(7, true, false)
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

#[test]
fn workspace_member_revocation_limits_only_assigner_scoped_changes() {
    assert!(project_filter("42", Some(7)).ends_with("assigner_user_id = 7"));
    assert!(!project_filter("42", None).contains("assigner_user_id"));
}
use crate::project_execution::{COLUMNS, lock_execution_issues};
use crate::sql_support::{ID_BATCH, StatementArg, id_in_clause};
fn before_start(status: &str, requested: Option<chrono::NaiveDateTime>) -> bool {
    matches!(status, "pending_approval" | "waiting_runtime" | "queued")
        || (status == "claimed" && unset(requested))
}
fn refresh_one(id: i64, terminal: bool, changed: bool) -> Option<String> {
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
