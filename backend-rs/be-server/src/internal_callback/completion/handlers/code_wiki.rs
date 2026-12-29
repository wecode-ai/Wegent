// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `app/services/knowledge/code_wiki/task_completion.py`.
//!
//! `conclude_code_wiki_run` reads the task's running wiki generation and
//! returns immediately when the task is not driving one, which is the case for
//! every recorded execution-callback completion.
use brz_mysql::{Json, Mysql, MysqlRow, MysqlTransaction};
use brz_redis::Redis;
use serde_json::{Value, json};

use crate::internal_callback::completion::Completion;
use crate::internal_callback::completion::TaskCompletedEvent;
use crate::internal_callback::completion::sql;

/// `conclude_code_wiki_run`.
pub(crate) async fn conclude_code_wiki_run<M: Mysql, R: Redis>(
    ctx: &Completion<'_, M, R>,
    event: &TaskCompletedEvent<'_>,
) {
    let running: Option<MysqlRow> = ctx
        .mysql
        .fetch_optional(sql::wiki_generation_running(), (event.task_id,))
        .await
        .ok()
        .flatten();
    let Some(row) = running else {
        return;
    };
    let Some(id) = row.get::<i64>("wiki_generations_id").ok().flatten() else {
        return;
    };
    if let Err(error) = fail(
        ctx.mysql,
        id,
        "task_ended_without_report",
        event.error.unwrap_or(""),
    )
    .await
    {
        tracing::error!(%error, task_id=event.task_id, "Code Wiki run conclusion failed");
    }
}

async fn fail<M: Mysql>(mysql: &M, id: i64, code: &str, error: &str) -> anyhow::Result<()> {
    mysql.with_transaction(async |tx| {
        let row: Option<MysqlRow> = tx.fetch_optional(
            "SELECT ext FROM wiki_generations WHERE id=? AND status IN ('PENDING','RUNNING') FOR UPDATE",
            (id,),
        ).await?;
        if let Some(row) = row {
            let mut ext = row.get_at::<Json<Value>>(0)?.0;
            if !ext.is_object() {
                ext = json!({});
            }
            ext["failureCode"] = json!(code);
            if !error.is_empty() {
                ext["errorMessage"] = json!(error);
            }
            tx.execute(
                "UPDATE wiki_generations SET status='FAILED',ext=?,completed_at=UTC_TIMESTAMP(),updated_at=UTC_TIMESTAMP() WHERE id=? AND status IN ('PENDING','RUNNING')",
                (Json(ext), id),
            ).await?;
        }
        Ok(())
    }).await?;
    Ok(())
}
