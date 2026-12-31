// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    Target, db_error,
    inspect::{Check, Inspection},
};
use crate::{http_compat::FastApiError, plugin_publications::create::event_id};
use brz_mysql::{Json, MysqlTransaction};

const EVENT_INSERT: &str = "INSERT INTO plugin_publication_events \
    (revision_id,event_type,actor_type,actor_id,actor_name,message,payload_json,external_event_id,created_at) VALUES ";

pub(super) async fn failure(
    tx: &mut impl MysqlTransaction,
    target: Target,
    id: i64,
    code: &'static str,
    message: &str,
) -> Result<(), FastApiError> {
    tx.execute(
        "UPDATE plugin_publication_requests SET aggregate_status='automatic_check_failed',risk_level='critical',\
         updated_at=UTC_TIMESTAMP(6) WHERE id=?",(target.request_id,)
    ).await.map_err(db_error)?;
    tx.execute(
        "UPDATE plugin_publication_revisions SET status='automatic_check_failed',\
         completed_at=UTC_TIMESTAMP(6),updated_at=UTC_TIMESTAMP(6) WHERE id=?",
        (id,),
    )
    .await
    .map_err(db_error)?;
    let check = Check {
        code,
        title: "Snapshot validation",
        severity: "blocker",
        status: "failed",
        summary: message.chars().take(1000).collect(),
        evidence: vec![],
        execution_environment: "backend",
        acknowledgement_required: false,
    };
    replace_checks(tx, id, std::slice::from_ref(&check)).await?;
    tx.execute(
        format!(
            "{EVENT_INSERT}(?,'automatic_checks.failed','system',?,'',?,'{{}}',?,UTC_TIMESTAMP(6))"
        ),
        (id, target.user_id, check.summary, event_id()),
    )
    .await
    .map_err(db_error)?;
    Ok(())
}

pub(super) async fn submission(
    tx: &mut impl MysqlTransaction,
    target: Target,
    id: i64,
    digest: &str,
    key: &str,
    release_id: i64,
    report: &Inspection,
) -> Result<(), FastApiError> {
    tx.execute(
        "UPDATE plugin_publication_requests SET aggregate_status=?,risk_level=?,\
         submitted_at=IF(submitted_at=?,UTC_TIMESTAMP(6),submitted_at),updated_at=UTC_TIMESTAMP(6) WHERE id=?",
        (report.status,report.risk_level,super::super::EPOCH_TIME,target.request_id)
    ).await.map_err(db_error)?;
    tx.execute(
        "UPDATE plugin_publication_revisions SET manifest_snapshot=?,package_entries_json=?,\
         package_entry_count=?,capabilities_json=?,storage_key=?,source_tree_sha256=?,\
         status=?,source_release_id=?,completed_at=UTC_TIMESTAMP(6),updated_at=UTC_TIMESTAMP(6) WHERE id=?",
        (Json(&report.manifest_snapshot),Json(&report.package_entries),report.package_entry_count as i64,
        Json(&report.capabilities),key,report.source_tree_sha256.as_str(),report.status,release_id,id)
    ).await.map_err(db_error)?;
    replace_checks(tx, id, &report.checks).await?;
    let submitted = format!(
        "Revision {} submitted with immutable snapshot {digest}",
        target.revision
    );
    let completed = if report.status == "awaiting_admin" {
        "Automatic checks completed"
    } else {
        "Automatic checks found blocking issues"
    };
    tx.execute(
        format!(
            "{EVENT_INSERT}(?,'revision.submitted','user',?,'',?,'{{}}',?,UTC_TIMESTAMP(6)),\
            (?,'automatic_checks.completed','system',0,'',?,'{{}}',?,UTC_TIMESTAMP(6))"
        ),
        (
            id,
            target.user_id,
            submitted,
            event_id(),
            id,
            completed,
            event_id(),
        ),
    )
    .await
    .map_err(db_error)?;
    Ok(())
}

async fn replace_checks(
    tx: &mut impl MysqlTransaction,
    id: i64,
    checks: &[Check],
) -> Result<(), FastApiError> {
    tx.execute(
        "DELETE FROM plugin_publication_checks WHERE revision_id=?",
        (id,),
    )
    .await
    .map_err(db_error)?;
    if checks.is_empty() {
        return Ok(());
    }
    let mut sql = String::from(
        "INSERT INTO plugin_publication_checks \
        (revision_id,stage,check_code,title,severity,status,summary,evidence_json,execution_environment,\
         job_url,acknowledgement_required,acknowledged,acknowledged_by_user_id,created_at,updated_at) VALUES ",
    );
    let mut args = Vec::with_capacity(checks.len() * 7);
    for (index, c) in checks.iter().enumerate() {
        if index != 0 {
            sql.push(',');
        }
        let required = u8::from(c.acknowledgement_required);
        sql.push_str(&format!(
            "({id},'automatic',?,?,?,?,?,?,?,'',{required},0,0,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6))"
        ));
        args.extend([
            c.code.to_string(),
            c.title.to_string(),
            c.severity.to_string(),
            c.status.to_string(),
            c.summary.chars().take(1000).collect(),
            serde_json::to_string(&c.evidence).map_err(db_error)?,
            c.execution_environment.to_string(),
        ]);
    }
    tx.execute(sql, args).await.map_err(db_error)?;
    Ok(())
}
