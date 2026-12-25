// SPDX-License-Identifier: Apache-2.0

//! Archived project tasks, paginated by subtree root.
use super::{internal_error, members::has_permission, parse_project_id, task_files::viewer};
use crate::{
    ProjectState,
    auth::SessionUser,
    board_snapshot::{external_provider as provider, repository::ProjectAccess},
    http_compat::FastApiError,
    loop_item_attachments::response::datetime_value,
    loop_item_pages::{PageIssue, projection::issue_response_with},
    loop_tasks::{
        item_response::{LoopItemResponse, ProjectFacts, response_values_many},
        loop_columns::TASK_ITEM_COLUMNS,
        loop_repository::{TaskItemFullRow, visible_item_filter_sql},
    },
};
use brz_http_server::{Query, StatusCode};
use brz_mysql::{FromMysqlRow, Mysql, MysqlRow, RequestMysql};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeSet, HashSet};

#[derive(Deserialize)]
struct Params {
    cursor: Option<String>,
    limit: Option<i64>,
}
impl Params {
    fn page(&self) -> Result<(usize, usize), FastApiError> {
        let cursor = self.cursor.as_deref().unwrap_or("");
        if cursor.chars().count() > 32 {
            return Err(FastApiError::request_validation(
                json!([{"type":"string_too_long","loc":["query","cursor"],"msg":"String should have at most 32 characters","input":cursor,"ctx":{"max_length":32}}]),
            ));
        }
        let offset = if cursor.is_empty() {
            0
        } else {
            cursor.trim().parse::<usize>().map_err(|_| {
                FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid archive cursor")
            })?
        };
        let limit = self.limit.unwrap_or(50);
        if !(1..=100).contains(&limit) {
            let (kind, msg, ctx) = if limit < 1 {
                (
                    "greater_than_equal",
                    "Input should be greater than or equal to 1",
                    json!({"ge":1}),
                )
            } else {
                (
                    "less_than_equal",
                    "Input should be less than or equal to 100",
                    json!({"le":100}),
                )
            };
            return Err(FastApiError::request_validation(
                json!([{"type":kind,"loc":["query","limit"],"msg":msg,"input":limit.to_string(),"ctx":ctx}]),
            ));
        }
        Ok((offset, limit as usize))
    }
}
#[derive(Serialize)]
struct Archived {
    #[serde(flatten)]
    item: LoopItemResponse,
    archived_at: String,
}
#[derive(Serialize)]
struct Page {
    items: Vec<Archived>,
    next_cursor: Option<String>,
}

fn local_sql(id: i64, offset: usize, limit: usize, visibility: Option<(i32, &str)>) -> String {
    let filter = visibility
        .map(|(uid, security)| visible_item_filter_sql(uid, security))
        .unwrap_or_default();
    format!(
        "SELECT {TASK_ITEM_COLUMNS}, loop_items.deleted_at AS loop_items_deleted_at FROM loop_items LEFT OUTER JOIN loop_items AS loop_items_1 ON loop_items_1.id = loop_items.parent_id AND loop_items_1.cloud_project_id = loop_items.cloud_project_id AND loop_items_1.resource_type IN ('task') \
 WHERE loop_items.cloud_project_id = {id} AND NOT (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
 AND (loop_items.parent_id IS NULL OR loop_items.parent_id = '' OR loop_items_1.id IS NULL OR loop_items_1.deleted_at IS NULL OR loop_items_1.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01') OR loop_items_1.deleted_at != loop_items.deleted_at){filter} \
 AND loop_items.resource_type IN ('task') ORDER BY loop_items.deleted_at DESC, loop_items.id DESC LIMIT {offset}, {}",
        limit + 1
    )
}
#[brz_http_server::get("/api/v1/cloud-projects/:project_id/archived-loop-items",group=project_coordination)]
async fn archived_items(
    #[inject(state)] state: &ProjectState,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] user: SessionUser,
    query: Query<Params>,
) -> Result<Page, FastApiError> {
    let (offset, limit) = query.page()?;
    let id = parse_project_id(project_id)?;
    let access = viewer(&mysql, id, user.id).await?;
    let project = &access.project;
    if matches!(project.task_provider().as_str(), "github" | "gitlab") {
        return external_archive(state, &http, &access, &user, offset, limit).await;
    }
    let security = project.default_issue_security();
    let visibility = project.visibility();
    let facts = ProjectFacts {
        number: id,
        visibility: &visibility,
        provider_is_local: project.task_provider() == "local",
        default_issue_security: security,
    };
    let filter = (!has_permission(&access.role, "Maintainer")).then_some((user.id, security));
    let rows: Vec<MysqlRow> = mysql
        .fetch_all(local_sql(id, offset, limit, filter), ())
        .await
        .map_err(internal_error)?;
    let next_cursor = (rows.len() > limit).then(|| (offset + limit).to_string());
    let mut tasks = Vec::with_capacity(rows.len().min(limit));
    let mut timestamps = Vec::with_capacity(tasks.capacity());
    for row in rows.into_iter().take(limit) {
        let archived_at: NaiveDateTime = row
            .get_required("loop_items_deleted_at")
            .map_err(internal_error)?;
        timestamps.push(datetime_value(Some(archived_at)).ok_or_else(FastApiError::internal)?);
        tasks.push(TaskItemFullRow::from_mysql_row(row).map_err(internal_error)?);
    }
    let values = response_values_many(
        &state.loop_item_reads(),
        &tasks,
        &user.0,
        &facts,
        Some(&access),
    )
    .await?;
    if values.len() != timestamps.len() {
        return Err(FastApiError::internal());
    }
    let items = values
        .into_iter()
        .zip(timestamps)
        .map(|(item, archived_at)| Archived { item, archived_at })
        .collect();
    Ok(Page { items, next_cursor })
}

fn provider_failure(message: String) -> FastApiError {
    FastApiError::detail(
        StatusCode::BAD_GATEWAY,
        format!("{}{message}", provider::PROVIDER_REQUEST_FAILED_PREFIX),
    )
}

async fn external_archive(
    state: &ProjectState,
    client: &brz_http::RequestHttp<'_>,
    access: &ProjectAccess,
    user: &SessionUser,
    offset: usize,
    limit: usize,
) -> Result<Page, FastApiError> {
    let values =
        provider::list_issue_values_by_state(client, &state.jwt_key, &access.project, "closed")
            .await
            .map_err(provider_failure)?;
    let mut roots = Vec::new();
    for value in values {
        let archived_at = value["closed_at"]
            .as_str()
            .or_else(|| value["updated_at"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
        let issue =
            serde_json::from_value::<PageIssue>(value).map_err(|_| FastApiError::internal())?;
        let response = issue_response_with(
            &state.mysql,
            &access.project,
            &access.role,
            user.id,
            &issue,
            true,
            false,
            Some((user.id, &user.user_name)),
        )
        .await
        .map_err(internal_error)?;
        if response.can_view_detail() {
            roots.push(Archived {
                item: response.into_loop_items(),
                archived_at,
            });
        }
    }
    let ids = roots
        .iter()
        .map(|r| r.item.id.clone())
        .collect::<HashSet<_>>();
    roots.retain(|r| r.item.parent_id.as_ref().is_none_or(|id| !ids.contains(id)));
    roots.sort_by(|a, b| (&b.archived_at, &b.item.id).cmp(&(&a.archived_at, &a.item.id)));
    let next_cursor =
        (roots.len() > offset.saturating_add(limit)).then(|| (offset + limit).to_string());
    Ok(Page {
        items: roots.into_iter().skip(offset).take(limit).collect(),
        next_cursor,
    })
}

pub(super) async fn visible_external<'a>(
    state: &ProjectState,
    client: &brz_http::RequestHttp<'_>,
    access: &ProjectAccess,
    user: &SessionUser,
    ids: impl Iterator<Item = &'a str> + Send,
) -> Result<HashSet<String>, FastApiError> {
    use futures_util::{StreamExt, TryStreamExt, stream};
    let project = &access.project;
    if !has_permission(&access.role, "Viewer") {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    let prefix = format!("{}-", project.project_key.as_deref().unwrap_or_default());
    let numbers = ids
        .filter_map(|id| id.strip_prefix(&prefix)?.parse::<i64>().ok())
        .collect::<BTreeSet<_>>();
    if numbers.is_empty() {
        return Ok(HashSet::new());
    }
    let task_provider = project.task_provider();
    let (config, token) =
        provider::resolve_provider_config(&state.jwt_key, project).map_err(provider_failure)?;
    let repository = provider::provider_repository(&config).map_err(provider_failure)?;
    let mut values = Vec::new();
    if task_provider == "gitlab" {
        let base = provider::api_base(&task_provider, &config);
        for batch in numbers.iter().collect::<Vec<_>>().chunks(100) {
            let query = batch
                .iter()
                .map(|n| format!("iids%5B%5D={n}"))
                .collect::<Vec<_>>()
                .join("&");
            let url = format!(
                "{base}/projects/{}/issues?{query}&state=all&per_page={}",
                provider::url_encode_path(&repository),
                batch.len()
            );
            let v = provider::request_json(client, &token, &task_provider, &url)
                .await
                .map_err(|e| e.into_fastapi())?;
            values.extend(
                v.as_array()
                    .ok_or_else(FastApiError::internal)?
                    .iter()
                    .cloned(),
            );
        }
    } else {
        let urls = numbers
            .iter()
            .map(|&n| provider::issue_get_url(&task_provider, &config, &repository, n))
            .collect::<Vec<_>>();
        let fetch = |url: String| {
            let token = &token;
            let provider = &task_provider;
            async move {
                provider::request_json(client, token, provider, &url)
                    .await
                    .map_err(|e| e.into_fastapi())
            }
        };
        values = stream::iter(urls)
            .map(fetch)
            .buffered(8)
            .try_collect()
            .await?;
    }
    let mut visible = HashSet::new();
    for v in values {
        let issue = serde_json::from_value::<PageIssue>(v).map_err(|_| FastApiError::internal())?;
        if !numbers.contains(&issue.number()) {
            continue;
        }
        let response = issue_response_with(
            &state.mysql,
            project,
            &access.role,
            user.id,
            &issue,
            true,
            true,
            Some((user.id, &user.user_name)),
        )
        .await
        .map_err(internal_error)?;
        if response.can_view_detail() {
            visible.insert(response.into_loop_items().id);
        }
    }
    Ok(visible)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cursor_and_page_boundaries() {
        let params = |c: &str, l| {
            Params {
                cursor: Some(c.into()),
                limit: l,
            }
            .page()
        };
        assert_eq!(params("", None).unwrap(), (0, 50));
        assert_eq!(params(" 4 ", Some(100)).unwrap(), (4, 100));
        assert!(params("-1", None).is_err());
        assert!(params("0", Some(101)).is_err());
    }
    #[test]
    fn orders_only_subtree_roots_and_reads_one_extra() {
        let sql = local_sql(5, 3, 4, Some((9, "related")));
        assert!(sql.contains("loop_items_1.deleted_at != loop_items.deleted_at"));
        assert!(sql.contains("loop_items.created_by_user_id = 9"));
        assert!(sql.ends_with("LIMIT 3, 5"));
    }
}
