// SPDX-License-Identifier: Apache-2.0
use super::*;
use brz_mysql::{Json, MysqlTransaction, MysqlTransactionService};
use serde_json::Value;
use wegent_backend_persistence::transaction_outcome::{self, Completion};

fn invalid(message: impl Into<String>) -> FastApiError {
    FastApiError::unprocessable_entity(message)
}

#[derive(FromMysqlRow)]
struct Profile {
    status: String,
    device_id: Option<String>,
    metadata: Option<Json<Value>>,
}

async fn runnable(
    tx: &mut MysqlTransactionService,
    user: i32,
    id: &str,
) -> Result<(), FastApiError> {
    let profile:Profile=tx.fetch_optional("SELECT status,device_id,metadata FROM loop_items
        WHERE id=? AND resource_type='runtime_profile' AND user_id=? AND
        (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) FOR UPDATE",
        (id,user)).await.map_err(internal_error)?.ok_or_else(||FastApiError::not_found("Runtime profile not found"))?;
    if profile.status != "active" {
        return Err(invalid("Runtime profile is not active"));
    }
    let metadata = profile.metadata.map(|v| v.0).unwrap_or_default();
    if metadata["model"].as_str().is_none_or(str::is_empty) {
        return Err(invalid("Runtime profile has no model"));
    }
    let environment = metadata["execution_environment"]
        .as_str()
        .unwrap_or_default();
    wegent_device_identity::runtime_target::validate(
        tx,
        user,
        environment,
        profile.device_id.as_deref().unwrap_or_default(),
        &metadata,
    )
    .await
    .map_err(internal_error)?
    .map_err(invalid)
    .map(|_| ())
}

#[brz_http_server::put("/api/v1/cloud-projects/:project_id/runtime-default",group=project_coordination)]
async fn set_default(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<ProjectRuntimeDefaultView, FastApiError> {
    let profile = body
        .get("runtimeProfileId")
        .or_else(|| body.get("runtime_profile_id"))
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty() && v.chars().count() <= 64)
        .ok_or_else(|| invalid("Invalid runtime profile ID"))?;
    let project = project_id
        .parse::<i64>()
        .map_err(|_| FastApiError::not_found("Cloud project not found"))?;
    let id = project.to_string();
    transaction_outcome::run(&state.mysql,async |tx|{
        // Serialize concurrent first bindings and archive against the same project.
        let exists:Option<i64>=tx.fetch_optional("SELECT 1 FROM loop_items WHERE id=? AND resource_type='project' AND status='active' FOR UPDATE",(id.as_str(),)).await.map_err(internal_error)?;
        exists.ok_or_else(crate::cloud_projects::cloud_project_not_found)?;
        let access:Option<(Option<i64>,Option<i64>)>=tx.fetch_optional(crate::cloud_projects::project_permission_statement(user.id,project),()).await.map_err(internal_error)?;
        let role=access.and_then(|(_,priority)|priority).and_then(crate::cloud_projects::role_for_priority).ok_or_else(crate::cloud_projects::cloud_project_not_found)?;
        if !has_permission(role,"Viewer"){return Err(FastApiError::forbidden("Insufficient permission"));}
        runnable(tx,user.id,profile).await?;
        let changed=tx.execute("UPDATE loop_items SET parent_id=?,updated_by_user_id=?,version=version+1,updated_at=NOW()
            WHERE cloud_project_id=? AND user_id=? AND is_default=1 AND status='active' AND resource_type='runtime_binding'
            AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) ORDER BY updated_at DESC LIMIT 1",
            (profile,user.id,id.as_str(),user.id)).await.map_err(internal_error)?;
        if changed.rows_affected==0{
            tx.execute("INSERT INTO loop_items(id,resource_type,cloud_project_id,user_id,created_by_user_id,updated_by_user_id,parent_id,is_default,status,description,created_at,updated_at)
                VALUES (?,'runtime_binding',?,?,?,?,?,1,'active','',NOW(),NOW())",(crate::project_store::id(),id.as_str(),user.id,user.id,user.id,profile)).await.map_err(internal_error)?;
        }
        Ok(Completion::Commit(()))
    },FastApiError::internal).await?;
    Ok(ProjectRuntimeDefaultView {
        project_id: id,
        user_id: user.id,
        runtime_profile_id: Some(profile.to_owned()),
    })
}

#[test]
fn project_runtime_and_collaboration_routes() {
    let routes = crate::registered_routes();
    let delete = 1;
    let get = 1 << 1;
    let patch = 1 << 4;
    let post = 1 << 5;
    let put = 1 << 6;
    for (path, expected) in [
        ("/api/v1/runtime-profile-projects", get),
        (
            "/api/v1/cloud-projects/:project_id/runtime-default",
            get | put,
        ),
        ("/api/v1/projects/:project_id", get | delete | patch),
        (
            "/api/v1/projects/:project_id/execution-environments/:device_id",
            delete,
        ),
        (
            "/api/v1/cloud-projects/:project_id/members/:member_user_id",
            patch | delete,
        ),
        (
            "/api/v1/projects/:project_id/members/:member_user_id",
            patch | delete,
        ),
        (
            "/api/v1/cloud-projects/:project_id/collaboration-groups/:group_id",
            patch | post | delete,
        ),
        (
            "/api/v1/workspaces/:workspace_id/collaboration-groups",
            post,
        ),
        (
            "/api/v1/workspaces/:workspace_id/collaboration-groups/:group_id",
            patch | delete,
        ),
    ] {
        let bits = routes
            .iter()
            .filter(|(p, _)| *p == path)
            .fold(0, |b, (_, m)| b | m);
        assert_eq!(bits & expected, expected, "{path}");
    }
}
