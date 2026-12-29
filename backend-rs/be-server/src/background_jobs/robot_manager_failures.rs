// SPDX-License-Identifier: Apache-2.0

//! A failed manager card is evidence for exactly one dispatch attempt. Lock
//! the issue before the execution and check the latest activity and successors.

use super::{
    model::{Execution, unset},
    projection,
};
use crate::project_activity_comments::ACTIVITY_COLUMNS;
use crate::{
    project_activity_comments::manager_session,
    transaction_outcome::{self, Completion},
};
use anyhow::Result;
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use brz_redis::RedisService;
use chrono::{NaiveDateTime, Utc};
use serde_json::Value;
use wegent_backend_persistence::sql_support::{
    StatementArg, quote_sql_literal as lit, render_source_text,
};
use wegent_project_coordination::loop_item_executions::{
    ExecutionRow, queue_targets::execution_columns,
};
use wegent_project_notifications::IssueImRecipientResolver;

const LIVE: &str = "(project_chat_messages.deleted_at IS NULL OR project_chat_messages.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))";

fn metadata(field: &str) -> String {
    let path = format!(r#"JSON_EXTRACT(project_chat_messages.metadata, '$.\"{field}\"')"#);
    format!("CASE {path} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({path}) END")
}

fn candidates(before: NaiveDateTime) -> MysqlResult<String> {
    let cutoff = render_source_text("?", &[StatementArg::DateTime(before)])?;
    let role = metadata("dispatch_role");
    Ok(format!(
        "SELECT loop_item_executions.id AS loop_item_executions_id, loop_item_executions.loop_item_id AS loop_item_executions_loop_item_id \n\
         FROM loop_item_executions \nWHERE loop_item_executions.status IN ('claimed', 'running') \
         AND loop_item_executions.lease_expires_at < {cutoff} \
         AND NOT (loop_item_executions.lease_expires_at IS NULL OR loop_item_executions.lease_expires_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND (EXISTS (SELECT 1 \nFROM project_chat_messages \n\
         WHERE project_chat_messages.task_id = loop_item_executions.loop_item_id \
         AND project_chat_messages.project_id = loop_item_executions.cloud_project_id \
         AND project_chat_messages.status = 'failed' AND {role} = 'manager' AND {LIVE}))"
    ))
}

#[derive(FromMysqlRow)]
struct Activity {
    #[mysql(rename = "project_chat_messages_id")]
    id: i64,
    #[mysql(rename = "project_chat_messages_agent_id")]
    agent: Option<String>,
    #[mysql(rename = "project_chat_messages_runtime_device_id")]
    device: Option<String>,
    #[mysql(rename = "project_chat_messages_runtime_task_id")]
    task: Option<String>,
    #[mysql(rename = "project_chat_messages_status")]
    status: String,
    #[mysql(rename = "project_chat_messages_content")]
    content: Option<String>,
}

fn activity_sql(project: &str, task: &str, dispatch: &str, execution: i64) -> String {
    let role = metadata("dispatch_role");
    let id = metadata("dispatch_id");
    let kind = metadata("activity_type");
    let execution_key = r#"JSON_EXTRACT(project_chat_messages.metadata, '$.\"execution_id\"')"#;
    format!(
        "SELECT {ACTIVITY_COLUMNS} \nFROM project_chat_messages \n\
         WHERE project_chat_messages.project_id = {} AND project_chat_messages.task_id = {} \
         AND project_chat_messages.sender_type = 'agent' AND {role} = 'manager' AND {LIVE} \
         AND ({id} = {} AND {kind} IN ('manager_execution', 'manager_assignment') \
         OR CASE {execution_key} WHEN 'null' THEN NULL ELSE CAST({execution_key} AS SIGNED INTEGER) END = {execution}) \
         ORDER BY project_chat_messages.id DESC \n LIMIT 1 FOR UPDATE",
        lit(project),
        lit(task),
        lit(dispatch)
    )
}

async fn latest_failure(
    tx: &mut impl MysqlTransaction,
    row: &Execution,
) -> MysqlResult<Option<String>> {
    let context = row.context();
    let Some(dispatch) = context["dispatch_id"].as_str().filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let activity: Option<Activity> = tx
        .fetch_optional(
            activity_sql(&row.cloud_project_id, &row.loop_item_id, dispatch, row.id),
            (),
        )
        .await?;
    let Some(activity) = activity.filter(|a| {
        a.status == "failed"
            && a.agent.as_deref() == context["manager_agent_id"].as_str()
            && a.device.as_deref() == Some(row.runtime_device_id.as_str())
    }) else {
        return Ok(None);
    };
    let Some(task) = activity.task.filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    #[derive(FromMysqlRow)]
    struct Round {
        #[mysql(rename = "project_chat_messages_metadata")]
        metadata: Json<Value>,
    }
    // Only prior assignment cards for this dispatch can introduce a new manager task.
    let history: Vec<Round> = tx
        .fetch_all(
            format!(
                "SELECT project_chat_messages.metadata AS project_chat_messages_metadata \
         FROM project_chat_messages \
         WHERE project_chat_messages.project_id = {} AND project_chat_messages.task_id = {} \
         AND project_chat_messages.id < {} AND {LIVE} AND {} = {} AND {} = 'manager_assignment' \
         ORDER BY project_chat_messages.id ASC",
                lit(&row.cloud_project_id),
                lit(&row.loop_item_id),
                activity.id,
                metadata("dispatch_id"),
                lit(dispatch),
                metadata("activity_type")
            ),
            (),
        )
        .await?;
    let initial = if row.runtime_task_id.is_empty() {
        let base = context["comment_continue_task_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("codex-queue-{}", row.id));
        format!("{base}-manager-initial")
    } else {
        row.conversation_id()
    };
    // A manager assignment can authorize the next session only on a later card.
    let rounds = history.iter().map(|round| &round.metadata.0);
    if manager_session(&initial, &task, dispatch, rounds).is_err() {
        return Ok(None);
    }
    let continuation: Option<(i64,)> = tx.fetch_optional(format!(
        "SELECT loop_item_executions.id AS loop_item_executions_id FROM loop_item_executions \
         WHERE loop_item_executions.id > {} AND loop_item_executions.cloud_project_id = {} \
         AND loop_item_executions.loop_item_id = {} AND loop_item_executions.runtime_task_id = {} LIMIT 1 FOR UPDATE",
         row.id, lit(&row.cloud_project_id), lit(&row.loop_item_id), lit(&task)
    ), ()).await?;
    Ok(continuation.is_none().then(|| {
        activity
            .content
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Collaboration manager failed.".to_owned())
    }))
}

async fn lock_issue(tx: &mut impl MysqlTransaction, issue: &str) -> MysqlResult<()> {
    if issue.is_empty() {
        return Ok(());
    }
    let sql = format!(
        "SELECT loop_items.id AS loop_items_id \nFROM loop_items \n\
         WHERE loop_items.id = {} AND loop_items.resource_type IN ('task') \n LIMIT 1",
        lit(issue)
    );
    let found: Option<(String,)> = tx.fetch_optional(&sql, ()).await?;
    if found.is_some() {
        let _: Option<(String,)> = tx.fetch_optional(format!("{sql} FOR UPDATE"), ()).await?;
    }
    Ok(())
}

/// Keep the first candidate in the transaction that found it. A rollback
/// ends the session for that candidate, so each successor must lock afresh.
pub(super) struct Batch {
    pub before: NaiveDateTime,
    remaining: std::vec::IntoIter<(i64, String)>,
    effects: Option<projection::Effects>,
}

impl Batch {
    pub fn changed(&self) -> bool {
        self.effects.is_some()
    }

    pub async fn begin(
        tx: &mut impl MysqlTransaction,
        mysql: &MysqlService,
        before: NaiveDateTime,
    ) -> MysqlResult<Self> {
        let rows: Vec<(i64, String)> = tx.fetch_all(candidates(before)?, ()).await?;
        let mut remaining = rows.into_iter();
        let effects = match remaining.next() {
            Some((id, issue)) => repair_on(tx, mysql, before, id, &issue).await?,
            None => None,
        };
        Ok(Self {
            before,
            remaining,
            effects,
        })
    }

    pub async fn finish(
        self,
        mysql: &MysqlService,
        redis: Option<&RedisService>,
        issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    ) -> Result<()> {
        if let Some(effects) = self.effects {
            projection::publish(mysql, redis, issue_im_recipient, effects).await?;
        }
        for (id, issue) in self.remaining {
            let effects = transaction_outcome::run(
                mysql,
                async |tx| {
                    Ok(match repair_on(tx, mysql, self.before, id, &issue).await? {
                        Some(effects) => Completion::Commit(Some(effects)),
                        None => Completion::Rollback(None),
                    })
                },
                || anyhow::anyhow!("manager failure transaction failed"),
            )
            .await?;
            if let Some(effects) = effects {
                projection::publish(mysql, redis, issue_im_recipient, effects).await?;
            }
        }
        Ok(())
    }
}

async fn repair_on(
    tx: &mut impl MysqlTransaction,
    mysql: &MysqlService,
    before: NaiveDateTime,
    id: i64,
    issue: &str,
) -> MysqlResult<Option<projection::Effects>> {
    lock_issue(tx, issue).await?;
    let row: Option<ExecutionRow> = tx.fetch_optional(format!(
        "SELECT {} \nFROM loop_item_executions \nWHERE loop_item_executions.id = {id} FOR UPDATE",
        execution_columns()
    ), ()).await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let lease = row.lease_expires_at();
    let row = Execution::from(row);
    if row.loop_item_id != issue
        || !matches!(row.status.as_str(), "claimed" | "running")
        || unset(lease)
        || lease.is_none_or(|expiry| expiry >= before)
        || row.runtime_device_id.is_empty()
        || row.selection()["executor_kind"] != "collaboration_group_dispatch"
    {
        return Ok(None);
    }
    let Some(detail) = latest_failure(tx, &row).await? else {
        return Ok(None);
    };
    let now = Utc::now().naive_utc();
    let error: String = detail.chars().take(2000).collect();
    let changed = tx.execute(
        "UPDATE loop_item_executions SET status='failed',completed_at=?,lease_expires_at='1970-01-01 00:00:01',\
         observed_state='failed',sync_state='in_sync',observed_at=?,termination_reason='runtime_failed',\
         error_message=?,version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status=? AND version=?",
        (now, now, error.as_str(), row.id, row.status.as_str(), row.version)
    ).await?;
    if changed.rows_affected != 1 {
        return Ok(None);
    }
    let effects =
        projection::terminal_on(tx, mysql, &row, "failed", &detail, "", now, true).await?;
    Ok(Some(effects))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_lease_search_uses_one_strict_microsecond_boundary() {
        let time = chrono::DateTime::from_timestamp(1_700_000_000, 123_456_000)
            .unwrap()
            .naive_utc();
        let sql = candidates(time).unwrap();
        assert!(sql.contains("lease_expires_at < '2023-11-14 22:13:20.123456'"));
        assert!(sql.contains("status IN ('claimed', 'running')"));
        assert!(sql.contains("project_chat_messages.status = 'failed'"));
        assert!(sql.contains(LIVE));
    }

    #[test]
    fn latest_card_includes_newer_successes_and_escapes_the_dispatch() {
        let sql = activity_sql("5", "project-1", "a'b", 19);
        assert!(sql.contains(r#"END = 'a\'b'"#));
        assert!(sql.contains(r#"'$.\"dispatch_id\"'"#));
        assert!(!sql.contains("project_chat_messages.status = 'failed'"));
        assert!(sql.ends_with("ORDER BY project_chat_messages.id DESC \n LIMIT 1 FOR UPDATE"));
        assert!(sql.contains("AS SIGNED INTEGER) END = 19"));
    }
}
