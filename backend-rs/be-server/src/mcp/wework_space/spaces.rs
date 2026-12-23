// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use wegent_project_coordination::cloud_projects;

pub(super) fn view(body: &Value) -> Value {
    let mut result = json!({});
    for key in [
        "id",
        "project_key",
        "name",
        "description",
        "task_provider",
        "tags",
        "version",
        "membership_mode",
    ] {
        result[key] = body[key].clone();
    }
    result
}
pub(super) async fn execute(
    state: &AppState,
    user: &UserRow,
    c: &Context,
    name: &str,
    a: &Value,
) -> ToolResult<Value> {
    let service = state
        .project_service
        .get()
        .and_then(std::sync::Weak::upgrade)
        .ok_or("Board data unavailable")?;
    let result = match name {
        "create_space" => {
            if c.task_id.is_some() {
                return Err("Board Tasks cannot create project spaces");
            }
            let body = json!({"name":a["name"],"description":a["description"].as_str().unwrap_or_default(),"project_key":a["project_key"].as_str().filter(|s|!s.is_empty())});
            cloud_projects::create_for_user(&service, user, &body).await
        }
        "update_space" => {
            let id = c.project_id(a["space_id"].as_str().unwrap_or_default())?;
            let body = &a["project"];
            if body.as_object().ok_or("Invalid project")?.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "version" | "name" | "description" | "tags" | "membership_mode"
                )
            }) {
                return Err("Unsupported project field for update_space");
            }
            if body.get("membership_mode").is_some() && c.member_management_restricted {
                return Err("Issue dispatch does not grant project member management");
            }
            cloud_projects::update_project(&service, &id.to_string(), user, body)
                .await
                .and_then(|v| {
                    serde_json::to_value(v)
                        .map_err(|_| crate::http_compat::FastApiError::internal())
                })
        }
        _ => {
            let space = serde_json::from_value(a["space"].clone()).map_err(unavailable)?;
            let id = match member_project(c, &space) {
                Ok(id) => id,
                Err(v) => return Ok(v),
            };
            let remove = name == "remove_space_member";
            if !remove && a.get("role").is_none() && a.get("capability_description").is_none() {
                return Ok(member_error(
                    "invalid_request",
                    "Specify a role or capability_description",
                ));
            }
            return Ok(
                cloud_projects::members::edit_member(&service, id, user.id, a, remove)
                    .await
                    .unwrap_or_else(|e| match e.status() {
                        StatusCode::FORBIDDEN => {
                            member_error("permission_denied", "Insufficient permission")
                        }
                        StatusCode::CONFLICT => member_error(
                            "no_direct_membership",
                            "Inherited membership must be changed in the parent Workspace",
                        ),
                        StatusCode::NOT_FOUND => member_error("not_found", "Target is unavailable"),
                        _ => member_error("invalid_request", "Member change failed"),
                    }),
            );
        }
    };
    result
        .map(|v| view(&v))
        .map_err(|_| "Project change failed")
}
