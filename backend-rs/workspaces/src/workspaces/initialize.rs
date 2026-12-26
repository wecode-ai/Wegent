// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{WorkspaceBody, workspace_crd};
use crate::{
    WorkspaceState,
    http_compat::FastApiError as Error,
    workspace_detail::workspace_body,
    workspace_members::{check_locked_role, internal_error, workspace_not_found},
    workspace_request_body::resource_id,
};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_device_identity::{DeviceKindRow, identity_from_device};
use wegent_identity::flexible_auth::FlexibleUser;
use wegent_project_coordination::cloud_projects::{
    cloud_project, cloud_project_not_found, collaboration_access::CollaborativeProject,
    prepare_workspace_environment, project_permission_statement, role_for_priority,
};

#[derive(Clone, Copy)]
enum Scope {
    Project(i64),
    Workspace(i64),
}
impl Scope {
    fn id(self) -> i64 {
        match self {
            Self::Project(id) | Self::Workspace(id) => id,
        }
    }
    fn kind(self) -> &'static str {
        match self {
            Self::Project(_) => "project",
            Self::Workspace(_) => "workspace",
        }
    }
    fn changed(self) -> Error {
        Error::detail(
            StatusCode::CONFLICT,
            match self {
                Self::Project(_) => "Project changed",
                Self::Workspace(_) => "Workspace changed",
            },
        )
    }
}

#[derive(FromMysqlRow)]
struct Device {
    id: i64,
    name: String,
    user_id: i64,
    json: Json<Value>,
}
struct Plan {
    owner: i64,
    logical: String,
    route: String,
    config: Value,
}

#[brz_http_server::post("/api/v1/workspaces/:workspace_id/execution-environment/initialize")]
async fn workspace(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<WorkspaceBody, Error> {
    initialize(state, Scope::Workspace(workspace_id), user.id, &body).await?;
    workspace_body(&state.mysql, workspace_id, user.id).await
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/execution-environment/initialize")]
async fn project(
    #[inject(state)] state: &WorkspaceState,
    project_id: i64,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<CollaborativeProject, Error> {
    initialize(state, Scope::Project(project_id), user.id, &body).await?;
    cloud_project(
        &state.mysql,
        &project_id.to_string(),
        user.id,
        &user.user_name,
    )
    .await
}

#[brz_http_server::post("/api/v1/projects/:project_id/execution-environment/initialize")]
async fn alias(
    #[inject(state)] state: &WorkspaceState,
    project_id: i64,
    #[auth] user: FlexibleUser,
    body: Value,
) -> Result<CollaborativeProject, Error> {
    project(state, project_id, user, body).await
}

async fn configuration(
    tx: &mut impl MysqlTransaction,
    scope: Scope,
    actor: i32,
    version: i64,
) -> Result<Value, Error> {
    match scope {
        Scope::Workspace(id) => {
            let row:Option<(i32,Json<Value>)>=tx.fetch_optional("SELECT user_id,JSON_OBJECT('status',JSON_EXTRACT(json,'$.status'),'spec',JSON_OBJECT('executionEnvironment',JSON_REMOVE(JSON_EXTRACT(json,'$.spec.executionEnvironment'),'$.devices'))) AS config FROM kinds WHERE id=? AND kind='CollaborationWorkspace' AND is_active=1 FOR UPDATE",(id,)).await.map_err(internal_error)?;
            let (owner, Json(doc)) = row.ok_or_else(workspace_not_found)?;
            check_locked_role(tx, id, owner, actor, "Maintainer").await?;
            if workspace_crd(&doc).version != version {
                return Err(scope.changed());
            }
            Ok(doc["spec"]["executionEnvironment"].clone())
        }
        Scope::Project(id) => {
            let row:Option<(i64,Option<Json<Value>>)>=tx.fetch_optional("SELECT version,JSON_REMOVE(JSON_EXTRACT(metadata,'$.execution_environment'),'$.devices') AS config FROM loop_items WHERE id=? AND resource_type='project' AND status='active' FOR UPDATE",(id.to_string(),)).await.map_err(internal_error)?;
            let (current, meta) = row.ok_or_else(cloud_project_not_found)?;
            let access: Option<(Option<i64>, Option<i64>)> = tx
                .fetch_optional(project_permission_statement(actor, id), ())
                .await
                .map_err(internal_error)?;
            let role = access
                .and_then(|(_, p)| p)
                .and_then(role_for_priority)
                .ok_or_else(cloud_project_not_found)?;
            if !matches!(role, "Owner" | "Maintainer") {
                return Err(Error::forbidden("Insufficient permission"));
            }
            if version != current {
                return Err(scope.changed());
            }
            Ok(meta.map(|m| m.0).unwrap_or_default())
        }
    }
}

async fn plan(
    tx: &mut impl MysqlTransaction,
    scope: Scope,
    actor: i32,
    version: i64,
    device: i64,
) -> Result<Plan, Error> {
    let config = configuration(tx, scope, actor, version).await?;
    let sql="SELECT k.id,k.name,k.user_id,k.json FROM kinds k JOIN resource_members m ON m.resource_id=k.id
        WHERE k.kind='Device' AND k.namespace='default' AND k.id=? AND k.is_active=1 AND m.resource_type='Device'
        AND m.status='approved' AND m.entity_type=? AND m.entity_id=? FOR UPDATE";
    let device: Device = tx
        .fetch_optional(sql, (device, scope.kind(), scope.id().to_string()))
        .await
        .map_err(internal_error)?
        .ok_or_else(|| match scope {
            Scope::Workspace(_) => Error::not_found("Execution environment not found"),
            Scope::Project(_) => Error::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Execution device is not available in this Project",
            ),
        })?;
    let identity = identity_from_device(&DeviceKindRow {
        id: device.id,
        name: device.name,
        json: device.json.0,
    })
    .ok_or_else(|| Error::not_found("Device not found"))?;
    Ok(Plan {
        owner: device.user_id,
        logical: identity.logical_device_id,
        route: identity.runtime_device_id,
        config,
    })
}

async fn initialize(
    state: &WorkspaceState,
    scope: Scope,
    actor: i32,
    body: &Value,
) -> Result<(), Error> {
    let device = resource_id(body, "device_id")?;
    let version = resource_id(body, "version")?;
    let start = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            Ok(Completion::Rollback(
                plan(tx, scope, actor, version, device).await?,
            ))
        },
        Error::internal,
    )
    .await?;
    let empty = json!({});
    let definition = prepare_workspace_environment(
        if start.config.is_object() {
            &start.config
        } else {
            &empty
        },
        None,
    )?;
    let fingerprint = definition["fingerprint"]
        .as_str()
        .ok_or_else(Error::internal)?;
    let environment = format!("{}-{}", scope.kind(), scope.id());
    let request = json!({"environmentId":format!("{}-{}",&environment,&fingerprint[..12]),
        "repositories":definition["repositories"],"setupSteps":definition["setup_steps"],"fingerprint":fingerprint});
    let result = state
        .device_presence
        .prepare_environment(
            start.owner,
            &start.logical,
            &start.route,
            &environment,
            request,
        )
        .await?;
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let current = plan(tx, scope, actor, version, device).await?;
            if (current.owner, &current.logical, &current.route)
                != (start.owner, &start.logical, &start.route)
                || current.config != start.config
            {
                return Err(scope.changed());
            }
            save_result(tx, scope, &start.route, &result).await?;
            Ok(Completion::Commit(()))
        },
        Error::internal,
    )
    .await
}

async fn save_result(
    tx: &mut impl MysqlTransaction,
    scope: Scope,
    route: &str,
    result: &Value,
) -> Result<(), Error> {
    let (table, column, path, condition) = match scope {
        Scope::Workspace(_) => (
            "kinds",
            "json",
            "$.spec.executionEnvironment",
            "kind='CollaborationWorkspace'",
        ),
        Scope::Project(_) => (
            "loop_items",
            "metadata",
            "$.execution_environment",
            "resource_type='project'",
        ),
    };
    // Keep other devices' results in MySQL and escape the device identity as one JSON path member.
    let sql=format!("UPDATE {table} SET {column}=JSON_SET(COALESCE({column},JSON_OBJECT()),'{path}',
        JSON_SET(JSON_REMOVE(IF(JSON_TYPE({column}->'{path}')='OBJECT',{column}->'{path}',JSON_OBJECT()),
            '$.status','$.prepared_device_id','$.prepared_workspace_path','$.prepared_at','$.error'),
            '$.devices',JSON_SET(IF(JSON_TYPE({column}->'{path}.devices')='OBJECT',{column}->'{path}.devices',JSON_OBJECT()),
                CONCAT('$.',JSON_QUOTE(?)),CAST(? AS JSON)))),updated_at=NOW() WHERE id=? AND {condition}");
    tx.execute(sql, (route, result.to_string(), scope.id().to_string()))
        .await
        .map_err(internal_error)?;
    Ok(())
}

#[test]
fn environment_initialize_routes_registered() {
    let routes = crate::registered_routes();
    for path in [
        "/api/v1/workspaces/:workspace_id/execution-environment/initialize",
        "/api/v1/cloud-projects/:project_id/execution-environment/initialize",
        "/api/v1/projects/:project_id/execution-environment/initialize",
    ] {
        assert!(
            routes.iter().any(|(p, m)| *p == path && m & 32 != 0),
            "{path}"
        )
    }
}
