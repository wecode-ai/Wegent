// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Authorize a workspace environment for a cloud project.

use super::super::write_input::positive_id;
use brz_http_server::{Response, StatusCode};
use brz_mysql::{FromMysqlRow, Mysql, MysqlResult, MysqlRow, MysqlTransaction, RequestMysql};
use serde_json::Value;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::flexible_auth::FlexibleUser;

use crate::board_snapshot::repository::has_permission;
use crate::cloud_projects::{cloud_project_not_found, parse_project_id};

use super::{
    ExecutionEnvironmentRow, FastApiError, ProjectState, execution_environment_statuses,
    internal_execution_error,
};

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/execution-environments", group = project_coordination)]
async fn add_execution_environment(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let project_id = parse_project_id(project_id)?;
    let device_id = positive_id(&body, "device_id")?;
    let workspace = maintainer_workspace(&mysql, project_id, user.id).await?;
    let workspace_id = workspace.filter(|id| *id != 0).ok_or_else(|| {
        FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Project is not attached to a Workspace",
        )
    })?;

    let device = read_device(&mysql, device_id)
        .await
        .map_err(internal_execution_error)?
        .filter(|device| device.is_active)
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::NOT_FOUND, "Execution environment not found")
        })?;
    let grant_id =
        insert_device_grant(&mysql, device_id, workspace_id, project_id, user.0.id).await?;
    let presence = execution_environment_statuses(state, &[device]).await;
    let status = presence
        .into_iter()
        .next()
        .map_or_else(|| "offline".to_owned(), |(_, status)| status);
    // The new grant must be visible to the response even when replicas lag.
    let (view, lease) = transaction_outcome::run_until_response(
        &state.mysql,
        move |tx| {
            Box::pin(async move {
                let view = reload_environment(tx, grant_id, device_id, workspace_id, &status)
                    .await
                    .map_err(internal_execution_error)?;
                Ok(Completion::Rollback(view))
            })
        },
        FastApiError::internal,
    )
    .await;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        lease.hold(serde_json::to_vec(&view?).map_err(|_| FastApiError::internal())?),
    )
    .content_type("application/json"))
}

#[brz_http_server::post("/api/v1/projects/:project_id/execution-environments", group = project_coordination)]
async fn add_execution_environment_alias(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<Response, FastApiError> {
    add_execution_environment(state, mysql, project_id, user, body).await
}

async fn maintainer_workspace(
    mysql: &impl Mysql,
    project_id: i64,
    user: i32,
) -> Result<Option<i64>, FastApiError> {
    let access: Option<(Option<i64>, Option<i64>)> = mysql
        .fetch_optional(
            crate::cloud_projects::project_permission_statement(user, project_id),
            (),
        )
        .await
        .map_err(internal_execution_error)?;
    let Some((workspace, Some(priority))) = access else {
        return Err(cloud_project_not_found());
    };
    let role =
        crate::cloud_projects::role_for_priority(priority).ok_or_else(cloud_project_not_found)?;
    if !has_permission(role, "Maintainer") {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    Ok(workspace)
}

#[brz_http_server::delete("/api/v1/projects/:project_id/execution-environments/:device_id",group=project_coordination)]
async fn remove_execution_environment_alias(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    device_id: &str,
    #[auth] user: FlexibleUser,
) -> Result<Response, FastApiError> {
    remove_execution_environment(state, project_id, device_id, user).await
}

#[brz_http_server::delete("/api/v1/cloud-projects/:project_id/execution-environments/:device_id",group=project_coordination)]
async fn remove_execution_environment(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    device_id: &str,
    #[auth] user: FlexibleUser,
) -> Result<Response, FastApiError> {
    let project = parse_project_id(project_id)?;
    let device = crate::cloud_projects::read::parse_path_id("device_id", device_id)?;
    maintainer_workspace(&state.mysql, project, user.id).await?;
    let pending = state
        .mysql
        .with_transaction(async |tx| {
            let removed = tx
                .execute(
                    "DELETE FROM resource_members WHERE resource_type='Device' AND resource_id=?
            AND entity_type='project' AND entity_id=? AND status='approved'",
                    (device, project.to_string()),
                )
                .await?;
            if removed.rows_affected == 0 {
                return Ok(None);
            }
            crate::loop_item_executions::revoke_unauthorized_project_work(
                tx, state, project, user.id, None, None,
            )
            .await
            .map(Some)
        })
        .await
        .map_err(internal_execution_error)?
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::NOT_FOUND,
                "Project execution environment not found",
            )
        })?;
    pending
        .publish(state)
        .await
        .map_err(internal_execution_error)?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

async fn read_device<M: Mysql>(
    mysql: &M,
    device_id: i64,
) -> MysqlResult<Option<ExecutionEnvironmentRow>> {
    let row: Option<MysqlRow> = mysql.fetch_optional(device_sql(device_id), ()).await?;
    let Some(row) = row else {
        return Ok(None);
    };
    device_from_row(row)
}

fn device_sql(device_id: i64) -> String {
    format!(
        "SELECT kinds.id AS kinds_id, kinds.kind AS kinds_kind, kinds.is_active AS kinds_is_active, \
        kinds.user_id AS kinds_user_id, kinds.name AS kinds_name, kinds.json AS kinds_json, \
        kinds.updated_at AS kinds_updated_at FROM kinds WHERE kinds.id = {device_id}"
    )
}

fn device_from_row(row: MysqlRow) -> MysqlResult<Option<ExecutionEnvironmentRow>> {
    if row.get_required::<String>("kinds_kind")? != "Device" {
        return Ok(None);
    }
    Ok(Some(ExecutionEnvironmentRow {
        invited_by_user_id: 0,
        grant_created_at: None,
        id: row.get_required("kinds_id")?,
        is_active: row.get_required("kinds_is_active")?,
        device_user_id: row.get_required("kinds_user_id")?,
        name: row.get_required("kinds_name")?,
        json: row.get_required("kinds_json")?,
        updated_at: row.get("kinds_updated_at")?,
    }))
}

fn grant_conflict() -> FastApiError {
    FastApiError::detail(
        StatusCode::CONFLICT,
        "Execution environment is already available in this Project",
    )
}

async fn insert_device_grant<M: Mysql>(
    mysql: &M,
    device_id: i64,
    workspace_id: i64,
    project_id: i64,
    user_id: i32,
) -> Result<u64, FastApiError> {
    let requested_at = chrono::Utc::now().format("%Y-%m-%d %H:%M:%S%.6f");
    let sql = format!(
        "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, entity_display_name, \
         user_id, `role`, status, invited_by_user_id, share_link_id, reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, updated_at) \
         VALUES ('Device', {device_id}, 'project', '{project_id}', '', 0, 'Developer', 'approved', \
         {user_id}, 0, 0, '1970-01-01 00:00:00', 0, '{requested_at}', now(), now())"
    );
    let result = mysql
        .with_transaction(async |tx| {
            // Serialize explicit reauthorization with workspace member removal.
            // A rejected project grant can only be restored after the device
            // owner has shared the device with the workspace again.
            let grants: Option<(Option<i64>, Option<String>)> = tx.fetch_optional(
                "SELECT p.id, p.status FROM resource_members w
                 LEFT JOIN resource_members p ON p.resource_type='Device' AND p.resource_id=w.resource_id
                   AND p.entity_type='project' AND p.entity_id=?
                 WHERE w.resource_type='Device' AND w.resource_id=? AND w.entity_type='workspace'
                   AND w.entity_id=? AND w.status='approved' FOR UPDATE",
                (project_id.to_string(), device_id, workspace_id.to_string())
            ).await?;
            match grants {
                None => Ok(Err(FastApiError::forbidden(
                    "Share the environment with this Workspace before authorizing it for a Project",
                ))),
                Some((None, _)) => Ok(Ok(tx.execute(sql, ()).await?.last_insert_id)),
                Some((Some(id), Some(status))) if status == "rejected" => {
                    tx.execute(
                        "UPDATE resource_members SET status='approved', role='Developer',
                         invited_by_user_id=?,requested_at=NOW(),updated_at=NOW() WHERE id=?",
                        (user_id, id),
                    ).await?;
                    Ok(Ok(id as u64))
                }
                Some(_) => Ok(Err(grant_conflict())),
            }
        })
        .await;
    match result {
        Ok(grant) => grant,
        Err(error) if error.is_duplicate_key() => Err(grant_conflict()),
        Err(error) => Err(internal_execution_error(error)),
    }
}

#[derive(FromMysqlRow)]
struct Grant {
    invited_by_user_id: i32,
    created_at: Option<chrono::NaiveDateTime>,
}

async fn load_grant(mysql: &mut impl MysqlTransaction, grant_id: u64) -> MysqlResult<Grant> {
    mysql.fetch_one(format!(
        "SELECT resource_members.invited_by_user_id, resource_members.created_at FROM resource_members WHERE resource_members.id = {grant_id}"
    ), ()).await
}

async fn reload_environment(
    mysql: &mut impl MysqlTransaction,
    grant_id: u64,
    device_id: i64,
    workspace_id: i64,
    status: &str,
) -> MysqlResult<super::ExecutionEnvironmentItem> {
    let grant = load_grant(mysql, grant_id).await?;
    let mut device = device_from_row(mysql.fetch_one(device_sql(device_id), ()).await?)?
        .ok_or(brz_mysql::MysqlError::RowNotFound)?;
    device.invited_by_user_id = grant.invited_by_user_id;
    device.grant_created_at = grant.created_at;
    let workspace_owner = device
        .spec()
        .workspace_owner_id
        .filter(|value| !value.is_empty());
    let name = if let Some(owner) = &workspace_owner {
        let owner_id: i64 = owner
            .parse()
            .map_err(|_| brz_mysql::MysqlError::InvalidQuery {
                reason: "Invalid workspace owner ID".to_owned(),
            })?;
        let owner: Option<MysqlRow> = mysql
            .fetch_optional(
                format!("SELECT name AS kinds_name FROM kinds WHERE id = {owner_id}"),
                (),
            )
            .await?;
        owner
            .map(|row| row.get_required("kinds_name"))
            .transpose()?
            .unwrap_or_default()
    } else {
        let owner: Option<MysqlRow> = mysql
            .fetch_optional(
                format!(
                    "SELECT user_name AS users_user_name FROM users WHERE id = {}",
                    device.device_user_id
                ),
                (),
            )
            .await?;
        owner
            .map(|row| row.get_required("users_user_name"))
            .transpose()?
            .unwrap_or_default()
    };
    let mut response = device.response(&workspace_id.to_string(), name, status, true);
    if let Some(owner) = workspace_owner {
        response.owner_type = "workspace".to_owned();
        response.owner_id = owner;
        response.owner_user_id = None;
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn device_projection_only_loads_response_fields() {
        let sql = device_sql(42);
        assert!(sql.contains("kinds.json AS kinds_json"));
        assert!(sql.ends_with("WHERE kinds.id = 42"));
        assert!(!sql.contains("namespace"));
    }

    #[test]
    fn authorization_requires_a_positive_device_id() {
        let parse_device_id = |body: &Value| positive_id(body, "device_id");
        assert_eq!(parse_device_id(&json!({"device_id": "12"})).unwrap(), 12);
        assert!(parse_device_id(&json!({"device_id": 0})).is_err());
        assert!(parse_device_id(&json!({})).is_err());
        assert!(parse_device_id(&json!({"device_id": 1.5})).is_err());
    }
}

#[test]
fn project_device_removal_is_registered() {
    assert!(
        crate::registered_routes()
            .iter()
            .any(|(path, methods)| *path
                == "/api/v1/cloud-projects/:project_id/execution-environments/:device_id"
                && methods & 1 != 0)
    );
}
