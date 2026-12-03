// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use chrono::NaiveDateTime;
use serde_json::{Value, json};

use super::store::Arrangement;
use crate::AppState;

// The subscription execution row owns the public run ID and history. The Kind
// record indexes the request and stores the device receipt fields that have no
// equivalent in BackgroundExecution. Terminal metadata remains readable.
const FROM: &str = " FROM background_executions r JOIN kinds m ON m.name=r.trigger_reason \
    AND m.kind='WeworkAutomationRun' AND m.namespace='default' AND m.user_id=r.user_id";
const COLUMNS: &str = "r.id,r.subscription_id AS automation_id,r.user_id, \
    CAST(m.json->>'$.deviceRecordId' AS SIGNED) AS device_record_id, CAST(m.json->>'$.deviceId' AS CHAR CHARACTER SET utf8mb4) AS device_id, \
    CAST(m.json->>'$.definitionVersion' AS SIGNED) AS definition_version,CAST(m.json->>'$.trigger' AS CHAR CHARACTER SET utf8mb4) AS trigger_type, \
    CAST(m.json->>'$.scheduledFor' AS DATETIME(6)) AS scheduled_for, CAST(NULLIF(m.json->>'$.taskId','null') AS CHAR CHARACTER SET utf8mb4) AS task_id, \
    CAST(NULLIF(m.json->>'$.runtimeInstanceId','null') AS CHAR CHARACTER SET utf8mb4) AS runtime_instance_id,CAST(m.json->>'$.status' AS CHAR CHARACTER SET utf8mb4) AS status, \
    NULLIF(r.error_message,'') AS reason,r.created_at,r.updated_at";

#[derive(Debug, FromMysqlRow)]
pub(super) struct Run {
    pub id: i64,
    pub automation_id: i64,
    pub user_id: i64,
    pub device_record_id: i64,
    pub device_id: String,
    pub definition_version: i64,
    pub trigger_type: String,
    pub scheduled_for: NaiveDateTime,
    pub task_id: Option<String>,
    pub runtime_instance_id: Option<String>,
    pub status: String,
    pub reason: Option<String>,
    pub created_at: NaiveDateTime,
    pub updated_at: NaiveDateTime,
}

impl Run {
    pub fn response(&self, name: &str) -> Value {
        json!({
            "id":self.id.to_string(),"automationId":name,"source":"cloud",
            "scheduledFor":self.scheduled_for.and_utc(),"trigger":self.trigger_type,
            "status":if self.status == "dispatching" { "pending" } else { &self.status },
            "taskId":self.task_id,"deviceId":self.device_id,"error":self.reason,
            "createdAt":self.created_at.and_utc(),"updatedAt":self.updated_at.and_utc()
        })
    }
}

pub(super) struct NewRun<'a> {
    pub trigger: &'a str,
    pub key: &'a str,
    pub scheduled_for: NaiveDateTime,
    pub time: NaiveDateTime,
    pub updated_at: Option<NaiveDateTime>,
    pub status: &'a str,
    pub reason: Option<&'a str>,
}

fn execution_status(status: &str) -> &'static str {
    match status {
        "pending" => "PENDING",
        "dispatching" | "running" => "RUNNING",
        "succeeded" => "COMPLETED",
        "cancelled" | "skipped" => "CANCELLED",
        _ => "FAILED",
    }
}

pub(super) async fn runs(app: &AppState, row: &Arrangement, before: i64) -> MysqlResult<Vec<Run>> {
    app.mysql.with_transaction(async |tx| {
        tx.fetch_all(
            format!("SELECT {COLUMNS}{FROM} WHERE r.subscription_id=? AND r.user_id=? AND r.id<? AND r.trigger_type='wework' ORDER BY r.id DESC LIMIT 100"),
            (row.id, row.user_id, before),
        ).await
    }).await
}

pub(super) async fn run(app: &AppState, id: i64) -> MysqlResult<Option<Run>> {
    app.mysql
        .fetch_optional(
            format!("SELECT {COLUMNS}{FROM} WHERE r.id=? AND r.trigger_type='wework'"),
            (id,),
        )
        .await
}

pub(super) async fn run_on(tx: &mut impl MysqlTransaction, id: i64) -> MysqlResult<Option<Run>> {
    tx.fetch_optional(
        format!("SELECT {COLUMNS}{FROM} WHERE r.id=? AND r.trigger_type='wework'"),
        (id,),
    )
    .await
}

pub(super) async fn existing(
    tx: &mut impl MysqlTransaction,
    arrangement_id: i64,
    owner: i64,
    key: &str,
) -> MysqlResult<Option<i64>> {
    let name = super::stable_name(&[&arrangement_id.to_string(), key]);
    let row: Option<(i64,)> = tx
        .fetch_optional(
            "SELECT CAST(json->>'$.runId' AS SIGNED) FROM kinds \
         WHERE user_id=? AND kind='WeworkAutomationRun' AND namespace='default' AND name=?",
            (owner, name),
        )
        .await?;
    Ok(row.map(|(id,)| id))
}

pub(super) struct RunTarget<'a> {
    pub arrangement_id: i64,
    pub owner: i64,
    pub device_record_id: i64,
    pub device_id: &'a str,
    pub definition_version: i64,
}

pub(super) async fn insert_run(
    tx: &mut impl MysqlTransaction,
    arrangement: &Arrangement,
    device_id: &str,
    mut run: NewRun<'_>,
) -> MysqlResult<i64> {
    if run.status == "pending" {
        let overlapping: Option<(i64,)> = tx
            .fetch_optional(
                "SELECT id FROM background_executions WHERE subscription_id=? AND user_id=? \
             AND trigger_type='wework' AND status IN ('PENDING','RUNNING') LIMIT 1",
                (arrangement.id, arrangement.user_id),
            )
            .await?;
        if overlapping.is_some() {
            run.status = "skipped";
            run.reason = Some("previous_run_active");
        }
    }
    insert(
        tx,
        RunTarget {
            arrangement_id: arrangement.id,
            owner: arrangement.user_id,
            device_record_id: arrangement.device_record_id,
            device_id,
            definition_version: arrangement.execution_version,
        },
        run,
        None,
    )
    .await
}

/// The caller holds the owner or subscription lock for the entire write.
pub(super) async fn insert(
    tx: &mut impl MysqlTransaction,
    target: RunTarget<'_>,
    run: NewRun<'_>,
    task_id: Option<&str>,
) -> MysqlResult<i64> {
    if let Some(id) = existing(tx, target.arrangement_id, target.owner, run.key).await? {
        return Ok(id);
    }
    let name = super::stable_name(&[&target.arrangement_id.to_string(), run.key]);
    let result = tx.execute(
        "INSERT INTO background_executions (user_id,subscription_id,task_id,inbox_message_id,trigger_type, \
         trigger_reason,prompt,status,result_summary,error_message,retry_attempt,version,started_at,completed_at,created_at,updated_at) \
         VALUES (?,?,0,0,'wework',?,'',?,'',?,0,0,?,?,?,?)",
        (target.owner,target.arrangement_id,name.as_str(),execution_status(run.status),
         run.reason.unwrap_or_default(),run.time,run.updated_at.unwrap_or(run.time),run.time,run.updated_at.unwrap_or(run.time)),
    ).await?;
    let id = result.last_insert_id as i64;
    let active = run.status == "pending";
    let metadata = Json(json!({
        "runId":id,"deviceRecordId":target.device_record_id,"deviceId":target.device_id,
        "definitionVersion":target.definition_version,"trigger":run.trigger,"scheduledFor":run.scheduled_for,
        "status":run.status,"taskId":task_id,"checkAfter":active.then_some(run.time),
    }));
    tx.execute(
        "INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) \
         VALUES (?,'WeworkAutomationRun','default',?,?,?,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6))",
        (target.owner, name, metadata, active),
    )
    .await?;
    Ok(id)
}

#[derive(FromMysqlRow)]
pub(super) struct Check {
    pub id: i64,
    pub metadata_id: i64,
}

pub(super) async fn due_checks(
    app: &AppState,
    after: i64,
    cutoff: NaiveDateTime,
    limit: i64,
) -> MysqlResult<Vec<Check>> {
    app.mysql
        .fetch_all(
            "SELECT CAST(json->>'$.runId' AS SIGNED) AS id,id AS metadata_id FROM kinds \
         WHERE kind='WeworkAutomationRun' AND namespace='default' AND is_active AND id>? \
         AND CAST(json->>'$.checkAfter' AS DATETIME(6))<=? ORDER BY id LIMIT ?",
            (after, cutoff, limit),
        )
        .await
}

pub(super) async fn reserve(
    tx: &mut impl MysqlTransaction,
    run: &Run,
    task_id: &str,
    runtime_instance_id: Option<&str>,
    token: &str,
) -> MysqlResult<bool> {
    let result = tx.execute(
        "UPDATE background_executions r JOIN kinds m ON m.name=r.trigger_reason \
                 AND m.user_id=r.user_id AND m.kind='WeworkAutomationRun' AND m.namespace='default' \
                 SET r.status='RUNNING',m.json=JSON_SET(m.json,'$.status','dispatching','$.taskId',?, \
                     '$.runtimeInstanceId',?,'$.admission',?,'$.checkAfter',UTC_TIMESTAMP(6)+INTERVAL 30 SECOND) \
                 WHERE r.id=? AND r.trigger_type='wework' AND m.is_active AND m.json->>'$.status'=?",
        (task_id,runtime_instance_id,super::stable_name(&[token]),run.id,run.status.as_str()),
    ).await?;
    Ok(result.rows_affected > 0)
}

pub(super) async fn has_admission(
    tx: &mut impl MysqlTransaction,
    run: &Run,
    token: &str,
) -> MysqlResult<bool> {
    let found: Option<(i64,)> = tx
        .fetch_optional(
            format!(
                "SELECT r.id{FROM} WHERE r.id=? AND r.user_id=? AND r.trigger_type='wework' \
                 AND m.is_active AND m.json->>'$.status'='dispatching' AND m.json->>'$.admission'=?"
            ),
            (run.id, run.user_id, super::stable_name(&[token])),
        )
        .await?;
    Ok(found.is_some())
}

pub(super) async fn recheck(app: &AppState, run: &Run) -> MysqlResult<()> {
    app.mysql
        .execute(
            "UPDATE background_executions r JOIN kinds m ON m.name=r.trigger_reason \
         AND m.user_id=r.user_id AND m.kind='WeworkAutomationRun' AND m.namespace='default' \
         SET m.json=JSON_SET(m.json,'$.checkAfter',UTC_TIMESTAMP(6)+INTERVAL 30 SECOND) \
         WHERE r.id=? AND r.trigger_type='wework' AND m.is_active AND m.json->>'$.status'=?",
            (run.id, run.status.as_str()),
        )
        .await?;
    Ok(())
}

pub(super) async fn status(
    app: &AppState,
    run: &Run,
    status: &str,
    reason: Option<&str>,
    recheck: bool,
) -> MysqlResult<()> {
    app.mysql.execute(
        "UPDATE background_executions r JOIN kinds m ON m.name=r.trigger_reason \
         AND m.user_id=r.user_id AND m.kind='WeworkAutomationRun' AND m.namespace='default' \
         SET r.status=?,r.error_message=?,r.updated_at=UTC_TIMESTAMP(6), \
             r.completed_at=IF(?,r.completed_at,UTC_TIMESTAMP(6)),m.is_active=?, \
             m.json=JSON_SET(m.json,'$.status',?,'$.checkAfter',IF(?,UTC_TIMESTAMP(6)+INTERVAL 30 SECOND,NULL)) \
         WHERE r.id=? AND r.trigger_type='wework' AND m.is_active AND m.json->>'$.status'=?",
        (execution_status(status),reason.unwrap_or_default(),recheck,recheck,status,recheck,run.id,run.status.as_str()),
    ).await?;
    Ok(())
}

pub(super) async fn supersede_pending(tx: &mut impl MysqlTransaction, id: i64) -> MysqlResult<()> {
    tx.execute(
        "UPDATE background_executions r JOIN kinds m ON m.name=r.trigger_reason \
         AND m.user_id=r.user_id AND m.kind='WeworkAutomationRun' AND m.namespace='default' \
         SET r.status='CANCELLED',r.error_message='configuration_changed', \
             r.updated_at=UTC_TIMESTAMP(6),r.completed_at=UTC_TIMESTAMP(6),m.is_active=false, \
             m.json=JSON_SET(m.json,'$.status','cancelled','$.checkAfter',NULL) \
         WHERE r.subscription_id=? AND r.trigger_type='wework' AND r.status='PENDING' AND m.is_active",
        (id,),
    ).await?;
    Ok(())
}

pub(super) async fn remove_device(
    tx: &mut impl MysqlTransaction,
    owner: i64,
    device_record_id: i64,
) -> MysqlResult<()> {
    tx.execute(
        "UPDATE background_executions r JOIN kinds m ON m.name=r.trigger_reason \
         AND m.user_id=r.user_id AND m.kind='WeworkAutomationRun' AND m.namespace='default' \
         SET r.status=IF(r.status='PENDING','CANCELLED','FAILED'),r.error_message='device_removed', \
             r.updated_at=UTC_TIMESTAMP(6),r.completed_at=UTC_TIMESTAMP(6),m.is_active=false, \
             m.json=JSON_SET(m.json,'$.status',IF(m.json->>'$.status'='pending','cancelled','needs_attention'),'$.checkAfter',NULL) \
         WHERE r.user_id=? AND r.trigger_type='wework' AND m.is_active AND CAST(m.json->>'$.deviceRecordId' AS SIGNED)=?",
        (owner,device_record_id),
    ).await?;
    Ok(())
}
