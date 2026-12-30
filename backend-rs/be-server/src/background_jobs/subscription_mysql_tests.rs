//! Real InnoDB contracts; the fixture owns and removes one isolated schema.
use super::state;
use anyhow::{Context, Result};
use brz_mysql::{Json, MysqlService, MysqlTransaction};
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::panic::AssertUnwindSafe;

#[tokio::test]
#[ignore = "requires SUBSCRIPTION_TEST_MYSQL_URL pointing to a disposable loopback MySQL 8 /mysql fixture"]
async fn subscription_dispatch_recovery_and_terminal_projection() -> Result<()> {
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

async fn verify_cancellation_retry_and_owner_fence(mysql: &MysqlService) -> Result<()> {
    mysql
        .execute(
            "INSERT INTO tasks (id,user_id,kind,name,namespace,json,is_active,
         created_at,updated_at,project_id,client_origin,is_group_chat)
         VALUES (810,7,'Task','cancel-test','default',?,2,NOW(),NOW(),0,'web',0)",
            (Json(
                json!({"metadata":{"labels":{"backgroundExecutionId":"802"}},
            "status":{"status":"RUNNING"}}),
            ),),
        )
        .await?;
    mysql.execute(
        "INSERT INTO subtasks (id,user_id,task_id,team_id,title,bot_ids,`role`,
         executor_name,executor_deleted_at,message_id,status,progress,created_at,updated_at,
         completed_at,sender_type,sender_user_id,reply_to_subtask_id)
         VALUES (811,7,810,3,'','[]','ASSISTANT','device-a',0,1,'RUNNING',0,NOW(),NOW(),NOW(),'TEAM',0,0)",
        (),
    ).await?;
    mysql.execute(
        "INSERT INTO background_executions
         (id,user_id,subscription_id,task_id,trigger_type,trigger_reason,prompt,status,result_summary,
          error_message,retry_attempt,version,started_at,completed_at,created_at,updated_at)
         SELECT runs.id,7,k.id,810,'interval','','prompt','RUNNING','','',0,0,NOW(),NOW(),NOW(),NOW()
         FROM (SELECT 801 AS id UNION ALL SELECT 802) AS runs
         JOIN kinds k ON k.user_id=7 AND k.kind='Subscription' AND k.namespace='default'
                     AND k.name='ordinary'",
        (),
    ).await?;
    let app = crate::app_test_support::app(mysql.clone());
    // This fixture has no queue provider, so a running turn cannot schedule a stop.
    let cancel = async |id| {
        super::cancel_api::cancel_owned(
            mysql,
            None,
            &app.task_store,
            &app.background_jobs,
            id,
            7,
            None,
        )
        .await
    };
    let statuses = async || -> brz_mysql::MysqlResult<(String, String, String)> {
        let (execution, Json(task), subtask): (String, Json<Value>, String) = mysql
            .fetch_one(
                "SELECT e.status, t.json, s.status
             FROM background_executions e JOIN tasks t ON t.id=e.task_id
             JOIN subtasks s ON s.task_id=t.id WHERE e.id=802 AND s.id=811",
                (),
            )
            .await?;
        Ok((
            execution,
            task["status"]["status"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            subtask,
        ))
    };
    assert_eq!(
        cancel(802).await.unwrap_err().status(),
        http::StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(
        statuses().await?,
        ("RUNNING".into(), "RUNNING".into(), "RUNNING".into())
    );

    // A stale execution can be cancelled, but must not touch the same-device
    // replacement, including tasks that have never switched devices.
    assert_eq!(cancel(801).await.unwrap().status(), http::StatusCode::OK);
    assert_eq!(
        statuses().await?,
        ("RUNNING".into(), "RUNNING".into(), "RUNNING".into())
    );

    // Once the device turn has ended, retrying can cancel without scheduling a stop.
    mysql
        .execute("UPDATE subtasks SET status='COMPLETED' WHERE id=811", ())
        .await?;
    assert_eq!(cancel(802).await.unwrap().status(), http::StatusCode::OK);
    assert_eq!(
        statuses().await?,
        ("CANCELLED".into(), "CANCELLED".into(), "COMPLETED".into())
    );
    mysql
        .execute(
            "DELETE FROM background_executions WHERE id IN (801,802)",
            (),
        )
        .await?;
    Ok(())
}

async fn verify(mysql: &MysqlService, url: &str) -> Result<()> {
    // Use the same DDL budget as startup, keeping the normal pool for concurrent writers.
    crate::migrations::upgrade(&crate::migrations::connect(url)?).await?;
    seed(mysql).await?;
    verify_cancellation_retry_and_owner_fence(mysql).await?;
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
    verify_dispatch(mysql, url).await?;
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

// An empty replica has no subscription tables. Any accidental pool read fails
// instead of seeing the writer's just-committed records.
async fn verify_dispatch(mysql: &MysqlService, url: &str) -> Result<()> {
    use super::{context, execution, model, schedule};
    use crate::transaction_outcome::{self, Completion};
    let mut replica = url::Url::parse(url)?;
    replica.set_path("/mysql");
    let split =
        MysqlService::connect_read_write_with_options(url, replica.as_str(), Default::default())
            .await?;
    let app = crate::app_test_support::app(split.clone());
    mysql.execute("INSERT INTO users(id,user_name,password_hash,is_active,`role`,auth_source,preferences) VALUES(7,'fixture','',1,'user','local','{}')",()).await?;
    let team = mysql
        .execute(
            "INSERT INTO kinds(user_id,kind,name,namespace,json,is_active,created_at,updated_at) \
         VALUES(7,'Team','test','default','{}',1,NOW(),NOW())",
            (),
        )
        .await?
        .last_insert_id;
    let mut subscription: model::Subscription = mysql
        .fetch_one(
            "SELECT * FROM kinds WHERE user_id=7 AND kind='Subscription' \
         AND namespace='default' AND name='ordinary'",
            (),
        )
        .await?;
    subscription.json.0 = json!({"spec":{"promptTemplate":"test {{webhook_data}}"},"_internal":{"trigger_type":"interval","team_id":team,"webhook_secret":"secret"}});
    mysql
        .execute(
            "UPDATE kinds SET json=? WHERE id=?",
            (subscription.json.clone(), subscription.id),
        )
        .await?;
    mysql.execute("INSERT INTO kinds(user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES(7,'Bot','test','default','{}',1,NOW(),NOW())",()).await?;
    mysql
        .execute(
            "UPDATE kinds SET json=? WHERE id=?",
            (
                Json(json!({"spec":{"members":[{"botRef":{"name":"test"}}]}})),
                team,
            ),
        )
        .await?;
    let body = json!({"token":"sensitive","body":"x".repeat(1024)});
    verify_recovery(mysql, &split, &subscription, &body).await?;
    for trigger in [
        schedule::Trigger::Manual,
        schedule::Trigger::Scheduled,
        schedule::Trigger::Webhook(&body),
    ] {
        let created = transaction_outcome::run(
            &split,
            async |tx| {
                Ok(Completion::Commit(
                    schedule::create_execution(tx, &subscription, trigger).await?,
                ))
            },
            || anyhow::anyhow!("create"),
        )
        .await?;
        let input = model::Execute::new(&subscription, &created);
        let payload = serde_json::to_value(&input)?;
        let wire = payload.to_string();
        assert!(wire.len() < 256 && !wire.contains("secret") && !wire.contains("sensitive"));
        #[derive(serde::Deserialize, serde::Serialize)]
        struct Legacy {
            subscription_id: i64,
            execution_id: i64,
            timeout_seconds: Option<u64>,
        }
        let old: Legacy = serde_json::from_value(payload)?;
        assert_eq!(old.execution_id, created.id);
        assert_eq!(old.subscription_id, subscription.id);
        assert_eq!(old.timeout_seconds, input.timeout_seconds);
        let legacy: model::Execute = serde_json::from_value(serde_json::to_value(old)?)?;
        assert!(legacy.created.is_none());
        let first = context::load(&split, &app.task_store, &legacy)
            .await?
            .context("legacy claim")?;
        assert_eq!(first.execution.prompt, created.prompt);
        let second = context::load(&split, &app.task_store, &input)
            .await?
            .context("recovery claim")?;
        assert_eq!(second.execution.trigger_type, created.trigger_type);
        let link = async |claim: &context::DispatchExecution, task: i64| {
            transaction_outcome::run(
                &split,
                async |tx| {
                    context::link_execution(tx, subscription.id, subscription.user_id, claim, task)
                        .await?;
                    Ok(Completion::Commit(()))
                },
                || anyhow::anyhow!("link"),
            )
            .await
        };
        assert!(link(&first.execution, 11).await.is_err());
        if created.trigger_type == "manual" {
            // Hold the cancellation lock while the competing worker starts
            // linking its turn. InnoDB must re-evaluate the version on commit.
            let (locked, ready) = tokio::sync::oneshot::channel();
            let cancel = mysql.with_transaction(async |tx| {
                let changed = state::transition_in(tx, created.id, "CANCELLED", None, None).await?;
                locked.send(()).unwrap();
                tokio::task::yield_now().await;
                Ok(changed)
            });
            let worker = async {
                ready.await?;
                link(&second.execution, 12).await
            };
            let (changed, late) = tokio::join!(cancel, worker);
            assert!(changed?.is_some());
            assert!(late.unwrap_err().to_string().contains("claim changed"));
            let cancelled: (String, i64) = mysql
                .fetch_one(
                    "SELECT status,task_id FROM background_executions WHERE id=?",
                    (created.id,),
                )
                .await?;
            assert_eq!(cancelled, ("CANCELLED".to_owned(), 0));
            assert!(
                context::load(&split, &app.task_store, &legacy)
                    .await?
                    .is_none()
            );
        } else if created.trigger_type == "interval" {
            let (one, two) = tokio::join!(link(&second.execution, 12), link(&second.execution, 13));
            assert_ne!(one.is_ok(), two.is_ok());
            let linked = context::load(&split, &app.task_store, &legacy)
                .await?
                .context("linked")?;
            assert!(matches!(linked.execution.task_id, 12 | 13));
        } else {
            let error = anyhow::anyhow!("temporary context outage");
            assert!(
                execution::record_failure(
                    &split,
                    None,
                    &input,
                    &error,
                    0,
                    Some(second.execution.version)
                )
                .await?
            );
            let retried = context::load(&split, &app.task_store, &input)
                .await?
                .context("retry")?;
            assert!(
                !execution::record_failure(
                    &split,
                    None,
                    &input,
                    &error,
                    u32::MAX,
                    Some(retried.execution.version)
                )
                .await?
            );
            let row: (String, i64) = mysql
                .fetch_one(
                    "SELECT status,retry_attempt FROM background_executions WHERE id=?",
                    (created.id,),
                )
                .await?;
            assert_eq!(row, ("FAILED".to_owned(), 1));
        }
    }
    mysql
        .execute("UPDATE kinds SET is_active=0 WHERE id=?", (team,))
        .await?;
    let pending = transaction_outcome::run(
        &split,
        async |tx| {
            Ok(Completion::Commit(
                schedule::create_execution(tx, &subscription, schedule::Trigger::Manual).await?,
            ))
        },
        || anyhow::anyhow!("create"),
    )
    .await?;
    let input = model::Execute::new(&subscription, &pending);
    let error = context::load(&split, &app.task_store, &input)
        .await
        .err()
        .context("missing team must fail")?;
    assert!(error.is::<context::Permanent>());
    assert!(!execution::record_failure(&split, None, &input, &error, 0, None).await?);
    let row: (String, String, i64) = mysql
        .fetch_one(
            "SELECT status,error_message,retry_attempt FROM background_executions WHERE id=?",
            (pending.id,),
        )
        .await?;
    assert_eq!(row.0, "FAILED");
    assert!(row.1.contains("team"));
    assert_eq!(row.2, 0);
    Ok(())
}

// The reader has no task tables. Only the existing Bot configuration is read
// through the fixture's unsplit pool during session setup.
async fn verify_recovery(
    mysql: &MysqlService,
    split: &MysqlService,
    subscription: &super::model::Subscription,
    body: &Value,
) -> Result<()> {
    use super::{context, dispatch, execution, model, schedule};
    use crate::transaction_outcome::{self, Completion};
    use wegent_protocol::dispatch::ExecutionRequest;
    let primary = crate::app_test_support::app(mysql.clone());
    let app = crate::app_test_support::app(split.clone());
    for trigger in [
        schedule::Trigger::Manual,
        schedule::Trigger::Scheduled,
        schedule::Trigger::Webhook(body),
    ] {
        let device = matches!(trigger, schedule::Trigger::Manual);
        let mut config = subscription.json.0.clone();
        if device {
            config["spec"]["executionTarget"] =
                json!({"type":"device","device_id":"device-fixture"});
        }
        mysql
            .execute(
                "UPDATE kinds SET json=? WHERE id=?",
                (Json(config), subscription.id),
            )
            .await?;
        let created = transaction_outcome::run(
            split,
            async |tx| {
                Ok(Completion::Commit(
                    schedule::create_execution(tx, subscription, trigger).await?,
                ))
            },
            || anyhow::anyhow!("create execution"),
        )
        .await?;
        let mut input = model::Execute::new(subscription, &created);
        if device {
            input.created = None;
        }
        if created.trigger_type == "webhook" {
            assert!(
                execution::record_failure(
                    split,
                    None,
                    &input,
                    &anyhow::anyhow!("temporary outage"),
                    0,
                    None
                )
                .await?
            );
        }
        let mut data = context::load(split, &app.task_store, &input)
            .await?
            .context("claim")?;
        let (setup, _, _) = context::create(
            primary.resource_lookup(),
            &primary.task_store,
            &primary.erp,
            None,
            &mut data,
        )
        .await?;
        let linked = context::load(split, &app.task_store, &input)
            .await?
            .context("recover linked task")?;
        let resumed = context::pending_session(split, &app.task_store, &linked)
            .await?
            .context("missing pending turn")?;
        assert_eq!(resumed.task_id, setup.task_id);
        assert_eq!(resumed.assistant_subtask_id, setup.assistant_subtask_id);
        assert_eq!(resumed.user_subtask_id, setup.user_subtask_id);
        let deleted = created.trigger_type == "interval";
        if deleted {
            let table = app
                .task_store
                .message_edit_tables(setup.task_id)
                .await?
                .subtasks;
            mysql
                .execute(
                    format!("UPDATE {table} SET executor_deleted_at=1 WHERE id=?"),
                    (setup.assistant_subtask_id,),
                )
                .await?;
        }
        let objects = dispatch::objects::load(split, &app.task_store, &linked, &resumed)
            .await?
            .context("current execution")?;
        assert_eq!(
            objects.task["spec"]["device_id"] == "device-fixture",
            device
        );
        let mut request = ExecutionRequest {
            task_id: setup.task_id,
            subtask_id: setup.assistant_subtask_id,
            is_subscription: true,
            bot: json!([{"shell_type":"Codex"}]),
            ..Default::default()
        };
        let recovery = objects
            .recover_executor(app.dispatch_resources(), &mut request)
            .await;
        if deleted {
            // The fixture executor manager is deliberately unavailable. A missing
            // replica binding must not silently bypass managed recovery.
            let error = recovery.unwrap_err();
            assert_eq!(error.to_string(), "Could not prepare the executor");
            assert!(
                !execution::record_failure(
                    split,
                    None,
                    &input,
                    &error,
                    0,
                    Some(linked.execution.version)
                )
                .await?
            );
        } else {
            assert!(!recovery?);
            assert!(
                state::transition::<_, brz_redis::RedisService>(
                    split,
                    None,
                    created.id,
                    "COMPLETED",
                    Some("done"),
                    None
                )
                .await?
            );
        }
        assert!(
            dispatch::objects::load(split, &app.task_store, &linked, &resumed)
                .await?
                .is_none()
        );
        assert!(
            context::load(split, &app.task_store, &input)
                .await?
                .is_none()
        );
        let result: (String, i64, i64) = mysql
            .fetch_one(
                "SELECT status,task_id,retry_attempt FROM background_executions WHERE id=?",
                (created.id,),
            )
            .await?;
        assert_eq!(
            result,
            (
                if deleted {
                    "FAILED".into()
                } else {
                    "COMPLETED".into()
                },
                setup.task_id,
                i64::from(created.trigger_type == "webhook")
            )
        );
    }
    Ok(())
}
