// SPDX-License-Identifier: Apache-2.0

//! Retain the same persisted execution for conversation binding and authorization.
use super::{
    executions::{ExecutionRow, QueueExecution},
    runner_eligibility::{IssueSource, check_execution},
};
use crate::{loop_tasks::loop_repository::EXECUTION_COLUMNS, project_execution::Execution};
use brz_mysql::{Mysql, MysqlResult, MysqlTransaction};
use serde_json::Value;
use wegent_backend_persistence::sql_support::quote_sql_literal;

pub struct CommentExecution {
    pub execution: Execution,
    queue: QueueExecution,
}

impl CommentExecution {
    pub async fn for_issue(
        tx: &mut impl MysqlTransaction,
        project: &str,
        item: &str,
    ) -> MysqlResult<Vec<Self>> {
        Self::read_scope(tx, project, item, "").await
    }

    pub async fn for_turn(
        tx: &mut impl MysqlTransaction,
        project: &str,
        item: &str,
        dispatch: i64,
        member: Option<i64>,
    ) -> MysqlResult<Vec<Self>> {
        let ids = format!(
            " AND loop_item_executions.id IN ({dispatch},{})",
            member.unwrap_or(dispatch)
        );
        Self::read_scope(tx, project, item, &ids).await
    }

    async fn read_scope(
        tx: &mut impl MysqlTransaction,
        project: &str,
        item: &str,
        condition: &str,
    ) -> MysqlResult<Vec<Self>> {
        let rows: Vec<ExecutionRow> = tx.fetch_all(format!(
            "SELECT {EXECUTION_COLUMNS} FROM loop_item_executions \
             WHERE loop_item_executions.cloud_project_id = {} AND loop_item_executions.loop_item_id = {}{condition}",
            quote_sql_literal(project), quote_sql_literal(item)
        ), ()).await?;
        Ok(rows
            .into_iter()
            .map(|row| Self {
                queue: QueueExecution::from_row(&row),
                execution: row.into(),
            })
            .collect())
    }

    pub fn origin(&self) -> &Value {
        &self.queue.origin
    }

    pub fn is_dispatch(&self) -> bool {
        self.queue.selection["executor_kind"] == "collaboration_group_dispatch"
    }

    pub async fn authorized(
        &self,
        mysql: &impl Mysql,
        redis: Option<&brz_redis::RedisService>,
        viewer_id: i32,
    ) -> MysqlResult<bool> {
        // Only a member publishing a comment may bind a completed coordination.
        let member_comment = !self.is_dispatch() && self.origin()["dispatch_role"] == "member";
        Ok(check_execution(
            mysql,
            redis,
            &self.queue,
            IssueSource::Queue(None),
            Some(viewer_id),
            None,
            member_comment,
        )
        .await?
        .is_none())
    }
}
