// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::cloud_projects::{collaboration_access, response};
use brz_mysql::MysqlTransaction;
use std::collections::HashMap;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectDefault {
    id: String,
    name: String,
    runtime_profile_id: Option<String>,
}

#[derive(FromMysqlRow)]
struct Binding {
    cloud_project_id: String,
    parent_id: String,
}

// Keep access and bindings on the same primary snapshot. Only expose the
// caller's visible defaults, including projects with no selection yet.
#[brz_http_server::get("/api/v1/runtime-profile-projects", group = project_coordination)]
async fn list_project_defaults(
    #[inject(state)] state: &ProjectState,
    #[auth] user: SessionUser,
) -> Result<Vec<ProjectDefault>, FastApiError> {
    state
        .mysql
        .with_transaction(async |mut tx| {
            let projects =
                collaboration_access::authorized_projects_on(&mut tx, user.id, None, None).await?;
            let bindings: Vec<Binding> = tx
                .fetch_all(
                    "SELECT b.cloud_project_id, b.parent_id FROM loop_items b
             JOIN loop_items p ON p.id = b.parent_id AND p.user_id = b.user_id
             AND p.resource_type = 'runtime_profile'
             AND (p.deleted_at IS NULL OR p.deleted_at <= '1970-01-01 00:00:01')
             AND COALESCE(p.metadata->>'$.catalog_visibility','') <> 'internal'
             WHERE b.user_id = ? AND b.resource_type = 'runtime_binding'
             AND b.is_default = 1 AND b.status = 'active'
             AND (b.deleted_at IS NULL OR b.deleted_at <= '1970-01-01 00:00:01')
             ORDER BY b.updated_at DESC, b.id DESC",
                    (user.id,),
                )
                .await?;
            let mut defaults = HashMap::new();
            for binding in bindings {
                defaults
                    .entry(binding.cloud_project_id)
                    .or_insert(binding.parent_id);
            }
            Ok(projects
                .into_iter()
                .filter_map(|access| {
                    let project = access.project;
                    let metadata = project
                        .metadata
                        .as_ref()
                        .and_then(|json| json.0.value.as_ref());
                    (response::task_provider(metadata) == "local").then(|| ProjectDefault {
                        runtime_profile_id: defaults.remove(&project.id),
                        id: project.id,
                        name: project.name.unwrap_or_default(),
                    })
                })
                .collect())
        })
        .await
        .map_err(internal_error)
}
