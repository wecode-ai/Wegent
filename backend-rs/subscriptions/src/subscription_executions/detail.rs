// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl ExecutionItem {
    pub(super) fn apply_preview(&mut self, user_id: i32, limit: usize) {
        if self.user_id != user_id {
            return;
        }
        self.prompt_truncated = cut(&mut self.prompt, limit);
        self.result_summary_truncated = cut(&mut self.result_summary, limit);
    }
}

fn cut(value: &mut String, limit: usize) -> bool {
    let Some((offset, _)) = value.char_indices().nth(limit) else {
        return false;
    };
    value.truncate(offset);
    true
}

#[brz_http_server::get("/api/subscriptions/executions/:execution_id")]
async fn execution_detail(
    #[inject(state)] state: &SubscriptionState,
    execution_id: i64,
    #[header("origin")] origin: Option<&str>,
    #[auth] user: crate::auth::SessionUser,
) -> Result<Response, FastApiError> {
    let mysql = &state.mysql;
    let row = owned_execution(state, execution_id, user.id).await?;
    render_execution_detail(mysql, &row, origin).await
}

impl ExecutionRow {
    /// Both explicit refresh and lazy entity reload use the same ORM column order.
    pub fn from_entity(row: &brz_mysql::MysqlRow) -> brz_mysql::MysqlResult<Self> {
        Ok(Self {
            id: row.get_at(0)?,
            user_id: row.get_at(1)?,
            subscription_id: row.get_at(2)?,
            task_id: row.get_at(3)?,
            inbox_message_id: row.get_at(4)?,
            trigger_type: row.get_at(5)?,
            trigger_reason: row.get_at(6)?,
            prompt: row.get_at(7)?,
            status: row.get_at(8)?,
            result_summary: row.get_at(9)?,
            error_message: row.get_at(10)?,
            retry_attempt: row.get_at(11)?,
            version: row.get_at(12)?,
            started_at: row.get_at(13)?,
            completed_at: row.get_at(14)?,
            created_at: row.get_at(15)?,
            updated_at: row.get_at(16)?,
        })
    }
}

pub async fn render_execution_detail(
    mysql: &impl Mysql,
    row: &ExecutionRow,
    origin: Option<&str>,
) -> Result<Response, FastApiError> {
    let subscription:Option<KindRow>=mysql.fetch_optional(format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {} AND kinds.kind = 'Subscription' LIMIT 1",row.subscription_id),()).await.map_err(internal_error)?;
    let mut item = execution_item(row, None, None, None, None, false);
    if let Some(sub) = subscription {
        let info = parse_subscription(&sub.json.0);
        item.subscription_name = Some(sub.name);
        item.subscription_display_name = info.display_name;
        item.task_type = info.task_type;
        if let Some(team) = info.team_ref {
            let found:Option<KindRow>=mysql.fetch_optional(format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'Team' AND kinds.name = '{}' AND kinds.namespace = '{}' LIMIT 1",escape_sql_string(&team.name),escape_sql_string(&team.namespace)),()).await.map_err(internal_error)?;
            item.team_name = found.map(|r| r.name);
        }
    }
    let bytes = serde_json::to_vec(&item).map_err(|_| FastApiError::unhandled())?;
    Ok(source_cors(
        Response::owned_bytes(StatusCode::OK, bytes).content_type("application/json"),
        origin,
    ))
}

async fn owned_execution(
    state: &SubscriptionState,
    execution_id: i64,
    user_id: i32,
) -> Result<ExecutionRow, FastApiError> {
    state.mysql.fetch_optional(format!("SELECT {EXECUTION_COLUMNS} FROM background_executions WHERE background_executions.id = {execution_id} AND background_executions.user_id = {user_id} LIMIT 1"),()).await.map_err(internal_error)?.ok_or_else(||FastApiError::detail(StatusCode::NOT_FOUND,"Execution not found"))
}

#[brz_http_server::delete("/api/subscriptions/executions/:execution_id")]
async fn delete_execution(
    #[inject(state)] state: &SubscriptionState,
    execution_id: i64,
    #[auth] user: crate::auth::SessionUser,
) -> Result<Response, FastApiError> {
    use brz_mysql::MysqlTransaction;
    let row = owned_execution(state, execution_id, user.id).await?;
    if !matches!(
        row.status.as_str(),
        "COMPLETED" | "COMPLETED_SILENT" | "FAILED" | "CANCELLED"
    ) {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!(
                "Cannot delete execution in {} state. Please cancel it first.",
                row.status
            ),
        ));
    }
    state.mysql.with_transaction(async |tx|{
 tx.execute(format!("DELETE FROM background_executions WHERE background_executions.id = {execution_id}"),()).await?;
 Ok(())
 }).await.map_err(internal_error)?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}
