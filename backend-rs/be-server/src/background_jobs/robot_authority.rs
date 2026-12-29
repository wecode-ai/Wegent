// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Host callbacks for revoking queued and running work.
use super::{QueueScan, model::Execution};
use anyhow::Result;
use brz_redis::RedisService;
use wegent_project_coordination::loop_item_executions::{SweepAuthority, sweep_revoked_work};
pub(crate) use wegent_project_execution::authority::{
    ClaimingDevice, authorized, authorized_context_on, authorized_for_claim,
    authorized_for_claim_on, authorized_on, infrastructure,
};
use wegent_project_execution::{agents, binding};
use wegent_project_notifications::IssueImRecipientResolver;

#[async_trait::async_trait]
impl SweepAuthority for QueueScan {
    async fn team_ready(
        &self,
        team: &wegent_resource_store::kind_rows::KindRow,
        user_id: i32,
    ) -> brz_mysql::MysqlResult<bool> {
        match agents::scan_readiness(
            self.queue.resource_lookup(),
            self.kind_cache_redis.as_ref(),
            team,
            i64::from(user_id),
        )
        .await
        {
            Ok(()) => Ok(true),
            Err(error) if infrastructure(&error) => Err(brz_mysql::MysqlError::InvalidQuery {
                reason: error.to_string(),
            }),
            Err(_) => Ok(false),
        }
    }

    async fn binding_current(&self, row: &Execution) -> brz_mysql::MysqlResult<bool> {
        // Coordination authority is checked in its own fresh session.
        match binding::require_execution_binding(
            &self.queue.mysql,
            &row.cloud_project_id,
            row.assigner_user_id,
            &row.context(),
        )
        .await
        {
            Ok(()) => Ok(true),
            Err(error) if infrastructure(&error) => Err(brz_mysql::MysqlError::InvalidQuery {
                reason: error.to_string(),
            }),
            Err(_) => Ok(false),
        }
    }
}

pub(super) async fn revoke(
    mysql: &brz_mysql::MysqlService,
    redis: Option<&RedisService>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    row: &Execution,
) -> Result<Option<Execution>> {
    let note = format!(
        "{}issue_or_resource_unavailable",
        wegent_project_coordination::loop_item_executions::REVOCATION_NOTE_PREFIX
    );
    super::state::cancel(mysql, redis, issue_im_recipient, row, &note).await
}

pub(super) async fn sweep(scan: &QueueScan) -> Result<Vec<i64>> {
    Ok(sweep_revoked_work(&scan.queue.mysql, scan.queue.redis.as_ref(), scan).await?)
}

#[cfg(test)]
pub(crate) async fn verify_revocation_sweep(mysql: &brz_mysql::MysqlService) -> Result<()> {
    let app = crate::app_test_support::app(mysql.clone());
    for status in ["queued", "running"] {
        mysql.execute(
            "INSERT INTO loop_item_executions(loop_item_id, cloud_project_id, status, execution_payload, error_message)
             VALUES ('missing-issue', '900001', ?, JSON_OBJECT('origin_context',JSON_OBJECT('dispatch_role','member')), '')",
            (status,),
        ).await?;
    }
    // A missing project denies both attempts. Only delivered work requires a stop.
    let ids = sweep(app.queue_scan()).await?;
    use wegent_project_coordination::project_execution::COLUMNS;
    let rows: Vec<Execution> = mysql.fetch_all(
        format!("SELECT {COLUMNS} FROM loop_item_executions WHERE loop_item_id='missing-issue' ORDER BY id"),
        (),
    ).await?;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].status, "cancelled");
    assert_eq!(rows[1].status, "cancel_requested");
    let id = rows[1].id;
    assert!(ids.contains(&id));
    use wegent_project_coordination::loop_item_executions::refresh_cancellations;
    let current = mysql
        .with_transaction(async |tx| refresh_cancellations(tx, &[id, rows[0].id]).await)
        .await?;
    assert_eq!(current.len(), 1);
    assert_eq!(current[0].id, id);
    assert!(!sweep(app.queue_scan()).await?.contains(&id));
    mysql.execute(
        "UPDATE loop_item_executions SET cancel_requested_at=UTC_TIMESTAMP()-INTERVAL 2 HOUR,
         next_dispatch_at=UTC_TIMESTAMP(), observed_state='running', observed_at=UTC_TIMESTAMP() WHERE id=?",
        (id,),
    ).await?;
    assert!(sweep(app.queue_scan()).await?.contains(&id));
    mysql
        .with_transaction(async |tx| {
            let current = refresh_cancellations(tx, &[id]).await?;
            assert_eq!(current.len(), 1);
            assert!(refresh_cancellations(tx, &[id]).await?.is_empty());
            Ok(())
        })
        .await?;
    let (delay,): (i64,) = mysql.fetch_one(
        "SELECT TIMESTAMPDIFF(SECOND,UTC_TIMESTAMP(),next_dispatch_at) FROM loop_item_executions
         WHERE id=? AND status='cancel_requested'", (id,),
    ).await?;
    assert!((3500..=3600).contains(&delay));
    for row in rows {
        assert!(super::model::revoked_cancellation(
            &row.status,
            &row.execution_note
        ));
        assert!(row.intent().get("assignment_result").is_none());
    }
    Ok(())
}
