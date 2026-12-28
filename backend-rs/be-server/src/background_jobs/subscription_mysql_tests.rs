//! Real InnoDB contracts; the fixture owns and removes one isolated schema.
use super::state;
use anyhow::{Context, Result};
use brz_mysql::{Json, MysqlService, MysqlTransaction};
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::panic::AssertUnwindSafe;

#[tokio::test]
#[ignore = "requires SUBSCRIPTION_TEST_MYSQL_URL pointing to a disposable loopback MySQL 8 /mysql fixture"]
async fn terminal_projection_and_statistics_commit_exactly_once() -> Result<()> {
    let raw =
        std::env::var("SUBSCRIPTION_TEST_MYSQL_URL").context("Set disposable MySQL fixture URL")?;
    let mut url = url::Url::parse(&raw)?;
    assert_eq!(url.scheme(), "mysql");
    assert_eq!(url.host_str(), Some("127.0.0.1"));
    assert_eq!(url.path(), "/mysql");
    assert!(url.port().is_some());
    let admin = MysqlService::connect(url.as_str()).await?;
    let name = format!(
        "subscription_tx_{}",
        super::super::project::notifications::uuid().replace('-', "")
    );
    ddl(&admin, &format!("CREATE DATABASE {name}")).await?;
    url.set_path(&name);
    let mysql = MysqlService::connect(url.as_str()).await?;
    let result = AssertUnwindSafe(verify(&mysql, url.as_str()))
        .catch_unwind()
        .await;
    ddl(&admin, &format!("DROP DATABASE {name}")).await?;
    result.expect("subscription transaction contract panicked")
}
async fn ddl(mysql: &MysqlService, sql: &str) -> Result<()> {
    mysql
        .with_transaction(async |tx| {
            tx.execute(sql, ()).await?;
            Ok(())
        })
        .await?;
    Ok(())
}

async fn seed(mysql: &MysqlService) -> Result<()> {
    mysql
        .execute(
            "INSERT INTO kinds(user_id,kind,name,namespace,json,is_active,created_at,updated_at) \
         VALUES (7,'Subscription','ordinary','default',?,1,NOW(),NOW()), \
                (7,'Subscription','wiki','default',?,1,NOW(),NOW())",
            (
                Json(json!({"spec":{},"_internal":{"bound_task_id":99}})),
                Json(json!({"spec":{"codeWikiRef":{"id":9}},"_internal":{}})),
            ),
        )
        .await?;
    mysql.execute(
        "INSERT INTO background_executions \
         (id,user_id,subscription_id,task_id,trigger_type,trigger_reason,prompt,status,result_summary, \
          error_message,retry_attempt,version,started_at,completed_at,created_at,updated_at) \
         SELECT runs.id,7,k.id,10,'interval','','prompt','RUNNING','','',0,0,NOW(),NOW(),NOW(),NOW() \
         FROM (SELECT 1 AS id UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4) AS runs \
         JOIN kinds k ON k.user_id=7 AND k.kind='Subscription' AND k.namespace='default' \
                      AND k.name=IF(runs.id=4,'wiki','ordinary')",
        (),
    ).await?;
    Ok(())
}

async fn verify(mysql: &MysqlService, url: &str) -> Result<()> {
    // Use the same DDL budget as startup, keeping the normal pool for concurrent writers.
    crate::migrations::upgrade(&crate::migrations::connect(url)?).await?;
    seed(mysql).await?;
    let (completed, failed) = tokio::join!(
        state::transition::<_, brz_redis::RedisService>(
            mysql,
            None,
            1,
            "COMPLETED",
            Some("done"),
            None
        ),
        state::transition::<_, brz_redis::RedisService>(
            mysql,
            None,
            1,
            "FAILED",
            None,
            Some("failed")
        )
    );
    assert_ne!(
        completed?, failed?,
        "exactly one competing terminal callback must commit"
    );
    let stats = statistics(mysql, "ordinary").await?;
    assert_eq!(stats["status"]["executionCount"], 1);
    assert_eq!(stats["_internal"]["execution_count"], 1);
    assert_eq!(stats["_internal"]["bound_task_id"], 99);
    assert!(
        !state::transition::<_, brz_redis::RedisService>(mysql, None, 1, "RUNNING", None, None)
            .await?
    );
    assert!(
        !state::transition::<_, brz_redis::RedisService>(
            mysql,
            None,
            1,
            "COMPLETED",
            Some("duplicate"),
            None
        )
        .await?
    );
    assert_eq!(statistics(mysql, "ordinary").await?, stats);
    // Reject the statistics write after updating the execution in the same transaction.
    mysql
        .execute(
            "CREATE TRIGGER reject_statistics BEFORE UPDATE ON kinds FOR EACH ROW \
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='test statistics failure'",
            (),
        )
        .await?;
    let failure = state::transition::<_, brz_redis::RedisService>(
        mysql,
        None,
        2,
        "FAILED",
        None,
        Some("error"),
    )
    .await
    .unwrap_err();
    assert_eq!(
        failure
            .downcast_ref::<brz_mysql::MysqlError>()
            .and_then(brz_mysql::MysqlError::database_code),
        Some(1644)
    );
    mysql.execute("DROP TRIGGER reject_statistics", ()).await?;
    let row: brz_mysql::MysqlRow = mysql
        .fetch_one(
            "SELECT status,version FROM background_executions WHERE id=2",
            (),
        )
        .await?;
    assert_eq!(row.get_at::<String>(0)?, "RUNNING");
    assert_eq!(
        row.get_at::<i64>(1)?,
        0,
        "execution mutation must roll back with its statistics"
    );
    assert!(
        state::transition::<_, brz_redis::RedisService>(
            mysql,
            None,
            3,
            "COMPLETED_SILENT",
            Some("silent"),
            None
        )
        .await?
    );
    assert_eq!(
        statistics(mysql, "ordinary").await?,
        stats,
        "ordinary silent completion is excluded from statistics"
    );
    assert!(
        state::transition::<_, brz_redis::RedisService>(
            mysql,
            None,
            4,
            "COMPLETED_SILENT",
            Some("repository unchanged"),
            None
        )
        .await?
    );
    let stats = statistics(mysql, "wiki").await?;
    assert_eq!(stats["status"]["executionCount"], 1);
    assert_eq!(stats["status"]["lastExecutionStatus"], "COMPLETED_SILENT");
    // Persisted CRDs normalize absent public counters to zero. The internal
    // counters remain absent because a silent check is neither success nor failure.
    assert_eq!(stats["status"]["successCount"], 0);
    assert_eq!(stats["status"]["failureCount"], 0);
    assert!(stats["_internal"]["success_count"].is_null());
    assert!(stats["_internal"]["failure_count"].is_null());
    Ok(())
}
async fn statistics(mysql: &MysqlService, name: &str) -> Result<Value> {
    let row: brz_mysql::MysqlRow = mysql
        .fetch_one(
            "SELECT json FROM kinds WHERE kind='Subscription' AND user_id=7 AND namespace='default' AND name=?",
            (name,),
        )
        .await?;
    Ok(row.get_at::<Json<Value>>(0)?.0)
}
