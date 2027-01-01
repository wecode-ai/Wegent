// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Metadata for previewing or copying a shared task, without loading its history.

use brz_http_server::{Query, StatusCode};
use brz_mysql::{Json, MysqlService};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wegent_http_compat::FastApiError;
use wegent_identity::{auth::OptionalSessionUser, share_token::legacy_viewer};
use wegent_task_store::task_store::{TaskStore, edit_task_column};

use super::handler::is_member_of_active_task;
use crate::{TaskViewsState, share_access::find_share_info_link};

#[derive(Deserialize)]
struct ShareInfoQuery {
    share_token: Option<String>,
}

#[derive(Debug, Serialize)]
struct TaskShareInfo {
    user_id: i64,
    user_name: String,
    task_id: i64,
    task_title: String,
    task_type: Option<String>,
    #[serde(flatten)]
    repository: RepositoryInfo,
}

#[derive(Default, Debug, Serialize)]
struct RepositoryInfo {
    git_repo_id: Option<i64>,
    git_repo: Option<String>,
    git_domain: Option<String>,
    git_type: Option<&'static str>,
    branch_name: Option<String>,
}

#[brz_http_server::get("/api/tasks/share/info", access = optional)]
async fn get_task_share_info(
    #[inject(state)] state: &TaskViewsState,
    query: Query<ShareInfoQuery>,
    #[auth] current_user: Option<OptionalSessionUser>,
) -> Result<TaskShareInfo, FastApiError> {
    let token = query.share_token.as_deref().ok_or_else(|| {
        FastApiError::request_validation([json!({
            "type": "missing", "loc": ["query", "share_token"], "msg": "Field required", "input": null
        })])
    })?;
    share_info(
        &state.mysql,
        state.task_store.as_ref(),
        token,
        current_user.as_ref().map(|user| i64::from(user.id)),
    )
    .await
}

fn invalid_token() -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid share token")
}

fn forbidden() -> FastApiError {
    FastApiError::forbidden("Legacy share link requires resource access")
}

fn internal(_: brz_mysql::MysqlError) -> FastApiError {
    FastApiError::unhandled()
}

async fn share_info(
    mysql: &MysqlService,
    store: &dyn TaskStore,
    token: &str,
    viewer_id: Option<i64>,
) -> Result<TaskShareInfo, FastApiError> {
    let link = find_share_info_link(mysql, token)
        .await
        .map_err(internal)?
        .ok_or_else(invalid_token)?;
    if link.expired != 0 {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Share link has expired or is inactive",
        ));
    }
    let viewer = legacy_viewer(link.token_version, viewer_id)?;
    let task_id = link.resource_id;
    // Use one task snapshot for legacy membership, link ownership and the stricter
    // active-only check. Subscription tasks pass decoding but fail the latter.
    let task = store
        .get_active_task_any_owner(task_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| {
            if viewer.is_some() {
                forbidden()
            } else {
                invalid_token()
            }
        })?;
    let user_id = edit_task_column::<i64>(&task, "user_id").map_err(internal)?;
    if let Some(viewer) = viewer
        && !is_member_of_active_task(mysql, task_id, user_id, viewer).await?
    {
        return Err(forbidden());
    }
    let user_name = link
        .user_name
        .filter(|_| user_id == link.created_by_user_id)
        .ok_or_else(invalid_token)?;
    if edit_task_column::<i32>(&task, "is_active").map_err(internal)? != 1 {
        return Err(FastApiError::not_found(
            "Task not found or no longer available",
        ));
    }
    project_info(store, task, user_id, user_name, task_id).await
}

async fn project_info(
    store: &dyn TaskStore,
    task: brz_mysql::MysqlRow,
    user_id: i64,
    user_name: String,
    task_id: i64,
) -> Result<TaskShareInfo, FastApiError> {
    let task_title = edit_task_column::<Option<String>>(&task, "name")
        .map_err(internal)?
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Untitled Task".to_owned());
    let Json(document) = edit_task_column::<Json<Value>>(&task, "json").map_err(internal)?;
    let task_type = match document.pointer("/metadata/labels/taskType") {
        None => Some("chat".to_owned()),
        Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_str()
                .ok_or_else(FastApiError::unhandled)?
                .to_owned(),
        ),
    };
    let repository = if task_type.as_deref() == Some("code") {
        repository_info(store, user_id, &document)
            .await
            .unwrap_or_default()
    } else {
        RepositoryInfo::default()
    };
    Ok(TaskShareInfo {
        user_id,
        user_name,
        task_id,
        task_title,
        task_type,
        repository,
    })
}

// Workspace resolution is best effort in SharedTaskService.decode_share_token.
// Require the task and repository fields before exposing any repository metadata.
async fn repository_info(
    store: &dyn TaskStore,
    owner: i64,
    task: &Value,
) -> Option<RepositoryInfo> {
    task.pointer("/metadata/name")?.as_str()?;
    let spec = task.get("spec")?;
    spec.get("title")?.as_str()?;
    spec.get("prompt")?.as_str()?;
    spec.pointer("/teamRef/name")?.as_str()?;
    let reference = spec.get("workspaceRef")?;
    let name = reference.get("name")?.as_str()?;
    let namespace = reference
        .get("namespace")
        .map_or(Some("default"), Value::as_str)?;
    let row = store
        .get_workspace_by_ref(owner, name, namespace)
        .await
        .inspect_err(|_| tracing::warn!("Shared task workspace lookup failed"))
        .ok()??;
    let Json(workspace) = row.get_required::<Json<Value>>("json").ok()?;
    workspace.pointer("/metadata/name")?.as_str()?;
    let repo = workspace.pointer("/spec/repository")?;
    repo.get("gitUrl")?.as_str()?;
    let domain = repo.get("gitDomain")?.as_str()?;
    let lower = domain.to_ascii_lowercase();
    let git_type = ["github", "gitlab", "gitee", "gitea"]
        .into_iter()
        .find(|provider| lower.contains(*provider));
    let git_repo_id = match repo.get("gitRepoId") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) => Some(wegent_http_compat::validation::lax_i64(id).ok()?),
        Some(Value::Bool(flag)) => Some(i64::from(*flag)),
        Some(id) => Some(id.as_i64()?),
    };
    Some(RepositoryInfo {
        git_repo_id,
        git_repo: Some(repo.get("gitRepo")?.as_str()?.to_owned()),
        git_domain: Some(domain.to_owned()),
        git_type,
        branch_name: Some(repo.get("branchName")?.as_str()?.to_owned()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{
        MysqlRows,
        Value::{I32, I64, Text},
    };
    use wegent_task_store::task_store::DefaultTaskStore;

    async fn fixture(version: i32, expired: i64, state: i32, owner: i64) -> MysqlRows {
        MysqlRows::start_results(move |sql| {
            let row = if sql.contains("FROM share_links") {
                vec![
                    ("resource_id", I64(20)),
                    ("created_by_user_id", I64(7)),
                    ("token_version", I32(version)),
                    ("expired", I64(expired)),
                    ("user_name", Text("Ada".into())),
                ]
            } else if sql.contains("FROM resource_members") {
                return (vec![("resource_members_id", I64(0))], vec![]);
            } else if sql.contains("kind = 'Workspace'") {
                let workspace = json!({
                    "metadata": {"name": "work"},
                    "spec": {"repository": {
                        "gitUrl": "private", "gitRepo": "org/name", "gitDomain": "GitLab.example",
                        "gitRepoId": "99", "branchName": "main"
                    }}
                });
                vec![("json", Text(workspace.to_string()))]
            } else {
                let task = json!({
                    "metadata": {"name": "task", "labels": {"taskType": "code"}},
                    "spec": {
                        "title": "title", "prompt": "private",
                        "teamRef": {"name": "team"}, "workspaceRef": {"name": "work"}
                    }
                });
                vec![
                    ("tasks_id", I64(20)),
                    ("tasks_user_id", I64(owner)),
                    ("tasks_kind", Text("Task".into())),
                    ("tasks_name", Text(String::new())),
                    ("tasks_namespace", Text("default".into())),
                    ("tasks_json", Text(task.to_string())),
                    ("tasks_is_active", I32(state)),
                ]
            };
            if version == 1 && sql.contains("share_links.token_hash = ?") {
                return (row, Vec::new());
            }
            (row.clone(), vec![row])
        })
        .await
    }

    #[tokio::test]
    async fn preview_projects_only_public_repository_fields() {
        let db = fixture(2, 0, 1, 7).await;
        let store = DefaultTaskStore::new(db.mysql.clone());
        let info = share_info(&db.mysql, &store, "opaque", None).await.unwrap();
        assert_eq!(
            serde_json::to_value(info).unwrap(),
            json!({
                "user_id":7,"user_name":"Ada","task_id":20,"task_title":"Untitled Task",
                "task_type":"code","git_repo_id":99,"git_repo":"org/name","git_domain":"GitLab.example",
                "git_type":"gitlab","branch_name":"main"
            })
        );
        assert_eq!(db.queries().len(), 3);
    }

    #[tokio::test]
    async fn preview_enforces_expiry_membership_ownership_and_active_state() {
        for (version, expired, state, owner, viewer, status) in [
            (1, 1, 1, 7, None, StatusCode::BAD_REQUEST),
            (1, 0, 1, 7, None, StatusCode::UNAUTHORIZED),
            (1, 0, 1, 7, Some(8), StatusCode::FORBIDDEN),
            (2, 0, 1, 8, None, StatusCode::BAD_REQUEST),
            (2, 0, 2, 7, None, StatusCode::NOT_FOUND),
        ] {
            let db = fixture(version, expired, state, owner).await;
            let store = DefaultTaskStore::new(db.mysql.clone());
            let error = share_info(&db.mysql, &store, "token", viewer)
                .await
                .unwrap_err();
            assert_eq!(error.status(), status);
        }
    }
}
