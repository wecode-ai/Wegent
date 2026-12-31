// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::workspace_members::insert_grant_sql;
use brz_http_server::Response;
use brz_mysql::MysqlTransaction;

#[derive(FromMysqlRow)]
struct Device {
    id: i64,
}

#[brz_http_server::post("/api/v1/workspaces/:workspace_id/execution-environments")]
async fn add_workspace_environment(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: &str,
    #[auth] user: wegent_identity::flexible_auth::FlexibleUser,
    body: serde_json::Value,
) -> Result<Response, FastApiError> {
    let workspace = workspace_id
        .parse()
        .map_err(|_| path_int_error(workspace_id))?;
    let device = crate::workspace_request_body::resource_id(&body, "device_id")?;
    let row = state
        .mysql
        .with_transaction(async |tx| share(tx, workspace, device, user.id).await)
        .await
        .map_err(internal_error)??;
    let mut items = render(state, workspace, user.id, &user.user_name, &[row]).await?;
    let item = items.pop().ok_or_else(FastApiError::unhandled)?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&item).map_err(|_| FastApiError::unhandled())?,
    )
    .content_type("application/json"))
}

async fn share(
    tx: &mut impl MysqlTransaction,
    workspace: i64,
    device: i64,
    user: i32,
) -> brz_mysql::MysqlResult<Result<EnvironmentGrantRow, FastApiError>> {
    // Use the same workspace and membership locks as removal before sharing.
    if let Err(denial) = super::runners::lock(tx, workspace, user, "Developer").await {
        return Ok(Err(denial));
    }
    // Serialize grants on the owned device, including simultaneous first shares.
    let owned:Option<Device> = tx.fetch_optional("SELECT id FROM kinds WHERE id=? AND kind='Device' AND namespace='default' AND user_id=? AND is_active=1 FOR UPDATE",(device,user)).await?;
    let Some(Device { id }) = owned else {
        return Ok(Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Owned execution environment not found",
        )));
    };
    let sql = format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS}, {KIND_COLUMNS}
        FROM resource_members JOIN kinds ON kinds.id=resource_members.resource_id
        WHERE resource_members.resource_type='Device' AND resource_members.resource_id=?
        AND resource_members.entity_type='workspace' AND resource_members.entity_id=?
        AND resource_members.status='approved'"
    );
    let entity = workspace.to_string();
    let existing: Option<EnvironmentGrantRow> =
        tx.fetch_optional(&sql, (id, entity.as_str())).await?;
    if existing.is_some() {
        return Ok(Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Execution environment is already available in this Workspace",
        )));
    }
    tx.execute(
        insert_grant_sql("Device", workspace, id, i64::from(user), "Developer"),
        (),
    )
    .await?;
    Ok(Ok(tx.fetch_one(sql, (id, entity)).await?))
}

#[test]
fn registers_workspace_device_share() {
    assert!(
        crate::registered_routes()
            .iter()
            .any(|(path, methods)| *path
                == "/api/v1/workspaces/:workspace_id/execution-environments"
                && methods & (1 << 5) != 0)
    );
}
