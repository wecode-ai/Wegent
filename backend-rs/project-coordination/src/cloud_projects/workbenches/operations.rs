// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Application methods run under the member's current session. App code never
//! chooses the gateway, sees a credential or supplies a project identifier.

use crate::loop_tasks::{item_access::require_item_access, loop_repository::LoopItemRepository};
use crate::{ProjectState, auth::SessionUser, http_compat::FastApiError};
use brz_http::reqwest::Method;
use brz_http_server::StatusCode;
use serde_json::{Value, json};

pub(super) mod cursor;
mod external;
mod issues;
mod linked_create;
pub use linked_create::link_created_issue;
mod links;
mod transport;
pub(super) use transport::inference_configured;
use transport::{Gateway, local_inference};

type ResultValue = Result<Value, FastApiError>;
fn invalid() -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid application operation")
}
fn unavailable() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Resource unavailable")
}

fn field<'a>(p: &'a Value, name: &str, max: usize) -> Result<&'a str, FastApiError> {
    p[name]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= max && !s.contains('\0'))
        .ok_or_else(invalid)
}

fn issue_id(p: &Value) -> Result<&str, FastApiError> {
    path_id(p, "issueId")
}

fn path_id<'a>(p: &'a Value, key: &str) -> Result<&'a str, FastApiError> {
    field(p, key, 64).and_then(|s| {
        if s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        {
            Ok(s)
        } else {
            Err(invalid())
        }
    })
}

pub(super) async fn require_issue(
    state: &ProjectState,
    user: &SessionUser,
    project_id: i64,
    issue_id: &str,
    write: bool,
) -> Result<String, FastApiError> {
    let item = LoopItemRepository::new(&state.mysql)
        .get_task_item_entity(issue_id)
        .await
        .map_err(|_| FastApiError::internal())?
        .filter(|i| i.cloud_project_id == project_id.to_string())
        .ok_or_else(unavailable)?;
    let access = require_item_access(&state.mysql, &item, user.0.id)
        .await
        .map_err(|_| unavailable())?;
    if write && !access.can_assign() {
        return Err(unavailable());
    }
    Ok(item.id)
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn dispatch(
    state: &ProjectState,
    user: &SessionUser,
    member: &super::Member,
    installation_id: &str,
    session_id: &str,
    method: &str,
    params: &Value,
    authorization: Option<&str>,
    settings: &Value,
    approved: &[String],
) -> ResultValue {
    let project_id = member.project;
    match method {
        "resources.link"
        | "resources.unlink"
        | "resources.listIssues"
        | "resources.listByIssue" => {
            return links::dispatch(state, user, project_id, installation_id, method, params).await;
        }
        "issues.list" => {
            let result = issues::list(state, user, member, authorization, params).await?;
            return Ok(project_response(method, result));
        }
        "agents.invoke" if params.get("agentId").is_none() => return local_inference(params).await,
        _ => (),
    }
    let gateway = Gateway::user(authorization)?;
    let project = format!("/api/v1/cloud-projects/{project_id}");
    let result = match method {
        "models.list" => gateway.get("/api/models/decisions").await,
        "models.decide" => {
            gateway
                .send(Method::POST, "/api/models/decisions", params)
                .await
        }
        "agents.invoke" => {
            let issue = agent_issue(settings, approved, params, installation_id)?;
            let created = create_issue(&gateway, project_id, issue).await?;
            let issue_id = field(&created, "id", 64)?;
            Ok(json!({"agentId":params["agentId"],"issueId":issue_id}))
        }
        "connectors.invoke" => {
            external::invoke(
                state,
                member,
                installation_id,
                session_id,
                &gateway,
                settings,
                params,
            )
            .await
        }
        "project.members" => gateway.get(&format!("{project}/members")).await,
        "project.statuses" => Ok(gateway.get(&project).await?["board_config"]["statuses"].take()),
        "issues.create" => {
            let issue = creation_payload(params, installation_id, session_id, approved)?;
            create_issue(&gateway, project_id, issue).await
        }
        "issues.get" | "issues.update" | "issues.transition" | "comments.list"
        | "comments.create" | "files.list" | "files.pick" | "files.preview" => {
            let id = issue_id(params)?;
            require_issue(
                state,
                user,
                project_id,
                id,
                matches!(method, "issues.update" | "issues.transition"),
            )
            .await?;
            if method == "files.preview" {
                return preview(state, &gateway, id, params).await;
            }
            if method == "comments.list" && params["source"] == "activity" {
                let path = format!("{project}/loop-items/{id}/activity-comments?limit=30");
                return activity_comments(gateway.get(&path).await?);
            }
            issue_call(&gateway, method, params, id, installation_id).await
        }
        _ => Err(invalid()),
    }?;
    Ok(project_response(method, result))
}

// Activity comments use the collaboration thread. Do not expose trace metadata,
// private actor details or mentions to the application.
fn activity_comments(mut result: Value) -> ResultValue {
    for row in result.as_array_mut().ok_or_else(invalid)? {
        row.as_object_mut().ok_or_else(invalid)?.retain(|k, _| {
            matches!(
                k.as_str(),
                "id" | "body" | "sequence_number" | "generation_source" | "publication_source"
            )
        });
    }
    Ok(result)
}

// Keep user email, runner details and external issue provider data out of
// the iframe even when the member may see them in the native application.
fn project_response(method: &str, mut value: Value) -> Value {
    fn trim(row: &mut Value, fields: &[&str]) {
        if let Some(object) = row.as_object_mut() {
            object.retain(|k, _| fields.contains(&k.as_str()));
        }
    }
    const ISSUE: &[&str] = &[
        "id",
        "title",
        "description",
        "status",
        "priority",
        "tags",
        "version",
        "parent_id",
        "created_at",
        "updated_at",
        "assignee_user_id",
        "can_edit",
        "can_view_detail",
    ];
    match method {
        "project.members" => {
            if let Some(members) = value.as_array_mut() {
                for row in members {
                    trim(
                        row,
                        &["id", "user_id", "user_name", "role", "can_be_assignee"],
                    );
                }
            }
        }
        "issues.list" => {
            if let Some(items) = value["items"].as_array_mut() {
                items.retain(|row| row["can_view_detail"] != false);
                for row in items {
                    trim(row, ISSUE);
                }
            }
        }
        "issues.get" | "issues.create" | "issues.update" | "issues.transition" => {
            trim(&mut value, ISSUE)
        }
        _ => (),
    }
    value
}

fn creation_payload(
    params: &Value,
    installation_id: &str,
    session_id: &str,
    approved: &[String],
) -> ResultValue {
    let mut issue = issue_changes("issues.create", params, installation_id)?;
    if let Some(resource) = params.get("resource") {
        if !approved.iter().any(|c| c == "resources.link") {
            return Err(unavailable());
        }
        issue["workbench_link"] =
            json!({"session":session_id,"resource":links::resource_ref(resource)?});
    }
    Ok(issue)
}

async fn create_issue(gateway: &Gateway, project_id: i64, issue: Value) -> ResultValue {
    gateway
        .send(
            Method::POST,
            "/api/v1/loop-items",
            &json!({"project_id":project_id.to_string(),"issue":issue}),
        )
        .await
}

async fn preview(state: &ProjectState, gateway: &Gateway, id: &str, params: &Value) -> ResultValue {
    let file_id = path_id(params, "fileId")?;
    let row = crate::loop_item_attachments::repository::get_attachment(&state.mysql, file_id)
        .await
        .map_err(super::db)?
        .filter(|a| a.loop_item_id.as_deref() == Some(id))
        .ok_or_else(unavailable)?;
    let bytes = gateway
        .request(
            Method::GET,
            &format!("/api/v1/loop-item-attachments/{file_id}/content"),
            &Value::Null,
        )
        .await?;
    use base64::{Engine, engine::general_purpose::STANDARD};
    Ok(
        json!({"id":file_id,"name":row.display_name,"contentType":row.content_type,"base64":STANDARD.encode(bytes)}),
    )
}

async fn issue_call(
    gateway: &Gateway,
    method: &str,
    p: &Value,
    id: &str,
    installation_id: &str,
) -> ResultValue {
    let path = format!("/api/v1/loop-items/{id}");
    match method {
        "issues.get" => gateway.get(&path).await,
        "issues.update" | "issues.transition" => {
            gateway
                .send(
                    Method::PATCH,
                    &path,
                    &issue_changes(method, p, installation_id)?,
                )
                .await
        }
        "comments.list" => gateway.get(&format!("{path}/comments")).await,
        "comments.create" => {
            gateway
                .send(
                    Method::POST,
                    &format!("{path}/comments"),
                    &json!({"body":field(p,"content",65536)?}),
                )
                .await
        }
        "files.list" | "files.pick" => gateway.get(&format!("{path}/attachments")).await,
        _ => Err(invalid()),
    }
}

fn page_query(params: &Value) -> Result<String, FastApiError> {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    let limit = params["limit"].as_u64().unwrap_or(30).clamp(1, 100);
    query.append_pair("limit", &limit.to_string());
    for (from, to) in [
        ("cursor", "cursor"),
        ("status", "status"),
        ("parentId", "parent_id"),
    ] {
        if !params[from].is_null() {
            query.append_pair(to, field(params, from, 1024)?);
        }
    }
    Ok(query.finish())
}

// Scope client-supplied request ids to their installation. The Issue service
// deduplicates by project, creator and request id.
fn creation_key(installation: &str, key: &str) -> String {
    use sha2::{Digest, Sha256};
    format!(
        "{:x}",
        Sha256::digest(format!("workbench/{installation}/{key}"))
    )
}

fn agent_issue(
    settings: &Value,
    approved: &[String],
    p: &Value,
    installation: &str,
) -> ResultValue {
    let agent = field(p, "agentId", 64)?;
    if !approved.iter().any(|cap| cap == "issues.create")
        || !settings["agentIds"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|id| id == agent))
    {
        return Err(unavailable());
    }
    let instruction = field(p, "instruction", 16384)?;
    let input = p["input"].as_object().ok_or_else(invalid)?;
    let description = format!(
        "{instruction}\n\n{}",
        serde_json::to_string(input).map_err(|_| invalid())?
    );
    if description.len() > 65536 {
        return Err(invalid());
    }
    Ok(json!({
        "request_id":creation_key(installation,field(p,"idempotencyKey",64)?),
        "title":field(p,"title",1020)?,
        "description":description,
        "assignee_agent_id":agent
    }))
}

fn issue_changes(method: &str, params: &Value, installation: &str) -> ResultValue {
    let mut issue = json!({});
    if method != "issues.create" {
        issue["version"] = json!(
            params["version"]
                .as_u64()
                .filter(|n| *n > 0)
                .ok_or_else(invalid)?
        );
    } else {
        issue["title"] = json!(field(params, "title", 1020)?);
        if !params["idempotencyKey"].is_null() {
            issue["request_id"] = json!(creation_key(
                installation,
                field(params, "idempotencyKey", 64)?
            ));
        }
    }
    if method == "issues.transition" {
        issue["status"] = json!(field(params, "statusId", 128)?);
    } else {
        for key in ["title", "description", "priority", "tags"] {
            if let Some(value) = params.get(key) {
                issue[key] = value.clone();
            }
        }
        if method == "issues.create" && !params["statusId"].is_null() {
            issue["status"] = json!(field(params, "statusId", 128)?);
        }
    }
    Ok(issue)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activity_comments_only_expose_content_and_provenance() {
        let row = json!({"id":"m","body":"summary","sequence_number":7,
            "generation_source":"ai","publication_source":"ai"});
        let mut private = row.clone();
        private["trace_ref"] = json!("private");
        private["actor_user_id"] = json!("private");
        assert_eq!(activity_comments(json!([private])).unwrap(), json!([row]));
        assert!(activity_comments(json!({"error":true})).is_err());
    }

    #[test]
    fn hidden_issues_and_execution_details_do_not_cross_the_frame_boundary() {
        let projected = project_response(
            "issues.list",
            json!({"items":[{"id":"1","can_view_detail":false},{"id":"2","execution_config":{"sensitive":true}}]}),
        );
        assert_eq!(projected, json!({"items":[{"id":"2"}]}));
    }

    #[test]
    fn assigning_work_requires_an_explicit_agent_binding_and_creation_rights() {
        let params = json!({"title":"Review","instruction":"Assess","input":{},"agentId":"agentA","idempotencyKey":"req"});
        let settings = json!({"agentIds":["agentA"]});
        let allowed = vec!["agents.invoke".to_owned(), "issues.create".to_owned()];
        assert!(agent_issue(&settings, &[], &params, "app").is_err());
        assert!(agent_issue(&json!({}), &allowed, &params, "app").is_err());
        let issue = agent_issue(&settings, &allowed, &params, "app").unwrap();
        assert_eq!(issue["assignee_agent_id"], "agentA");
        assert_ne!(issue["request_id"], creation_key("other", "req"));
    }

    #[test]
    fn linked_creation_binds_the_host_session_and_requires_link_permission() {
        let mut params = json!({"title":"Example","workbench_link":{"session":"fake"},"resource":{"type":"ticket","id":"42","installationId":"bogus"}});
        assert!(creation_payload(&params, "app", "current", &["issues.create".into()]).is_err());
        let approved = ["issues.create".into(), "resources.link".into()];
        let payload = creation_payload(&params, "app", "current", &approved).unwrap();
        assert_eq!(
            payload["workbench_link"],
            json!({"session":"current","resource":{"type":"ticket","id":"42"}})
        );
        params.as_object_mut().unwrap().remove("resource");
        assert!(
            creation_payload(&params, "app", "current", &approved)
                .unwrap()
                .get("workbench_link")
                .is_none()
        );
    }

    #[test]
    fn callers_cannot_select_a_runner_or_smuggle_routes() {
        let p = json!({"title":"Ticket","project_id":"77","runner_selection":{"kind":"device"},"assignee_agent_id":"7"});
        assert_eq!(
            issue_changes("issues.create", &p, "app").unwrap(),
            json!({"title":"Ticket"})
        );
        assert!(issue_changes("issues.update", &p, "app").is_err());
        for id in [".", "../users", "a%2fb", "a?key=b", "a#1"] {
            assert!(issue_id(&json!({"issueId":id})).is_err());
        }
        assert_eq!(
            page_query(&json!({"limit":400,"cursor":"c&status=closed"})).unwrap(),
            "limit=100&cursor=c%26status%3Dclosed"
        );
    }
}
