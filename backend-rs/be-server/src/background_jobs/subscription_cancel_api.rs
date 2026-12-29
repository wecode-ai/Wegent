// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Cancel the execution and its current task in one writer transaction.
use super::execution::cancel::{CancellationScope, CancellationTarget, send_stop};
use super::{model, state};
use crate::{auth::SessionUser, http_compat::FastApiError};
use crate::{background_jobs::BackgroundJobsClient, task_store::TaskStore};
use brz_http_server::{Response, StatusCode};
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, MysqlRow, MysqlTransaction};
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_subscriptions::{ExecutionRow, render_execution_detail};

fn validate(status: &str) -> Result<(), FastApiError> {
    if matches!(
        status,
        "CANCELLED" | "COMPLETED" | "COMPLETED_SILENT" | "FAILED"
    ) {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!("Cannot cancel execution in {status} state"),
        ));
    }
    if !state::valid_transition(status, "CANCELLED") {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!("Cannot transition from {status} to CANCELLED"),
        ));
    }
    Ok(())
}

fn unavailable(error: impl std::fmt::Display) -> FastApiError {
    tracing::error!(%error,"subscription cancellation failed");
    FastApiError::unhandled()
}

#[brz_http_server::post("/api/subscriptions/executions/:execution_id/cancel")]
async fn cancel_execution(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(background_jobs)] jobs: &BackgroundJobsClient,
    execution_id: i64,
    #[auth] user: SessionUser,
    #[header("origin")] origin: Option<&str>,
) -> Result<Response, FastApiError> {
    cancel_owned(
        mysql,
        redis.as_ref(),
        task_store,
        jobs,
        execution_id,
        i64::from(user.id),
        origin,
    )
    .await
}

pub(super) async fn cancel_owned(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    jobs: &BackgroundJobsClient,
    execution_id: i64,
    uid: i64,
    origin: Option<&str>,
) -> Result<Response, FastApiError> {
    let task: Option<i64> = mysql
        .with_transaction(async |tx| {
            tx.fetch_optional(
                "SELECT task_id FROM background_executions WHERE id=? AND user_id=?",
                (execution_id, uid),
            )
            .await
        })
        .await
        .map_err(unavailable)?;
    let task = task.ok_or_else(|| FastApiError::not_found("Execution not found"))?;
    let target = if task > 0 {
        Some(
            CancellationTarget::resolve(task_store.as_ref(), task, uid)
                .await
                .map_err(unavailable)?,
        )
    } else {
        None
    };
    let stop = crate::transaction_outcome::run(
        mysql,
        async |tx| {
            // Match the continuation's lock order: task before execution.
            let locked_task = if let Some(target) = &target {
                target.lock_on(tx, CancellationScope::Execution(execution_id))
                    .await.map_err(unavailable)?
            } else {
                None
            };
            let (current_task, status): (i64, String) = tx
                .fetch_optional(
                    "SELECT task_id,status FROM background_executions WHERE id=? AND user_id=? FOR UPDATE",
                    (execution_id, uid),
                )
                .await
                .map_err(unavailable)?
                .ok_or_else(|| FastApiError::not_found("Execution not found"))?;
            validate(&status)?;
            if current_task != task {
                return Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    "Execution task changed during cancellation. Retry cancellation.",
                ));
            }
            let stop = if let (Some(target), Some(task)) = (&target, locked_task) {
                target.cancel_locked(tx, task).await.map_err(unavailable)?
            } else {
                None
            };
            tx.execute(
                "UPDATE background_executions SET status='CANCELLED', \
                 error_message='Cancelled by user', version=version+1, \
                 completed_at=UTC_TIMESTAMP(), updated_at=UTC_TIMESTAMP() WHERE id=?",
                (execution_id,),
            )
            .await
            .map_err(unavailable)?;
            if let Some(stop) = &stop {
                stop.schedule(jobs).await.map_err(unavailable)?;
            }
            Ok(crate::transaction_outcome::Completion::Commit(stop))
        },
        FastApiError::unhandled,
    )
    .await?;
    send_stop(stop, optional_redis).await;
    let row: MysqlRow = mysql
        .with_transaction(async |tx| {
            tx.fetch_one(
                model::execution_refresh().replace('?', &execution_id.to_string()),
                (),
            )
            .await
        })
        .await
        .map_err(unavailable)?;
    let detail = ExecutionRow::from_entity(&row).map_err(unavailable)?;
    if let Some(redis) = optional_redis {
        let event = model::Execution::from_mysql_row(row).map_err(unavailable)?;
        if let Err(error) = state::emit(mysql, redis, &event).await {
            tracing::warn!(%error,execution_id,"could not publish subscription cancellation");
        }
    }
    render_execution_detail(mysql, &detail, origin).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_rejects_terminal_executions_including_repeated_requests() {
        for status in ["CANCELLED", "COMPLETED", "COMPLETED_SILENT", "FAILED"] {
            let error = validate(status).unwrap_err();
            assert_eq!(error.status(), StatusCode::BAD_REQUEST);
            assert_eq!(
                error.body_json()["detail"],
                format!("Cannot cancel execution in {status} state")
            );
        }
        for status in ["PENDING", "RUNNING", "RETRYING"] {
            validate(status).unwrap();
        }
    }

    #[tokio::test]
    async fn commits_before_refresh_and_returns_untruncated_execution() {
        use crate::internal_callback::completion::subscription::boundary_tests::execution_row;
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value::*};
        let fixture = MysqlRows::start_results_with_text_updates(|sql| {
            if sql.starts_with("SELECT task_id FROM background_executions") {
                let row = vec![("task_id", I64(0))];
                return (row.clone(), vec![row]);
            }
            if sql.starts_with("SELECT task_id,status FROM background_executions") {
                let row = vec![("task_id", I64(0)), ("status", Text("RUNNING".into()))];
                return (row.clone(), vec![row]);
            }
            if sql.starts_with("UPDATE") {
                return (vec![], vec![]);
            }
            if sql.contains("FROM kinds") {
                return (vec![("kinds_id", I32(1))], vec![]);
            }
            let mut row = execution_row("CANCELLED");
            row[3].1 = I64(0);
            row[5].1 = Text("manual".into());
            row.insert(11, ("retry_attempt", I32(2)));
            row[7].1 = Text("x".repeat(1400));
            row[10].1 = Text("Cancelled by user".into());
            (row.clone(), vec![row])
        })
        .await;
        let app = crate::app_test_support::app(fixture.mysql.clone());
        let response = cancel_owned(
            &app.mysql,
            app.redis.as_ref(),
            &app.task_store,
            &app.background_jobs,
            2539501,
            3650,
            None,
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let brz_http_server::ResponseBody::Owned(bytes) = response.body() else {
            panic!("missing execution response")
        };
        let body: serde_json::Value = serde_json::from_slice(bytes).unwrap();
        assert_eq!(body["status"], "CANCELLED");
        assert_eq!(body["retry_attempt"], 2);
        assert_eq!(body["prompt"], "x".repeat(1400));
        assert_eq!(body["can_delete"], false);
        let queries: Vec<_> = fixture
            .requests()
            .into_iter()
            .map(|request| request.sql)
            .collect();
        assert!(
            queries
                .iter()
                .any(|q| q.contains("AND user_id=?") || q.contains("AND user_id=3650"))
        );
        let update = queries
            .iter()
            .position(|q| q.starts_with("UPDATE background_executions"))
            .unwrap();
        assert!(queries[update].contains("error_message='Cancelled by user'"));
        let refresh = queries
            .iter()
            .position(|q| q.starts_with("SELECT background_executions.id,"))
            .unwrap();
        assert!(queries[update + 1..refresh].iter().any(|q| q == "COMMIT"));
    }
}
