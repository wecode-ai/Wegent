// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::background_jobs::project::AutomationGateway;
use crate::cloud_projects::issue_creation::{Creator, create_board_item};
use crate::task_store::TaskStore;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlService;
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use wegent_backend_persistence::{
    request_sql::{RequestSql, RouteKey},
    sql_support::StatementArg,
};
use wegent_project_coordination::loop_tasks::item_access::require_cloud_project_role;

#[derive(serde::Deserialize)]
struct Import {
    source_task_id: i64,
    subtask_ids: Option<BTreeSet<i64>>,
    target: Target,
    note: Option<String>,
}
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Target {
    NewIssue { title: Option<String> },
    ExistingIssue { issue_id: String },
}

fn invalid() -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid message import")
}
fn missing(reason: &str) -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, reason)
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn import(
    automation: &AutomationGateway,
    user_reader: &Arc<dyn UserByIdReader>,
    issue_notices: &crate::cloud_projects::issue_creation::delivery::Queue,
    task_store: &Arc<dyn TaskStore>,
    http: &RequestHttp<'_>,
    project: i64,
    user: UserRow,
    request: Import,
) -> Result<Response, FastApiError> {
    let task_id = request.source_task_id;
    if task_id < 1
        || request
            .note
            .as_ref()
            .is_some_and(|n| n.chars().count() > 1000)
        || match &request.target {
            Target::NewIssue { title } => title
                .as_ref()
                .is_some_and(|t| !(1..=255).contains(&t.chars().count())),
            Target::ExistingIssue { issue_id } => !(1..=64).contains(&issue_id.chars().count()),
        }
    {
        return Err(invalid());
    }
    let queue = &automation.queue;
    let access = require_cloud_project_role(&queue.mysql, &project.to_string(), user.id).await?;
    if !members::has_permission(&access.role, "Viewer") {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    let task = task_store
        .get_active_task_any_owner(task_id)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(|| missing("Source task not found"))?;
    if !crate::prompt_drafts::is_member(&queue.mysql, &task, task_id, i64::from(user.id)).await? {
        return Err(FastApiError::forbidden("Access denied"));
    }
    let name: String = task
        .get_required("tasks_name")
        .map_err(assignment_write_error)?;
    let body = snapshot(
        &queue.mysql,
        task_store,
        &name,
        task_id,
        request.subtask_ids.unwrap_or_default(),
        request.note,
    )
    .await?;
    match request.target {
        Target::NewIssue { title } => {
            let title = title.unwrap_or_else(|| {
                if name.is_empty() {
                    "聊天消息".into()
                } else {
                    name.chars().take(255).collect()
                }
            });
            let issue = create_board_item(
                automation,
                user_reader,
                issue_notices,
                http,
                project,
                Creator::User(Arc::new(user)),
                json!({"title":title,"description":body,"status":"inbox"}),
            )
            .await?;
            created(json!({"issue":issue,"comment":null}))
        }
        Target::ExistingIssue { issue_id } => {
            let (issue, comment) = add(
                &queue.mysql,
                queue.redis.as_ref(),
                &queue.auth,
                user_reader,
                http,
                &user,
                &issue_id,
                &body,
                Some(project),
            )
            .await?;
            created(json!({"issue":issue,"comment":comment}))
        }
    }
}

async fn snapshot(
    mut mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    name: &str,
    task: i64,
    selected: BTreeSet<i64>,
    note: Option<String>,
) -> Result<String, FastApiError> {
    let table = task_store.table_templates().subtasks;
    let filter = if selected.is_empty() {
        String::new()
    } else {
        format!(
            "AND id IN ({})",
            selected
                .iter()
                .map(i64::to_string)
                .collect::<Vec<_>>()
                .join(",")
        )
    };
    let query = format!(
        "SELECT id,role,CASE WHEN role='USER' THEN prompt ELSE COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(result,'$.value')),''),prompt) END AS content,created_at FROM {table} WHERE task_id=? {filter} ORDER BY created_at,id"
    );
    let rows = mysql
        .fetch_all_rows(
            RouteKey::Task(task as u64),
            &query,
            vec![StatementArg::Int(task)],
        )
        .await
        .map_err(assignment_write_error)?;
    if !selected.is_empty() && selected.len() != rows.len() {
        return Err(missing("Source message not found"));
    }
    if rows.is_empty() {
        return Err(missing("No messages to import"));
    }
    let ids = rows
        .iter()
        .map(|r| r.get_required::<i64>("id"))
        .collect::<MysqlResult<Vec<_>>>()
        .map_err(assignment_write_error)?;
    let sql = format!(
        "SELECT subtask_id,name FROM subtask_contexts WHERE subtask_id IN ({}) ORDER BY id",
        ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",")
    );
    let mut attachments = HashMap::<i64, Vec<String>>::new();
    for row in mysql
        .fetch_all_rows(RouteKey::Task(task as u64), &sql, vec![])
        .await
        .map_err(assignment_write_error)?
    {
        let name = row
            .get::<String>("name")
            .map_err(assignment_write_error)?
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "附件".into());
        attachments
            .entry(
                row.get_required("subtask_id")
                    .map_err(assignment_write_error)?,
            )
            .or_default()
            .push(format!("- 附件：{name}"));
    }
    let mut parts = vec![format!("来自聊天“{name}”的消息：")];
    for (id, row) in ids.into_iter().zip(rows) {
        let role = if row
            .get::<String>("role")
            .map_err(assignment_write_error)?
            .is_none_or(|r| r == "USER")
        {
            "用户"
        } else {
            "智能体"
        };
        let at = row
            .get::<chrono::NaiveDateTime>("created_at")
            .map_err(assignment_write_error)?
            .map(|t| format!(" · {}", t.format("%Y-%m-%dT%H:%M:%S%.f")))
            .unwrap_or_default();
        let content = row
            .get::<String>("content")
            .map_err(assignment_write_error)?
            .unwrap_or_default();
        let text = if content.trim().is_empty() {
            "（空消息）"
        } else {
            content.trim()
        };
        parts.push(format!(
            "> **{role}{at}**\n>\n> {}",
            text.replace('\n', "\n> ")
        ));
        parts.extend(attachments.remove(&id).unwrap_or_default());
    }
    if let Some(note) = note.filter(|s| !s.is_empty()) {
        parts.push(format!("备注：{}", note.trim()));
    }
    Ok(parts.join("\n\n"))
}
#[brz_http_server::post("/api/v1/cloud-projects/:project_id/message-imports")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn import_cloud_projects(
    #[inject(automation)] automation: &AutomationGateway,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(issue_notices)] issue_notices: &crate::cloud_projects::issue_creation::delivery::Queue,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(attachment_http)] http: RequestHttp<'_>,
    project_id: i64,
    #[auth] actor: FlexibleUser,
    body: Value,
) -> Result<Response, FastApiError> {
    import(
        automation,
        user_reader,
        issue_notices,
        task_store,
        &http,
        project_id,
        actor.0,
        serde_json::from_value(body).map_err(|_| invalid())?,
    )
    .await
}
#[brz_http_server::post("/api/v1/projects/:project_id/message-imports")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn import_projects(
    #[inject(automation)] automation: &AutomationGateway,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(issue_notices)] issue_notices: &crate::cloud_projects::issue_creation::delivery::Queue,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(attachment_http)] http: RequestHttp<'_>,
    project_id: i64,
    #[auth] actor: FlexibleUser,
    body: Value,
) -> Result<Response, FastApiError> {
    import(
        automation,
        user_reader,
        issue_notices,
        task_store,
        &http,
        project_id,
        actor.0,
        serde_json::from_value(body).map_err(|_| invalid())?,
    )
    .await
}
