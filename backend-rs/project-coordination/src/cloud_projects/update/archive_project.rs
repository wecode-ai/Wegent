// SPDX-License-Identifier: Apache-2.0

use super::*;
use brz_http_server::{Query, Response};
use brz_mysql::MysqlResult;

#[derive(serde::Deserialize)]
struct ArchiveQuery {
    version: Option<String>,
}

impl ArchiveQuery {
    fn version(&self) -> Result<i64, FastApiError> {
        let Some(raw) = self.version.as_deref() else {
            return Err(FastApiError::request_validation(
                serde_json::json!([{"type":"missing","loc":["query","version"],"msg":"Field required","input":null}]),
            ));
        };
        raw.trim().parse().map_err(|_|FastApiError::request_validation(serde_json::json!([{"type":"int_parsing","loc":["query","version"],"msg":"Input should be a valid integer, unable to parse string as an integer","input":raw}])))
    }
}

#[brz_http_server::delete("/api/v1/projects/:project_id", group = project_coordination)]
async fn archive_project_alias(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    #[auth] user: SessionUser,
    query: Query<ArchiveQuery>,
) -> Result<Response, FastApiError> {
    archive_project(state, project_id, user, query).await
}

#[brz_http_server::delete("/api/v1/cloud-projects/:project_id", group = project_coordination)]
async fn archive_project(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    #[auth] user: SessionUser,
    query: Query<ArchiveQuery>,
) -> Result<Response, FastApiError> {
    let number = parse_project_id(project_id)?;
    let version = query.version()?;
    let access: Option<(Option<i64>, Option<i64>)> = state
        .mysql
        .fetch_optional(
            crate::cloud_projects::project_permission_statement(user.id, number),
            (),
        )
        .await
        .map_err(internal_error)?;
    require_maintainer(
        access
            .and_then(|(_, priority)| priority)
            .ok_or_else(cloud_project_not_found)?,
    )?;
    let id = number.to_string();
    state
        .mysql
        .with_transaction(async |tx| archive(tx, &id, user.id, version).await)
        .await
        .map_err(map_update_error)?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

async fn archive(
    tx: &mut impl MysqlTransaction,
    project: &str,
    user: i32,
    version: i64,
) -> MysqlResult<()> {
    let changed = tx
        .execute(
            "UPDATE loop_items SET status='archived',version=version+1,updated_at=UTC_TIMESTAMP(6)
        WHERE id=? AND resource_type='project' AND status='active' AND version=?",
            (project, version),
        )
        .await?;
    if changed.rows_affected != 1 {
        return Err(conflict());
    }
    tx.execute("UPDATE loop_items SET deleted_at=UTC_TIMESTAMP(6),status='disabled',due_at=DEFAULT(due_at),
        updated_by_user_id=?,version=version+1,updated_at=UTC_TIMESTAMP(6)
        WHERE cloud_project_id=? AND resource_type='automation_rule' AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))",(user,project)).await?;
    cancel_executions(tx, project).await?;
    cancel_runs(tx, project).await
}

async fn cancel_executions(tx: &mut impl MysqlTransaction, project: &str) -> MysqlResult<()> {
    use crate::project_execution::stop_reason::PROJECT_ARCHIVED;
    // A managed claim may already own a Task before its first observation.
    tx.execute("UPDATE loop_item_executions SET status='cancelled',completed_at=UTC_TIMESTAMP(6),
        observed_state='cancelled',observed_at=UTC_TIMESTAMP(6),sync_state='in_sync',
        termination_reason='cancelled_before_start',lease_expires_at='1970-01-01 00:00:01',error_message='',
        execution_note=?,version=version+1,updated_at=UTC_TIMESTAMP(6)
        WHERE cloud_project_id=? AND (status IN ('waiting_runtime','pending_approval','queued')
        OR (status='claimed' AND (start_requested_at IS NULL OR start_requested_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
        AND NOT (execution_environment='wegent' AND COALESCE(runtime_task_id,'')<>'')))",(PROJECT_ARCHIVED,project)).await?;
    tx.execute("UPDATE loop_item_executions SET status='cancel_requested',cancel_requested_at=UTC_TIMESTAMP(6),
        sync_state='pending',execution_note=?,version=version+1,updated_at=UTC_TIMESTAMP(6)
        WHERE cloud_project_id=? AND status IN ('claimed','running')",(PROJECT_ARCHIVED,project)).await?;
    Ok(())
}

async fn cancel_runs(tx: &mut impl MysqlTransaction, project: &str) -> MysqlResult<()> {
    // A bound continuation is not owned by this run. Wait for runtime acknowledgement
    // when an execution has a pending stop, even if its device is offline.
    tx.execute("UPDATE loop_items r LEFT JOIN tasks t ON r.backend_task_id>0 AND t.id=r.backend_task_id
        AND t.user_id=r.created_by_user_id AND t.json->>'$.metadata.labels.source'='project_automation'
        AND t.json->>'$.metadata.labels.projectAutomationRunId'=r.id
        AND t.json->>'$.metadata.labels.weworkSpaceProjectId'=r.cloud_project_id
        SET r.status=IF(t.id IS NULL,'cancelled','cancel_requested'),
        r.due_at=IF(t.id IS NULL,r.due_at,UTC_TIMESTAMP(6)),
        r.completed_at=IF(t.id IS NULL,UTC_TIMESTAMP(6),r.completed_at),
        r.version=r.version+1,r.updated_at=UTC_TIMESTAMP(6)
        WHERE r.cloud_project_id=? AND r.resource_type='automation_run'
        AND r.status IN ('pending','queued','waiting_runtime','waiting_device','running')
        AND (r.deleted_at IS NULL OR r.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
        AND NOT EXISTS (SELECT 1 FROM loop_item_executions e WHERE e.automation_run_id=r.id AND e.status='cancel_requested')",(project,)).await?;
    Ok(())
}

#[test]
fn registers_versioned_project_archive() {
    assert!(
        crate::registered_routes()
            .iter()
            .any(
                |(path, methods)| *path == "/api/v1/cloud-projects/:project_id" && methods & 1 != 0
            )
    );
    for version in [None, Some("bad".into())] {
        assert!(ArchiveQuery { version }.version().is_err());
    }
}
